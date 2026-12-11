import { deepStrictEqual, strictEqual } from 'node:assert'
import { test } from 'node:test'
import { MessageChannel } from 'node:worker_threads'

import { MessagePortDuplex, packBody, STREAM_WINDOW } from '../src/message-port-streams.ts'

test('packBody copies pooled chunks into one exact-size transferred buffer', () => {
  const pooled = Buffer.from('hello')
  strictEqual(pooled.buffer.byteLength > pooled.byteLength, true)

  const transferList: ArrayBuffer[] = []
  const body = packBody([pooled], transferList)

  deepStrictEqual(Buffer.from(body), Buffer.from('hello'))
  strictEqual(body.buffer.byteLength, 5)
  deepStrictEqual(transferList, [body.buffer])

  const several: ArrayBuffer[] = []
  const packed = packBody([Buffer.alloc(2, 1), Buffer.from('ab')], several)

  deepStrictEqual(Buffer.from(packed), Buffer.from([1, 1, 97, 98]))
  strictEqual(packed.buffer.byteLength, 4)
  deepStrictEqual(several, [packed.buffer])
})

test('packBody does not transfer a chunk that owns its memory, nor an empty body', () => {
  const owned = Buffer.alloc(4, 1)
  const transferList: ArrayBuffer[] = []

  strictEqual(packBody([owned], transferList), owned)
  strictEqual(packBody([], transferList).byteLength, 0)
  strictEqual(packBody([Buffer.from('')], transferList).byteLength, 0)
  deepStrictEqual(transferList, [])
})

test('MessagePortDuplex transfers more than a window in both directions', async () => {
  const channel = new MessageChannel()
  const left = new MessagePortDuplex({ port: channel.port1, allowHalfOpen: true })
  const right = new MessagePortDuplex({ port: channel.port2, allowHalfOpen: true })
  const payload = Buffer.alloc(10 * STREAM_WINDOW + 123, 7)

  const collect = async (stream: MessagePortDuplex): Promise<Buffer> => {
    const chunks: Buffer[] = []
    for await (const chunk of stream) {
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }

  const results = Promise.all([collect(left), collect(right)])
  left.end(payload)
  right.end(payload)

  const [fromRight, fromLeft] = await results

  strictEqual(fromRight.equals(payload), true)
  strictEqual(fromLeft.equals(payload), true)
})
