import { MessageChannel, type MessagePort } from 'node:worker_threads'
import { Duplex, pipeline, Readable, Writable } from 'node:stream'

interface StreamControl {
  chunks?: unknown[]
  more?: boolean | number
  fin?: boolean
  err?: Error
}

function postControl (port: MessagePort, control: StreamControl): void {
  try {
    port.postMessage(control)
  } catch {
    // A destroy reason that cannot be structured-cloned must not prevent the
    // teardown: the port is closed right after, and the other side reacts to
    // that instead.
  }
}

function ownsBackingStore (chunk: Uint8Array): boolean {
  return chunk.byteOffset === 0 && chunk.buffer.byteLength === chunk.byteLength
}

// postMessage() clones the whole backing ArrayBuffer of a view, so a small
// Buffer allocated from the Buffer pool costs a full pool slab on the other
// side. Those ArrayBuffers are external memory for V8, and enough of them
// force major GCs. Chunks that are views over a larger ArrayBuffer are
// therefore copied into a single exact-size one, which is then transferred.
// Several chunks in one message are packed in the same way even when each
// owns its memory: one buffer is cheaper to receive than many small ones.
function postChunks (port: MessagePort, chunks: unknown[]): void {
  let total = 0
  let pack = chunks.length > 1

  for (const chunk of chunks) {
    if (!(chunk instanceof Uint8Array)) {
      port.postMessage({ chunks })
      return
    }

    total += chunk.byteLength
    pack ||= !ownsBackingStore(chunk)
  }

  if (!pack) {
    // A single chunk whose clone is already exact-size. It is not
    // transferred, as it may still be referenced by whoever wrote it.
    port.postMessage({ chunks })
    return
  }

  const packed = Buffer.allocUnsafeSlow(total)
  let offset = 0
  for (const chunk of chunks as Uint8Array[]) {
    packed.set(chunk, offset)
    offset += chunk.byteLength
  }

  port.postMessage({ chunks: [packed] }, [packed.buffer as ArrayBuffer])
}

// Flow control. A MessagePort has no backpressure: postMessage() always
// succeeds and the message waits in the queue of the other side. The sender
// may therefore have at most STREAM_WINDOW bytes in flight, and the receiver
// grants credit back with { more: <bytes> } as its consumer takes the data.
// { more: true } resets the credit to a full window: it is what the code that
// reads a port directly, without one of the streams below, sends.
export const STREAM_WINDOW = 64 * 1024

function chunkSize (chunk: unknown): number {
  if (chunk instanceof Uint8Array) {
    return chunk.byteLength
  }

  return typeof chunk === 'string' ? chunk.length : 1
}

class ChunkSender {
  #port: MessagePort
  #credit = STREAM_WINDOW
  #batch: unknown[] = []
  #scheduled = false
  #callback: ((error?: Error | null) => void) | null = null

  constructor (port: MessagePort) {
    this.#port = port
  }

  send (chunks: unknown[], callback: (error?: Error | null) => void): void {
    for (const chunk of chunks) {
      this.#credit -= chunkSize(chunk)
      this.#batch.push(chunk)
    }

    // What is written before the next tick is sent as one message, and the
    // write completes after that. Neither waits for a turn of the event loop:
    // a thread that has more requests to handle may not get there for a long
    // time, and the data, and the end of the stream after it, would be held
    // back until then. A producer that never waits still yields to the event
    // loop, as a socket would make it: it runs out of credit, and more of it
    // only comes with a message.
    this.#callback = callback

    if (!this.#scheduled) {
      this.#scheduled = true
      process.nextTick(this.#flush)
    }
  }

  grant (more: boolean | number): void {
    this.#credit = typeof more === 'number' ? this.#credit + more : STREAM_WINDOW

    if (this.#credit > 0 && !this.#scheduled) {
      this.#resume()
    }
  }

  // Sends what was already accepted, before the stream is torn down.
  end (): void {
    this.#callback = null
    this.#post()
  }

  #flush = (): void => {
    this.#scheduled = false
    this.#post()

    if (this.#credit > 0) {
      this.#resume()
    }
  }

