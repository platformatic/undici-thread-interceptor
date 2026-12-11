import { Readable, Writable } from 'node:stream'

// A body crosses threads through a circular buffer on a SharedArrayBuffer rather than being cloned by
// postMessage. One ring carries one body in one direction, between exactly one writer thread and one reader
// thread. A message is needed only when a side goes to sleep: the reader on an empty ring, the writer on a
// full one.

export interface RingWritableOptions {
  ring: SharedRing
  /** Tells the reader on the other thread, which went to sleep on an empty ring, to look at it again. */
  wake: () => void
  /** Called once when the stream is closed, with whether the whole body was written. */
  close: (error: Error | null, complete: boolean) => void
}

export interface RingReadableOptions {
  ring: SharedRing
  /** Tells the writer on the other thread, which went to sleep on a full ring, that there is room again. */
  resume: () => void
  /** Called once when the stream is closed, with whether the whole body was read. */
  close: (error: Error | null, complete: boolean) => void
}

interface PendingWrite {
  chunk: Buffer
  offset: number
  callback: (error?: Error | null) => void
}

type AnnounceRing = (index: number, buffer: SharedArrayBuffer | undefined) => void

// Header slots. The reader is the only one that stores HEAD and the writer the only one that stores TAIL.
// Both are free-running counters, so that TAIL - HEAD is the number of unread bytes even after they wrap.
const HEAD = 0
const TAIL = 1
const READER_WAITING = 2
const WRITER_WAITING = 3
const STATE = 4
const HEADER_BYTES = 8 * Int32Array.BYTES_PER_ELEMENT

const OPEN = 0
// The writer is done: what is left in the ring is the end of the body.
const FINISHED = 1
// The writer failed: the body will never be complete.
const ABORTED = 2
// The reader is done: it does not touch the ring anymore.
const RELEASED = 3

/** Bytes of data in a ring. It must be a power of two. */
export const RING_CAPACITY = 64 * 1024

// Turns of the event loop a reader keeps looking at an empty ring before it goes to sleep. A reader that
// sleeps at once is woken with a message for every flush of a writer it keeps up with. Counting turns rather
// than time adapts to the load: an idle loop spends them in microseconds, a busy one spreads them over the
// work it already has.
const POLL_TURNS = 4

// How often a pool gives back the rings that were never needed in the meantime.
const TRIM_INTERVAL = 10_000

// The readers of a thread that are looking at an empty ring share one check per turn.
const polling = new Set<RingReadable>()
let pollScheduled = false

function pollReaders (): void {
  const readers = [...polling]
  pollScheduled = false
  polling.clear()

  for (const reader of readers) {
    reader.poll()
  }
}

export class SharedRing {
  buffer: SharedArrayBuffer
  capacity: number
  #header: Int32Array
  #data: Uint8Array
  #mask: number

  constructor (buffer?: SharedArrayBuffer) {
    this.buffer = buffer ?? new SharedArrayBuffer(HEADER_BYTES + RING_CAPACITY)
    this.capacity = this.buffer.byteLength - HEADER_BYTES
    this.#header = new Int32Array(this.buffer, 0, HEADER_BYTES / Int32Array.BYTES_PER_ELEMENT)
    this.#data = new Uint8Array(this.buffer, HEADER_BYTES, this.capacity)
    this.#mask = this.capacity - 1
  }

