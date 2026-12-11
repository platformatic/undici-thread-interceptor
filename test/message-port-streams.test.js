'use strict'

const { test } = require('node:test')
const { join } = require('node:path')
const { Worker, MessageChannel } = require('node:worker_threads')
const { MessagePortWritable, MessagePortReadable, packBody } = require('../lib/message-port-streams')
const { once } = require('node:events')
const { Readable } = require('node:stream')
const { setTimeout: sleep } = require('node:timers/promises')

test('producer to consumer', async (t) => {
  const channel = new MessageChannel()
  const readable = new MessagePortReadable({
    port: channel.port1
  })

  const worker = new Worker(join(__dirname, 'fixtures', 'streams', 'producer.js'), {
    workerData: { port: channel.port2 },
    transferList: [channel.port2]
  })

  const exited = once(worker, 'exit')

  for await (const chunk of readable) {
    t.assert.equal(chunk.toString(), 'Hello, World!')
  }

  await exited
})

test('consumer to producer', async (t) => {
  const channel = new MessageChannel()

  const worker = new Worker(join(__dirname, 'fixtures', 'streams', 'consumer.js'), {
    workerData: { port: channel.port1 },
    transferList: [channel.port1]
  })
  const writable = new MessagePortWritable({ port: channel.port2, worker })

  writable.write('Hello, World!')
  writable.end()

  const [{ chunks }] = await once(worker, 'message')
  t.assert.deepEqual(chunks, [Buffer.from('Hello, World!')])

  await once(worker, 'exit')
})

test('writev', async (t) => {
  const channel = new MessageChannel()

  const worker = new Worker(join(__dirname, 'fixtures', 'streams', 'producer-writev.js'), {
    workerData: { port: channel.port2 },
    transferList: [channel.port2]
  })

  const readable = new MessagePortReadable({
    port: channel.port1
  })

  const expected = [
    'Hello, A!Hello, B!Hello, C!',
    'Hello, D!Hello, E!Hello, F!Hello, G!'
  ]

  const exited = once(worker, 'exit')

  for await (const chunk of readable) {
    t.assert.equal(chunk.toString(), expected.shift())
  }

  await exited
})

test('producer error', async (t) => {
  const channel = new MessageChannel()
  const readable = new MessagePortReadable({
    port: channel.port1
  })

  const worker = new Worker(join(__dirname, 'fixtures', 'streams', 'producer-error.js'), {
    workerData: { port: channel.port2 },
    transferList: [channel.port2]
  })

  let closeEmitted = false
  readable.on('close', () => {
    closeEmitted = true
  })

  const exited = once(worker, 'exit')

  const [err] = await once(readable, 'error')
  t.assert.equal(err.message, 'kaboom')
  t.assert.equal(closeEmitted, true)

  await exited
})

test('consumer error', async (t) => {
  const channel = new MessageChannel()

  const worker = new Worker(join(__dirname, 'fixtures', 'streams', 'consumer-error.js'), {
    workerData: { port: channel.port1 },
    transferList: [channel.port1]
  })
  const writable = new MessagePortWritable({ port: channel.port2, worker })

  let closeEmitted = false
  writable.on('close', () => {
    closeEmitted = true
  })

  const exited = once(worker, 'exit')

  const [err] = await once(writable, 'error')
  t.assert.equal(err.message, 'kaboom')
  t.assert.equal(closeEmitted, true)

  await exited
})

test('readable crash', async (t) => {
  const channel = new MessageChannel()

  const worker = new Worker(join(__dirname, 'fixtures', 'streams', 'crash.js'), {
    workerData: { port: channel.port2 },
    transferList: [channel.port2]
  })

  const readable = new MessagePortReadable({
    port: channel.port1
  })

  const exited = once(worker, 'exit').catch((err) => {
    t.assert.strictEqual(err.message, 'kaboom')
  })

  const err = await once(readable, 'error')
  t.assert.strictEqual(err[0].message, 'message port closed')

  await exited
})

test('writable crash', async (t) => {
  const channel = new MessageChannel()

  const worker = new Worker(join(__dirname, 'fixtures', 'streams', 'crash.js'), {
    workerData: { port: channel.port2 },
    transferList: [channel.port2]
  })

  const writable = new MessagePortWritable({
    port: channel.port1
  })

  const exited = once(worker, 'exit').catch((err) => {
    t.assert.strictEqual(err.message, 'kaboom')
  })

  const err = await once(writable, 'error')
  t.assert.strictEqual(err[0].message, 'message port closed')

  await exited
})

test('MessagePortWritable.asTransferable(stream, worker)', async (t) => {
  const worker = new Worker(join(__dirname, 'fixtures', 'streams', 'consumer-transferable.js'))

  const body = new Readable({
    read () {
      this.push('Hello, World!')
      this.push(null)
    }
  })

  const { port, transferList } = MessagePortWritable.asTransferable({
    body,
    worker
  })

  worker.postMessage({ port }, transferList)

  const [{ chunks }] = await once(worker, 'message')
  t.assert.deepEqual(chunks, [Buffer.from('Hello, World!')])

  await once(worker, 'exit')
})

