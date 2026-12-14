import { deepStrictEqual, strictEqual } from 'node:assert'
import { once } from 'node:events'
import { pipeline, Readable } from 'node:stream'
import { test } from 'node:test'
import { setImmediate as immediate, setTimeout as sleep } from 'node:timers/promises'
import { MessageChannel, type MessagePort, receiveMessageOnPort, Worker } from 'node:worker_threads'

import {
  MessagePortDuplex,
  MessagePortReadable,
  MessagePortWritable,
  packBody,
  STREAM_WINDOW,
  toOwnedBuffer
} from '../src/message-port-streams.ts'
import { workerURL } from './helper.ts'

type PortMessage = Record<string, unknown>

function waitForMessage (port: MessagePort, predicate: (message: PortMessage) => boolean): Promise<void> {
  return new Promise(resolve => {
    port.on('message', function onMessage (message: PortMessage) {
      if (predicate(message)) {
        port.off('message', onMessage)
        resolve()
      }
    })
  })
}

function tick (): Promise<void> {
  return new Promise(resolve => process.nextTick(resolve))
}

// A MessagePort delivers its messages in order, and the streams ignore the
// messages they do not know. Once the barrier arrives, everything that was
// posted to `to` before it was delivered, and the listeners registered before
// this call (the ones of the stream that owns the port) have handled it.
async function barrier (from: MessagePort, to: MessagePort): Promise<void> {
  const arrived = waitForMessage(to, message => message.barrier === true)
  from.postMessage({ barrier: true })
  await arrived
}

test('MessagePortWritable writes to MessagePortReadable', async () => {
  const channel = new MessageChannel()
  const readable = new MessagePortReadable({ port: channel.port1 })
  const writable = new MessagePortWritable({ port: channel.port2 })
  const chunks: Buffer[] = []

  readable.on('data', chunk => chunks.push(Buffer.from(chunk)))
  writable.write('Hello, ')
  writable.end('World!')
  await once(readable, 'end')

  deepStrictEqual(Buffer.concat(chunks), Buffer.from('Hello, World!'))
})

test('MessagePortReadable reports producer errors', async () => {
  const channel = new MessageChannel()
  const readable = new MessagePortReadable({ port: channel.port1 })
  channel.port2.postMessage({ err: new Error('kaboom') })

  const [error] = await once(readable, 'error')

  strictEqual(error.message, 'kaboom')
})

test('MessagePortWritable reports consumer errors', async () => {
  const channel = new MessageChannel()
  const writable = new MessagePortWritable({ port: channel.port1 })
  channel.port2.postMessage({ err: new Error('kaboom') })

  const [error] = await once(writable, 'error')

  strictEqual(error.message, 'kaboom')
})

test('MessagePortReadable closes after producer errors', async () => {
  const channel = new MessageChannel()
  const readable = new MessagePortReadable({ port: channel.port1 })
  const closed = new Promise<void>(resolve => readable.on('close', resolve))
  channel.port2.postMessage({ err: new Error('kaboom') })

  const [error] = await once(readable, 'error')
  await closed

  strictEqual(error.message, 'kaboom')
})

test('MessagePortWritable closes after consumer errors', async () => {
  const channel = new MessageChannel()
  const writable = new MessagePortWritable({ port: channel.port1 })
  const closed = new Promise<void>(resolve => writable.on('close', resolve))
  channel.port2.postMessage({ err: new Error('kaboom') })

  const [error] = await once(writable, 'error')
  await closed

  strictEqual(error.message, 'kaboom')
})

test('MessagePortWritable batches corked writes', async () => {
  const channel = new MessageChannel()
  const readable = new MessagePortReadable({ port: channel.port1 })
  const writable = new MessagePortWritable({ port: channel.port2 })
  const chunks: Buffer[] = []

  readable.on('data', chunk => chunks.push(Buffer.from(chunk)))
  writable.cork()
  writable.write('Hello, ')
  writable.write('batched ')
  writable.end('World!')
  writable.uncork()
  await once(readable, 'end')

  deepStrictEqual(Buffer.concat(chunks), Buffer.from('Hello, batched World!'))
})

