import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { MessageChannel, type MessagePort, Worker } from 'node:worker_threads'
import { Agent, request, type Dispatcher } from 'undici'
import type * as legacyModule from 'undici-thread-interceptor-v1'
import { createThreadInterceptor } from 'undici-thread-interceptor-v1'

import type * as currentModule from '../../src/index.ts'
import { createCoordinator, createInterceptor, createServer, type InterceptorFunction } from '../../src/index.ts'
import type { LoadReport } from './stream-load.ts'
import { createRingInterceptor } from './ring-transport.ts'
import { collectThreadStats, createThreadProfiler, type ThreadProfiler, type ThreadStats } from './stream-worker.ts'

interface Scenario {
  name: string
  size: number
  chunk: number
  groups: number
  inline?: boolean
  /** Milliseconds between two groups. */
  delay?: number
  /** Whether chunks are views over the shared Buffer pool. */
  pooled?: boolean
  /** Whether the body travels in the request instead of in the response. */
  upload?: boolean
}

interface Target {
  name: string
  origin: string
  dispatcher: Dispatcher
  /** Control port of the worker that serves the target. */
  control: MessagePort
}

interface Variant {
  name: string
  /** URL of the entry point of another build of the library. */
  module: string
}

type CurrentModule = typeof currentModule
type LegacyModule = typeof legacyModule

interface Result {
  scenario: string
  target: string
  requestsPerSecond: number
  latencyP50: number
  latencyP99: number
  /** CPU of the whole process, which also counts the V8 and libuv helper threads. */
  processCpuPerRequest: number
  gatewayCpuPerRequest: number
  workerCpuPerRequest: number
  /** CPU spent outside the JavaScript threads: concurrent garbage collection, compilation and libuv work. */
  helpersCpuPerRequest: number
  gatewayMessagesPerRequest: number
  workerMessagesPerRequest: number
  gatewayGcPerRequest: number
  workerGcPerRequest: number
  gatewayScavengesPerRequest: number
  workerScavengesPerRequest: number
  gatewayMajorGcsPerRequest: number
  workerMajorGcsPerRequest: number
  gatewayArrayBuffersPeak: number
  workerArrayBuffersPeak: number
  rssPeak: number
}

interface WorkerReady {
  type: 'ready'
  origin: string
}

interface WorkerStats {
  type: 'stats'
  stats: ThreadStats
}

interface ProfileCommand {
  type: 'profile-start' | 'profile-stop'
  path?: string
}

type Metric = Exclude<keyof Result, 'scenario' | 'target'>

const kilobyte = 1024
const megabyte = 1024 * 1024
const rssSamplingInterval = 50
const execFileAsync = promisify(execFile)

const duration = Number(process.env.DURATION ?? 5000)
const warmup = Number(process.env.WARMUP ?? 1000)
const concurrency = Number(process.env.CONCURRENCY ?? 16)
const rounds = Number(process.env.ROUNDS ?? 3)
const selected = process.env.SCENARIOS?.split(',')
const selectedTargets = process.env.TARGETS?.split(',')
// A directory that receives one CPU profile per thread for every measured window. Profiling inflates the timings.
const profiles = process.env.PROFILE
const loadCpus = process.env.LOAD_CPUS
const output = process.env.OUTPUT
// Other builds of the library to measure next to this one, as "name=path of the entry point" separated by
// commas. A name that starts with "v1" is driven through the v1 API, any other one through the v2 API.
const variants: Variant[] = (process.env.VARIANTS ?? '')
  .split(',')
  .filter(Boolean)
  .map(entry => {
    const [name, path] = entry.split('=')
    return { name, module: pathToFileURL(resolve(path)).href }
  })

