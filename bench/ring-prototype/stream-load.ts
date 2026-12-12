import { Agent, request } from 'undici'

export interface LoadReport {
  completed: number
  /** Milliseconds between the first request and the last response. */
  elapsed: number
  latencyP50: number
  latencyP99: number
}

interface UploadReport {
  received: number
}

// The load generator of bench/ring-prototype/stream.ts. It runs in its own process, so that the CPU and the garbage
// collection of the benchmarked process belong only to the gateway and to its workers.
const [url, concurrencyValue, durationValue, sizeValue, mode] = process.argv.slice(2)
const concurrency = Number(concurrencyValue)
const duration = Number(durationValue)
const size = Number(sizeValue)
// In upload mode the body travels in the request and the response only reports how much of it arrived.
const upload = mode === 'upload'
const payload = upload ? Buffer.alloc(size, 97) : undefined

const dispatcher = new Agent({ connections: concurrency })
const latencies: number[] = []
const start = performance.now()
const deadline = start + duration

/** Closed loop: a connection sends its next request when the previous response ends, until the deadline. */
async function connection (): Promise<void> {
  while (performance.now() < deadline) {
    const requestStart = performance.now()
    const res = await request(url, {
      dispatcher,
      method: upload ? 'POST' : 'GET',
      headers: upload ? { 'content-type': 'application/octet-stream' } : undefined,
      body: payload
    })

    let received = 0
    if (upload) {
      const report = (await res.body.json()) as UploadReport
      received = report.received
    } else {
      for await (const chunk of res.body) {
        received += chunk.length
      }
    }

    if (res.statusCode !== 200 || received !== size) {
      throw new Error(`unexpected response: status ${res.statusCode}, ${received} of ${size} bytes`)
    }
    latencies.push(performance.now() - requestStart)
  }
}

await Promise.all(Array.from({ length: concurrency }, connection))
const elapsed = performance.now() - start
await dispatcher.close()

latencies.sort((a, b) => a - b)
const report: LoadReport = {
  completed: latencies.length,
  elapsed,
  latencyP50: latencies[Math.floor(latencies.length * 0.5)],
  latencyP99: latencies[Math.floor(latencies.length * 0.99)]
}
console.log(JSON.stringify(report))