test('MessagePortWritable sends pooled chunks as one exact-size buffer', async () => {
  const channel = new MessageChannel()
  const writable = new MessagePortWritable({ port: channel.port2 })
  // Buffer.from(string) allocates small buffers from the shared Buffer pool.
  const first = Buffer.from('Hello, ')
  const second = Buffer.from('World!')

  strictEqual(first.buffer.byteLength > first.byteLength, true)

  writable.cork()
  writable.write(first)
  writable.write(second)
  writable.uncork()

  const [message] = await once(channel.port1, 'message')

  strictEqual(message.chunks.length, 1)
  strictEqual(message.chunks[0].buffer.byteLength, first.byteLength + second.byteLength)
  deepStrictEqual(Buffer.from(message.chunks[0]), Buffer.from('Hello, World!'))
  // The pool must not be detached by the transfer.
  deepStrictEqual(first, Buffer.from('Hello, '))
  deepStrictEqual(second, Buffer.from('World!'))

  writable.destroy()
  await once(writable, 'close')
  channel.port1.close()
})

test('MessagePortWritable does not detach chunks that own their memory', async () => {
  const channel = new MessageChannel()
  const writable = new MessagePortWritable({ port: channel.port2 })
  const chunk = Buffer.alloc(16, 'a')

  strictEqual(chunk.buffer.byteLength, chunk.byteLength)

  writable.write(chunk)

  const [message] = await once(channel.port1, 'message')

  strictEqual(message.chunks.length, 1)
  strictEqual(message.chunks[0].buffer.byteLength, 16)
  deepStrictEqual(Buffer.from(message.chunks[0]), chunk)
  strictEqual(chunk.byteLength, 16)
  deepStrictEqual(chunk, Buffer.alloc(16, 'a'))

  writable.destroy()
  await once(writable, 'close')
  channel.port1.close()
})

test('MessagePortWritable packs several chunks that own their memory', async () => {
  const channel = new MessageChannel()
  const writable = new MessagePortWritable({ port: channel.port2 })
  const first = Buffer.alloc(16, 'a')
  const second = Buffer.alloc(8, 'b')

  strictEqual(first.buffer.byteLength, first.byteLength)
  strictEqual(second.buffer.byteLength, second.byteLength)

  writable.cork()
  writable.write(first)
  writable.write(second)
  writable.uncork()

  const [message] = await once(channel.port1, 'message')

  strictEqual(message.chunks.length, 1)
  strictEqual(message.chunks[0].buffer.byteLength, 24)
  deepStrictEqual(Buffer.from(message.chunks[0]), Buffer.concat([first, second]))
  // The chunks are copied, not detached.
  deepStrictEqual(first, Buffer.alloc(16, 'a'))
  deepStrictEqual(second, Buffer.alloc(8, 'b'))

  writable.destroy()
  await once(writable, 'close')
  channel.port1.close()
})

test('toOwnedBuffer wraps exact-size chunks and copies partial views', () => {
  const exact = new Uint8Array([1, 2, 3])
  const wrapped = toOwnedBuffer(exact)

  strictEqual(Buffer.isBuffer(wrapped), true)
  strictEqual(wrapped.buffer, exact.buffer)

  const buffer = Buffer.alloc(4, 1)
  strictEqual(toOwnedBuffer(buffer), buffer)

  const view = new Uint8Array(new ArrayBuffer(64), 8, 4).fill(7)
  const copied = toOwnedBuffer(view)

  strictEqual(copied.buffer === view.buffer, false)
  deepStrictEqual(copied, Buffer.from([7, 7, 7, 7]))
  deepStrictEqual(toOwnedBuffer('hello'), Buffer.from('hello'))
})

