import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert'
import { once } from 'node:events'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Agent, request, WebSocket, type Dispatcher } from 'undici'
import { WebSocket as WsClient, WebSocketServer } from 'ws'

import {
  ConnectTimeoutError,
  createCoordinator,
  createInterceptor,
  createServer,
  NoAvailableTargetError,
  type InterceptorFunction,
  type InterceptorOptions,
  type SelectableTarget,
  type Server
} from '../src/index.ts'
import { createAgent, createMesh, createWorkerServer, waitForMeshServers } from './helper.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => void
type Mode = 'thread' | 'tcp'

interface SelectionMesh {
  interceptor: InterceptorFunction
  agent: Dispatcher
  servers: Record<string, Server>
  // What each call of the selectTarget hook received, as "serverId:inflight"
  seen: string[][]
}

let selectionMeshes = 0

// A mesh which lives in the test thread, so that the tests decide when each server replies
async function createSelectionMesh (
  t: test.TestContext,
  targets: Array<{ serverId: string; handler: Handler; mode?: Mode; paused?: boolean; websockets?: WebSocketServer }>,
  options: Partial<InterceptorOptions> = {}
): Promise<SelectionMesh> {
  const meshId = `v2-select-target-${selectionMeshes++}`
  const coordinator = createCoordinator({ meshId })
  t.after(() => coordinator.destroy())

  const servers: Record<string, Server> = {}
  for (const { serverId, handler, mode, paused, websockets } of targets) {
    const httpServer = createHttpServer(handler)
    httpServer.on('upgrade', (req, socket, head) => {
      websockets?.handleUpgrade(req, socket, head, () => {})
    })

    let target: unknown = httpServer
    if (mode === 'tcp') {
      httpServer.listen(0, '127.0.0.1')
      await once(httpServer, 'listening')
      t.after(() => {
        httpServer.closeAllConnections()
        httpServer.close()
      })
      target = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`
    }

    servers[serverId] = createServer({ meshId, serverId, domain: 'target.local', server: target, paused })
    t.after(() => servers[serverId].close())
    await servers[serverId].ready
  }

  const seen: string[][] = []
  const { selectTarget, ...others } = options
  const interceptor = createInterceptor({
    meshId,
    domain: '.local',
    ...others,
    selectTarget (req, candidates, ctx) {
      seen.push(candidates.map(candidate => `${candidate.serverId}:${candidate.inflight}`))
      return selectTarget?.(req, candidates, ctx)
    }
  })
  t.after(() => interceptor.close())
  await interceptor.ready
  await waitForMeshServers(interceptor, 'http:target.local', targets.length)

  // The round-robin cursor starts from a random position
  const originalRandom = Math.random
  Math.random = () => 0
  t.after(() => {
    Math.random = originalRandom
  })

  return { interceptor, agent: new Agent().compose(interceptor), servers, seen }
}

// Replies with the id of the server, unless the path asks to keep the request open or to fail it.
// The requests kept open are listed by path, as they may not reach a server in the order they were sent.
function createHandler (serverId: string, held: Map<string, ServerResponse> = new Map()): Handler {
  return (req, res) => {
    if (req.url!.startsWith('/hold')) {
      held.set(req.url!, res)
    } else if (req.url === '/error') {
      res.destroy(new Error('kaboom'))
    } else {
      res.end(serverId)
    }
  }
}

function selectLeastInflight (_req: unknown, targets: SelectableTarget[]): SelectableTarget {
  let selected = targets[0]

  for (const target of targets) {
    if (target.inflight < selected.inflight) {
      selected = target
    }
  }

  return selected
}

async function get (mesh: SelectionMesh, path = '/'): Promise<string> {
  const { body } = await request(`http://target.local${path}`, { dispatcher: mesh.agent })
  return body.text()
}

// Sends a request which is immediately served and returns what the hook received for it, regardless of the order
async function probe (mesh: SelectionMesh): Promise<string[]> {
  await get(mesh)
  return mesh.seen.at(-1)!.toSorted()
}

async function waitFor (condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (condition()) {
      return
    }
    await sleep(10)
  }

  throw new Error('condition not met')
}

test('only selects available servers during load balancing', async t => {
  const { meshId, coordinatorThreadId } = await createMesh(t, 'available-balancing')
  await createWorkerServer(t, {
    meshId,
    coordinatorThreadId,
    serverId: 'server-1',
    domain: 'available.local',
    message: 'paused',
    paused: true
  })
  await createWorkerServer(t, {
    meshId,
    coordinatorThreadId,
    serverId: 'server-2',
    domain: 'available.local',
    message: 'available'
  })
  const { agent, interceptor } = await createAgent(t, meshId, coordinatorThreadId)
  await waitForMeshServers(interceptor, 'http:available.local', 2)

  for (let i = 0; i < 3; i++) {
    const { body } = await request('http://available.local', { dispatcher: agent })
    deepStrictEqual(await body.json(), { hello: 'available' })
  }
})

test('allowTarget can deny a selected server', async t => {
  const { meshId, coordinatorThreadId } = await createMesh(t, 'allow-target-deny')
  await createWorkerServer(t, {
    meshId,
    coordinatorThreadId,
    serverId: 'server-1',
    domain: 'deny.local'
  })
  const interceptor = createInterceptor({
    meshId,
    coordinatorThreadId,
    domain: '.local',
    allowTarget (_req, target) {
      return target.serverId !== 'server-1'
    }
  })
  t.after(() => interceptor.close())
  await interceptor.ready
  await waitForMeshServers(interceptor, 'http:deny.local', 1)

  await rejects(request('http://deny.local', { dispatcher: new Agent().compose(interceptor) }), NoAvailableTargetError)
})

test('allowTarget skips denied servers and selects another available target', async t => {
  const { meshId, coordinatorThreadId } = await createMesh(t, 'allow-target-skip')
  await createWorkerServer(t, {
    meshId,
    coordinatorThreadId,
    serverId: 'server-1',
    domain: 'skip.local',
    message: 'denied'
  })
  await createWorkerServer(t, {
    meshId,
    coordinatorThreadId,
    serverId: 'server-2',
    domain: 'skip.local',
    message: 'allowed'
  })
  const interceptor = createInterceptor({
    meshId,
    coordinatorThreadId,
    domain: '.local',
    allowTarget (req, target, ctx) {
      ctx.seen = req.path
      return target.serverId !== 'server-1'
    }
  })
  t.after(() => interceptor.close())
  await interceptor.ready
  await waitForMeshServers(interceptor, 'http:skip.local', 2)
  const originalRandom = Math.random
  Math.random = () => 0
  t.after(() => {
    Math.random = originalRandom
  })

  const { statusCode, body } = await request('http://skip.local', { dispatcher: new Agent().compose(interceptor) })

  strictEqual(statusCode, 200)
  deepStrictEqual(await body.json(), { hello: 'allowed' })
})

test('allowTarget can deny all available targets', async t => {
  const { meshId, coordinatorThreadId } = await createMesh(t, 'allow-target-deny-all')
  await createWorkerServer(t, {
    meshId,
    coordinatorThreadId,
    serverId: 'server-1',
    domain: 'deny-all.local'
  })
  await createWorkerServer(t, {
    meshId,
    coordinatorThreadId,
    serverId: 'server-2',
    domain: 'deny-all.local'
  })
  const interceptor = createInterceptor({
    meshId,
    coordinatorThreadId,
    domain: '.local',
    allowTarget () {
      return false
    }
  })
  t.after(() => interceptor.close())
  await interceptor.ready
  await waitForMeshServers(interceptor, 'http:deny-all.local', 2)

  await rejects(request('http://deny-all.local', { dispatcher: new Agent().compose(interceptor) }), NoAvailableTargetError)
})

test('paused server is not selected', async t => {
  const { meshId, coordinatorThreadId } = await createMesh(t, 'paused')
  await createWorkerServer(t, {
    meshId,
    coordinatorThreadId,
    serverId: 'server-1',
    domain: 'paused.local',
    paused: true
  })
  const { agent, interceptor } = await createAgent(t, meshId, coordinatorThreadId)
  await waitForMeshServers(interceptor, 'http:paused.local', 1)

  await rejects(request('http://paused.local', { dispatcher: agent }), NoAvailableTargetError)
})

test('fails when origin exists without available servers', async t => {
  const { meshId, coordinatorThreadId } = await createMesh(t, 'unavailable')
  await createWorkerServer(t, {
    meshId,
    coordinatorThreadId,
    serverId: 'server-1',
    domain: 'unavailable.local',
    paused: true
  })
  const { agent, interceptor } = await createAgent(t, meshId, coordinatorThreadId)
  await waitForMeshServers(interceptor, 'http:unavailable.local', 1)

  await rejects(request('http://unavailable.local', { dispatcher: agent }), NoAvailableTargetError)
})

test('initializes round-robin cursor from a randomized position', async t => {
  const { meshId, coordinatorThreadId } = await createMesh(t, 'round-robin')
  await createWorkerServer(t, {
    meshId,
    coordinatorThreadId,
    serverId: 'server-1',
    domain: 'rr.local',
    message: 'one'
  })
  await createWorkerServer(t, {
    meshId,
    coordinatorThreadId,
    serverId: 'server-2',
    domain: 'rr.local',
    message: 'two'
  })

  const values = new Set<string>()
  const originalRandom = Math.random
  Math.random = () => 0.75
  t.after(() => {
    Math.random = originalRandom
  })

  const { agent, interceptor } = await createAgent(t, meshId, coordinatorThreadId)
  await waitForMeshServers(interceptor, 'http:rr.local', 2)

  for (let i = 0; i < 2; i++) {
    const { body } = await request('http://rr.local', { dispatcher: agent })
    values.add(((await body.json()) as { hello: string }).hello)
  }

  ok(values.has('one'))
  ok(values.has('two'))
})

test('selectTarget receives the available targets in round-robin order', async t => {
  const calls: Array<{ path: string; value: unknown; first: SelectableTarget }> = []
  const mesh = await createSelectionMesh(
    t,
    [
      { serverId: 'server-1', handler: createHandler('server-1') },
      { serverId: 'server-2', handler: createHandler('server-2'), paused: true },
      { serverId: 'server-3', handler: createHandler('server-3') }
    ],
    {
      onRequest (_req, ctx) {
        ctx.value = 'from onRequest'
      },
      selectTarget (req, targets, ctx) {
        calls.push({ path: req.path, value: ctx.value, first: { ...targets[0] } })
      }
    }
  )

  // Without a returned target the requests are distributed in round-robin
  deepStrictEqual([await get(mesh, '/a'), await get(mesh, '/b'), await get(mesh, '/c')], [
    'server-1',
    'server-3',
    'server-1'
  ])
  deepStrictEqual(mesh.seen, [
    ['server-1:0', 'server-3:0'],
    ['server-3:0', 'server-1:0'],
    ['server-1:0', 'server-3:0']
  ])
  deepStrictEqual(
    calls.map(call => [call.path, call.value]),
    [
      ['/a', 'from onRequest'],
      ['/b', 'from onRequest'],
      ['/c', 'from onRequest']
    ]
  )

  // A target is the server as listed in the mesh, plus its in-flight requests
  const server = mesh.interceptor.getMesh()!.servers['server-1']
  strictEqual(server.mode, 'thread')
  deepStrictEqual(calls[0].first, { ...server, inflight: 0 })
})

test('selectTarget chooses the target of each request', async t => {
  const mesh = await createSelectionMesh(
    t,
    [
      { serverId: 'server-1', handler: createHandler('server-1') },
      { serverId: 'server-2', handler: createHandler('server-2') }
    ],
    {
      selectTarget (_req, targets) {
        return targets.find(target => target.serverId === 'server-2')
      }
    }
  )

  deepStrictEqual([await get(mesh), await get(mesh), await get(mesh)], ['server-2', 'server-2', 'server-2'])

  // The round-robin cursor moves on anyway
  deepStrictEqual(mesh.seen, [
    ['server-1:0', 'server-2:0'],
    ['server-2:0', 'server-1:0'],
    ['server-1:0', 'server-2:0']
  ])
})

test('selectTarget falls back to round-robin when it does not return a candidate', async t => {
  const returned: unknown[] = []
  const mesh = await createSelectionMesh(
    t,
    [
      { serverId: 'server-1', handler: createHandler('server-1') },
      { serverId: 'server-2', handler: createHandler('server-2') }
    ],
    {
      selectTarget (_req, targets) {
        // A copy of the other target, then values which are not targets at all
        returned.push([{ ...targets[1] }, null, 'server-2', 1][returned.length])
        return returned.at(-1) as SelectableTarget
      }
    }
  )

  deepStrictEqual(
    [await get(mesh), await get(mesh), await get(mesh), await get(mesh)],
    ['server-1', 'server-2', 'server-1', 'server-2']
  )
  strictEqual(returned.length, 4)
})

test('selectTarget only receives the targets accepted by allowTarget', async t => {
  const mesh = await createSelectionMesh(
    t,
    [
      { serverId: 'server-1', handler: createHandler('server-1') },
      { serverId: 'server-2', handler: createHandler('server-2') },
      { serverId: 'server-3', handler: createHandler('server-3') }
    ],
    {
      allowTarget (_req, target) {
        return target.serverId !== 'server-1'
      },
      selectTarget (_req, targets) {
        return targets.at(-1)
      }
    }
  )

  deepStrictEqual([await get(mesh), await get(mesh)], ['server-3', 'server-2'])
  deepStrictEqual(mesh.seen, [
    ['server-2:0', 'server-3:0'],
    ['server-3:0', 'server-2:0']
  ])
})

test('selectTarget is not called when no target is available', async t => {
  const mesh = await createSelectionMesh(t, [
    { serverId: 'server-1', handler: createHandler('server-1'), paused: true }
  ])

  await rejects(get(mesh), NoAvailableTargetError)
  deepStrictEqual(mesh.seen, [])
})

test('a selectTarget which throws fails the request', async t => {
  let fail = true
  const mesh = await createSelectionMesh(
    t,
    [
      { serverId: 'server-1', handler: createHandler('server-1') },
      { serverId: 'server-2', handler: createHandler('server-2') }
    ],
    {
      selectTarget () {
        if (fail) {
          throw new Error('no selection')
        }
      }
    }
  )

  await rejects(get(mesh), /no selection/)

  fail = false
  strictEqual(await get(mesh), 'server-2')
  deepStrictEqual(await probe(mesh), ['server-1:0', 'server-2:0'])
})

for (const mode of ['thread', 'tcp'] as const) {
  test(`selectTarget receives the requests in flight for ${mode} targets`, async t => {
    const held = { 'server-1': new Map<string, ServerResponse>(), 'server-2': new Map<string, ServerResponse>() }
    const mesh = await createSelectionMesh(
      t,
      [
        { serverId: 'server-1', mode, handler: createHandler('server-1', held['server-1']) },
        { serverId: 'server-2', mode, handler: createHandler('server-2', held['server-2']) }
      ],
      { selectTarget: selectLeastInflight }
    )

    // The requests are counted as soon as they are dispatched, so each one sees the previous ones
    const [a, b, c] = ['/hold/a', '/hold/b', '/hold/c'].map(path => {
      return request(`http://target.local${path}`, { dispatcher: mesh.agent })
    })
    deepStrictEqual(mesh.seen, [
      ['server-1:0', 'server-2:0'],
      ['server-2:0', 'server-1:1'],
      ['server-1:1', 'server-2:1']
    ])
    await waitFor(() => held['server-1'].size === 2 && held['server-2'].size === 1)
    deepStrictEqual([...held['server-1'].keys()].toSorted(), ['/hold/a', '/hold/c'])

    // A request is still counted once its response starts, until its body is complete
    held['server-1'].get('/hold/a')!.write('started')
    const started = await a
    deepStrictEqual(await probe(mesh), ['server-1:2', 'server-2:1'])

    held['server-2'].get('/hold/b')!.end('done')
    strictEqual(await (await b).body.text(), 'done')
    deepStrictEqual(await probe(mesh), ['server-1:2', 'server-2:0'])

    held['server-1'].get('/hold/a')!.end()
    strictEqual(await started.body.text(), 'started')
    deepStrictEqual(await probe(mesh), ['server-1:1', 'server-2:0'])

    held['server-1'].get('/hold/c')!.end('done')
    strictEqual(await (await c).body.text(), 'done')
    deepStrictEqual(await probe(mesh), ['server-1:0', 'server-2:0'])
  })

  test(`a request whose response is aborted is no longer in flight for ${mode} targets`, async t => {
    const held = new Map<string, ServerResponse>()
    const mesh = await createSelectionMesh(t, [{ serverId: 'server-1', mode, handler: createHandler('server-1', held) }])

    const controller = new AbortController()
    const response = request('http://target.local/hold', { dispatcher: mesh.agent, signal: controller.signal })
    await waitFor(() => held.size === 1)
    held.get('/hold')!.write('started')
    const { body } = await response

    controller.abort()
    await rejects(body.text(), { name: 'AbortError' })
    deepStrictEqual(await probe(mesh), ['server-1:0'])
  })

  test(`a request aborted without a reason is no longer in flight for ${mode} targets`, async t => {
    const held = new Map<string, ServerResponse>()
    const mesh = await createSelectionMesh(t, [{ serverId: 'server-1', mode, handler: createHandler('server-1', held) }])

    // Without a reason the body is destroyed without an error, which never reaches the handler
    const aborted = new Promise<void>(resolve => {
      mesh.agent.dispatch(
        { origin: 'http://target.local', path: '/hold', method: 'GET' },
        {
          onResponseData (controller) {
            controller.abort(undefined as unknown as Error)
            resolve()
          }
        }
      )
    })
    await waitFor(() => held.size === 1)
    held.get('/hold')!.write('started')
    await aborted

    deepStrictEqual(await probe(mesh), ['server-1:0'])
  })

  test(`selectTarget can send the requests to the least busy of the ${mode} targets`, async t => {
    const held = new Map<string, ServerResponse>()
    const mesh = await createSelectionMesh(
      t,
      [
        { serverId: 'server-1', mode, handler: createHandler('server-1', held) },
        { serverId: 'server-2', mode, handler: createHandler('server-2') }
      ],
      { selectTarget: selectLeastInflight }
    )

    const response = request('http://target.local/hold', { dispatcher: mesh.agent })
    await waitFor(() => held.size === 1)

    // Round-robin would send half of these to the server which is busy
    deepStrictEqual([await get(mesh), await get(mesh), await get(mesh), await get(mesh)], [
      'server-2',
      'server-2',
      'server-2',
      'server-2'
    ])

    held.get('/hold')!.end('done')
    strictEqual(await (await response).body.text(), 'done')
  })

  test(`a failed request is no longer in flight for ${mode} targets`, async t => {
    const mesh = await createSelectionMesh(
      t,
      [
        { serverId: 'server-1', mode, handler: createHandler('server-1') },
        { serverId: 'server-2', mode, handler: createHandler('server-2') }
      ],
      { selectTarget: selectLeastInflight }
    )

    await rejects(get(mesh, '/error'))
    await rejects(get(mesh, '/error'))
    deepStrictEqual(await probe(mesh), ['server-1:0', 'server-2:0'])
  })

  test(`selectTarget receives the upgrades in flight for ${mode} targets`, async t => {
    // The handshakes wait here until the test accepts or rejects them
    const handshakes: Array<(accepted: boolean, code?: number) => void> = []
    const websockets = new WebSocketServer({
      noServer: true,
      verifyClient (_info, callback) {
        handshakes.push(callback)
      }
    })
    t.after(() => websockets.close())
    const mesh = await createSelectionMesh(t, [
      { serverId: 'server-1', mode, handler: createHandler('server-1'), websockets }
    ])
    const agent = mesh.interceptor.createUpgradeAgent()

    for (const connect of [
      () => new WebSocket('ws://target.local/', { dispatcher: mesh.agent }),
      () => new WsClient('ws://target.local/', { agent })
    ]) {
      // An upgrade is in flight until its handshake is answered, not for as long as the connection is open
      const accepted = connect()
      await waitFor(() => handshakes.length === 1)
      deepStrictEqual(await probe(mesh), ['server-1:1'])

      handshakes.shift()!(true)
      await once(accepted, 'open')
      deepStrictEqual(await probe(mesh), ['server-1:0'])

      accepted.close()
      await once(accepted, 'close')
      deepStrictEqual(await probe(mesh), ['server-1:0'])

      const rejected = connect()
      await waitFor(() => handshakes.length === 1)
      deepStrictEqual(await probe(mesh), ['server-1:1'])

      // Not a 401, as undici repeats the handshake after that
      handshakes.shift()!(false, 403)
      await once(rejected, 'error')
      await waitFor(() => rejected.readyState === 3)
      deepStrictEqual(await probe(mesh), ['server-1:0'])
    }
  })
}

test('an upgrade which cannot reach its tcp target is no longer in flight', async t => {
  const mesh = await createSelectionMesh(
    t,
    [
      { serverId: 'server-1', handler: createHandler('server-1') },
      { serverId: 'server-2', handler: createHandler('server-2') }
    ],
    {
      // The upgrades go to the server which is about to become unreachable, the other requests to the other one
      selectTarget (req, targets) {
        return targets.find(target => target.serverId === (req.upgrade ? 'server-1' : 'server-2'))
      }
    }
  )
  await mesh.servers['server-1'].replaceServer('http://127.0.0.1:9')
  await waitFor(() => mesh.interceptor.getMesh()?.servers['server-1'].mode === 'tcp')
  const agent = mesh.interceptor.createUpgradeAgent()

  for (const connect of [
    () => new WebSocket('ws://target.local/', { dispatcher: mesh.agent }),
    () => new WsClient('ws://target.local/', { agent })
  ]) {
    const failed = connect()
    await once(failed, 'error')
    await waitFor(() => failed.readyState === 3)
    deepStrictEqual(await probe(mesh), ['server-1:0', 'server-2:0'])
  }
})

test('a request which times out is no longer in flight', async t => {
  const held = new Map<string, ServerResponse>()
  const mesh = await createSelectionMesh(
    t,
    [
      { serverId: 'server-1', handler: createHandler('server-1', held) },
      { serverId: 'server-2', handler: createHandler('server-2') }
    ],
    { connectTimeout: 100, selectTarget: selectLeastInflight }
  )

  await rejects(get(mesh, '/hold'), ConnectTimeoutError)
  deepStrictEqual(await probe(mesh), ['server-1:0', 'server-2:0'])

  // Lets the server complete the request, so that it can be closed
  held.get('/hold')!.end()
})

test('an upgrade which times out is no longer in flight', async t => {
  // The handshakes are never answered
  const handshakes: Array<(accepted: boolean) => void> = []
  const websockets = new WebSocketServer({
    noServer: true,
    verifyClient (_info, callback) {
      handshakes.push(callback)
    }
  })
  t.after(() => websockets.close())
  const mesh = await createSelectionMesh(
    t,
    [{ serverId: 'server-1', handler: createHandler('server-1'), websockets }],
    { connectTimeout: 100 }
  )
  const agent = mesh.interceptor.createUpgradeAgent()

  for (const connect of [
    () => new WebSocket('ws://target.local/', { dispatcher: mesh.agent }),
    () => new WsClient('ws://target.local/', { agent })
  ]) {
    const failed = connect()
    await waitFor(() => handshakes.length === 1)
    deepStrictEqual(await probe(mesh), ['server-1:1'])

    await once(failed, 'error')
    await waitFor(() => failed.readyState === 3)
    deepStrictEqual(await probe(mesh), ['server-1:0'])

    handshakes.shift()!(false)
  }
})

test('selectTarget follows the changes of the mesh', async t => {
  const held = new Map<string, ServerResponse>()
  const metadata: unknown[] = []
  const mesh = await createSelectionMesh(
    t,
    [
      { serverId: 'server-1', handler: createHandler('server-1', held) },
      { serverId: 'server-2', handler: createHandler('server-2') }
    ],
    {
      selectTarget (req, targets) {
        metadata.push(targets.find(target => target.serverId === 'server-2')?.metadata)
        return selectLeastInflight(req, targets)
      }
    }
  )

  const response = request('http://target.local/hold', { dispatcher: mesh.agent })
  await waitFor(() => held.size === 1)
  deepStrictEqual(await probe(mesh), ['server-1:1', 'server-2:0'])

  // The requests in flight are kept when the targets are rebuilt for a new mesh
  await mesh.servers['server-2'].updateMetadata({ zone: 'b' })
  deepStrictEqual(await probe(mesh), ['server-1:1', 'server-2:0'])
  deepStrictEqual(metadata, [undefined, undefined, { zone: 'b' }])

  await mesh.servers['server-2'].close()
  await waitFor(() => mesh.interceptor.getMesh()?.origins['http:target.local']?.servers.length === 1)
  held.get('/hold')!.end('done')
  strictEqual(await (await response).body.text(), 'done')
  deepStrictEqual(await probe(mesh), ['server-1:0'])
})
