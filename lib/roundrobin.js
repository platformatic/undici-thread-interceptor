'use strict'

const { kInflightNetwork, kInflightOutgoing, kReady, kTarget, kThread } = require('./utils')

// What a selectTarget hook gets to know about a port
class Target {
  #port

  constructor (port) {
    this.#port = port
  }

  get threadId () {
    return this.#port[kThread]
  }

  // The requests this thread sent to the port which are still waiting for a response to start
  get inflight () {
    return this.#port[kInflightOutgoing].size + this.#port[kInflightNetwork]
  }
}

class RoundRobin {
  // Reused across the calls to select, in order not to allocate on each request
  #candidates = []
  #targets = []

  constructor () {
    this.ports = []
    this.index = 0
  }

  next () {
    for (let i = 0; i < this.ports.length; i++) {
      const port = this.ports[this.index]
      this.index = this.#updateIndex(1)

      // If the port doesn't have a server or url
      // we need to skip it until it calls the
      // replaceServer and attach a server
      if (port[kReady]) return port
    }
    return null
  }

  // Lets selectTarget choose among the ready ports, which are passed in round-robin order:
  // the first one is what next() would have returned, and it is also the fallback when
  // the function does not return one of the targets it received.
  select (selectTarget, hostname, opts) {
    const candidates = this.#candidates
    const targets = this.#targets
    const length = this.ports.length
    let next = 0

    candidates.length = 0
    targets.length = 0

    for (let i = 0; i < length; i++) {
      const index = (this.index + i) % length
      const port = this.ports[index]

      if (!port[kReady]) continue

      if (candidates.length === 0) {
        next = (index + 1) % length
      }

      candidates.push(port)
      targets.push(port[kTarget])
    }

    if (candidates.length === 0) return null

    this.index = next

    return candidates[targets.indexOf(selectTarget(targets, hostname, opts))] ?? candidates[0]
  }

  add (port) {
    this.ports.push(port)
    return this.ports.length - 1
  }

  has (port) {
    return this.ports.includes(port)
  }

  findByThreadId (threadId) {
    return this.ports.find(p => p[kThread] === threadId)
  }

  delete (port) {
    const index = this.ports.indexOf(port)
    if (index === -1) {
      return false
    }

    this.ports.splice(index, 1)

    // If the port was removed and the index is greater than the
    // length of the array, we need to reset the index
    this.index = this.#updateIndex(0)

    return true
  }

  get length () {
    return this.ports.length
  }

  [Symbol.iterator] () {
    return this.ports[Symbol.iterator]()
  }

  #updateIndex (increase) {
    return this.ports.length === 0 ? 0 : (this.index + increase) % this.ports.length
  }
}

module.exports = { RoundRobin, Target }
