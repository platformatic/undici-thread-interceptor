import { parentPort, type MessagePort } from 'node:worker_threads'

import { BodyTransport } from '../../src/body-transport.ts'

interface PortMessage {
  port: MessagePort
}

interface BodyMessage {
  type?: string
  id: string
  index: number
}

// Sends back every body it receives, so that a test exercises the rings across threads in both directions.
parentPort?.once('message', ({ port }: PortMessage) => {
  const bodies = new BodyTransport(port)

  port.on('message', (message: BodyMessage) => {
    if (bodies.handle(message)) {
      return
    }

    port.postMessage({ type: 'echo', id: message.id, index: bodies.send(message.id, bodies.receive(message.id, message.index)) })
  })
})
