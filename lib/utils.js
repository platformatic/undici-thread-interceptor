'use strict'

const { threadId } = require('node:worker_threads')
const { debuglog } = require('node:util')

class ThreadInterceptorError extends Error {
  constructor (message, { cause, ...rest }) {
    /* c8 ignore next - Hard to test */
    super(message, cause ? { cause } : {})

    Reflect.defineProperty(this, 'message', { enumerable: true })

    if ('stack' in this) {
      Reflect.defineProperty(this, 'stack', { enumerable: true })
    }

    for (const [key, value] of Object.entries(rest)) {
      Reflect.defineProperty(this, key, { value, enumerable: true })
    }
  }
}

const kTerminated = Symbol('undici-thread-interceptor.terminated')

// Node.js emits 'exit' on a Worker exactly once and then removes all its
// listeners, so a listener attached after the thread is gone will never fire.
// Detect the terminal state upfront, otherwise waiting for a message from such
// a target can only end up in a timeout.
function isTargetGone (target) {
  return target[kTerminated] === true || target.threadId === -1
}

function waitMessage (target, options, test) {
  if (typeof options === 'function') {
    test = options
    options = {}
  }

  return new Promise(function (resolve, reject) {
    // The target is already gone, no reply can ever arrive.
    if (isTargetGone(target)) {
      resolve(null)
      return
    }

    let timeout = null

    if (options.timeout) {
      timeout = setTimeout(() => {
        target.removeListener('message', onMessage)
        target.removeListener('close', onTargetClosed)
        target.removeListener('exit', onTargetClosed)

        const description = options.description ? ` [${options.description}]` : ''
        const error = new Error(
          `Timeout waiting for message from ${target.constructor?.name || 'unknown'} (threadId: ${target.threadId ?? 'N/A'})${description}`
        )
        reject(error)
      }, options.timeout)
    }

    function onMessage (message) {
      if (test(message)) {
        clearTimeout(timeout)
        target.removeListener('message', onMessage)
        target.removeListener('close', onTargetClosed)
        target.removeListener('exit', onTargetClosed)
        resolve(message)
      }
    }

    function onTargetClosed () {
      target.removeListener('message', onMessage)
      target.removeListener('close', onTargetClosed)
      target.removeListener('exit', onTargetClosed)
      resolve(null)
    }

    target.addListener('message', onMessage)
    target.addListener('close', onTargetClosed)
    target.addListener('exit', onTargetClosed)
  })
}

module.exports = {
  debug: debuglog('undici-thread-interceptor').bind(null, `currentThread: ${threadId}`),
  kAddress: Symbol('undici-thread-interceptor.address'),
  kWired: Symbol('undici-thread-interceptor.wired'),
  kLoopback: Symbol('undici-thread-interceptor.loopback'),
  kReady: Symbol('undici-thread-interceptor.ready'),
  kClosed: Symbol('undici-thread-interceptor.closed'),
  kDomain: Symbol('undici-thread-interceptor.domain'),
  kHasInject: Symbol('undici-thread-interceptor.hasInject'),
  kHooks: Symbol('undici-thread-interceptor.hooks'),
  kOnError: Symbol('undici-thread-interceptor.onError'),
  kOnReadyHook: Symbol('undici-thread-interceptor.onReadyHook'),
  kInflightIncoming: Symbol('undici-thread-interceptor.inflight.incoming'),
  kInflightOutgoing: Symbol('undici-thread-interceptor.inflight.outgoing'),
  kInflightNetwork: Symbol('undici-thread-interceptor.inflight.network'),
  kRoutes: Symbol('undici-thread-interceptor.routes'),
  kServer: Symbol('undici-thread-interceptor.server'),
  kTarget: Symbol('undici-thread-interceptor.target'),
  kTerminated,
  kThread: Symbol('undici-thread-interceptor.thread'),
  kTimeout: Symbol('undici-thread-interceptor.timeout'),
  kQueue: Symbol('undici-thread-interceptor.queue'),
  // Max queue is set to 8 because that's the number of immediates
  // that libuv process before yielding to the event loop.
  MAX_QUEUE: 8,
  MAX_BODY: 32 * 1024,
  MESSAGE_CLOSE: 'undici-thread-interceptor.close',
  MESSAGE_REQUEST: 'undici-thread-interceptor.request',
  MESSAGE_RESPONSE: 'undici-thread-interceptor.response',
  MESSAGE_WIRE: 'undici-thread-interceptor.wire',
  MESSAGE_ROUTE_ADD: 'undici-thread-interceptor.route.add',
  MESSAGE_ROUTE_REMOVE: 'undici-thread-interceptor.route.remove',
  MESSAGE_ROUTE_UPDATE: 'undici-thread-interceptor.route.update',
  MESSAGE_ROUTE_ADDED: 'undici-thread-interceptor.route.added',
  MESSAGE_ROUTE_REMOVED: 'undici-thread-interceptor.route.removed',
  MESSAGE_ROUTE_UPDATED: 'undici-thread-interceptor.route.updated',
  isTargetGone,
  waitMessage,
  ThreadInterceptorError
}