// The sizes are the page sizes of the workload this benchmark reproduces. A group is one flush of the renderer.
// The paced scenarios wait between groups as a renderer waits for its upstream calls, so that many responses
// are in flight at once and the threads go idle between flushes.
const scenarios: Scenario[] = [
  { name: 'inline', size: 16 * kilobyte, chunk: 2 * kilobyte, groups: 1, inline: true },
  { name: 'small', size: 47 * kilobyte, chunk: 2 * kilobyte, groups: 8 },
  { name: 'small-paced', size: 47 * kilobyte, chunk: 2 * kilobyte, groups: 2, delay: 30 },
  { name: 'medium', size: 118 * kilobyte, chunk: 2 * kilobyte, groups: 16 },
  { name: 'large', size: 175 * kilobyte, chunk: 2 * kilobyte, groups: 32 },
  { name: 'large-burst', size: 175 * kilobyte, chunk: 2 * kilobyte, groups: 1 },
  { name: 'large-pooled', size: 175 * kilobyte, chunk: 2 * kilobyte, groups: 32, pooled: true },
  { name: 'large-paced', size: 175 * kilobyte, chunk: 2 * kilobyte, groups: 8, delay: 40 },
  // Many small flushes close together, as a renderer that emits a component at a time.
  { name: 'large-dense', size: 175 * kilobyte, chunk: 2 * kilobyte, groups: 40, delay: 3 },
  { name: 'upload', size: 175 * kilobyte, chunk: 2 * kilobyte, groups: 1, upload: true }
].filter(scenario => !selected || selected.includes(scenario.name))

// The main thread plays the gateway: an HTTP server that forwards each request through one of the targets.
const gateway = collectThreadStats()
let gatewayProfiler: ThreadProfiler | undefined
const targets: Target[] = []
const workers: Worker[] = []
const controls: MessagePort[] = []
const cleanups: Array<() => void> = []

const threadMeshId = `bench-stream-thread-${process.pid}`
const threadCoordinator = createCoordinator({ meshId: threadMeshId })
const tcpMeshId = `bench-stream-tcp-${process.pid}`
const tcpCoordinator = createCoordinator({ meshId: tcpMeshId })

// The same worker serves every v2 and TCP target, so that only the transport changes between them.
const threadControl = new MessageChannel()
const ringChannel = new MessageChannel()
const worker = new Worker(new URL('./stream-worker.ts', import.meta.url), {
  workerData: {
    meshId: threadMeshId,
    coordinatorThreadId: 0,
    serverId: 'thread-server-1',
    domain: 'thread.local',
    control: threadControl.port2,
    ring: ringChannel.port2
  },
  transferList: [threadControl.port2, ringChannel.port2]
})

// The v1 line is what the workload this benchmark reproduces runs in production.
const legacyControl = new MessageChannel()
const legacyWorker = new Worker(new URL('./stream-worker.ts', import.meta.url), {
  workerData: { version: 1, control: legacyControl.port2 },
  transferList: [legacyControl.port2]
})
workers.push(worker, legacyWorker)
controls.push(threadControl.port1, legacyControl.port1)

const gatewayServer = createHttpServer((req, res) => {
  forward(req, res).catch(error => {
    res.destroy(error)
  })
})

