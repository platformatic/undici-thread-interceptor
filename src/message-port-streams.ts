import { MessageChannel, type MessagePort } from 'node:worker_threads'
import { Duplex, pipeline, Readable, Writable } from 'node:stream'

interface StreamControl {
  chunks?: unknown[]
  more?: boolean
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

export class MessagePortWritable extends Writable {
  messagePort: MessagePort
  #callback: ((error?: Error | null) => void) | null
  #otherSideDestroyed: boolean

  constructor ({ port }: { port: MessagePort }) {
    super()
    this.messagePort = port
    this.#callback = null
    this.#otherSideDestroyed = false

    this.messagePort.on('message', (control: StreamControl) => {
      if (control.more) {
        const callback = this.#callback
        this.#callback = null
        callback?.()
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
    postChunks(this.messagePort, [chunk])
    this.#callback = callback
  }

  _writev (chunks: Array<{ chunk: unknown }>, callback: (error?: Error | null) => void): void {
    postChunks(this.messagePort, chunks.map(({ chunk }) => chunk))
    this.#callback = callback
  }

  _destroy (err: Error | null, callback: (error?: Error | null) => void): void {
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
  #callback: ((error?: Error | null) => void) | null
  #otherSideDestroyed: boolean
  #finReceived: boolean
  #finSent: boolean

  constructor ({ port, allowHalfOpen = false }: { port: MessagePort; allowHalfOpen?: boolean }) {
    // allowHalfOpen defaults to false to mirror net.Socket semantics, which is
    // what ws and undici expect from an upgraded connection.
    super({ allowHalfOpen })
    this.messagePort = port
    this.#callback = null
    this.#otherSideDestroyed = false
    this.#finReceived = false
    this.#finSent = false

    this.messagePort.on('message', (control: StreamControl) => {
      if (Array.isArray(control.chunks)) {
        for (const chunk of control.chunks) {
          this.push(toBufferChunk(chunk))
        }
      } else if (control.more) {
        const callback = this.#callback
        this.#callback = null
        callback?.()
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
    this.messagePort.postMessage({ more: true })
  }

  _write (chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    postChunks(this.messagePort, [chunk])
    this.#callback = callback
  }

  _writev (chunks: Array<{ chunk: unknown }>, callback: (error?: Error | null) => void): void {
    postChunks(this.messagePort, chunks.map(({ chunk }) => chunk))
    this.#callback = callback
  }

  _final (callback: (error?: Error | null) => void): void {
    this.#finSent = true
    this.messagePort.postMessage({ fin: true })
    callback()
  }

  _destroy (err: Error | null, callback: (error?: Error | null) => void): void {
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
  #finReceived: boolean

  constructor ({ port }: { port: MessagePort }) {
    super()
    this.messagePort = port
    this.#otherSideDestroyed = false
    this.#finReceived = false

    this.messagePort.on('message', (msg: StreamControl) => {
      if (Array.isArray(msg.chunks)) {
        for (const chunk of msg.chunks) {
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
    this.messagePort.postMessage({ more: true })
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
