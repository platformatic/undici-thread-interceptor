'use strict'

const { parentPort, workerData } = require('node:worker_threads')
const sleep = require('atomic-sleep')
const { wire } = require('../../index.js')

function app (req, res) {
  if (req.url === '/hold') {
    // Keeps the thread busy until the test opens the gate
    res.end(Atomics.wait(workerData.gate, 0, 0, 10000))
    return
  }

  // Long enough for the request that follows to be queued behind this one
  sleep(50)
  res.end('ok')
}

wire({ server: app, port: parentPort })
