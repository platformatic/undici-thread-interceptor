import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads'

import { BodyTransport } from '../src/body-transport.ts'
import { BodyAbortedError } from '../src/index.ts'
import { RING_CAPACITY, RingPool } from '../src/shared-ring.ts'
import { requestWithTimeout, workerURL } from './helper.ts'

interface Pair {
  writer: BodyTransport
  reader: BodyTransport
  writerPort: MessagePort
  readerPort: MessagePort
  /** Resolves once the reader has handled everything the writer posted so far, as the rings it announced. */
  delivered: () => Promise<void>
}

interface Announcement {
  index: number
  shared: boolean
}

interface EchoMessage {
  type?: string
  id: string
  index: number
}

function attach (port: MessagePort): BodyTransport {
  const bodies = new BodyTransport(port)
  port.on('message', value => bodies.handle(value as { type?: string }))
  port.on('close', () => bodies.destroy(new Error('message port closed')))
  return bodies
}

// A port delivers its messages in order, so once the marker arrives everything posted before it was handled.
function barrier (from: MessagePort, to: MessagePort): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  const onMessage = (message: { barrier?: boolean }): void => {
    if (message.barrier) {
      to.off('message', onMessage)
      resolve()
    }
  }

  to.on('message', onMessage)
  from.postMessage({ barrier: true })
  return promise
}

// Two transports at the ends of a channel, as an interceptor and a server have them.
function createPair (t: TestContext): Pair {
  const { port1, port2 } = new MessageChannel()
  t.after(() => port1.close())
  return {
    writer: attach(port1),
    reader: attach(port2),
    writerPort: port1,
    readerPort: port2,
    delivered: () => barrier(port1, port2)
  }
}

async function collect (stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []

  for await (const chunk of stream) {
    chunks.push(chunk)
  }

  return Buffer.concat(chunks)
}

// Slices that do not divide the capacity of the ring, so that chunks straddle its end.
function * slices (body: Buffer, size: number): Generator<Buffer> {
  for (let offset = 0; offset < body.length; offset += size) {
    yield body.subarray(offset, offset + size)
  }
}

// Unlike once(), it does not reject when the stream is closed by an error.
function whenClosed (stream: Readable): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  stream.once('close', resolve)
  return promise
}

function endless (t: TestContext): Readable {
  const source = new Readable({ read () {} })
  source.on('error', () => {})
  t.after(() => source.destroy())
  return source
}

test('carries a body through a ring', async t => {
  const { writer, reader, delivered } = createPair(t)

  const index = writer.send('1', Readable.from(['Hello, ', 'World!']))
  await delivered()

  deepStrictEqual(await collect(reader.receive('1', index)), Buffer.from('Hello, World!'))
  strictEqual(writer.active, 0)
  strictEqual(reader.active, 0)
})

test('carries a body larger than the ring', async t => {
  const { writer, reader, delivered } = createPair(t)
  const body = randomBytes(RING_CAPACITY * 10 + 123)

  const index = writer.send('1', Readable.from(slices(body, 7919)))
  await delivered()

  deepStrictEqual(await collect(reader.receive('1', index)), body)
})

test('carries a chunk larger than the ring', async t => {
  const { writer, reader, delivered } = createPair(t)
  const body = randomBytes(RING_CAPACITY * 3 + 1)

  const index = writer.send('1', Readable.from([body]))
  await delivered()

  deepStrictEqual(await collect(reader.receive('1', index)), body)
})

test('stops the writer while the reader does not consume', async t => {
  const { writer, reader, delivered } = createPair(t)
  const body = randomBytes(RING_CAPACITY * 8)
  let produced = 0

  const source = new Readable({
    highWaterMark: 1024,
    read () {
      const chunk = body.subarray(produced, produced + 16 * 1024)
      produced += chunk.length
      this.push(chunk.length > 0 ? chunk : null)
    }
  })

  const index = writer.send('1', source)
  await delivered()
  const readable = reader.receive('1', index)
  await sleep(50)

  // Nobody reads, so the producer stops at what the ring and the buffers of the streams hold.
  ok(produced <= RING_CAPACITY * 4)

  deepStrictEqual(await collect(readable), body)
})