test('packBody copies pooled chunks into one exact-size transferred buffer', () => {
  const pooled = Buffer.from('hello')
  strictEqual(pooled.buffer.byteLength > pooled.byteLength, true)

  const transferList: ArrayBuffer[] = []
  const body = packBody([pooled], transferList)

  deepStrictEqual(Buffer.from(body), Buffer.from('hello'))
  strictEqual(body.buffer.byteLength, 5)
  deepStrictEqual(transferList, [body.buffer])

  const several: ArrayBuffer[] = []
  const packed = packBody([Buffer.alloc(2, 1), Buffer.from('ab')], several)

  deepStrictEqual(Buffer.from(packed), Buffer.from([1, 1, 97, 98]))
  strictEqual(packed.buffer.byteLength, 4)
  deepStrictEqual(several, [packed.buffer])
})

test('packBody does not transfer a chunk that owns its memory, nor an empty body', () => {
  const owned = Buffer.alloc(4, 1)
  const transferList: ArrayBuffer[] = []

  strictEqual(packBody([owned], transferList), owned)
  strictEqual(packBody([], transferList).byteLength, 0)
  strictEqual(packBody([Buffer.from('')], transferList).byteLength, 0)
  deepStrictEqual(transferList, [])
})

test('MessagePortReadable receives data written before reading starts', async () => {
  const channel = new MessageChannel()
  const readable = new MessagePortReadable({ port: channel.port1 })
  const writable = new MessagePortWritable({ port: channel.port2 })
  const chunks: Buffer[] = []

  writable.end('Hello, delayed World!')
  await sleep(50)
  readable.on('data', chunk => chunks.push(Buffer.from(chunk)))
  await once(readable, 'end')

  deepStrictEqual(Buffer.concat(chunks), Buffer.from('Hello, delayed World!'))
})

test('MessagePortReadable reports remote port closure', async () => {
  const channel = new MessageChannel()
  const readable = new MessagePortReadable({ port: channel.port1 })
  const worker = new Worker(new URL('data:text/javascript,throw new Error("kaboom")'), {
    workerData: { port: channel.port2 },
    transferList: [channel.port2]
  })
  const workerError = once(worker, 'error')

  const [error] = await once(readable, 'error')
  await workerError

  strictEqual(error.message, 'message port closed')
})

test('MessagePortWritable reports remote port closure', async () => {
  const channel = new MessageChannel()
  const writable = new MessagePortWritable({ port: channel.port1 })
  const worker = new Worker(new URL('data:text/javascript,throw new Error("kaboom")'), {
    workerData: { port: channel.port2 },
    transferList: [channel.port2]
  })
  const workerError = once(worker, 'error')

  const [error] = await once(writable, 'error')
  await workerError

  strictEqual(error.message, 'message port closed')
})

test('MessagePortWritable.asTransferable streams body data', async () => {
  const { port } = MessagePortWritable.asTransferable(Readable.from(['Hello, World!']))
  const readable = new MessagePortReadable({ port })
  const chunks: Buffer[] = []

  readable.on('data', chunk => chunks.push(Buffer.from(chunk)))
  await once(readable, 'end')

  deepStrictEqual(Buffer.concat(chunks), Buffer.from('Hello, World!'))
})

test('MessagePortWritable.asTransferable streams body data to a worker', async () => {
  const worker = new Worker(workerURL('stream-consumer.ts'))
  const { port, transferList } = MessagePortWritable.asTransferable(Readable.from(['Hello, Worker!']))

  worker.postMessage({ port }, transferList)
  const [{ chunks }] = (await once(worker, 'message')) as Array<{ chunks: Buffer[] }>
  await worker.terminate()

  deepStrictEqual(
    chunks.map(chunk => Buffer.from(chunk)),
    [Buffer.from('Hello, Worker!')]
  )
})

