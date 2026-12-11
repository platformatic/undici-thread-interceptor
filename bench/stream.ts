// Streaming benchmark: an HTTP gateway on the main thread forwards to a Fastify
// worker through plain TCP or through the thread transport, and reports CPU per
// request including the CPU spent outside of the JS threads (GC helpers).
//
// TARGETS=tcp,thread SCENARIOS=large,large-paced CONCURRENCY=16 DURATION=5000 node bench/stream.ts
// Each (target, scenario) pair runs in its own child process.
// Targets: tcp, thread, v1 (needs UTI_V1=<path to undici-thread-interceptor@1 index.js>).
// BALLAST_MB adds live heap to both threads, as major GC cost scales with it.
import { execFile, fork } from 'node:child_process'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { PerformanceObserver } from 'node:perf_hooks'
import { pipeline } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'
import { Agent, request, type Dispatcher } from 'undici'

const scenarios: Record<string, string> = {
  inline: 'size=1000&groups=1&length=1',
  // post=<bytes>: the gateway calls the service with a JSON body of that size
  // and gets a small JSON response, like a service-to-service call.
  'post-small': 'post=300',
  'post-medium': 'post=8000',
  small: 'size=47000&groups=2',
  'small-paced': 'size=47000&groups=2&delay=30',
  medium: 'size=100000&groups=8',
  large: 'size=175000&groups=32',
  'large-burst': 'size=175000&groups=1',
  'large-pooled': 'size=175000&groups=32&pooled=1',
  'large-paced': 'size=175000&groups=8&delay=40',
  'large-paced-pooled': 'size=175000&groups=8&delay=40&pooled=1'
}

const concurrency = Number(process.env.CONCURRENCY ?? 16)
const duration = Number(process.env.DURATION ?? 5000)
const warmup = Number(process.env.WARMUP ?? 1500)
const src = process.env.UTI_SRC || new URL('../src/index.ts', import.meta.url).href
const v1Path = process.env.UTI_V1 || 'undici-thread-interceptor-v1'

if (process.env.BENCH_CHILD) {
  await runChild(process.env.BENCH_TARGET!, process.env.BENCH_SCENARIO!)
} else {
  const targets = (process.env.TARGETS ?? 'tcp,thread').split(',')
  const names = (process.env.SCENARIOS ?? 'large,large-paced').split(',')
  const rows = []
  for (const scenario of names) {
    for (const target of targets) {
      const child = fork(new URL(import.meta.url).pathname, {
        env: { ...process.env, BENCH_CHILD: '1', BENCH_TARGET: target, BENCH_SCENARIO: scenario },
        execArgv: process.execArgv
      })
      const [row] = await once(child, 'message')
      await once(child, 'exit')
      rows.push(row)
    }
  }
  console.table(rows)
}

