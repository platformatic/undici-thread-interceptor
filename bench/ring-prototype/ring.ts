import { Readable, Writable } from 'node:stream'

// Prototype of a body transport that moves bytes through a circular buffer on a SharedArrayBuffer instead of
// cloning them with postMessage. One ring carries one body in one direction, between exactly one writer thread
// and one reader thread. Messages are needed only when a side goes to sleep: the reader on an empty ring, the
// writer on a full one.

export type RingSignal = 'wake' | 'resume'

export interface RingStreamOptions {
  ring: SharedRing
  /** Sends a signal to the stream on the other thread: "wake" to a sleeping reader, "resume" to a sleeping writer. */
  notify: (signal: RingSignal) => void
  /** Called when the stream is destroyed before the body is complete. */
  abort?: (error: Error | null) => void
}

interface PendingWrite {
  chunk: Buffer
  offset: number
  callback: (error?: Error | null) => void
}

type AnnounceRing = (index: number, buffer: SharedArrayBuffer) => void

// Header slots. The reader is the only one that stores HEAD and the writer the only one that stores TAIL.
// Both are free-running counters, so that TAIL - HEAD is the number of unread bytes even after they wrap.
const HEAD = 0
const TAIL = 1
const READER_WAITING = 2
const WRITER_WAITING = 3
const STATE = 4
const headerBytes = 8 * Int32Array.BYTES_PER_ELEMENT

const OPEN = 0
// The writer is done: what is left in the ring is the end of the body.
const FINISHED = 1
// The reader is done too: nobody touches the ring anymore and it can carry another body.
const RELEASED = 2

/** Bytes of data in a new ring. It must be a power of two. RING_CAPACITY overrides it, to compare sizes. */
export const ringCapacity = Number(process.env.RING_CAPACITY ?? 64 * 1024)

/**
 * Turns of the event loop a reader keeps looking at an empty ring before it goes to sleep. A reader that
 * sleeps at once is woken with a message for every flush of a writer it keeps up with. Counting turns rather
 * than time adapts to the load: an idle loop spends them in microseconds, a busy one spreads them over the
 * work it already has. RING_POLL_TURNS overrides it; zero sleeps at once.
 */
export const ringPollTurns = Number(process.env.RING_POLL_TURNS ?? 4)

/**
 * How a sleeping side is woken. "message" posts a signal on the port between the two threads. "atomics" makes
 * the sleeping side wait on its flag with Atomics.waitAsync and the other one call Atomics.notify, which
 * needs no message and no port. "lazy" posts a signal like "message", but wakes the reader only when the ring
 * is full or the body is complete rather than at every write: it gives up streaming, and exists to measure
 * what the wake-ups of a reader that sleeps between writes cost. RING_WAKE selects it.
 */
export const ringWake = ['atomics', 'lazy'].find(mode => mode === process.env.RING_WAKE) ?? 'message'

/**
 * The least time, in milliseconds, between two wake-ups of a sleeping reader by the writes of one body. Writes
 * that come sooner leave their bytes in the ring and the reader is woken once the interval has elapsed, so
 * that a body written in many small flushes costs fewer turns of the reader. A full ring and the end of the
 * body always wake at once. Zero wakes at every write. RING_WAKE_INTERVAL sets it.
 */
