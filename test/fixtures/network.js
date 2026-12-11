'use strict'

const { PassThrough } = require('stream')
const { parentPort, workerData } = require('worker_threads')
const fastify = require('fastify')
const { wire } = require('../../')

const viaNetwork = workerData?.network
const app = fastify()

app.get('/', (req, reply) => {
  reply.send({ via: viaNetwork ? 'network' : 'thread' })
})

// Sends the headers and the first chunk of the body right away, and ends the body later
app.get('/slow-end', (req, reply) => {
  const body = new PassThrough()
  body.write('hello ')
  setTimeout(() => body.end('world'), 500)
  reply.send(body)
})

if (viaNetwork) {
  const { replaceServer } = wire({ port: parentPort })

  app.listen({ port: 0 }).then(replaceServer)
} else {
  wire({ server: app, port: parentPort })
}
