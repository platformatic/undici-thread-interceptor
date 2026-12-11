'use strict'

const { Writable, Readable, pipeline } = require('node:stream')

// Destroy reasons come from the caller and are not always structured cloneable.
// Forwarding one is best effort: a reason that cannot be cloned must not throw
// out of _destroy, otherwise the port below is never closed and the other side
// keeps the stream and its buffered chunks alive.
function postControl (port, control) {
  try {
    port.postMessage(control)
  } catch {
    // The port is closed right after, and the other side reacts to that instead.
  }
}

// postMessage() clones the whole backing ArrayBuffer of a view, so a small
// Buffer allocated from the Buffer pool costs a full pool slab on the other
// side. Those ArrayBuffers are external memory for V8, and enough of them
// force major GCs. Chunks that are views over a larger ArrayBuffer are
// therefore copied into a single exact-size one, which is then transferred.
// Several chunks in one message are packed in the same way even when each
// owns its memory: one buffer is cheaper to receive than many small ones.
function postChunks (port, chunks) {
  let total = 0
  let pack = chunks.length > 1

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]

    if (!(chunk instanceof Uint8Array)) {
      port.postMessage({ chunks })
      return
    }

    total += chunk.byteLength
    pack ||= chunk.byteOffset !== 0 || chunk.buffer.byteLength !== chunk.byteLength
  }

  if (!pack) {
    // A single chunk whose clone is already exact-size. It is not
    // transferred, as it may still be referenced by whoever wrote it.
    port.postMessage({ chunks })
    return
  }

  const packed = Buffer.allocUnsafeSlow(total)
  let offset = 0
  for (let i = 0; i < chunks.length; i++) {
    packed.set(chunks[i], offset)
    offset += chunks[i].byteLength
  }

  port.postMessage({ chunks: [packed] }, [packed.buffer])
}

// Prepares a body sent inline in a message, for the same reason as above: a
// single chunk that owns its backing ArrayBuffer is returned as is, to be
// cloned, as its owner may still use it. Anything else is copied into an
// exact-size buffer, which is added to the transfer list.
function packBody (chunks, transferList) {
  if (chunks.length === 1) {
    const chunk = chunks[0]
    if (chunk.byteOffset === 0 && chunk.buffer.byteLength === chunk.byteLength) {
      return chunk
    }
  }

  let total = 0
  for (let i = 0; i < chunks.length; i++) {
    total += chunks[i].byteLength
  }

  if (total === 0) {
    return Buffer.alloc(0)
  }

  const packed = Buffer.allocUnsafeSlow(total)
  let offset = 0
  for (let i = 0; i < chunks.length; i++) {
    packed.set(chunks[i], offset)
    offset += chunks[i].byteLength
  }

  transferList.push(packed.buffer)
  return packed
}

module.exports.packBody = packBody

class MessagePortWritable extends Writable {
  #otherSideDestroyed = false

  constructor ({ port }) {
    super({ decodeStrings: false })
    this.messagePort = port
    this._callback = null

    this.messagePort.on('message', control => {
      if (control.more) {
        const callback = this._callback
        this._callback = null
        if (callback) {
          callback()
        }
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

  _write (chunk, encoding, callback) {
    postChunks(this.messagePort, [chunk])
    this._callback = callback
  }

  _writev (chunks, callback) {
    const toWrite = new Array(chunks.length)
    for (let i = 0; i < chunks.length; i++) {
      toWrite[i] = chunks[i].chunk
    }
    postChunks(this.messagePort, toWrite)
    this._callback = callback
  }

  _destroy (err, callback) {
    if (!this.#otherSideDestroyed) {
      if (err) {
        postControl(this.messagePort, { err })
      } else {
        postControl(this.messagePort, { fin: true })
      }
    }
    setImmediate(() => {
      this.messagePort.close()
      callback(err)
    })
  }

  static asTransferable ({ body, worker }) {
    const channel = new MessageChannel()
    const stream = new MessagePortWritable({
      port: channel.port1,
    })

    // We cork the writable side so that we can fill the stream with all data ready to be read
    stream.cork()
    pipeline(body, stream, function () {
      // nothing do do here, we consume the stream and ignore errors
    })
    process.nextTick(function () {
      stream.uncork()
    })

    return { port: channel.port2, transferList: [channel.port2], stream }
  }
}

module.exports.MessagePortWritable = MessagePortWritable

class MessagePortReadable extends Readable {
  #otherSideDestroyed = false

  constructor ({ port }) {
    super({ decodeStrings: false })
    this.messagePort = port
    let finReceived = false
    this.messagePort.on('message', msg => {
      if (Array.isArray(msg.chunks)) {
        for (const c of msg.chunks) {
          this.push(c)
        }
      } else if (msg.fin) {
        finReceived = true
        this.push(null)
      } else if (msg.err) {
        this.#otherSideDestroyed = true
        this.destroy(msg.err)
      }
    })

    this.messagePort.on('close', () => {
      if (!this.destroyed && !this.readableEnded && !finReceived) {
        this.destroy(new Error('message port closed'))
      }
    })
  }

  _read () {
    this.messagePort.postMessage({ more: true })
  }

  _destroy (err, callback) {
    if (err && !this.#otherSideDestroyed) {
      postControl(this.messagePort, { err })
    }
    setImmediate(() => {
      this.messagePort.close()
      callback(err)
    })
  }
}

module.exports.MessagePortReadable = MessagePortReadable
