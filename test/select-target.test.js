'use strict'

const { test } = require('node:test')
const { deepStrictEqual, rejects, strictEqual, throws } = require('node:assert')
const { join } = require('node:path')
const { Worker } = require('node:worker_threads')
const { once } = require('node:events')
const { setTimeout: sleep } = require('node:timers/promises')
const { Agent, request } = require('undici')
const { createThreadInterceptor } = require('../')

function startWorker (t, fixture, workerData) {
  const worker = new Worker(join(__dirname, 'fixtures', fixture), { workerData })
  t.after(() => worker.terminate())
  return worker
}

// Routes myserver.local to a worker serving test/fixtures/network.js, over a MessagePort
// or to its network address, and returns an agent which uses the selectTarget hook
async function routeToNetworkFixture (t, network, selectTarget) {
  const worker = startWorker(t, 'network.js', { network })
  const interceptor = createThreadInterceptor({ domain: '.local', selectTarget })
  const routed = interceptor.route('myserver', worker)

  if (network) {
    // Wait for the worker to advertise its address
    await once(worker, 'message')
  }

  await routed
  return new Agent().compose(interceptor)
}

async function whoami (agent) {
  const { body } = await request('http://myserver.local/whoami', { dispatcher: agent })
  const { threadId } = await body.json()
  return threadId
}

test('selectTarget - chooses among the targets, which come in round-robin order', async t => {
  const worker1 = startWorker(t, 'worker1.js')
  const worker2 = startWorker(t, 'worker1.js')
  const calls = []

  const interceptor = createThreadInterceptor({
    domain: '.local',
    selectTarget (targets, hostname, opts) {
      calls.push({ threadIds: targets.map(target => target.threadId), hostname, path: opts.path })
      return targets.find(target => target.threadId === worker2.threadId)
    }
  })
  await interceptor.route('myserver', [worker1, worker2])

  const agent = new Agent().compose(interceptor)

  deepStrictEqual(
    [await whoami(agent), await whoami(agent), await whoami(agent)],
    [worker2.threadId, worker2.threadId, worker2.threadId]
  )

  deepStrictEqual(calls, [
    { threadIds: [worker1.threadId, worker2.threadId], hostname: 'myserver.local', path: '/whoami' },
    { threadIds: [worker2.threadId, worker1.threadId], hostname: 'myserver.local', path: '/whoami' },
    { threadIds: [worker1.threadId, worker2.threadId], hostname: 'myserver.local', path: '/whoami' }
  ])
})

test('selectTarget - falls back to round-robin when no target is returned', async t => {
  const worker1 = startWorker(t, 'worker1.js')
  const worker2 = startWorker(t, 'worker1.js')
  const returned = [undefined, null, { threadId: worker1.threadId, inflight: 0 }, 'nope']
  let called = 0

  const interceptor = createThreadInterceptor({
    domain: '.local',
    selectTarget () {
      return returned[called++]
    }
  })
  await interceptor.route('myserver', [worker1, worker2])

  const agent = new Agent().compose(interceptor)

  deepStrictEqual(
    [await whoami(agent), await whoami(agent), await whoami(agent), await whoami(agent)],
    [worker1.threadId, worker2.threadId, worker1.threadId, worker2.threadId]
  )
  strictEqual(called, 4)
})

test('selectTarget - can route on the inflight requests of each target', async t => {
  const worker1 = startWorker(t, 'worker1.js')
  const worker2 = startWorker(t, 'worker1.js')
  const calls = []

  const interceptor = createThreadInterceptor({
    domain: '.local',
    selectTarget (targets) {
      calls.push(targets.map(target => [target.threadId, target.inflight]))

      let selected = targets[0]
      for (const target of targets) {
        if (target.inflight < selected.inflight) {
          selected = target
        }
      }

      return selected
    }
  })
  await interceptor.route('myserver', [worker1, worker2])

  const agent = new Agent().compose(interceptor)

  // This keeps the first worker busy for a second
  const long = request('http://myserver.local/long', { dispatcher: agent })

  // Round-robin alone would have sent the second of these to the first worker
  deepStrictEqual([await whoami(agent), await whoami(agent)], [worker2.threadId, worker2.threadId])

  const { body } = await long
  await body.dump()

  strictEqual(await whoami(agent), worker2.threadId)

  deepStrictEqual(calls, [
    [
      [worker1.threadId, 0],
      [worker2.threadId, 0]
    ],
    [
      [worker2.threadId, 0],
      [worker1.threadId, 1]
    ],
    [
      [worker1.threadId, 1],
      [worker2.threadId, 0]
    ],
    [
      [worker2.threadId, 0],
      [worker1.threadId, 0]
    ]
  ])
})