test('MessagePortWritable completes writes asynchronously and in order', async () => {
  const channel = new MessageChannel()
  const writable = new MessagePortWritable({ port: channel.port2 })
  const messages: Array<{ chunks: Uint8Array[] }> = []

  channel.port1.on('message', message => {
    if (message.chunks) {
      messages.push(message)
    }
  })
  const fin = waitForMessage(channel.port1, message => message.fin === true)

  let completed = 0
  const { promise: allCompleted, resolve: lastCompleted } = Promise.withResolvers<void>()
  writable.write(Buffer.from('a'), () => completed++)
  writable.write(Buffer.from('b'), () => completed++)
  writable.write(Buffer.from('c'), () => {
    completed++
    lastCompleted()
  })

  // Writes never complete synchronously.
  strictEqual(completed, 0)
  await allCompleted

  strictEqual(completed, 3)

  // destroy() posts { fin: true } after the data: once it arrives, every
  // message that carries chunks has been received. The stream may close
  // before that.
  const closed = once(writable, 'close')
  writable.destroy()
  await fin

  // The first write goes out alone, and the stream batches the ones made
  // while it was pending.
  strictEqual(messages.length, 2)
  deepStrictEqual(Buffer.concat(messages.flatMap(message => message.chunks)), Buffer.from('abc'))

  await closed
  channel.port1.close()
})

test('MessagePortWritable sends the data and the end before the event loop turns', async () => {
  const channel = new MessageChannel()
  const writable = new MessagePortWritable({ port: channel.port2 })
  const received: PortMessage[] = []

  // An immediate only runs once the event loop has turned.
  let turned = false
  const turn = setImmediate(() => { turned = true })

  writable.write('Hello, ')
  // Next ticks and promise jobs run before the event loop goes on.
  await tick()
  writable.end('World!')

  // Nothing is listening on the port: its messages are taken straight from
  // its queue, which holds them as soon as they are posted.
  for (let i = 0; i < 100 && !received.some(message => message.fin === true); i++) {
    await tick()

    for (let entry = receiveMessageOnPort(channel.port1); entry; entry = receiveMessageOnPort(channel.port1)) {
      received.push(entry.message)
    }
  }

  strictEqual(turned, false)
  clearImmediate(turn)

  deepStrictEqual(
    Buffer.concat(received.flatMap(message => (message.chunks as Uint8Array[] | undefined) ?? [])),
    Buffer.from('Hello, World!')
  )
  deepStrictEqual(received.at(-1), { fin: true })

  await once(writable, 'close')
  channel.port1.close()
})

test('MessagePortWritable stops after a window until credit is granted', async () => {
  const channel = new MessageChannel()
  const writable = new MessagePortWritable({ port: channel.port2 })
  const chunk = Buffer.alloc(STREAM_WINDOW / 2)
  let received = 0

  channel.port1.on('message', message => {
    for (const value of message.chunks ?? []) {
      received += value.byteLength
    }
  })

  // The sender decides whether a write completes in the same synchronous
  // block that posts its data. By the time that data is received here the
  // decision was taken: a callback that was not called can only be called by
  // a credit grant.
  const receivedBytes = (bytes: number): Promise<void> => {
    return waitForMessage(channel.port1, () => received >= bytes)
  }

  let second = false
  let third = false
  const first = Promise.withResolvers<void>()
  const secondCompleted = Promise.withResolvers<void>()
  const thirdCompleted = Promise.withResolvers<void>()

  writable.write(chunk, () => first.resolve())
  await first.promise

  // This write uses up the window: it is sent, but it does not complete.
  writable.write(chunk, () => {
    second = true
    secondCompleted.resolve()
  })
  await receivedBytes(STREAM_WINDOW)
  strictEqual(received, STREAM_WINDOW)
  strictEqual(second, false)

  channel.port1.postMessage({ more: STREAM_WINDOW / 2 })
  await secondCompleted.promise
  strictEqual(second, true)

  writable.write(chunk, () => {
    third = true
    thirdCompleted.resolve()
  })
  await receivedBytes(STREAM_WINDOW + STREAM_WINDOW / 2)
  strictEqual(third, false)

  // A consumer that reads the port directly resets the window.
  channel.port1.postMessage({ more: true })
  await thirdCompleted.promise
  strictEqual(third, true)

  writable.destroy()
  await once(writable, 'close')
  channel.port1.close()
})

