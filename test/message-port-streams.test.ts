import { deepStrictEqual, strictEqual } from 'node:assert'
import { once } from 'node:events'
import { pipeline, Readable } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { MessageChannel, Worker } from 'node:worker_threads'

import {
  MessagePortDuplex,
  MessagePortReadable,
  MessagePortWritable,
  STREAM_WINDOW,
  toOwnedBuffer
} from '../src/message-port-streams.ts'
import { workerURL } from './helper.ts'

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
  const messages: Array<{ chunks?: Uint8Array[] }> = []

  channel.port1.on('message', message => messages.push(message))

  let completed = 0
  writable.write(Buffer.from('a'), () => completed++)
  writable.write(Buffer.from('b'), () => completed++)
  writable.write(Buffer.from('c'), () => completed++)

  // Writes never complete synchronously.
  strictEqual(completed, 0)
  await sleep(50)

  strictEqual(completed, 3)
  // The first write goes out alone, and the stream batches the ones made
  // while it was pending.
  strictEqual(messages.length, 2)
  deepStrictEqual(Buffer.concat(messages.flatMap(message => message.chunks!)), Buffer.from('abc'))

  writable.destroy()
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

  let first = false
  let second = false
  let third = false
  writable.write(chunk, () => { first = true })
  await sleep(20)
  strictEqual(first, true)

  // This write uses up the window: it is sent, but it does not complete.
  writable.write(chunk, () => { second = true })
  await sleep(20)
  strictEqual(received, STREAM_WINDOW)
  strictEqual(second, false)

  channel.port1.postMessage({ more: STREAM_WINDOW / 2 })
  await sleep(20)
  strictEqual(second, true)

  writable.write(chunk, () => { third = true })
  await sleep(20)
  strictEqual(third, false)

  // A consumer that reads the port directly resets the window.
  channel.port1.postMessage({ more: true })
  await sleep(20)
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
  await sleep(20)

  // Less than half a window was consumed: no message is sent back.
  strictEqual(consumed, 1024)
  deepStrictEqual(grants, [])

  channel.port2.postMessage({ chunks: [Buffer.alloc(STREAM_WINDOW / 2)] })
  await sleep(20)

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

  pipeline(source, writable, () => {})
  await sleep(100)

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
