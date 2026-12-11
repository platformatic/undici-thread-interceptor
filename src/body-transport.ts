import { pipeline, type Readable } from 'node:stream'
import type { MessagePort } from 'node:worker_threads'

import { BodyAbortedError } from './errors.ts'
import { Message, type BodyRingMessage, type BodySignalMessage } from './protocol.ts'
import { RingPool, RingReadable, RingWritable, SharedRing } from './shared-ring.ts'

type ActivityListener = (active: boolean) => void

interface EarlyFailure {
  id: string
  error: Error
}

function noop (): void {}

/**
 * Carries the streamed bodies of one peer port, in both directions, over shared rings. Each side owns the
 * rings it writes to and announces them on the port, which afterwards only carries the signals of the sides
 * that go to sleep and the notices of the ones that give up.
 */
export class BodyTransport {
  #port: MessagePort
  #onActivity: ActivityListener | undefined
  #pool: RingPool
  /** Rings of the other side, by the index it announced them with. */
  #remote: Array<SharedRing | undefined>
  /** Bodies that failed before their reader existed, by the index of their ring. */
  #failures: Map<number, EarlyFailure>
  #writers: Map<string, RingWritable>
  #readers: Map<string, RingReadable>
  #idle: Array<() => void>
  #closed: boolean

  /** The listener is told when the first body starts and when the last one is over. */
  constructor (port: MessagePort, onActivity?: ActivityListener) {
    this.#port = port
    this.#onActivity = onActivity
    this.#pool = new RingPool((index, buffer) => this.#post({ type: Message.BODY_RING, index, buffer }))
    this.#remote = []
    this.#failures = new Map()
    this.#writers = new Map()
    this.#readers = new Map()
    this.#idle = []
    this.#closed = false
  }

  /** Bodies that are still being written or read. */
  get active (): number {
    return this.#writers.size + this.#readers.size
  }

  /** Resolves once no body is being written or read. */
  idle (): Promise<void> {
    if (this.active === 0) {
      return Promise.resolve()
    }

    const { promise, resolve } = Promise.withResolvers<void>()
    this.#idle.push(resolve)
    return promise
  }

  /** Starts writing a body and returns the index of its ring, to put in the message that announces the body. */
  send (id: string, body: Readable | AsyncIterable<unknown>): number {
    const index = this.#pool.acquire()
    const writable = new RingWritable({
      ring: this.#pool.ring(index),
      wake: () => this.#post({ type: Message.BODY_WAKE, id }),
      close: (error, complete) => {
        this.#pool.settle(index)
        this.#writers.delete(id)

        if (!complete && !writable.remoteClosed) {
          this.#post({ type: Message.BODY_ERROR, id, index, error: error ?? undefined })
        }

        this.#settled()
      }
    })

    this.#writers.set(id, writable)
    this.#started()
    pipeline(body as Readable, writable, noop)
    return index
  }

  /** Returns the stream of a body the other side announced with the index of one of its rings. */
  receive (id: string, index: number): RingReadable {
    const readable = new RingReadable({
      ring: this.#remote[index]!,
      resume: () => this.#post({ type: Message.BODY_RESUME, id }),
      close: (error, complete) => {
        this.#readers.delete(id)

        if (!complete && !readable.remoteClosed) {
          this.#post({ type: Message.BODY_ABORT, id, error: error ?? undefined })
        }

        this.#settled()
      }
    })

    this.#readers.set(id, readable)
    this.#started()

    // The writer may have failed before the body was taken, for instance while its request was queued.
    const failure = this.#failures.get(index)
    if (failure?.id === id) {
      this.#failures.delete(index)
      readable.remoteClosed = true
      readable.destroy(failure.error)
    }

    return readable
  }

  /** Gives up a body the other side announced and nobody here is going to read. */
  discard (id: string, index: number): void {
    this.#remote[index]?.release()
    this.#post({ type: Message.BODY_ABORT, id })
  }

  /** Handles a message of the port, and returns whether it was one of this transport. */
  handle (message: { type?: string }): boolean {
    switch (message.type) {
      case Message.BODY_RING: {
        const { index, buffer } = message as BodyRingMessage
        this.#remote[index] = buffer ? new SharedRing(buffer) : undefined
        return true
      }
      case Message.BODY_WAKE:
        this.#readers.get((message as BodySignalMessage).id)?.wake()
        return true
      case Message.BODY_RESUME:
        this.#writers.get((message as BodySignalMessage).id)?.drained()
        return true
      case Message.BODY_ABORT: {
        const { id, error } = message as BodySignalMessage
        const writable = this.#writers.get(id)

        if (writable) {
          writable.remoteClosed = true
          writable.destroy(error ?? new BodyAbortedError())
        }

        return true
      }
      case Message.BODY_ERROR: {
        const { id, index, error = new BodyAbortedError() } = message as BodySignalMessage
        const readable = this.#readers.get(id)

        // One failure is kept per ring, so that the bodies nobody takes do not pile up.
        if (readable) {
          readable.remoteClosed = true
          readable.destroy(error)
        } else if (index !== undefined) {
          this.#failures.set(index, { id, error })
        }

        return true
      }
      default:
        return false
    }
  }

  /** The port is gone: ends every body that cannot be completed without it. */
  destroy (error: Error): void {
    this.#closed = true

    for (const writable of [...this.#writers.values()]) {
      writable.remoteClosed = true
      writable.destroy(error)
    }

    for (const readable of [...this.#readers.values()]) {
      // A body that is all in its ring needs no more signals: it ends by itself as it is consumed.
      if (readable.settled) {
        readable.wake()
      } else {
        readable.remoteClosed = true
        readable.destroy(error)
      }
    }
  }

  #post (message: BodyRingMessage | BodySignalMessage): void {
    if (this.#closed) {
      return
    }

    try {
      this.#port.postMessage(message)
    } catch {
      // A reason that cannot be cloned must not hide that the body is over.
      const { id, index } = message as BodySignalMessage
      this.#port.postMessage({ type: message.type, id, index })
    }
  }

  #started (): void {
    if (this.active === 1) {
      this.#onActivity?.(true)
    }
  }

  #settled (): void {
    if (this.active > 0) {
      return
    }

    this.#onActivity?.(false)
    for (const resolve of this.#idle.splice(0)) {
      resolve()
    }
  }
}
