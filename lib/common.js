'use strict'

const { RoundRobin, Target } = require('./roundrobin')
const { RequestsStore } = require('./requests-store')
const {
  kAddress,
  kReady,
  kDomain,
  kInflightNetwork,
  kInflightOutgoing,
  kOnReadyHook,
  kRoutes,
  kTarget,
  kTerminated,
  kThread
} = require('./utils')

function normalizeUrl (interceptor, url) {
  const domain = interceptor[kDomain]

  if (domain && !url.endsWith(domain)) {
    url += domain
  }

  // Hostname are case-insensitive
  return url.toLowerCase()
}

function onClose (interceptor, port, url) {
  // Record the terminal state: the 'exit' and 'close' events are emitted only
  // once, so any later wait for a message from this target must not arm a timer.
  port[kTerminated] = true

  // Unblock any pending wire handshake, the target can no longer reply to it.
  port[kOnReadyHook]?.()
  port[kOnReadyHook] = null

  const routes = interceptor[kRoutes]

  const roundRobin = routes.get(url)

  if (roundRobin) {
    roundRobin.delete(port)

    if (roundRobin.length === 0) {
      routes.delete(url)
    }
  }

  for (const cb of port[kInflightOutgoing].values()) {
    cb(new Error('The target worker thread has exited before sending a response.'))
  }

  // Notify other threads that any eventual network address for this route is no longer valid
  updateRoute(interceptor, url, port[kThread], false, null)
}

function addRoute (interceptor, url, port, onMessage) {
  const routes = interceptor[kRoutes]

  // We must copy the threadId outsise because it can be nulled by Node.js
  if (typeof port[kThread] === 'undefined') {
    port[kThread] = port.threadId
  }

  port[kInflightOutgoing] = new RequestsStore()
  port[kInflightNetwork] = 0
  port[kTarget] = new Target(port)
  url = normalizeUrl(interceptor, url)

  if (!routes.has(url)) {
    routes.set(url, new RoundRobin())
  }

  const roundRobin = routes.get(url)
  // Already in the round-robin, do nothing
  if (roundRobin.has(port)) {
    return false
  }

  roundRobin.add(port)

  const boundClose = onClose.bind(null, interceptor, port, url)
  port.on('message', onMessage.bind(null, interceptor, port, url))
  port.on('exit', boundClose)
  port.on('close', boundClose)

  return true
}

async function removeRoute (interceptor, thread) {
  const routes = interceptor[kRoutes]
  const removedPorts = []

  // Remove all routes for the thread
  for (const [url, roundRobin] of routes) {
    const port = roundRobin.findByThreadId(thread)
    if (!port) continue

    roundRobin.delete(port)
    removedPorts.push(port)

    if (roundRobin.length === 0) {
      routes.delete(url)
    }
  }

  const drainedPromises = []

  for (const port of removedPorts) {
    const inflightReqs = port[kInflightOutgoing]
    if (inflightReqs.size > 0) {
      const drainedPromise = port[kInflightOutgoing].drained()
      drainedPromises.push(drainedPromise)
    }
  }

  await Promise.all(drainedPromises)
}

function updateRoute (interceptor, url, threadId, ready, address) {
  const port = interceptor[kRoutes].get(url)?.findByThreadId(threadId)
  if (port) {
    port[kReady] = ready

    if (address) {
      port[kAddress] = address
    }
  }
}

module.exports = { normalizeUrl, addRoute, onClose, removeRoute, updateRoute }