  /** Makes a ring that nobody uses anymore ready for a new body. Only the owner of the pool calls it. */
  reset (): void {
    for (const slot of [HEAD, TAIL, READER_WAITING, WRITER_WAITING, STATE]) {
      Atomics.store(this.#header, slot, 0)
    }
  }

  get used (): number {
    return (Atomics.load(this.#header, TAIL) - Atomics.load(this.#header, HEAD)) | 0
  }

  get free (): number {
    return this.capacity - this.used
  }

  get finished (): boolean {
    return Atomics.load(this.#header, STATE) === FINISHED
  }

  get aborted (): boolean {
    return Atomics.load(this.#header, STATE) === ABORTED
  }

  get released (): boolean {
    return Atomics.load(this.#header, STATE) === RELEASED
  }

  // The writer never overwrites the mark of a reader that already left.

  finish (): void {
    Atomics.compareExchange(this.#header, STATE, OPEN, FINISHED)
  }

  abort (): void {
    Atomics.compareExchange(this.#header, STATE, OPEN, ABORTED)
  }

  release (): void {
    Atomics.store(this.#header, STATE, RELEASED)
  }

  /** Copies as much of the chunk as fits, starting at the offset, and returns how many bytes were copied. */
  write (chunk: Uint8Array, offset: number): number {
    const tail = Atomics.load(this.#header, TAIL)
    const free = this.capacity - ((tail - Atomics.load(this.#header, HEAD)) | 0)
    const length = Math.min(free, chunk.length - offset)
    if (length === 0) {
      return 0
    }

    // The bytes may continue at the start of the buffer.
    const position = tail & this.#mask
    const first = Math.min(length, this.capacity - position)
    this.#data.set(chunk.subarray(offset, offset + first), position)
    if (first < length) {
      this.#data.set(chunk.subarray(offset + first, offset + length), 0)
    }

    // Storing the counter is what publishes the bytes to the reader.
    Atomics.store(this.#header, TAIL, (tail + length) | 0)
    return length
  }

  /** Copies every unread byte out to one buffer that owns its memory, or returns null if there is none. */
  read (): Buffer | null {
    const head = Atomics.load(this.#header, HEAD)
    const length = (Atomics.load(this.#header, TAIL) - head) | 0
    if (length === 0) {
      return null
    }

    // The copy is not pooled, so that a consumer that keeps the chunk does not keep a slab alive.
    const chunk = Buffer.allocUnsafeSlow(length)
    const position = head & this.#mask
    const first = Math.min(length, this.capacity - position)
    chunk.set(this.#data.subarray(position, position + first), 0)
    if (first < length) {
      chunk.set(this.#data.subarray(0, length - first), first)
    }

    // Storing the counter is what gives the space back to the writer.
    Atomics.store(this.#header, HEAD, (head + length) | 0)
    return chunk
  }

  // A side that goes to sleep raises its flag and then looks at the ring once more. The other side moves its
  // counter first and looks at the flag afterwards. Whatever the interleaving, at least one of the two sees
  // the other, so a signal can be sent twice but never be missed.

  readerSleeps (): void {
    Atomics.store(this.#header, READER_WAITING, 1)
  }

  readerAwake (): void {
    Atomics.store(this.#header, READER_WAITING, 0)
  }

  /** Returns whether the reader was sleeping, and clears the flag so that it is woken only once. */
  takeSleepingReader (): boolean {
    return Atomics.compareExchange(this.#header, READER_WAITING, 1, 0) === 1
  }

  writerSleeps (): void {
    Atomics.store(this.#header, WRITER_WAITING, 1)
  }

  writerAwake (): void {
    Atomics.store(this.#header, WRITER_WAITING, 0)
  }

  /**
   * Returns whether the writer was sleeping and there is room worth waking it for, and clears the flag.
   * Waking it for less than half a ring would trade one message for a few bytes.
   */
  takeSleepingWriter (): boolean {
    return this.free >= this.capacity / 2 && Atomics.compareExchange(this.#header, WRITER_WAITING, 1, 0) === 1
  }
}

export class RingWritable extends Writable {
  /** Set when the stream is destroyed because the other thread gave up, which then needs no notice. */
  remoteClosed: boolean
  #ring: SharedRing
  #wake: () => void
  #close: (error: Error | null, complete: boolean) => void
  #pending: PendingWrite | null

  constructor ({ ring, wake, close }: RingWritableOptions) {
    super()
    this.remoteClosed = false
    this.#ring = ring
    this.#wake = wake
    this.#close = close
    this.#pending = null
  }

  /** The reader made room: continues the write that did not fit. */
  drained (): void {
    const pending = this.#pending
    if (pending) {
      this.#pending = null
      this.#flush(pending)
    }
  }

  _write (chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.#flush({ chunk, offset: 0, callback })
  }

  _final (callback: (error?: Error | null) => void): void {
    this.#ring.finish()
    this.#wakeSleepingReader()
    callback()
  }

  _destroy (error: Error | null, callback: (error?: Error | null) => void): void {
    this.#pending = null

    // A reader that finds the mark stops looking at the ring and waits for the notice.
    if (!this.writableFinished) {
      this.#ring.abort()
    }

    this.#close(error, this.writableFinished)
    callback(error)
  }

  #wakeSleepingReader (): void {
    if (this.#ring.takeSleepingReader()) {
      this.#wake()
    }
  }

  #flush (write: PendingWrite): void {
    const ring = this.#ring

    for (;;) {
      write.offset += ring.write(write.chunk, write.offset)
      this.#wakeSleepingReader()

      if (write.offset === write.chunk.length) {
        write.callback()
        return
      }

      // The ring is full. Not calling back is what stops the producer, through the backpressure of the stream.
      ring.writerSleeps()
      if (ring.free === 0) {
        this.#pending = write
        return
      }

      // The reader made room between the write and the flag, and may not have seen the flag.
      ring.writerAwake()
    }
  }
}

export class RingReadable extends Readable {
  /** Set when the stream is destroyed because the other thread gave up, which then needs no notice. */
  remoteClosed: boolean
  #ring: SharedRing
  #resume: () => void
  #close: (error: Error | null, complete: boolean) => void
  #sleeping: boolean
  #polling: boolean
  #turns: number
  #complete: boolean

  constructor ({ ring, resume, close }: RingReadableOptions) {
    super()
    this.remoteClosed = false
    this.#ring = ring
    this.#resume = resume
    this.#close = close
    this.#sleeping = false
    this.#polling = false
    this.#turns = POLL_TURNS
    this.#complete = false
  }

  /** Whether everything the reader still needs is already in the ring, so that it needs no more signals. */
  get settled (): boolean {
    return this.#complete || this.#ring.finished
  }

  /** A turn of the event loop went by while the ring was empty: looks at it again. */
  poll (): void {
    if (this.#polling) {
      this.#polling = false
      this.#drain()
    }
  }

  /** The writer added data or finished: continues the read that found the ring empty. */
  wake (): void {
    if (this.#sleeping) {
      this.#sleeping = false
      this.#drain()
    }
  }

  _read (): void {
    // A consumer that does not ask does not drain the ring, so a slow consumer stops the writer without messages.
    if (!this.#sleeping && !this.#polling) {
      this.#drain()
    }
  }

  _destroy (error: Error | null, callback: (error?: Error | null) => void): void {
    this.#polling = false
    this.#sleeping = false
    polling.delete(this)

    // From here on the reader does not touch the ring, whether it took the whole body or not.
    this.#ring.release()
    this.#close(error, this.#complete)
    callback(error)
  }

  #drain (): void {
    const ring = this.#ring

    for (;;) {
      const chunk = ring.read()
      if (chunk) {
        if (ring.takeSleepingWriter()) {
          this.#resume()
        }

        this.#turns = POLL_TURNS
        this.push(chunk)
        return
      }

      if (ring.finished) {
        // The writer stores its last bytes before the end mark, so they may have arrived after the read above.
        if (ring.used > 0) {
          continue
        }

        this.#complete = true
        this.push(null)
        return
      }

      // The writer failed. Its notice, which carries the reason, is what ends the stream.
      if (ring.aborted) {
        this.#sleeping = true
        return
      }

      // The flag stays down while the reader polls, so the writer sends nothing in the meantime.
      if (this.#turns > 0) {
        this.#turns--
        this.#polling = true
        polling.add(this)
        if (!pollScheduled) {
          pollScheduled = true
          setImmediate(pollReaders)
        }
        return
      }

      ring.readerSleeps()
      if (ring.used === 0 && !ring.finished && !ring.aborted) {
        this.#sleeping = true
        return
      }

      // The writer added data between the read and the flag, and may not have seen the flag.
      ring.readerAwake()
    }
  }
}

/**
 * Rings owned by the thread that writes to them and shared with the one thread that reads them, reused
 * across bodies.
 */
export class RingPool {
  #rings: Array<SharedRing | undefined>
  #free: number[]
  /** Indexes that have no ring anymore. */
  #vacant: number[]
  /** Rings that carry a body, with whether the local writer is done with them. */
  #leased: Map<number, boolean>
  #announce: AnnounceRing
  /** Fewest free rings seen since the last trim: that many were never needed. */
  #spare: number
  #trimmed: number

  /**
   * A new ring is announced to the other thread once, so that later messages only carry its index. A ring
   * the pool gives up is announced without a buffer.
   */
  constructor (announce: AnnounceRing) {
    this.#rings = []
    this.#free = []
    this.#vacant = []
    this.#leased = new Map()
    this.#announce = announce
    this.#spare = 0
    this.#trimmed = performance.now()
  }

  /** How many rings the pool holds, in use or not. */
  get size (): number {
    return this.#rings.length - this.#vacant.length
  }

  ring (index: number): SharedRing {
    return this.#rings[index]!
  }

  acquire (): number {
    this.#reclaim()
    this.#trim()

    let index = this.#free.pop()
    if (index === undefined) {
      const ring = new SharedRing()
      index = this.#vacant.pop() ?? this.#rings.length
      this.#rings[index] = ring
      this.#announce(index, ring.buffer)
    } else {
      this.#rings[index]!.reset()
    }

    this.#spare = Math.min(this.#spare, this.#free.length)
    this.#leased.set(index, false)
    return index
  }

  /** The local writer finished or was destroyed: it does not touch the ring anymore. */
  settle (index: number): void {
    if (this.#leased.has(index)) {
      this.#leased.set(index, true)
    }
  }

  // The reader releases a ring by writing to its header, so giving one back costs no message. A ring is
  // reused only once both sides have left it, which also holds for a body that was aborted.
  #reclaim (): void {
    for (const [index, settled] of this.#leased) {
      if (settled && this.#rings[index]!.released) {
        this.#leased.delete(index)
        this.#free.push(index)
      }
    }
  }

  // A burst of concurrent bodies leaves rings behind that a quieter load never takes again.
  #trim (): void {
    const now = performance.now()
    if (now - this.#trimmed < TRIM_INTERVAL) {
      return
    }

    for (let i = 0; i < this.#spare; i++) {
      const index = this.#free.shift()!
      this.#rings[index] = undefined
      this.#vacant.push(index)
      this.#announce(index, undefined)
    }

    this.#trimmed = now
    this.#spare = this.#free.length
  }
}
