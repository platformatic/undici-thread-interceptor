'use strict'

const { test } = require('node:test')
const { strictEqual, notStrictEqual } = require('node:assert')
const { join } = require('node:path')
const { Worker } = require('node:worker_threads')
const { createThreadInterceptor } = require('../')
const { Agent, request } = require('undici')

test('a response without a content-length completes while the worker is busy', async (t) => {
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const worker = new Worker(join(__dirname, 'fixtures', 'busy-worker.js'), { workerData: { gate } })
  t.after(() => worker.terminate())

  const interceptor = createThreadInterceptor({ domain: '.local' })
  await interceptor.route('myserver', worker)

  const agent = new Agent().compose(interceptor)

  // The second request is queued behind the first one, and its handler holds
  // the thread until the gate is opened.
  const first = request('http://myserver.local/', { dispatcher: agent })
  const second = request('http://myserver.local/hold', { dispatcher: agent })

  const { headers, body } = await first
  strictEqual(headers['content-length'], undefined)
  strictEqual(await body.text(), 'ok')

  Atomics.store(gate, 0, 1)
  Atomics.notify(gate, 0)

  // The handler gives up waiting for the gate after a while: that is how it
  // ends when the first response only completes once the worker is free.
  notStrictEqual(await (await second).body.text(), 'timed-out')
})