try {
  const [ready] = (await once(threadControl.port1, 'message')) as [WorkerReady]
  await once(legacyControl.port1, 'message')

  const threadInterceptor = createInterceptor({ meshId: threadMeshId, domain: '.local' })
  await threadInterceptor.ready
  await waitForOrigin(threadInterceptor, 'http:thread.local')

  const tcpServer = createServer({
    meshId: tcpMeshId,
    serverId: 'tcp-server-1',
    domain: 'tcp.local',
    server: ready.origin
  })
  await tcpServer.ready
  const tcpInterceptor = createInterceptor({ meshId: tcpMeshId, domain: '.local' })
  await tcpInterceptor.ready
  await waitForOrigin(tcpInterceptor, 'http:tcp.local')

  const legacyInterceptor = createThreadInterceptor({ domain: '.local' })
  await legacyInterceptor.route('legacy', legacyWorker)

  targets.push(
    { name: 'tcp', origin: ready.origin, dispatcher: new Agent(), control: threadControl.port1 },
    {
      name: 'v2 tcp target',
      origin: 'http://tcp.local',
      dispatcher: new Agent().compose(tcpInterceptor),
      control: threadControl.port1
    },
    {
      name: 'v2 thread target',
      origin: 'http://thread.local',
      dispatcher: new Agent().compose(threadInterceptor),
      control: threadControl.port1
    },
    {
      name: 'v1 thread target',
      origin: 'http://legacy.local',
      dispatcher: new Agent().compose(legacyInterceptor),
      control: legacyControl.port1
    },
    {
      name: 'ring thread target',
      origin: 'http://ring.local',
      dispatcher: new Agent().compose(createRingInterceptor(ringChannel.port1)),
      control: threadControl.port1
    }
  )

  for (const [index, variant] of variants.entries()) {
    targets.push(await createVariant(variant, index))
  }

  gatewayServer.listen(0, '127.0.0.1')
  await once(gatewayServer, 'listening')
  const { port } = gatewayServer.address() as AddressInfo

  // The process id lets an external profiler attach to this process and leave the load generator out.
  console.error(`Process ${process.pid}`)
  if (profiles) {
    await mkdir(profiles, { recursive: true })
    gatewayProfiler = createThreadProfiler()
  }

  // Rounds are interleaved, so that a drift of the host affects every target alike.
  const samples: Result[] = []
  for (let round = 1; round <= rounds; round++) {
    for (const scenario of scenarios) {
      for (let index = 0; index < targets.length; index++) {
        if (selectedTargets && !selectedTargets.includes(targets[index].name)) {
          continue
        }

        console.error(`Round ${round}: ${scenario.name} on ${targets[index].name} ...`)
        samples.push(await run(scenario, index, port, round))
      }
    }
  }

  const results = summarize(samples)
  console.table(results.map(format))
  if (output) {
    const report = { duration, concurrency, rounds, node: process.version, results, samples }
    await writeFile(output, JSON.stringify(report, null, 2))
  }

  threadInterceptor.close()
  tcpInterceptor.close()
  await tcpServer.close()
} finally {
  gatewayServer.close()
  gatewayServer.closeAllConnections()
  ringChannel.port1.close()
  for (const cleanup of cleanups) {
    cleanup()
  }
  for (const thread of workers) {
    await thread.terminate()
  }
  threadCoordinator.destroy()
  tcpCoordinator.destroy()
}

/** Forwards "/<target index>/<path>" to that target and streams the response back, as a gateway does. */
async function forward (req: IncomingMessage, res: ServerResponse): Promise<void> {
  const [, index, path] = /^\/(\d+)(\/.*)$/.exec(req.url ?? '') ?? []
  const target = targets[Number(index)]
  if (!target) {
    res.writeHead(404).end()
    return
  }

  // A request with a body is forwarded as a stream, as a gateway that does not buffer does.
  const upload = req.method === 'POST'
  const upstream = await request(new URL(path, target.origin), {
    dispatcher: target.dispatcher,
    method: upload ? 'POST' : 'GET',
    headers: upload ? { 'content-type': 'application/octet-stream' } : undefined,
    body: upload ? req : undefined
  })
  res.writeHead(upstream.statusCode, { 'content-type': String(upstream.headers['content-type'] ?? 'text/plain') })
  await pipeline(upstream.body, res)
}

