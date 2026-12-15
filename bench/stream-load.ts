// Closed-loop load generator, run as a separate process so that its CPU does
// not pollute the benchmark process accounting.
import { Agent, request } from 'undici'

const url = process.argv[2]
const concurrency = Number(process.argv[3] ?? 16)
const duration = Number(process.argv[4] ?? 5000)
const agent = new Agent({ connections: concurrency, pipelining: 1 })

let requests = 0
let bytes = 0
let errors = 0
const latencies: number[] = []
const deadline = performance.now() + duration

async function loop (): Promise<void> {
  while (performance.now() < deadline) {
    const start = performance.now()
    try {
      const res = await request(url, { dispatcher: agent, headers: { 'user-agent': 'Mozilla/5.0' } })
      for await (const chunk of res.body) {
        bytes += chunk.length
      }
      requests++
      latencies.push(performance.now() - start)
    } catch {
      errors++
    }
  }
}

await Promise.all(Array.from({ length: concurrency }, loop))
latencies.sort((a, b) => a - b)
console.log(JSON.stringify({
  requests,
  bytes,
  errors,
  p50: latencies[Math.floor(latencies.length * 0.5)],
  p99: latencies[Math.floor(latencies.length * 0.99)]
}))
await agent.close()
