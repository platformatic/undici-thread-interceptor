import { writeFile } from 'node:fs/promises'
import { ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { Session } from 'node:inspector/promises'
import { constants, type PerformanceEntry, PerformanceObserver } from 'node:perf_hooks'
import { Readable, type Writable } from 'node:stream'
import { isMainThread, MessagePort, parentPort, Worker, workerData } from 'node:worker_threads'
import Fastify, { type FastifyInstance } from 'fastify'
import type * as legacyModule from 'undici-thread-interceptor-v1'
import { wire } from 'undici-thread-interceptor-v1'

import type * as currentModule from '../../src/index.ts'
import { createServer } from '../../src/index.ts'
import { serveRing } from './ring-transport.ts'

interface StreamQuery {
  size?: string
  chunk?: string
  groups?: string
  length?: string
  delay?: string
  pooled?: string
}

interface BodyOptions {
  size: number
  chunkSize: number
  groups: number
  /** Milliseconds between two groups, like the upstream latency a renderer waits for. Zero means the next turn. */
  delay: number
  /** Whether chunks are views over the shared Buffer pool, as encoded strings are, rather than own allocations. */
  pooled: boolean
}

type CurrentModule = typeof currentModule
type LegacyModule = typeof legacyModule

interface PostMessageCounter {
  count: number
}

export interface ThreadStats {
  /** Messages posted by the thread. */
  messages: number
  /** CPU time consumed by the thread, in milliseconds. */
  cpu: number
  /** Time spent in garbage collection by the thread, in milliseconds. */
  gc: number
  /** Young generation collections run by the thread. */
  scavenges: number
  /** Full collections run by the thread. */
  majorGcs: number
  /** Highest ArrayBuffer memory sampled in the thread, in bytes. */
  arrayBuffers: number
}

interface GcEntry extends PerformanceEntry {
  detail: GcDetail
}

interface GcDetail {
  kind: number
}

export interface ThreadProfiler {
  start: () => Promise<void>
  /** Stops the profile and writes it to the given file. */
  stop: (path: string) => Promise<void>
}

export interface ThreadStatsCollector {
  /** Returns what the thread consumed since the previous call, then starts a new window. */
  collect: () => ThreadStats
}

const memorySamplingInterval = 50
// Microseconds. A message costs about a tenth of a millisecond, so the default of one millisecond is too coarse.
const profileSamplingInterval = 100

/** Tracks the CPU, GC, messaging and ArrayBuffer usage of the calling thread, without touching the library. */
export function collectThreadStats (): ThreadStatsCollector {
  const counter = countPostMessages()
  let cpu = process.threadCpuUsage()
  let gc = 0
  let scavenges = 0
  let majorGcs = 0
  let arrayBuffers = 0

  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries() as GcEntry[]) {
      const { kind } = entry.detail
      gc += entry.duration

      if (kind === constants.NODE_PERFORMANCE_GC_MINOR) {
        scavenges++
      } else if (kind === constants.NODE_PERFORMANCE_GC_MAJOR) {
        majorGcs++
      }
    }
  })
  observer.observe({ entryTypes: ['gc'] })

  // Body chunks live for a few milliseconds, so only frequent sampling can see their peak.
  const sampler = setInterval(() => {
    arrayBuffers = Math.max(arrayBuffers, process.memoryUsage().arrayBuffers)
  }, memorySamplingInterval)
  sampler.unref()

  return {
    collect () {
      const elapsed = process.threadCpuUsage(cpu)
      const stats: ThreadStats = {
        messages: counter.count,
        cpu: (elapsed.user + elapsed.system) / 1000,
        gc,
        scavenges,
        majorGcs,
        arrayBuffers
      }

      counter.count = 0
      cpu = process.threadCpuUsage()
      gc = 0
      scavenges = 0
      majorGcs = 0
      arrayBuffers = 0

      return stats
    }
  }
}

/** Samples the JavaScript stacks of the calling thread with the inspector, which sees one thread at a time. */
export function createThreadProfiler (): ThreadProfiler {
  const session = new Session()
  session.connect()

  return {
    async start () {
      await session.post('Profiler.enable')
      await session.post('Profiler.setSamplingInterval', { interval: profileSamplingInterval })
      await session.post('Profiler.start')
    },
    async stop (path) {
      const { profile } = await session.post('Profiler.stop')
      await writeFile(path, JSON.stringify(profile))
    }
  }
}

/** Counts every message posted by the calling thread to a port or to a worker, without touching the library. */
export function countPostMessages (): PostMessageCounter {
  const counter: PostMessageCounter = { count: 0 }
  const portPostMessage = MessagePort.prototype.postMessage
  const workerPostMessage = Worker.prototype.postMessage

  MessagePort.prototype.postMessage = function (this: MessagePort, ...args: unknown[]): void {
    counter.count++
    Reflect.apply(portPostMessage, this, args)
  }

  // The v1 line posts requests from the main thread straight to the worker rather than to a port.
  Worker.prototype.postMessage = function (this: Worker, ...args: unknown[]): void {
    counter.count++
    Reflect.apply(workerPostMessage, this, args)
  }

  return counter
}