test('MessagePortReadable grants credit as data is consumed', async () => {
  const channel = new MessageChannel()
  const readable = new MessagePortReadable({ port: channel.port1 })
  const grants: number[] = []
  let consumed = 0

  channel.port2.on('message', message => {
    if (message.more) {
      grants.push(message.more)
    }
  })
  readable.on('data', chunk => { consumed += chunk.length })

  channel.port2.postMessage({ chunks: [Buffer.alloc(1024)] })
  await once(readable, 'data')

  // The stream is asked for more data, which is when it grants credit, on the
  // next tick after the chunk is consumed. A round trip over the channel
  // covers that: the first barrier is received after that tick, and a grant
  // posted before the second one is sent would be received ahead of it.
  await barrier(channel.port2, channel.port1)
  await barrier(channel.port1, channel.port2)

  // Less than half a window was consumed: no message is sent back.
  strictEqual(consumed, 1024)
  deepStrictEqual(grants, [])

  const granted = waitForMessage(channel.port2, message => typeof message.more === 'number')
  channel.port2.postMessage({ chunks: [Buffer.alloc(STREAM_WINDOW / 2)] })
  await granted

  deepStrictEqual(grants, [1024 + STREAM_WINDOW / 2])

  channel.port2.postMessage({ fin: true })
  await once(readable, 'end')
})

test('MessagePortWritable does not outrun a consumer that is not reading', async () => {
  const channel = new MessageChannel()
  const readable = new MessagePortReadable({ port: channel.port1 })
  const writable = new MessagePortWritable({ port: channel.port2 })
  const total = 4 * 1024 * 1024
  let produced = 0

  const source = new Readable({
    read () {
      if (produced >= total) {
        this.push(null)
        return
      }

      produced += 16384
      this.push(Buffer.alloc(16384, 1))
    }
  })

  // Everything the streams do is driven by data and credit messages and by
  // process.nextTick(). The pipeline is therefore stalled once a whole cycle
  // passes without any of them: a turn of the event loop, then a round trip
  // over the channel, which flushes the messages in flight in both
  // directions. Next ticks never outlive the callback that queued them.
  let activity = 0
  const countActivity = (message: PortMessage): void => {
    if (!message.barrier) {
      activity++
    }
  }
  channel.port1.on('message', countActivity)
  channel.port2.on('message', countActivity)

  pipeline(source, writable, () => {})

  // A source that was read to its end means that the producer was not held
  // back at all: the assertions below report it, and the ports may be closed.
  for (;;) {
    const seen = activity + produced
    await immediate()
    await barrier(channel.port2, channel.port1)
    await barrier(channel.port1, channel.port2)

    if (activity + produced === seen || produced >= total) {
      break
    }
  }

  channel.port1.off('message', countActivity)
  channel.port2.off('message', countActivity)

  // One window in flight, plus what the two streams buffer on the way.
  strictEqual(produced < 4 * STREAM_WINDOW, true)
  strictEqual(readable.readableLength <= STREAM_WINDOW, true)

  let received = 0
  readable.on('data', chunk => { received += chunk.length })
  await once(readable, 'end')

  strictEqual(received, total)
})

test('MessagePortWritable sends accepted data before finishing on destroy', async () => {
  const channel = new MessageChannel()
  const readable = new MessagePortReadable({ port: channel.port1 })
  const writable = new MessagePortWritable({ port: channel.port2 })
  const chunks: Buffer[] = []

  readable.on('data', chunk => chunks.push(Buffer.from(chunk)))
  writable.write('accepted')
  writable.destroy()
  await once(readable, 'end')

  deepStrictEqual(Buffer.concat(chunks), Buffer.from('accepted'))
})

test('MessagePortDuplex transfers more than a window in both directions', async () => {
  const channel = new MessageChannel()
  const left = new MessagePortDuplex({ port: channel.port1, allowHalfOpen: true })
  const right = new MessagePortDuplex({ port: channel.port2, allowHalfOpen: true })
  const payload = Buffer.alloc(10 * STREAM_WINDOW + 123, 7)

  const collect = async (stream: MessagePortDuplex): Promise<Buffer> => {
    const chunks: Buffer[] = []
    for await (const chunk of stream) {
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }

  const results = Promise.all([collect(left), collect(right)])
  left.end(payload)
  right.end(payload)

  const [fromRight, fromLeft] = await results

  strictEqual(fromRight.equals(payload), true)
  strictEqual(fromLeft.equals(payload), true)
})
