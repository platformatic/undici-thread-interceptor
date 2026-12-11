import { deepStrictEqual, strictEqual } from 'node:assert'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { MessageChannel, Worker } from 'node:worker_threads'

import { MessagePortReadable, MessagePortWritable, toOwnedBuffer } from '../src/message-port-streams.ts'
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