test('wakes a reader that waits for a slow writer', async t => {
  const { writer, reader, delivered } = createPair(t)

  async function * slow (): AsyncGenerator<string> {
    for (const part of ['a', 'b', 'c']) {
      await sleep(30)
      yield part
    }
  }

  const index = writer.send('1', slow())
  await delivered()

  deepStrictEqual(await collect(reader.receive('1', index)), Buffer.from('abc'))
})

test('reports the error of the writer to the reader', async t => {
  const { writer, reader, delivered } = createPair(t)
  const source = endless(t)

  const index = writer.send('1', source)
  await delivered()
  const readable = reader.receive('1', index)
  source.push('partial')
  const failed = once(readable, 'error')
  readable.resume()
  await sleep(10)
  source.destroy(new Error('kaboom'))

  const [error] = await requestWithTimeout(failed, 2000) as Error[]
  strictEqual(error.message, 'kaboom')
  strictEqual(reader.active, 0)
})

test('reports an error of the writer that comes before the reader', async t => {
  const { writer, reader, delivered } = createPair(t)
  const source = endless(t)

  const index = writer.send('1', source)
  source.destroy(new Error('kaboom'))
  // The notice is posted once the writer is destroyed, and has to arrive before the body is taken.
  await whenClosed(source)
  await sleep(10)
  await delivered()
  const readable = reader.receive('1', index)

  const [error] = await requestWithTimeout(once(readable, 'error'), 2000) as Error[]
  strictEqual(error.message, 'kaboom')
})

test('stops the writer when the reader is destroyed', async t => {
  const { writer, reader, delivered } = createPair(t)
  const source = endless(t)
  const closed = whenClosed(source)

  const index = writer.send('1', source)
  await delivered()
  const readable = reader.receive('1', index)
  readable.on('error', () => {})
  readable.destroy(new Error('gone'))

  await requestWithTimeout(closed, 2000)
  strictEqual(source.errored?.message, 'gone')
  strictEqual(writer.active, 0)
})

test('stops the writer when the reader is destroyed without a reason', async t => {
  const { writer, reader, delivered } = createPair(t)
  const source = endless(t)
  const closed = whenClosed(source)

  const index = writer.send('1', source)
  await delivered()
  reader.receive('1', index).destroy()

  await requestWithTimeout(closed, 2000)
  ok(source.errored instanceof BodyAbortedError)
  strictEqual((source.errored as BodyAbortedError).code, 'UND_TI_BODY_ABORTED')
})

test('stops the writer of a body nobody takes', async t => {
  const { writer, reader, delivered } = createPair(t)
  const source = endless(t)
  const closed = whenClosed(source)

  const index = writer.send('1', source)
  await delivered()
  reader.discard('1', index)

  await requestWithTimeout(closed, 2000)
  ok(source.errored instanceof BodyAbortedError)
})

test('reuses a ring once both sides left it', async t => {
  const { writer, reader, delivered } = createPair(t)

  const first = writer.send('1', Readable.from(['first']))
  await delivered()
  deepStrictEqual(await collect(reader.receive('1', first)), Buffer.from('first'))

  // An aborted body leaves the ring usable as well.
  const source = endless(t)
  const closed = whenClosed(source)
  const second = writer.send('2', source)
  reader.discard('2', second)
  await requestWithTimeout(closed, 2000)

  const third = writer.send('3', Readable.from(['third']))
  strictEqual(second, first)
  strictEqual(third, first)
  deepStrictEqual(await collect(reader.receive('3', third)), Buffer.from('third'))
})

test('takes another ring for a concurrent body', async t => {
  const { writer, reader, delivered } = createPair(t)

  const first = writer.send('1', Readable.from(['first']))
  const second = writer.send('2', Readable.from(['second']))
  await delivered()

  ok(first !== second)
  deepStrictEqual(await collect(reader.receive('2', second)), Buffer.from('second'))
  deepStrictEqual(await collect(reader.receive('1', first)), Buffer.from('first'))
})

test('tells when bodies are in transit', async t => {
  const { port1, port2 } = new MessageChannel()
  t.after(() => port1.close())
  const activity: boolean[] = []
  const writer = new BodyTransport(port1, active => activity.push(active))
  port1.on('message', value => writer.handle(value as { type?: string }))
  const reader = attach(port2)

  await writer.idle()
  const index = writer.send('1', Readable.from(['body']))
  const idle = writer.idle()
  await barrier(port1, port2)
  await collect(reader.receive('1', index))
  await requestWithTimeout(idle, 2000)

  deepStrictEqual(activity, [true, false])
})

