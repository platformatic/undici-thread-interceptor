import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { isMainThread, parentPort, Worker } from 'node:worker_threads'

import { ringCapacity, RingReadable, type RingSignal, RingWritable, SharedRing } from './ring.ts'

// Checks that a body written to a ring on one thread is read unchanged on another one, in the cases that
// exercise the edges of the protocol. Run it with "node bench/ring-prototype/ring-check.ts".

interface Case {
  name: string
  size: number
  chunk: number
  /** Milliseconds the writer waits between chunks. */
  writeDelay?: number
  /** Milliseconds the reader waits between chunks. */
  readDelay?: number
}

interface StartMessage {
  type: 'start'
  buffer: SharedArrayBuffer
  readDelay: number
}

interface SignalMessage {
  type: RingSignal
}

interface ResultMessage {
  type: 'result'
  length: number
  digest: string
}

const cases: Case[] = [
  { name: 'empty body', size: 0, chunk: 1 },
  { name: 'one byte', size: 1, chunk: 1 },
  { name: 'exactly one ring', size: ringCapacity, chunk: ringCapacity },
  { name: 'chunk larger than the ring', size: 5 * ringCapacity + 123, chunk: 5 * ringCapacity + 123 },
  { name: 'many wrap-arounds', size: 4 * 1024 * 1024 + 7, chunk: 3001 },
  { name: 'slow reader', size: 600 * 1024, chunk: 20 * 1024, readDelay: 3 },
  { name: 'slow writer', size: 100 * 1024, chunk: 2048, writeDelay: 2 },
  { name: 'tiny chunks', size: 200 * 1024, chunk: 7 }
]

if (isMainThread) {
  const worker = new Worker(new URL(import.meta.url))
  const ring = new SharedRing()
  let signals = 0
  let failed = false

  // Every case reuses the same ring, as the pool does once the reader releases it.
  for (const check of cases) {
    const payload = randomBytes(check.size)
    ring.reset()
    signals = 0

    const writable = new RingWritable({
      ring,
      notify: signal => {
        signals++
        worker.postMessage({ type: signal })
      }
    })
    const result = Promise.withResolvers<ResultMessage>()
    const onMessage = (message: SignalMessage | ResultMessage): void => {
      if (message.type === 'resume') {
        signals++
        writable.drained()
      } else if (message.type === 'result') {
        result.resolve(message)
      }
    }
    worker.on('message', onMessage)
    worker.postMessage({ type: 'start', buffer: ring.buffer, readDelay: check.readDelay ?? 0 })

    for (let offset = 0; offset < payload.length; offset += check.chunk) {
      if (!writable.write(payload.subarray(offset, offset + check.chunk))) {
        await once(writable, 'drain')
      }
      if (check.writeDelay) {
        await sleep(check.writeDelay)
      }
    }
    writable.end()

    const message = await result.promise
    worker.off('message', onMessage)

    const expected = createHash('sha256').update(payload).digest('hex')
    const ok = message.length === check.size && message.digest === expected && ring.released
    failed ||= !ok
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${check.name}: ${message.length} of ${check.size} bytes, ${signals} signals`)
  }

  await worker.terminate()
  process.exitCode = failed ? 1 : 0
} else {
  let readable: RingReadable | undefined

  parentPort!.on('message', async (message: StartMessage | SignalMessage) => {
    if (message.type === 'wake') {
      readable?.wake()
      return
    } else if (message.type !== 'start') {
      return
    }

    readable = new RingReadable({
      ring: new SharedRing(message.buffer),
      notify: signal => parentPort!.postMessage({ type: signal })
    })

    const hash = createHash('sha256')
    let length = 0
    for await (const chunk of readable) {
      hash.update(chunk)
      length += chunk.length
      if (message.readDelay) {
        await sleep(message.readDelay)
      }
    }

    parentPort!.postMessage({ type: 'result', length, digest: hash.digest('hex') })
  })
}