export const ringWakeInterval = Number(process.env.RING_WAKE_INTERVAL ?? 0)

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
    this.buffer = buffer ?? new SharedArrayBuffer(headerBytes + ringCapacity)
    this.capacity = this.buffer.byteLength - headerBytes
    this.#header = new Int32Array(this.buffer, 0, headerBytes / Int32Array.BYTES_PER_ELEMENT)
    this.#data = new Uint8Array(this.buffer, headerBytes, this.capacity)
    this.#mask = this.capacity - 1
  }

  /** Makes a released ring ready for a new body. Only the owner of the pool calls it. */
  reset (): void {
    for (const slot of [HEAD, TAIL, READER_WAITING, WRITER_WAITING, STATE]) {
      Atomics.store(this.#header, slot, OPEN)
    }
  }

  get used (): number {
    return (Atomics.load(this.#header, TAIL) - Atomics.load(this.#header, HEAD)) | 0
  }

  get free (): number {
    return this.capacity - this.used
  }

  get finished (): boolean {
    return Atomics.load(this.#header, STATE) !== OPEN
  }

  get released (): boolean {
    return Atomics.load(this.#header, STATE) === RELEASED
  }

  finish (): void {
    Atomics.store(this.#header, STATE, FINISHED)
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

  /** Calls back once the flag the side raised at the slot is taken down by the other side. */
  #whenTaken (slot: number, callback: () => void): void {
    const wait = Atomics.waitAsync(this.#header, slot, 1)

    // The other side may have taken the flag already, before the wait was set up.
    if (wait.async) {
      wait.value.then(callback)
    } else {
      process.nextTick(callback)
    }
  }

  whenReaderWoken (callback: () => void): void {
    this.#whenTaken(READER_WAITING, callback)
  }

  whenWriterWoken (callback: () => void): void {
    this.#whenTaken(WRITER_WAITING, callback)
  }

  /** Wakes the side that waits on the flag, after the flag was taken down. */
  wakeReader (): void {
    Atomics.notify(this.#header, READER_WAITING, 1)
  }

  wakeWriter (): void {
    Atomics.notify(this.#header, WRITER_WAITING, 1)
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
  #ring: SharedRing
  #notify: (signal: RingSignal) => void
  #abort: ((error: Error | null) => void) | undefined
  #pending: PendingWrite | null
  /** When the reader was last woken by a write, to space the wake-ups. */
  #woken: number
  #timer: NodeJS.Timeout | undefined
  #onInterval: () => void

  constructor ({ ring, notify, abort }: RingStreamOptions) {
    super()
    this.#ring = ring
    this.#notify = notify
    this.#abort = abort
    this.#pending = null
    this.#woken = -Infinity
    this.#timer = undefined

    this.#onInterval = () => {
      this.#timer = undefined

      // The reader may have taken everything by itself in the meantime: waking it for nothing costs a turn.
      if (this.#ring.used > 0) {
        this.#wakeSleepingReader()
      }
    }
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
    clearTimeout(this.#timer)
    this.#wakeSleepingReader()
    callback()
  }

  _destroy (error: Error | null, callback: (error?: Error | null) => void): void {
    this.#pending = null
    clearTimeout(this.#timer)
    if (!this.writableFinished) {
      this.#abort?.(error)
    }
    callback(error)
  }

  #wake (): void {
    if (ringWake === 'atomics') {
      this.#ring.wakeReader()
    } else {
      this.#notify('wake')
    }
  }

  #wakeSleepingReader (): void {
    if (this.#ring.takeSleepingReader()) {
      this.#woken = performance.now()
      this.#wake()
    }
  }

  /** Wakes a sleeping reader for the bytes just written, now or once the interval since the last wake-up is over. */
  #written (): void {
    if (ringWake === 'lazy' || this.#timer !== undefined) {
      return
    }

    const wait = ringWakeInterval - (performance.now() - this.#woken)
    if (ringWakeInterval === 0 || wait <= 0) {
      this.#wakeSleepingReader()
    } else {
      this.#timer = setTimeout(this.#onInterval, wait)
    }
  }

  #flush (write: PendingWrite): void {
    const ring = this.#ring

    for (;;) {
      write.offset += ring.write(write.chunk, write.offset)
      this.#written()

      if (write.offset === write.chunk.length) {
        write.callback()
        return
      }

      // The ring is full. Not calling back is what stops the producer, through the backpressure of the stream.
      ring.writerSleeps()
      if (ring.free === 0) {
        this.#pending = write
        if (ringWake === 'atomics') {
          ring.whenWriterWoken(() => this.drained())
        } else if (ringWake === 'lazy' || ringWakeInterval > 0) {
          // Nothing more fits, so the reader is needed now whatever the pacing says.
          this.#wakeSleepingReader()
        }
        return
      }

      // The reader made room between the write and the flag, and may not have seen the flag.
      ring.writerAwake()
    }
  }
}

export class RingReadable extends Readable {
  #ring: SharedRing
  #notify: (signal: RingSignal) => void
  #abort: ((error: Error | null) => void) | undefined
  #sleeping: boolean
  #polling: boolean
  #turns: number
  #complete: boolean

  constructor ({ ring, notify, abort }: RingStreamOptions) {
    super()
    this.#ring = ring
    this.#notify = notify
    this.#abort = abort
    this.#sleeping = false
    this.#polling = false
    this.#turns = ringPollTurns
    this.#complete = false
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
    polling.delete(this)
    if (!this.#complete) {
      this.#abort?.(error)
    }
    callback(error)
  }

  #drain (): void {
    const ring = this.#ring

    for (;;) {
      const chunk = ring.read()
      if (chunk) {
        if (ring.takeSleepingWriter()) {
          if (ringWake === 'atomics') {
            ring.wakeWriter()
          } else {
            this.#notify('resume')
          }
        }
        this.#turns = ringPollTurns
        this.push(chunk)
        return
      }

      if (ring.finished) {
        // The writer stores its last bytes before the end mark, so they may have arrived after the read above.
        if (ring.used > 0) {
          continue
        }

        this.#complete = true
        ring.release()
        this.push(null)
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
      if (ring.used === 0 && !ring.finished) {
        this.#sleeping = true
        if (ringWake === 'atomics') {
          ring.whenReaderWoken(() => this.wake())
        }
        return
      }

      // The writer added data between the read and the flag, and may not have seen the flag.
      ring.readerAwake()
    }
  }
}

/** Rings owned by one thread and shared with one other thread, reused across bodies. */
export class RingPool {
  #rings: SharedRing[]
  #free: number[]
  #leased: Set<number>
  #announce: AnnounceRing

  /** A new ring is announced to the other thread once, so that later messages only carry its index. */
  constructor (announce: AnnounceRing) {
    this.#rings = []
    this.#free = []
    this.#leased = new Set()
    this.#announce = announce
  }

  get size (): number {
    return this.#rings.length
  }

  ring (index: number): SharedRing {
    return this.#rings[index]
  }

  acquire (): number {
    // The reader releases a ring by writing to its header, so giving one back costs no message.
    if (this.#free.length === 0) {
      for (const index of this.#leased) {
        if (this.#rings[index].released) {
          this.#leased.delete(index)
          this.#free.push(index)
        }
      }
    }

    let index = this.#free.pop()
    if (index === undefined) {
      index = this.#rings.push(new SharedRing()) - 1
      this.#announce(index, this.#rings[index].buffer)
    }

    this.#rings[index].reset()
    this.#leased.add(index)
    return index
  }

  /** Forgets a ring whose body was aborted: the other thread may still touch it, so it is never reused. */
  discard (index: number): void {
    this.#leased.delete(index)
  }
}