test('ends the bodies that cannot be completed when the port closes', async t => {
  const { writer, reader, readerPort, delivered } = createPair(t)
  const source = endless(t)
  const closed = whenClosed(source)

  const complete = writer.send('1', Readable.from(['all in the ring']))
  const partial = writer.send('2', source)
  await delivered()
  const completeReadable = reader.receive('1', complete)
  const partialReadable = reader.receive('2', partial)
  const failed = once(partialReadable, 'error')
  // Lets the reader go to sleep on the body that is not complete.
  partialReadable.resume()
  await sleep(50)
  readerPort.close()

  const [error] = await requestWithTimeout(failed, 2000) as Error[]
  strictEqual(error.message, 'message port closed')
  await requestWithTimeout(closed, 2000)
  strictEqual(source.errored?.message, 'message port closed')

  // The body that was already written does not need the port anymore.
  deepStrictEqual(await collect(completeReadable), Buffer.from('all in the ring'))
})

test('ignores messages that are not its own and signals of unknown bodies', async t => {
  const { writer, writerPort, readerPort } = createPair(t)

  strictEqual(writer.handle({ type: 'something else' }), false)
  for (const type of ['wake', 'resume', 'abort', 'error']) {
    readerPort.postMessage({ type: `undici-thread-interceptor.body.${type}`, id: 'unknown' })
  }

  writerPort.postMessage({ type: 'undici-thread-interceptor.body.error', id: 'unknown', index: 0 })
  await sleep(10)
  strictEqual(writer.active, 0)
})

test('carries bodies between threads in both directions', async t => {
  const worker = new Worker(workerURL('ring-echo.ts'))
  t.after(() => worker.terminate())
  const { port1, port2 } = new MessageChannel()
  t.after(() => port1.close())
  worker.postMessage({ port: port2 }, [port2])

  const bodies = new BodyTransport(port1)
  const echoes = new Map<string, Promise<Buffer>>()
  const received = Promise.withResolvers<void>()
  port1.on('message', (message: EchoMessage) => {
    if (bodies.handle(message)) {
      return
    }

    echoes.set(message.id, collect(bodies.receive(message.id, message.index)))
    if (echoes.size === 4) {
      received.resolve()
    }
  })

  const sent = new Map<string, Buffer>()
  for (let i = 0; i < 4; i++) {
    const id = String(i)
    const body = randomBytes(RING_CAPACITY * 8 + i * 1001)
    sent.set(id, body)
    port1.postMessage({ type: 'body', id, index: bodies.send(id, Readable.from(slices(body, 10_007))) })
  }

  await requestWithTimeout(received.promise, 5000)
  for (const [id, body] of sent) {
    deepStrictEqual(await echoes.get(id), body)
  }
})

test('gives back the rings a quieter load does not need', t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)

  const announcements: Announcement[] = []
  const pool = new RingPool((index, buffer) => announcements.push({ index, shared: buffer !== undefined }))

  // A burst takes three rings, which the reader then leaves.
  const burst = [pool.acquire(), pool.acquire(), pool.acquire()]
  for (const index of burst) {
    pool.settle(index)
    pool.ring(index).release()
  }
  strictEqual(pool.size, 3)

  // The first quiet interval measures how many rings are spare.
  now += 11_000
  const kept = pool.acquire()
  strictEqual(pool.size, 3)

  // The second one gives them back.
  now += 11_000
  const next = pool.acquire()
  strictEqual(pool.size, 2)
  ok(next !== kept)

  deepStrictEqual(announcements.filter(announcement => !announcement.shared).length, 2)
  // An index that lost its ring is taken again by the next new ring.
  ok(announcements.at(-1)!.shared)
  ok(burst.includes(announcements.at(-1)!.index))
})

test('stops the writer when the reason of the reader cannot be cloned', async t => {
  const { writer, reader, delivered } = createPair(t)
  const source = endless(t)
  const closed = whenClosed(source)

  const index = writer.send('1', source)
  await delivered()
  const readable = reader.receive('1', index)
  readable.on('error', () => {})
  readable.destroy(new Error('gone', { cause: { notCloneable () {} } }))

  await requestWithTimeout(closed, 2000)
  ok(source.errored instanceof BodyAbortedError)
})