async function runChild (target: string, scenario: string): Promise<void> {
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

  const ballast = Array.from({ length: Number(process.env.BALLAST_MB ?? 0) * 8000 }, (_, i) => ({ i, s: 'ballast-' + i, a: [i] }))
  const meshId = `bench-${process.pid}`
  const domain = 'web.local'
  let dispatcher: Dispatcher = new Agent()
  let upstream: string

  const isV2 = target !== 'tcp' && target !== 'v1'
  const mod = isV2 ? await import(src) : undefined
  if (isV2) {
    mod.createCoordinator({ meshId })
  }

  const worker = new Worker(new URL('./stream-worker.ts', import.meta.url), {
    workerData: { target, meshId, coordinatorThreadId: 0, domain, src, v1Path }
  })
  const [ready] = await once(worker, 'message')

  if (target === 'tcp') {
    upstream = `http://127.0.0.1:${ready.port}`
  } else if (target === 'v1') {
    const { createThreadInterceptor } = await import(v1Path)
    const interceptor = createThreadInterceptor({ domain: '.local' })
    interceptor.route('web', worker)
    dispatcher = new Agent().compose(interceptor)
    upstream = `http://${domain}`
  } else {
    const interceptor = mod.createInterceptor({ meshId, domain: '.local', connectTimeout: 0 })
    await interceptor.ready
    while (!interceptor.getMesh()?.origins[`http:${domain}`]) {
      await sleep(20)
    }
    dispatcher = new Agent().compose(interceptor)
    upstream = `http://${domain}`
  }

  const postFiller = 'x'.repeat(1 << 20)
  const gateway = createHttpServer((req, res) => {
    const post = /[?&]post=(\d+)/.exec(req.url!)
    const options = post
      ? {
          dispatcher,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          // Like most small buffers, this one comes from the Buffer pool.
          body: Buffer.from(JSON.stringify({ items: postFiller.slice(0, Number(post[1])) }))
        }
      : { dispatcher }
    request(upstream + (post ? '/json' : req.url), options).then(upstreamRes => {
      res.writeHead(upstreamRes.statusCode, { 'content-type': 'text/html' })
      pipeline(upstreamRes.body, res, () => {})
    }, error => {
      res.statusCode = 502
      res.end(error.message)
    })
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  const url = `http://127.0.0.1:${(gateway.address() as any).port}/stream?${scenarios[scenario]}`

  const load = async (ms: number): Promise<any> => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      new URL('./stream-load.ts', import.meta.url).pathname, url, String(concurrency), String(ms)
    ])
    return JSON.parse(stdout)
  }
  const workerStats = async (): Promise<any> => {
    worker.postMessage('stats')
    const [stats] = await once(worker, 'message')
    return stats
  }

  await load(warmup)

  const before = { process: process.cpuUsage(), thread: process.threadCpuUsage(), worker: await workerStats(), gc: { ...gc } }
  let peakArrayBuffers = 0
  const sampler = setInterval(() => {
    peakArrayBuffers = Math.max(peakArrayBuffers, process.memoryUsage().arrayBuffers)
  }, 50)
  const result = await load(duration)
  clearInterval(sampler)
  const after = { process: process.cpuUsage(), thread: process.threadCpuUsage(), worker: await workerStats(), gc: { ...gc } }

  const n = result.requests
  const ms = (a: NodeJS.CpuUsage, b: NodeJS.CpuUsage): number => (a.user + a.system - b.user - b.system) / 1000
  const processCpu = ms(after.process, before.process)
  const gatewayCpu = ms(after.thread, before.thread)
  const workerCpu = ms(after.worker.cpu, before.worker.cpu)
  const f = (value: number): number => Number((value / n).toFixed(3))

  process.send!({
    scenario,
    target,
    'req/s': Math.round(n / (duration / 1000)),
    errors: result.errors,
    p50: Math.round(result.p50),
    'cpu/req': f(processCpu),
    gateway: f(gatewayCpu),
    worker: f(workerCpu),
    'outside JS': f(processCpu - gatewayCpu - workerCpu),
    'gw gc ms': f(after.gc.ms - before.gc.ms),
    'gw gc n': f(after.gc.count - before.gc.count),
    'gw major n': f(after.gc.majorCount - before.gc.majorCount),
    'wk gc ms': f(after.worker.gc.ms - before.worker.gc.ms),
    'wk gc n': f(after.worker.gc.count - before.worker.gc.count),
    'wk major n': f(after.worker.gc.majorCount - before.worker.gc.majorCount),
    'peak AB MB': Math.round(peakArrayBuffers / 1e6),
    'rss MB': Math.round(process.memoryUsage().rss / 1e6),
    'heap MB': Math.round(process.memoryUsage().heapUsed / 1e6),
    ballast: ballast.length,
    'wk AB MB': Math.round(after.worker.memory.arrayBuffers / 1e6),
    'wk ext MB': Math.round(after.worker.memory.external / 1e6),
    'wk heap MB': Math.round(after.worker.memory.heapUsed / 1e6),
    'gw ext MB': Math.round(process.memoryUsage().external / 1e6),
    'wk ext KB': Math.round((after.worker.allocated.external - before.worker.allocated.external) / n / 1024),
    'wk AB KB': Math.round((after.worker.allocated.arrayBuffers - before.worker.allocated.arrayBuffers) / n / 1024),
    'wk heap KB': Math.round((after.worker.allocated.heapUsed - before.worker.allocated.heapUsed) / n / 1024)
  })

  process.exit(0)
}
