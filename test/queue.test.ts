import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { once } from 'node:events'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { MessageChannel, receiveMessageOnPort, threadId, type MessagePort, Worker } from 'node:worker_threads'
import { Agent, request } from 'undici'

import { createCoordinator, createInterceptor, createServer } from '../src/index.ts'
import { MAX_BODY, Message, type RequestMessage, type ResponseMessage } from '../src/protocol.ts'
import { createRequestQueue } from '../src/request-queue.ts'
import { normalizeOrigin, sanitizeHeaders, sendThreadMessage } from '../src/utils.ts'
import { createMesh, waitForMeshServers, workerURL } from './helper.ts'

test('yields the worker event loop under high request load', async t => {
  const { meshId, coordinatorThreadId } = await createMesh(t, 'event-loop-yielding')
  const worker = new Worker(workerURL('slow-worker.ts'), {
    workerData: {
      meshId,
      coordinatorThreadId,
      serverId: 'server-1',
      domain: 'slowapi.local'
    }
  })
  t.after(() => worker.terminate())
  const [{ port: intervalPort }] = (await once(worker, 'message')) as Array<{ port: MessagePort }>
  t.after(() => {
    intervalPort.postMessage({ type: 'stop-interval' })
    intervalPort.close()
  })
  await once(worker, 'message')
  const interceptor = createInterceptor({ meshId, coordinatorThreadId, domain: '.local', connectTimeout: 10000 })
  t.after(() => interceptor.close())
  await interceptor.ready
  const agent = new Agent().compose(interceptor)
  await waitForMeshServers(interceptor, 'http:slowapi.local', 1)
  const getIntervalCount = async (): Promise<number> => {
    const intervalCountPromise = new Promise<number>(resolve => {
      const onMessage = (message: { type?: string; count: number }) => {
        if (message.type === 'interval-count') {
          intervalPort.off('message', onMessage)
          resolve(message.count)
        }
      }
      intervalPort.on('message', onMessage)
      intervalPort.postMessage({ type: 'get-interval-count' })
    })

    return intervalCountPromise
  }

  const testResponse = await request('http://slowapi.local', {
    dispatcher: agent,
    headers: { 'x-delay': '1' }
  })
  strictEqual(testResponse.statusCode, 200)
  await testResponse.body.json()
  const beforeIntervalCount = await getIntervalCount()

  const responses = await Promise.all(
    Array.from({ length: 101 }, () => {
      return request('http://slowapi.local', {
        dispatcher: agent,
        headers: { 'x-delay': '50' }
      })
    })
  )

  for (const response of responses) {
    strictEqual(response.statusCode, 200)
    const body = await response.body.json()
    strictEqual(body.hello, 'world')
  }

  const intervalCount = await getIntervalCount()

  ok(
    intervalCount > beforeIntervalCount,
    `Worker event loop executed ${intervalCount - beforeIntervalCount} intervals during heavy load`
  )
})

function takeMessages<T> (port: MessagePort): T[] {
  const messages: T[] = []

  for (let entry = receiveMessageOnPort(port); entry; entry = receiveMessageOnPort(port)) {
    messages.push(entry.message)
  }

  return messages
}

test('sends a whole response before the next queued request is handled', async t => {
  const meshId = `v2-queue-whole-response-${threadId}`
  const coordinator = createCoordinator({ meshId })
  t.after(() => coordinator.destroy())

  // Too large to be sent in the message of the response itself.
  const large = Buffer.alloc(MAX_BODY, 'a')
  let onNext = (): void => {}

  const server = createServer({
    meshId,
    serverId: 'server-1',
    domain: 'queue.local',
    server (req: any, res: any) {
      switch (req.url) {
        case '/next':
          onNext()
          res.end()
          break
        case '/steps':
          res.write('Hello, ')
          queueMicrotask(() => res.end('World!'))
          break
        case '/large':
          res.end(large)
          break
        default:
          res.end('Hello, World!')
      }
    }
  })
  t.after(() => server.close())
  await server.ready

  function requestMessage (id: string, path: string): RequestMessage {
    return {
      type: Message.REQUEST,
      id,
      dispatchIndex: 0,
      meshId,
      interceptorId: 'interceptor',
      origin: 'http:queue.local',
      path,
      method: 'GET',
      headers: {}
    }
  }

  for (const [path, expected, inline] of [
    ['/end', Buffer.from('Hello, World!'), true],
    ['/steps', Buffer.from('Hello, World!'), false],
    ['/large', large, false]
  ] as const) {
    const peer = new MessageChannel()
    server.addPeer(peer.port1, `interceptor${path}`)

    // The handler of the next request stands for a thread that is busy: it
    // takes what was posted until then straight from the queues of the ports,
    // which hold a message as soon as it is posted.
    const { promise, resolve } = Promise.withResolvers<{
      responses: ResponseMessage[]
      body: Array<{ chunks?: Uint8Array[]; fin?: boolean }>
    }>()
    onNext = () => {
      const responses = takeMessages<ResponseMessage>(peer.port2)
      const bodyPort = responses[0]?.bodyPort
      resolve({ responses, body: bodyPort ? takeMessages(bodyPort) : [] })
    }

    // Both requests are in the queue of the port by the time the first one is
    // handled, so the server goes from one to the other without a turn of the
    // event loop in between.
    peer.port2.postMessage(requestMessage('first', path))
    peer.port2.postMessage(requestMessage('next', '/next'))

    const { responses, body } = await promise
    const [response] = responses

    strictEqual(responses.length, 1, path)
    strictEqual(response.id, 'first', path)
    strictEqual(response.headers?.['content-length'], undefined, path)

    if (inline) {
      strictEqual(response.bodyPort, undefined, path)
      deepStrictEqual(Buffer.from(response.body as Uint8Array), expected, path)
    } else {
      strictEqual(response.body, undefined, path)
      deepStrictEqual(Buffer.concat(body.flatMap(message => message.chunks ?? [])), expected, path)
      deepStrictEqual(body.at(-1), { fin: true }, path)
    }

    response.bodyPort?.close()
    peer.port2.close()
  }
})

