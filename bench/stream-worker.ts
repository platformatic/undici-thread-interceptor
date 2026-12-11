import { PerformanceObserver } from 'node:perf_hooks'
import { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { parentPort, workerData } from 'node:worker_threads'
import Fastify from 'fastify'

const gc = { count: 0, ms: 0, majorCount: 0, majorMs: 0 }
new PerformanceObserver(list => {
  for (const entry of list.getEntries()) {
    gc.count++
    gc.ms += entry.duration
    if ((entry as any).detail?.kind !== 1) {
      gc.majorCount++
      gc.majorMs += entry.duration
    }
  }
}).observe({ entryTypes: ['gc'] })

// Optional live heap, to mimic a real application: major GC cost scales with it.
const ballast = Array.from({ length: Number(process.env.BALLAST_MB ?? 0) * 8000 }, (_, i) => ({ i, s: 'ballast-' + i, a: [i] }))

// BENCH_DIAG=1 samples memory usage and sums the increases between samples, to
// estimate how much external and on-heap memory is allocated per request.
const allocated = { external: 0, arrayBuffers: 0, heapUsed: 0 }
if (process.env.BENCH_DIAG) {
  let last = process.memoryUsage()
  setInterval(() => {
    const now = process.memoryUsage()
    for (const key of ['external', 'arrayBuffers', 'heapUsed'] as const) {
      if (now[key] > last[key]) {
        allocated[key] += now[key] - last[key]
      }
    }
    last = now
  }, 5).unref()
}

const app = Fastify()
const filler = 'x'.repeat(1 << 20)

// /stream?size=&chunk=&groups=&delay=&pooled=&length=
// Writes `size` bytes as `groups` bursts of `chunk`-sized buffers, waiting
// `delay` ms between bursts, like a streaming renderer waiting for data.
app.get('/stream', (request, reply) => {
  const q = request.query as Record<string, string>
  const size = Number(q.size ?? 175_000)
  const chunk = Number(q.chunk ?? 2048)
  const groups = Number(q.groups ?? 1)
  const delay = Number(q.delay ?? 0)
  const pooled = q.pooled === '1'
  const perGroup = Math.ceil(size / groups)

  async function * generate (): AsyncGenerator<Buffer> {
    let sent = 0
    for (let g = 0; g < groups; g++) {
      if (g > 0 && delay > 0) {
        await sleep(delay)
      }
      const groupEnd = Math.min(size, sent + perGroup)
      while (sent < groupEnd) {
        const n = Math.min(chunk, groupEnd - sent)
        // Buffer.from(string) uses the shared 8 KiB pool when n < 4 KiB.
        yield pooled ? Buffer.from(filler.slice(0, n)) : Buffer.alloc(n, 120)
        sent += n
      }
    }
  }

  reply.header('content-type', 'text/html')
  if (q.length === '1') {
    reply.header('content-length', size)
  }
  return reply.send(Readable.from(generate(), { objectMode: false }))
})

app.post('/json', request => {
  return { ok: true, received: (request.body as { items: string }).items.length }
})

await app.listen({ port: 0, host: '127.0.0.1' })
const address = app.server.address() as { port: number }

if (workerData.target !== 'tcp') {
  if (workerData.target === 'v1') {
    const { wire } = await import(workerData.v1Path)
    wire({ server: app, port: parentPort, domain: workerData.domain })
  } else {
    const { createServer } = await import(workerData.src)
    const server = createServer({
      meshId: workerData.meshId,
      coordinatorThreadId: workerData.coordinatorThreadId,
      serverId: 'server-1',
      domain: workerData.domain,
      server: app
    })
    await server.ready
  }
}

parentPort?.postMessage({ type: 'ready', port: address.port })

parentPort?.on('message', message => {
  if (message === 'stats') {
    parentPort?.postMessage({
      type: 'stats',
      cpu: process.threadCpuUsage(),
      gc: { ...gc },
      memory: process.memoryUsage(),
      ballast: ballast.length,
      allocated: { ...allocated }
    })
  }
})