  #post (): void {
    if (this.#batch.length > 0) {
      const batch = this.#batch
      this.#batch = []
      postChunks(this.#port, batch)
    }
  }

  #resume (): void {
    const callback = this.#callback
    this.#callback = null
    callback?.()
  }
}

class CreditGranter {
  #port: MessagePort
  #pending = 0

  constructor (port: MessagePort) {
    this.#port = port
  }

  received (chunk: unknown): void {
    this.#pending += chunkSize(chunk)
  }

  // Called when the consumer wants more data. Credit is granted in steps of
  // half a window at least, to keep the number of messages low.
  wanted (): void {
    if (this.#pending >= STREAM_WINDOW / 2) {
      this.#port.postMessage({ more: this.#pending })
      this.#pending = 0
    }
  }
}

export class MessagePortWritable extends Writable {
  messagePort: MessagePort
  #sender: ChunkSender
  #otherSideDestroyed: boolean

  constructor ({ port }: { port: MessagePort }) {
    super()
    this.messagePort = port
    this.#sender = new ChunkSender(port)
    this.#otherSideDestroyed = false

    this.messagePort.on('message', (control: StreamControl) => {
      if (control.more) {
        this.#sender.grant(control.more)
      } else if (control.err) {
        this.#otherSideDestroyed = true
        this.destroy(control.err)
      }
    })

    this.messagePort.on('close', () => {
      if (!this.destroyed && !this.writableFinished) {
        this.destroy(new Error('message port closed'))
      }
    })
  }

  _write (chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.#sender.send([chunk], callback)
  }

  _writev (chunks: Array<{ chunk: unknown }>, callback: (error?: Error | null) => void): void {
    this.#sender.send(chunks.map(({ chunk }) => chunk), callback)
  }

  _destroy (err: Error | null, callback: (error?: Error | null) => void): void {
    this.#sender.end()

    if (!this.#otherSideDestroyed) {
      postControl(this.messagePort, err ? { err } : { fin: true })
    }

    setImmediate(() => {
      this.messagePort.close()
      callback(err)
    })
  }

  static asTransferable (body: NodeJS.ReadableStream): { port: MessagePort; transferList: MessagePort[] } {
    const channel = new MessageChannel()
    const stream = new MessagePortWritable({ port: channel.port1 })

    stream.cork()
    pipeline(body, stream, () => {})
    process.nextTick(() => stream.uncork())

    return { port: channel.port2, transferList: [channel.port2] }
  }
}

export function toBufferChunk (chunk: unknown): Buffer | string {
  if (Buffer.isBuffer(chunk) || typeof chunk === 'string') {
    return chunk
  }

  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  }

  return Buffer.from(chunk as ArrayBuffer)
}

// Prepares a body sent inline in a message, for the same reason as above: a
// single chunk that owns its backing ArrayBuffer is returned as is, to be
// cloned, as its owner may still use it. Anything else is copied into an
// exact-size buffer, which is added to the transfer list.
export function packBody (chunks: Uint8Array[], transferList: (MessagePort | ArrayBuffer)[]): Uint8Array {
  if (chunks.length === 1 && ownsBackingStore(chunks[0])) {
    return chunks[0]
  }

  let total = 0
  for (const chunk of chunks) {
    total += chunk.byteLength
  }

  if (total === 0) {
    return Buffer.alloc(0)
  }

  const packed = Buffer.allocUnsafeSlow(total)
  let offset = 0
  for (const chunk of chunks) {
    packed.set(chunk, offset)
    offset += chunk.byteLength
  }

  transferList.push(packed.buffer as ArrayBuffer)
  return packed
}