test('delayed read', async (t) => {
  const channel = new MessageChannel()
  const readable = new MessagePortReadable({
    port: channel.port1
  })

  const worker = new Worker(join(__dirname, 'fixtures', 'streams', 'producer.js'), {
    workerData: { port: channel.port2 },
    transferList: [channel.port2]
  })

  const exited = once(worker, 'exit')

  // We must wait a bit to ensure that the producer has sent the data
  // as there is a race condition between the producer sending the data
  await sleep(1000)

  for await (const chunk of readable) {
    t.assert.equal(chunk.toString(), 'Hello, World!')
  }

  await exited
})

test('pooled chunks are sent as one exact-size buffer', async (t) => {
  const channel = new MessageChannel()
  const writable = new MessagePortWritable({ port: channel.port2 })
  // Buffer.from(string) allocates small buffers from the shared Buffer pool.
  const first = Buffer.from('Hello, ')
  const second = Buffer.from('World!')

  t.assert.ok(first.buffer.byteLength > first.byteLength)

  writable.cork()
  writable.write(first)
  writable.write(second)
  writable.uncork()

  const [message] = await once(channel.port1, 'message')

  t.assert.equal(message.chunks.length, 1)
  t.assert.equal(message.chunks[0].buffer.byteLength, first.byteLength + second.byteLength)
  t.assert.equal(Buffer.from(message.chunks[0]).toString(), 'Hello, World!')
  // The pool must not be detached by the transfer.
  t.assert.equal(first.toString(), 'Hello, ')
  t.assert.equal(second.toString(), 'World!')

  writable.destroy()
  await once(writable, 'close')
  channel.port1.close()
})

test('chunks that own their memory are not detached', async (t) => {
  const channel = new MessageChannel()
  const writable = new MessagePortWritable({ port: channel.port2 })
  const chunk = Buffer.alloc(16, 'a')

  t.assert.equal(chunk.buffer.byteLength, chunk.byteLength)

  writable.write(chunk)

  const [message] = await once(channel.port1, 'message')

  t.assert.equal(message.chunks.length, 1)
  t.assert.equal(message.chunks[0].buffer.byteLength, 16)
  t.assert.equal(chunk.byteLength, 16)
  t.assert.equal(chunk.toString(), 'a'.repeat(16))

  writable.destroy()
  await once(writable, 'close')
  channel.port1.close()
})

test('several chunks that own their memory are packed', async (t) => {
  const channel = new MessageChannel()
  const writable = new MessagePortWritable({ port: channel.port2 })
  const first = Buffer.alloc(16, 'a')
  const second = Buffer.alloc(8, 'b')

  t.assert.equal(first.buffer.byteLength, first.byteLength)
  t.assert.equal(second.buffer.byteLength, second.byteLength)

  writable.cork()
  writable.write(first)
  writable.write(second)
  writable.uncork()

  const [message] = await once(channel.port1, 'message')

  t.assert.equal(message.chunks.length, 1)
  t.assert.equal(message.chunks[0].buffer.byteLength, 24)
  t.assert.equal(Buffer.from(message.chunks[0]).toString(), 'a'.repeat(16) + 'b'.repeat(8))
  // The chunks are copied, not detached.
  t.assert.equal(first.toString(), 'a'.repeat(16))
  t.assert.equal(second.toString(), 'b'.repeat(8))

  writable.destroy()
  await once(writable, 'close')
  channel.port1.close()
})

test('string chunks mixed with buffers are sent unchanged', async (t) => {
  const channel = new MessageChannel()
  const writable = new MessagePortWritable({ port: channel.port2 })

  writable.cork()
  writable.write('Hello, ')
  writable.write(Buffer.from('World!'))
  writable.uncork()

  const [message] = await once(channel.port1, 'message')

  t.assert.equal(message.chunks.length, 2)
  t.assert.equal(message.chunks[0], 'Hello, ')
  t.assert.equal(Buffer.from(message.chunks[1]).toString(), 'World!')

  writable.destroy()
  await once(writable, 'close')
  channel.port1.close()
})

test('packBody copies pooled chunks into one exact-size transferred buffer', (t) => {
  const pooled = Buffer.from('hello')
  t.assert.strictEqual(pooled.buffer.byteLength > pooled.byteLength, true)

  const transferList = []
  const body = packBody([pooled], transferList)

  t.assert.deepStrictEqual(Buffer.from(body), Buffer.from('hello'))
  t.assert.strictEqual(body.buffer.byteLength, 5)
  t.assert.deepStrictEqual(transferList, [body.buffer])

  const several = []
  const packed = packBody([Buffer.alloc(2, 1), Buffer.from('ab')], several)

  t.assert.deepStrictEqual(Buffer.from(packed), Buffer.from([1, 1, 97, 98]))
  t.assert.strictEqual(packed.buffer.byteLength, 4)
  t.assert.deepStrictEqual(several, [packed.buffer])
})

test('packBody does not transfer a chunk that owns its memory, nor an empty body', (t) => {
  const owned = Buffer.alloc(4, 1)
  const transferList = []

  t.assert.strictEqual(packBody([owned], transferList), owned)
  t.assert.strictEqual(packBody([], transferList).byteLength, 0)
  t.assert.strictEqual(packBody([Buffer.from('')], transferList).byteLength, 0)
  t.assert.deepStrictEqual(transferList, [])
})