test('reports queue size while draining and covers utility edge branches', async () => {
  strictEqual(normalizeOrigin('https://Example.com/path'), 'https:example.com')
  strictEqual(normalizeOrigin('http:already.local'), 'http:already.local')
  deepStrictEqual(sanitizeHeaders(undefined, 'headers.local'), { host: 'headers.local' })
  deepStrictEqual(
    sanitizeHeaders(
      [
        ['Connection', 'keep-alive'],
        ['Transfer-Encoding', 'chunked'],
        ['x-foo', 'bar']
      ],
      'headers.local'
    ),
    { host: 'headers.local', 'x-foo': 'bar' }
  )
  deepStrictEqual(
    sanitizeHeaders({ Connection: 'keep-alive', 'Transfer-Encoding': 'chunked', host: 'old.local', 'x-foo': 'bar' }, 'headers.local'),
    { host: 'headers.local', 'x-foo': 'bar' }
  )
  const headers = { host: 'headers.local', 'x-foo': 'bar' }
  strictEqual(sanitizeHeaders(headers, 'headers.local'), headers)

  const blocker = Promise.withResolvers<void>()
  const queue = createRequestQueue('queue-edge', async callback => {
    callback()
    await blocker.promise
  })
  const release = Promise.withResolvers<void>()
  queue.push(release.resolve)
  strictEqual(queue.size(), 1)
  const drained = queue.drained()
  ok(drained instanceof Promise)
  release.resolve()
  blocker.resolve()
  await drained

  process.once('workerMessage', () => {
    throw new Error('worker message failed')
  })
  await sendThreadMessage(threadId, {}).catch(error => {
    strictEqual(error.message, 'worker message failed')
  })

  process.once('workerMessage', () => {
    // eslint-disable-next-line no-throw-literal
    throw 'worker message failed'
  })
  await sendThreadMessage(threadId, {}).catch(error => {
    strictEqual(error.message, 'worker message failed')
  })

  const failingQueue = createRequestQueue('callback-error', () => {
    throw new Error('callback failed')
  })
  failingQueue.push(undefined)
  await failingQueue.drained()
})

test('notifies drain without a drained promise and supports subsequent batches', async () => {
  let notification = Promise.withResolvers<void>()
  let drains = 0
  const queue = createRequestQueue('drain-notification', () => {}, () => {
    strictEqual(queue.size(), 0)
    drains++
    notification.resolve()
  })

  queue.push(undefined)
  queue.push(undefined)
  await notification.promise
  strictEqual(drains, 1)

  notification = Promise.withResolvers<void>()
  queue.push(undefined)
  const drained = queue.drained()
  await notification.promise
  await drained
  strictEqual(drains, 2)
})

test('emits a warning when queue processing fails outside the callback', async t => {
  const descriptor = Object.getOwnPropertyDescriptor(performance.nodeTiming, 'uvMetricsInfo')
  t.after(() => {
    if (descriptor) {
      Object.defineProperty(performance.nodeTiming, 'uvMetricsInfo', descriptor)
    }
  })
  Object.defineProperty(performance.nodeTiming, 'uvMetricsInfo', {
    configurable: true,
    get () {
      throw new Error('metrics failed')
    }
  })

  const emitWarning = process.emitWarning
  const warning = Promise.withResolvers<string | Error>()
  process.emitWarning = ((value: string | Error) => {
    warning.resolve(value)
    return true
  }) as typeof process.emitWarning
  t.after(() => {
    process.emitWarning = emitWarning
  })

  const queue = createRequestQueue('warning-edge', () => {})
  queue.push(undefined)
  const message = await warning.promise

  strictEqual(message, 'Request queue warning-edge failed: metrics failed')
})