/**
 * A body written the way a streaming SSR renderer writes it: freshly allocated fixed-size views,
 * in groups that are each produced within one turn of the event loop.
 */
function createBody ({ size, chunkSize, groups, delay, pooled }: BodyOptions): Readable {
  const perGroup = Math.ceil(size / groups)
  let remaining = size
  let started = false

  // A group is pushed synchronously, as a renderer flushing a completed boundary does.
  function pushGroup (body: Readable): void {
    let group = Math.min(perGroup, remaining)
    remaining -= group
    while (group > 0) {
      const length = Math.min(chunkSize, group)
      group -= length
      body.push(pooled ? Buffer.from('a'.repeat(length)) : Buffer.from(new Uint8Array(length).fill(97).buffer))
    }

    if (remaining === 0) {
      body.push(null)
      return
    }

    // The next group belongs to a later turn, like a boundary resolved by I/O. It is pushed whether or not
    // the consumer asked for more: a renderer does not wait, and waiting for a read here can stall the stream.
    if (delay > 0) {
      setTimeout(pushGroup, delay, body)
    } else {
      setImmediate(pushGroup, body)
    }
  }

  return new Readable({
    read () {
      if (!started) {
        started = true
        pushGroup(this)
      }
    }
  })
}

/**
 * light-my-request also writes every response to a fake socket, which completes one write per turn of the
 * event loop. A transport that needs fewer turns than the response has chunks leaves that socket behind, and
 * its backlog grows for as long as the load lasts. This makes the fake socket complete its writes at once.
 */
export function completeFakeSocketWritesAtOnce (): void {
  const assignSocket = ServerResponse.prototype.assignSocket

  ServerResponse.prototype.assignSocket = function (this: ServerResponse, socket: Socket): void {
    if (!(socket instanceof Socket)) {
      const fake = socket as Writable
      fake._write = (_chunk, _encoding, callback) => callback()
      fake._writev = (_chunks, callback) => callback()
    }

    Reflect.apply(assignSocket, this, [socket])
  }
}

export function buildApp (): FastifyInstance {
  const app = Fastify()

  app.get('/stream', (request, reply) => {
    const query = request.query as StreamQuery
    const size = Number(query.size ?? 1024)
    const options: BodyOptions = {
      size,
      chunkSize: Number(query.chunk ?? 2048),
      groups: Number(query.groups ?? 1),
      delay: Number(query.delay ?? 0),
      pooled: query.pooled === '1'
    }

    reply.header('content-type', 'text/html; charset=utf-8')
    if (query.length === '1') {
      // A declared length below MAX_BODY makes the mesh send the body inline, without a body port.
      reply.header('content-length', size)
    }

    return reply.send(createBody(options))
  })

  // The body is handed to the route as a stream, so that it is consumed as it arrives rather than buffered.
  app.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload))
  app.post('/upload', async request => {
    let received = 0
    for await (const chunk of request.body as Readable) {
      received += chunk.length
    }

    return { received }
  })

  return app
}

if (!isMainThread) {
  const collector = collectThreadStats()
  if (process.env.SYNC_FAKE_SOCKET === '1') {
    completeFakeSocketWritesAtOnce()
  }
  const app = buildApp()
  const origin = await app.listen({ port: 0, host: '127.0.0.1' })

  // A variant is another build of the library, loaded from the path the benchmark was given.
  if (workerData.version === 1) {
    const legacy: LegacyModule = workerData.module ? await import(workerData.module) : { wire }
    legacy.wire({ server: app, port: parentPort })
  } else {
    const current: CurrentModule = workerData.module ? await import(workerData.module) : { createServer }
    const server = current.createServer({
      meshId: workerData.meshId,
      coordinatorThreadId: workerData.coordinatorThreadId,
      serverId: workerData.serverId,
      domain: workerData.domain,
      server: app
    })

    await server.ready

    // The ring prototype shares the worker of the v2 target, on a port of its own.
    if (workerData.ring) {
      serveRing(workerData.ring, app)
    }
  }

  // The v1 line owns the messages of the parent port, so the benchmark talks to the worker on its own port.
  const control: MessagePort = workerData.control
  control.postMessage({ type: 'ready', origin })

  let profiler: ThreadProfiler | undefined

  control.on('message', async message => {
    if (message === 'stats') {
      // The reply itself goes through the counted method, so the window is closed before sending it.
      const stats = collector.collect()
      control.postMessage({ type: 'stats', stats })
    } else if (message.type === 'profile-start') {
      profiler ??= createThreadProfiler()
      await profiler.start()
      control.postMessage({ type: 'profile' })
    } else if (message.type === 'profile-stop') {
      await profiler?.stop(message.path)
      control.postMessage({ type: 'profile' })
    }
  })
}