// Returns a Buffer that does not keep more memory alive than its own bytes:
// a chunk that owns its backing ArrayBuffer is wrapped without copying, while
// a view over a larger one is copied out of it.
export function toOwnedBuffer (chunk: unknown): Buffer {
  if (chunk instanceof Uint8Array && ownsBackingStore(chunk)) {
    return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, 0, chunk.byteLength)
  }

  return Buffer.from(chunk as Uint8Array)
}

export class MessagePortDuplex extends Duplex {
  messagePort: MessagePort
  #sender: ChunkSender
  #otherSideDestroyed: boolean
  #granter: CreditGranter
  #finReceived: boolean
  #finSent: boolean

  constructor ({ port, allowHalfOpen = false }: { port: MessagePort; allowHalfOpen?: boolean }) {
    // allowHalfOpen defaults to false to mirror net.Socket semantics, which is
    // what ws and undici expect from an upgraded connection.
    super({ allowHalfOpen })
    this.messagePort = port
    this.#sender = new ChunkSender(port)
    this.#otherSideDestroyed = false
    this.#granter = new CreditGranter(port)
    this.#finReceived = false
    this.#finSent = false

    this.messagePort.on('message', (control: StreamControl) => {
      if (Array.isArray(control.chunks)) {
        for (const chunk of control.chunks) {
          this.#granter.received(chunk)
          this.push(toBufferChunk(chunk))
        }
      } else if (control.more) {
        this.#sender.grant(control.more)
      } else if (control.fin) {
        this.#finReceived = true
        this.push(null)
      } else if (control.err) {
        this.#otherSideDestroyed = true
        this.destroy(control.err)
      }
    })

    this.messagePort.on('close', () => {
      if (!this.destroyed && !(this.#finReceived && this.writableFinished)) {
        this.destroy(new Error('message port closed'))
      }
    })
  }

  _read (): void {
    this.#granter.wanted()
  }

  _write (chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.#sender.send([chunk], callback)
  }

  _writev (chunks: Array<{ chunk: unknown }>, callback: (error?: Error | null) => void): void {
    this.#sender.send(chunks.map(({ chunk }) => chunk), callback)
  }

  _final (callback: (error?: Error | null) => void): void {
    this.#finSent = true
    this.messagePort.postMessage({ fin: true })
    callback()
  }

  _destroy (err: Error | null, callback: (error?: Error | null) => void): void {
    this.#sender.end()

    if (!this.#otherSideDestroyed) {
      if (err) {
        postControl(this.messagePort, { err })
      } else if (!this.#finSent) {
        postControl(this.messagePort, { fin: true })
      }
    }

    setImmediate(() => {
      this.messagePort.close()
      callback(err)
    })
  }
}

export class MessagePortReadable extends Readable {
  messagePort: MessagePort
  #otherSideDestroyed: boolean
  #granter: CreditGranter
  #finReceived: boolean

  constructor ({ port }: { port: MessagePort }) {
    super()
    this.messagePort = port
    this.#otherSideDestroyed = false
    this.#granter = new CreditGranter(port)
    this.#finReceived = false

    this.messagePort.on('message', (msg: StreamControl) => {
      if (Array.isArray(msg.chunks)) {
        for (const chunk of msg.chunks) {
          this.#granter.received(chunk)
          this.push(chunk)
        }
      } else if (msg.fin) {
        this.#finReceived = true
        this.push(null)
      } else if (msg.err) {
        this.#otherSideDestroyed = true
        this.destroy(msg.err)
      }
    })

    this.messagePort.on('close', () => {
      if (!this.destroyed && !this.readableEnded && !this.#finReceived) {
        this.destroy(new Error('message port closed'))
      }
    })
  }

  _read (): void {
    this.#granter.wanted()
  }

  _destroy (err: Error | null, callback: (error?: Error | null) => void): void {
    if (err && !this.#otherSideDestroyed) {
      postControl(this.messagePort, { err })
    }

    setImmediate(() => {
      this.messagePort.close()
      callback(err)
    })
  }
}