async function run (scenario: Scenario, index: number, port: number, round: number): Promise<Result> {
  const url = new URL(`/${index}/${scenario.upload ? 'upload' : 'stream'}`, `http://127.0.0.1:${port}`)
  url.searchParams.set('size', String(scenario.size))
  url.searchParams.set('chunk', String(scenario.chunk))
  url.searchParams.set('groups', String(scenario.groups))
  url.searchParams.set('delay', String(scenario.delay ?? 0))
  if (scenario.pooled) {
    url.searchParams.set('pooled', '1')
  }
  if (scenario.inline) {
    url.searchParams.set('length', '1')
  }

  const serverControl = targets[index].control
  const profile = `${profiles}/${scenario.name}-${targets[index].name.replaceAll(' ', '-')}-c${concurrency}-${round}`

  // The warmup is discarded by opening a new measurement window on every thread.
  await load(url, scenario, warmup)
  if (profiles) {
    await gatewayProfiler!.start()
    await profileCommand(serverControl, { type: 'profile-start' })
  }
  gateway.collect()
  for (const control of controls) {
    await workerStats(control)
  }
  const processCpu = process.cpuUsage()

  let rssPeak = 0
  const sampler = setInterval(() => {
    rssPeak = Math.max(rssPeak, process.memoryUsage.rss())
  }, rssSamplingInterval)

  const { completed, elapsed, latencyP50, latencyP99 } = await load(url, scenario, duration)

  clearInterval(sampler)
  const processElapsed = process.cpuUsage(processCpu)
  const gatewayStats = gateway.collect()
  const stats: ThreadStats[] = []
  for (const control of controls) {
    stats.push(await workerStats(control))
  }
  if (profiles) {
    await gatewayProfiler!.stop(`${profile}-gateway.cpuprofile`)
    await profileCommand(serverControl, { type: 'profile-stop', path: `${profile}-worker.cpuprofile` })
  }

  // Only one of the workers serves the target; the other ones are idle and add next to nothing.
  const serverStats = stats[controls.indexOf(serverControl)]
  const processTotal = (processElapsed.user + processElapsed.system) / 1000
  const threadsTotal = stats.reduce((total, thread) => total + thread.cpu, gatewayStats.cpu)

  return {
    scenario: scenario.name,
    target: targets[index].name,
    requestsPerSecond: completed / (elapsed / 1000),
    latencyP50,
    latencyP99,
    processCpuPerRequest: processTotal / completed,
    gatewayCpuPerRequest: gatewayStats.cpu / completed,
    workerCpuPerRequest: serverStats.cpu / completed,
    helpersCpuPerRequest: (processTotal - threadsTotal) / completed,
    gatewayMessagesPerRequest: gatewayStats.messages / completed,
    workerMessagesPerRequest: serverStats.messages / completed,
    gatewayGcPerRequest: gatewayStats.gc / completed,
    workerGcPerRequest: serverStats.gc / completed,
    gatewayScavengesPerRequest: gatewayStats.scavenges / completed,
    workerScavengesPerRequest: serverStats.scavenges / completed,
    gatewayMajorGcsPerRequest: gatewayStats.majorGcs / completed,
    workerMajorGcsPerRequest: serverStats.majorGcs / completed,
    gatewayArrayBuffersPeak: gatewayStats.arrayBuffers,
    workerArrayBuffersPeak: serverStats.arrayBuffers,
    rssPeak
  }
}

/** Runs the load generator in its own process, optionally pinned to the CPUs listed in LOAD_CPUS. */
async function load (url: URL, scenario: Scenario, milliseconds: number): Promise<LoadReport> {
  const script = fileURLToPath(new URL('./stream-load.ts', import.meta.url))
  const mode = scenario.upload ? 'upload' : 'download'
  const command = [process.execPath, script, url.href, String(concurrency), String(milliseconds), String(scenario.size), mode]
  if (loadCpus) {
    command.unshift('taskset', '-c', loadCpus)
  }

  const { stdout } = await execFileAsync(command[0], command.slice(1))

  return JSON.parse(stdout)
}

async function workerStats (control: MessagePort): Promise<ThreadStats> {
  control.postMessage('stats')
  const [message] = (await once(control, 'message')) as [WorkerStats]

  return message.stats
}