test('selectTarget - only receives the targets which are ready', async t => {
  const worker1 = startWorker(t, 'no-server.js')
  const worker2 = startWorker(t, 'worker1.js')
  const calls = []

  const interceptor = createThreadInterceptor({
    domain: '.local',
    selectTarget (targets) {
      calls.push(targets.map(target => target.threadId))
      return targets[0]
    }
  })
  interceptor.route('myserver', worker1)
  await interceptor.route('myserver', worker2)
  await sleep(1000)

  const agent = new Agent().compose(interceptor)

  deepStrictEqual([await whoami(agent), await whoami(agent)], [worker2.threadId, worker2.threadId])
  deepStrictEqual(calls, [[worker2.threadId], [worker2.threadId]])
})

test('selectTarget - is not called when no target is ready', async t => {
  const worker = startWorker(t, 'no-server.js')
  let called = 0

  const interceptor = createThreadInterceptor({
    domain: '.local',
    selectTarget (targets) {
      called++
      return targets[0]
    }
  })
  interceptor.route('myserver', worker)
  await sleep(1000)

  const agent = new Agent().compose(interceptor)

  await rejects(
    request('http://myserver.local', { dispatcher: agent }),
    new Error('No target found for myserver.local in thread 0.')
  )
  await rejects(
    request('http://unknown.local', { dispatcher: agent }),
    new Error('No target found for unknown.local in thread 0.')
  )
  strictEqual(called, 0)
})

test('selectTarget - counts the inflight requests sent to a network address', async t => {
  const inflight = []
  const agent = await routeToNetworkFixture(t, true, targets => {
    inflight.push(targets[0].inflight)
    return targets[0]
  })

  const responses = await Promise.all([
    request('http://myserver.local', { dispatcher: agent }),
    request('http://myserver.local', { dispatcher: agent })
  ])

  for (const { body } of responses) {
    deepStrictEqual(await body.json(), { via: 'network' })
  }

  const { body } = await request('http://myserver.local', { dispatcher: agent })
  deepStrictEqual(await body.json(), { via: 'network' })

  deepStrictEqual(inflight, [0, 1, 0])
})

test('selectTarget - stops counting a request sent to a network address when it fails', async t => {
  const inflight = []
  const agent = await routeToNetworkFixture(t, true, targets => {
    inflight.push(targets[0].inflight)
    return targets[0]
  })
  const controller = new AbortController()
  const aborted = request('http://myserver.local', { dispatcher: agent, signal: controller.signal })

  controller.abort()
  await rejects(aborted, { name: 'AbortError' })

  const { body } = await request('http://myserver.local', { dispatcher: agent })
  deepStrictEqual(await body.json(), { via: 'network' })

  deepStrictEqual(inflight, [0, 0])
})

for (const network of [false, true]) {
  const via = network ? 'to a network address' : 'over a MessagePort'

  test(`selectTarget - counts a request sent ${via} as inflight until its response ends`, async t => {
    const inflight = []
    const agent = await routeToNetworkFixture(t, network, targets => {
      inflight.push(targets[0].inflight)
      return targets[0]
    })

    const slow = await request('http://myserver.local/slow-end', { dispatcher: agent })

    // The response of the request above has started, but its body has not ended yet
    const { body } = await request('http://myserver.local', { dispatcher: agent })
    deepStrictEqual(await body.json(), { via: network ? 'network' : 'thread' })

    strictEqual(await slow.body.text(), 'hello world')

    const { body: last } = await request('http://myserver.local', { dispatcher: agent })
    await last.dump()

    deepStrictEqual(inflight, [0, 1, 0])
  })

  test(`selectTarget - stops counting a request sent ${via} when its response body is aborted`, async t => {
    const inflight = []
    const agent = await routeToNetworkFixture(t, network, targets => {
      inflight.push(targets[0].inflight)
      return targets[0]
    })

    const controller = new AbortController()
    const slow = await request('http://myserver.local/slow-end', { dispatcher: agent, signal: controller.signal })

    controller.abort()
    await rejects(slow.body.text(), { name: 'AbortError' })

    const { body } = await request('http://myserver.local', { dispatcher: agent })
    await body.dump()

    deepStrictEqual(inflight, [0, 0])
  })
}

test('selectTarget - stops counting a request sent over a MessagePort when it is aborted without a reason', async t => {
  const inflight = []
  const agent = await routeToNetworkFixture(t, false, targets => {
    inflight.push(targets[0].inflight)
    return targets[0]
  })

  // Without a reason the body is destroyed without an error, which never reaches the handler
  await new Promise(resolve => {
    agent.dispatch(
      { origin: 'http://myserver.local', path: '/slow-end', method: 'GET' },
      {
        onRequestStart () {},
        onResponseStart () {},
        onResponseData (controller) {
          controller.abort()
          resolve()
        },
        onResponseEnd () {},
        onResponseError () {}
      }
    )
  })

  const { body } = await request('http://myserver.local', { dispatcher: agent })
  await body.dump()

  deepStrictEqual(inflight, [0, 0])
})

test('selectTarget - must be a synchronous function', () => {
  throws(() => createThreadInterceptor({ domain: '.local', selectTarget: 'nope' }), {
    message: 'Expected a function, got string'
  })

  throws(() => createThreadInterceptor({ domain: '.local', selectTarget: async () => {} }), {
    message: 'Async hooks are not supported'
  })
})
