import { pipeline, type Readable } from 'node:stream'
import type { MessagePort } from 'node:worker_threads'
import type { FastifyInstance } from 'fastify'
import type { Dispatcher } from 'undici'

import { RingPool, RingReadable, type RingSignal, RingWritable, SharedRing } from './ring.ts'

// The smallest transport that can carry the requests of bench/ring-prototype/stream.ts over the rings of bench/ring-prototype/ring.ts.
// It has none of the mesh, of the hooks and of the error handling of the library: it exists to measure
// what the rings cost. Every message travels on the one port that connects the two threads.

interface RingMessage {
  type: 'ring'
  index: number
  buffer: SharedArrayBuffer
}

interface RequestMessage {
  type: 'request'
  id: number
  method: string
  path: string
  headers: Record<string, string>
  /** Index of the ring that carries the response body. */
  ring: number
  /** Index of the ring that carries the request body, when there is one. */
  bodyRing?: number
}

interface ResponseMessage {
  type: 'response'
  id: number
  statusCode: number
  headers: Record<string, string>
}

interface SignalMessage {
  type: RingSignal
  id: number
}

interface AbortMessage {
  type: 'abort'
  id: number
  error: Error | null
}

type GatewayMessage = ResponseMessage | SignalMessage | AbortMessage
type WorkerMessage = RingMessage | RequestMessage | SignalMessage | AbortMessage

interface Inflight {
  handler: Dispatcher.DispatchHandler
  controller: RingController
  ring: number
  bodyRing?: number
  response?: RingReadable
  upload?: RingWritable
}

interface Served {
  request?: RingReadable
  response?: RingWritable
}

class RingController implements Dispatcher.DispatchController {
  #paused: boolean
  #aborted: boolean
  #reason: Error | null
  body: Readable | null

  constructor () {
    this.#paused = false
    this.#aborted = false
    this.#reason = null
    this.body = null
  }

  get paused (): boolean {
    return this.#paused
  }

  get aborted (): boolean {
    return this.#aborted
  }

  get reason (): Error | null {
    return this.#reason
  }

  pause (): void {
    this.#paused = true
    this.body?.pause()
  }

  resume (): void {
    this.#paused = false
    this.body?.resume()
  }

  abort (reason: Error): void {
    this.#aborted = true
    this.#reason = reason
    this.body?.destroy(reason)
  }
}

function isStream (body: unknown): body is Readable {
  return typeof (body as Readable | null)?.pipe === 'function'
}

/** Gateway side: an Undici interceptor that sends every request to the thread at the other end of the port. */
export function createRingInterceptor (port: MessagePort): Dispatcher.DispatcherComposeInterceptor {
  const inflight = new Map<number, Inflight>()
  const pool = new RingPool((index, buffer) => port.postMessage({ type: 'ring', index, buffer }))
  let nextId = 0

  function fail (id: number, error: Error | null): void {
    const entry = inflight.get(id)
    if (!entry) {
      return
    }

    // The other thread may still be using the rings of an aborted request.
    inflight.delete(id)
    pool.discard(entry.ring)
    if (entry.bodyRing !== undefined) {
      pool.discard(entry.bodyRing)
    }
    entry.upload?.destroy()
    entry.handler.onResponseError?.(entry.controller, error ?? new Error('request aborted'))
  }

  function onResponse (entry: Inflight, message: ResponseMessage): void {
    const { handler, controller } = entry
    const response = new RingReadable({
      ring: pool.ring(entry.ring),
      notify: signal => port.postMessage({ type: signal, id: message.id }),
      abort: error => {
        port.postMessage({ type: 'abort', id: message.id, error })
        fail(message.id, error)
      }
    })
    entry.response = response
    controller.body = response

    handler.onRequestStart?.(controller, {})
    handler.onResponseStart?.(controller, message.statusCode, message.headers, '')

    response.on('data', (chunk: Buffer) => handler.onResponseData?.(controller, chunk))
    response.on('end', () => {
      inflight.delete(message.id)
      handler.onResponseEnd?.(controller, {})
    })
    response.on('error', () => {})
  }

  port.on('message', (message: GatewayMessage) => {
    const entry = inflight.get(message.id)
    if (!entry) {
      return
    }

    if (message.type === 'response') {
      onResponse(entry, message)
    } else if (message.type === 'wake') {
      entry.response?.wake()
    } else if (message.type === 'resume') {
      entry.upload?.drained()
    } else if (message.type === 'abort') {
      fail(message.id, message.error)
    }
  })

  return () => (options, handler) => {
    const id = nextId++
    const entry: Inflight = { handler, controller: new RingController(), ring: pool.acquire() }
    inflight.set(id, entry)

    // A ring is taken for the request only when its body is a stream; anything else fits the message.
    if (isStream(options.body)) {
      entry.bodyRing = pool.acquire()
      entry.upload = new RingWritable({
        ring: pool.ring(entry.bodyRing),
        notify: signal => port.postMessage({ type: signal, id }),
        abort: error => {
          port.postMessage({ type: 'abort', id, error })
          fail(id, error)
        }
      })
      pipeline(options.body, entry.upload, () => {})
    }

    const request: RequestMessage = {
      type: 'request',
      id,
      method: options.method,
      path: options.path,
      headers: (options.headers ?? {}) as Record<string, string>,
      ring: entry.ring,
      bodyRing: entry.bodyRing
    }
    port.postMessage(request)

    return true
  }
}

/** Worker side: runs the requests that arrive on the port through the application, without a socket. */
export function serveRing (port: MessagePort, app: FastifyInstance): void {
  const rings: SharedRing[] = []
  const served = new Map<number, Served>()

  async function onRequest (message: RequestMessage): Promise<void> {
    const { id } = message
    const entry: Served = {}
    served.set(id, entry)

    if (message.bodyRing !== undefined) {
      entry.request = new RingReadable({
        ring: rings[message.bodyRing],
        notify: signal => port.postMessage({ type: signal, id })
      })
    }

    const response = await app.inject({
      method: message.method as 'GET',
      url: message.path,
      headers: message.headers,
      payload: entry.request,
      payloadAsStream: true
    })

    const writable = new RingWritable({
      ring: rings[message.ring],
      notify: signal => port.postMessage({ type: signal, id }),
      abort: error => port.postMessage({ type: 'abort', id, error })
    })
    entry.response = writable

    // What the application writes before the next tick is already in the ring when the gateway reads the
    // message below, so the first flush needs no signal.
    writable.cork()
    pipeline(response.stream(), writable, () => served.delete(id))
    process.nextTick(() => writable.uncork())

    const reply: ResponseMessage = {
      type: 'response',
      id,
      statusCode: response.statusCode,
      headers: response.headers as Record<string, string>
    }
    port.postMessage(reply)
  }

  port.on('message', (message: WorkerMessage) => {
    if (message.type === 'ring') {
      rings[message.index] = new SharedRing(message.buffer)
    } else if (message.type === 'request') {
      onRequest(message).catch(error => port.postMessage({ type: 'abort', id: message.id, error }))
    } else if (message.type === 'wake') {
      served.get(message.id)?.request?.wake()
    } else if (message.type === 'resume') {
      served.get(message.id)?.response?.drained()
    } else if (message.type === 'abort') {
      const entry = served.get(message.id)
      served.delete(message.id)
      entry?.request?.destroy()
      entry?.response?.destroy()
    }
  })
}