/** Starts a worker on another build of the library and returns the target that reaches it. */
async function createVariant (variant: Variant, index: number): Promise<Target> {
  const channel = new MessageChannel()
  const legacy = variant.name.startsWith('v1')
  const domain = `variant${index}.local`
  const meshId = `bench-stream-variant${index}-${process.pid}`
  let dispatcher: Dispatcher

  if (legacy) {
    const { createThreadInterceptor: create }: LegacyModule = await import(variant.module)
    const thread = new Worker(new URL('./stream-worker.ts', import.meta.url), {
      workerData: { version: 1, module: variant.module, control: channel.port2 },
      transferList: [channel.port2]
    })
    workers.push(thread)
    await once(channel.port1, 'message')

    const interceptor = create({ domain: '.local' })
    await interceptor.route(`variant${index}`, thread)
    dispatcher = new Agent().compose(interceptor)
  } else {
    // The coordinator comes from the same build as the server and the interceptor, on a mesh of its own.
    const current: CurrentModule = await import(variant.module)
    const coordinator = current.createCoordinator({ meshId })
    const thread = new Worker(new URL('./stream-worker.ts', import.meta.url), {
      workerData: {
        meshId,
        coordinatorThreadId: 0,
        serverId: `variant${index}-server-1`,
        domain,
        module: variant.module,
        control: channel.port2
      },
      transferList: [channel.port2]
    })
    workers.push(thread)
    await once(channel.port1, 'message')

    const interceptor = current.createInterceptor({ meshId, domain: '.local' })
    await interceptor.ready
    await waitForOrigin(interceptor, `http:${domain}`)
    dispatcher = new Agent().compose(interceptor)
    cleanups.push(() => {
      interceptor.close()
      coordinator.destroy()
    })
  }

  controls.push(channel.port1)
  return { name: variant.name, origin: `http://${domain}`, dispatcher, control: channel.port1 }
}

async function profileCommand (control: MessagePort, command: ProfileCommand): Promise<void> {
  control.postMessage(command)
  await once(control, 'message')
}

/** Reduces the rounds of each scenario and target to the median of every metric. */
function summarize (samples: Result[]): Result[] {
  const results: Result[] = []

  for (const sample of samples) {
    if (results.some(result => result.scenario === sample.scenario && result.target === sample.target)) {
      continue
    }

    const group = samples.filter(other => other.scenario === sample.scenario && other.target === sample.target)
    const result: Result = { ...sample }
    for (const metric of Object.keys(sample).filter(key => key !== 'scenario' && key !== 'target') as Metric[]) {
      const values = group.map(other => other[metric]).sort((a, b) => a - b)
      const middle = Math.floor(values.length / 2)
      result[metric] = values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2
    }
    results.push(result)
  }

  return results
}

function format (result: Result): Record<string, string | number> {
  return {
    scenario: result.scenario,
    target: result.target,
    'req/s': Math.round(result.requestsPerSecond),
    'p50 ms': Number(result.latencyP50.toFixed(2)),
    'p99 ms': Number(result.latencyP99.toFixed(2)),
    'cpu ms/req': Number(result.processCpuPerRequest.toFixed(3)),
    'gw cpu': Number(result.gatewayCpuPerRequest.toFixed(3)),
    'wk cpu': Number(result.workerCpuPerRequest.toFixed(3)),
    'helpers cpu': Number(result.helpersCpuPerRequest.toFixed(3)),
    'gw msg/req': Number(result.gatewayMessagesPerRequest.toFixed(1)),
    'wk msg/req': Number(result.workerMessagesPerRequest.toFixed(1)),
    'gw gc': Number(result.gatewayGcPerRequest.toFixed(3)),
    'wk gc': Number(result.workerGcPerRequest.toFixed(3)),
    'gw scav/req': Number(result.gatewayScavengesPerRequest.toFixed(3)),
    'wk scav/req': Number(result.workerScavengesPerRequest.toFixed(3)),
    'gw major/kreq': Number((result.gatewayMajorGcsPerRequest * 1000).toFixed(2)),
    'wk major/kreq': Number((result.workerMajorGcsPerRequest * 1000).toFixed(2)),
    'gw buffers MB': Number((result.gatewayArrayBuffersPeak / megabyte).toFixed(1)),
    'wk buffers MB': Number((result.workerArrayBuffersPeak / megabyte).toFixed(1)),
    'rss MB': Math.round(result.rssPeak / megabyte)
  }
}

async function waitForOrigin (interceptor: InterceptorFunction, origin: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (interceptor.getMesh()?.origins[origin]) {
      return
    }
    await sleep(20)
  }

  throw new Error(`mesh did not contain ${origin}`)
}
