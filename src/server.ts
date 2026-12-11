import inject from 'light-my-request'
import type { Readable } from 'node:stream'
import type { MessagePort } from 'node:worker_threads'
import { MessageChannel, threadId } from 'node:worker_threads'

import { BodyTransport } from './body-transport.ts'
import { channels } from './diagnostics.ts'
import { buildFakeRequest, FakeSocket, type FakeIncomingMessage } from './fake-socket.ts'
import { MessagePortDuplex, packBody } from './message-port-streams.ts'
import {
  MAX_BODY,
  Message,
  type CoordinatorConnectMessage,
  type MeshServer,
  type PeerConnectMessage,
  type RequestMessage,
  type ResponseMessage,
  type State,
  type UpgradeMessage,
  type OperationErrorMessage
} from './protocol.ts'
import { createRequestQueue, type RequestQueue } from './request-queue.ts'
import {
  createId,
  executeWithTimeout,
  kTimeout,
  normalizeHooks,
  normalizeOrigin,
  runHooks,
  sendThreadMessage,
  type Hooks
} from './utils.ts'

export interface ServerOptions {
  meshId: string
  serverId?: string
  domain: string
  server: any
  paused?: boolean
  metadata?: unknown
  coordinatorThreadId?: number
  bootstrapTimeout?: number
  // Explicit HTTP upgrade handler. When omitted, upgrades are emitted on the
  // registered server's 'upgrade' event (or its .server property for Fastify).
  upgrade?: (req: FakeIncomingMessage, socket: FakeSocket, head: Buffer) => void
  // How long close() waits for established upgraded connections to close on
  // their own before destroying them. 0 destroys them immediately.
  upgradeDrainTimeout?: number
  // How long close() waits for the streamed bodies in transit to complete
  // before closing the peer ports they need. 0 does not wait.
  bodyDrainTimeout?: number
  onRequest?: Hooks<(req: any) => void>
  onResponse?: Hooks<(req: any, res: any) => void>
  onError?: Hooks<(req: any, res: any, error: Error) => void>
}

interface ServerHooks {
  onRequest: Array<(req: any) => void>
  onResponse: Array<(req: any, res: any) => void>
  onError: Array<(req: any, res: any, error: Error) => void>
}

interface QueuedRequest {
  port: MessagePort
  message: RequestMessage
  rejected: boolean
  waitForDrain: boolean
}

export class Server {
  readonly serverId: string
  readonly ready: Promise<void>

  #options: ServerOptions
  #hooks: ServerHooks
  #origin: string
  #port: MessagePort
  #server: any
  #metadata: unknown
  #state: State
  #peers: Map<MessagePort, string>
  #bodies: Map<MessagePort, BodyTransport>
  #peerDrainPromises: Map<MessagePort, Promise<void>>
  #peerDrainResolvers: Map<MessagePort, () => void>
  #peerDrainBoundaries: Map<MessagePort, number>
  #pendingUpgrades: Array<UpgradeMessage>
  #queue: RequestQueue<QueuedRequest>
  #activeRequests: Set<Promise<void>>
  #activeSockets: Set<FakeSocket>
  #onSocketsEmpty: (() => void) | null
  #closed: boolean
  #draining: boolean
  #closePromise: Promise<void> | null
  #boundWorkerMessageListener: (value: unknown) => void
  #operations: Map<string, { resolve: () => void; reject: (error: Error) => void }>
  #controlPortClosed: boolean
  #referenced = true

  constructor (options: ServerOptions) {
    if (options.domain.includes('://') || /^[a-z][a-z0-9+.-]*:/i.test(options.domain)) {
      throw new Error('domain must not include a protocol')
    }

    this.serverId = options.serverId ?? createId()

    this.#options = options
    this.#hooks = {
      onRequest: normalizeHooks(options.onRequest),
      onResponse: normalizeHooks(options.onResponse),
      onError: normalizeHooks(options.onError)
    }
    this.#origin = normalizeOrigin(options.domain)
    this.#server = options.server
    this.#metadata = options.metadata
    this.#state = options.paused ? 'paused' : 'available'
    this.#peers = new Map()
    this.#bodies = new Map()
    this.#peerDrainPromises = new Map()
    this.#peerDrainResolvers = new Map()
    this.#peerDrainBoundaries = new Map()
    this.#pendingUpgrades = []
    this.#queue = createRequestQueue(this.serverId, this.#processQueuedRequest.bind(this), () => this.#updateRef())
    this.#activeRequests = new Set()
    this.#activeSockets = new Set()
    this.#onSocketsEmpty = null
    this.#closed = false
    this.#draining = false
    this.#closePromise = null
    this.#boundWorkerMessageListener = this.#onWorkerMessage.bind(this)
    this.#operations = new Map()
    this.#controlPortClosed = false

    const channel = new MessageChannel()
    this.#port = channel.port1
    this.#port.on('message', value => this.#onCoordinatorMessage(value))
    this.#port.on('close', () => {
      this.#controlPortClosed = true
      for (const operation of this.#operations.values()) {
        operation.resolve()
      }
      this.#operations.clear()
    })
    this.#port.start()

    process.on('workerMessage', this.#boundWorkerMessageListener)

    const coordinatorThreadId = options.coordinatorThreadId ?? 0
    const bootstrapTimeout = options.bootstrapTimeout ?? 100
    const connectMessage: CoordinatorConnectMessage = {
      type: Message.COORDINATOR_CONNECT,
      operationId: '',
      meshId: options.meshId,
      role: 'server' as const,
      threadId,
      port: channel.port2,
      metadata: this.#metadata,
      server: {
        id: this.serverId,
        origin: this.#origin,
        state: this.#state,
        mode: this.#getMode(),
        address: this.#getAddress(),
        capabilities: this.#getCapabilities()
      }
    }

    const operation = this.#createOperation()
    connectMessage.operationId = operation.operationId
    const transport = sendThreadMessage(coordinatorThreadId, connectMessage, [channel.port2], bootstrapTimeout)
    this.ready =
      coordinatorThreadId === threadId && process.listenerCount('workerMessage') === 0
        ? transport
        : transport.then(() => operation.promise)
    this.ready.catch(error => runHooks(this.#hooks.onError, null, null, error as Error))
  }

  ref (): this {
    this.#referenced = true
    this.#updateRef()
    return this
  }

  unref (): this {
    this.#referenced = false
    this.#updateRef()
    return this
  }

  #updateRef (): void {
    // Queued requests and coordinator operations must finish even on an unreferenced server.
    const active = this.#referenced || this.#operations.size > 0 || this.#queue.size() > 0 || this.#closePromise !== null
    this.#port[active ? 'ref' : 'unref']()
    for (const port of this.#peers.keys()) {
      // The signals of a body in transit arrive on the port, which must not let the thread exit meanwhile.
      port[this.#referenced || this.#bodies.get(port)?.active ? 'ref' : 'unref']()
    }
  }

  pause (): Promise<void> {
    if (this.#closed || this.#state === 'paused') {
      return Promise.resolve()
    }

    this.#state = 'paused'
    return this.#update()
  }

  resume (): Promise<void> {
    if (this.#closed || this.#state === 'available') {
      return Promise.resolve()
    }

    this.#state = 'available'
    return this.#update()
  }

  close (): Promise<void> {
    if (this.#closePromise) {
      return this.#closePromise
    }

    const operation = this.#createOperation()
    this.#port.postMessage({
      type: Message.SERVER_LEAVE,
      operationId: operation.operationId,
      meshId: this.#options.meshId,
      serverId: this.serverId
    })

    const convergence = this.#controlPortClosed ? Promise.resolve() : operation.promise
    this.#closePromise = convergence.then(() => {
      this.#closed = true
      this.#draining = true
      this.#state = 'closed'
      return this.#drainAndClose()
    })
    return this.#closePromise
  }

  replaceServer (server: any): Promise<void> {
    if (server == null) {
      if (this.#getMode() === 'tcp') {
        return Promise.resolve()
      }

      throw new Error('server argument is required')
    }

    this.#server = server
    return this.#update()
  }

  updateMetadata (metadata: unknown): Promise<void> {
    this.#metadata = metadata
    return this.#update()
  }

  addPeer (port: MessagePort, interceptorId = 'unknown'): void {
    if (this.#closed) {
      try {
        port.postMessage({ type: Message.PEER_DISCONNECT })
      } finally {
        port.close()
      }
      return
    }

    if (this.#peers.has(port)) {
      return
    }

    const diagnostics = {
      meshId: this.#options.meshId,
      origin: this.#origin,
      interceptorId,
      serverId: this.serverId,
      role: 'server',
      threadId
    }

    const bodies = new BodyTransport(port, () => this.#updateRef())
    this.#peers.set(port, interceptorId)
    this.#bodies.set(port, bodies)
    port.on('message', value => this.#onPeerMessage(port, value))
    port.on('close', () => {
      this.#bodies.delete(port)
      bodies.destroy(new Error('message port closed'))

      const interceptorId = this.#peers.get(port)
      if (!interceptorId) {
        return
      }
      this.#peers.delete(port)
      this.#peerDrainResolvers.get(port)?.()
      this.#peerDrainPromises.delete(port)
      this.#peerDrainResolvers.delete(port)
      if (channels.peerDisconnect.hasSubscribers) {
        channels.peerDisconnect.publish(diagnostics)
      }
    })
    port.start()
    this.#updateRef()

    if (channels.peerConnect.hasSubscribers) {
      channels.peerConnect.publish(diagnostics)
    }
  }

  #update (): Promise<void> {
    const operation = this.#createOperation()
    this.#port.postMessage({
      type: Message.SERVER_UPDATE,
      operationId: operation.operationId,
      meshId: this.#options.meshId,
      serverId: this.serverId,
      origin: this.#origin,
      state: this.#state,
      metadata: this.#metadata,
      mode: this.#getMode(),
      address: this.#getAddress(),
      capabilities: this.#getCapabilities()
    })
    return operation.promise
  }

  #createOperation (): { operationId: string; promise: Promise<void> } {
    const operationId = createId()
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    this.#operations.set(operationId, { resolve, reject })
    this.#updateRef()
    promise.finally(() => {
      this.#operations.delete(operationId)
      this.#updateRef()
    }).catch(() => {})
    return { operationId, promise }
  }

  #getCapabilities (): { upgrade: boolean } {
    // "Can possibly upgrade": upgrade listeners may attach after
    // registration, so anything with an 'upgrade' event surface counts.
    // Requests to a capable target with no listener still get a 501.
    const target = this.#server
    const upgrade =
      this.#getMode() === 'tcp' ||
      typeof this.#options.upgrade === 'function' ||
      typeof target?.emit === 'function' ||
      typeof target?.server?.emit === 'function'

    return { upgrade }
  }

  async #drainSockets (): Promise<void> {
    const timeout = this.#options.upgradeDrainTimeout ?? 30_000

    if (this.#activeSockets.size > 0 && timeout > 0) {
      const { promise, resolve } = Promise.withResolvers<void>()
      this.#onSocketsEmpty = resolve
      await executeWithTimeout(promise, timeout)
      this.#onSocketsEmpty = null
    }

    for (const socket of this.#activeSockets) {
      socket.destroy(new Error('server closed'))
    }

    this.#activeSockets.clear()
  }

  // The bodies in transit need the peer ports for their signals, so the ports are closed after them. A body
  // that does not end in time is cut off.
  async #drainBodies (): Promise<void> {
    const timeout = this.#options.bodyDrainTimeout ?? 30_000

    if (timeout > 0) {
      const waits = Array.from(this.#bodies.values(), bodies => bodies.idle())
      await executeWithTimeout(Promise.all(waits), timeout)
    }
  }

  #closePeers (): void {
    for (const [port, interceptorId] of this.#peers) {
      const diagnostics = this.#peerDiagnostics(interceptorId)
      this.#peers.delete(port)

      try {
        port.postMessage({ type: Message.PEER_DISCONNECT })
      } finally {
        port.close()
        if (channels.peerDisconnect.hasSubscribers) {
          channels.peerDisconnect.publish(diagnostics)
        }
      }
    }

    this.#peers.clear()
  }

  async #drainAndClose (): Promise<void> {
    try {
      await this.#drainPeers()
      for (const message of this.#pendingUpgrades.splice(0)) {
        if (this.#isMessageRejected(message, this.#peerForMessage(message))) {
          this.#rejectUpgradeInBand(message, 503, 'Service Unavailable')
        } else {
          this.#handleUpgrade(message)
        }
      }
      await this.#queue.drained()
      await Promise.allSettled(this.#activeRequests)
      await this.#drainBodies()
      await this.#drainSockets()
    } finally {
      try {
        this.#closePeers()
      } finally {
        this.#port.close()
        this.#draining = false
        process.off('workerMessage', this.#boundWorkerMessageListener)
      }
    }
  }

  #getMode (): MeshServer['mode'] {
    return typeof this.#server === 'string' || this.#server instanceof URL ? 'tcp' : 'thread'
  }

  #getAddress (): string | undefined {
    return typeof this.#server === 'string' || this.#server instanceof URL ? String(this.#server) : undefined
  }

  #onCoordinatorMessage (value: unknown): void {
    const message = value as { type?: string }

    switch (message.type) {
      case Message.PAUSE:
        this.pause()
        break
      case Message.RESUME:
        this.resume()
        break
      case Message.CLOSE:
        this.close().catch(error => runHooks(this.#hooks.onError, null, null, error as Error))
        break
      case Message.MESH_APPLIED: {
        const operation = this.#operations.get((message as { operationId: string }).operationId)
        operation?.resolve()
        break
      }
      case Message.OPERATION_ERROR: {
        const operation = this.#operations.get((message as OperationErrorMessage).operationId)
        operation?.reject((message as OperationErrorMessage).error)
        break
      }
    }
  }

  #onPeerMessage (port: MessagePort, value: unknown): void {
    const message = value as { type?: string }

    if (this.#bodies.get(port)?.handle(message)) {
      return
    }

    if (message.type === Message.PEER_DISCONNECT) {
      const interceptorId = this.#peers.get(port)
      if (!interceptorId) {
        return
      }

      this.#peers.delete(port)

      if (channels.peerDisconnect.hasSubscribers) {
        channels.peerDisconnect.publish(this.#peerDiagnostics(interceptorId))
      }

      port.close()
      return
    }

    if (message.type === Message.PEER_DRAIN_ACK) {
      this.#peerDrainBoundaries.set(port, (value as { lastDispatchIndex?: number }).lastDispatchIndex ?? 0)
      this.#peerDrainResolvers.get(port)?.()
      this.#peerDrainResolvers.delete(port)
      return
    }

    if (message.type === Message.UPGRADE) {
      // Upgrades bypass the request queue: it exists for fairness of
      // short-lived work, and a long-lived connection would distort it.
      const upgrade = value as UpgradeMessage
      if (this.#closed) {
        this.#pendingUpgrades.push(upgrade)
      } else {
        this.#handleUpgrade(upgrade)
      }
      return
    }

    if (message.type !== Message.REQUEST) {
      return
    }

    this.#queue.push({
      port,
      message: value as RequestMessage,
      rejected: this.#closed,
      waitForDrain: this.#closed
    })
    this.#updateRef()
  }

  async #drainPeers (): Promise<void> {
    const waits: Promise<void>[] = []

    for (const port of this.#peers.keys()) {
      const { promise, resolve } = Promise.withResolvers<void>()
      this.#peerDrainPromises.set(port, promise)
      this.#peerDrainResolvers.set(port, resolve)
      waits.push(promise)

      try {
        port.postMessage({ type: Message.PEER_DRAIN })
      } catch {
        resolve()
      }
    }

    const result = await executeWithTimeout(Promise.all(waits), 1000)
    if (result === kTimeout) {
      for (const resolve of this.#peerDrainResolvers.values()) {
        resolve()
      }
      this.#peerDrainResolvers.clear()
    }
  }

  #peerForMessage (message: RequestMessage | UpgradeMessage): MessagePort | undefined {
    for (const [port, interceptorId] of this.#peers) {
      if (interceptorId === message.interceptorId) {
        return port
      }
    }
  }

  #isMessageRejected (message: RequestMessage | UpgradeMessage, port: MessagePort | undefined): boolean {
    if (!this.#closed) {
      return false
    }

    const boundary = port ? this.#peerDrainBoundaries.get(port) : undefined
    return boundary === undefined || message.dispatchIndex > boundary
  }

  #peerDiagnostics (interceptorId: string): Record<string, unknown> {
    return {
      meshId: this.#options.meshId,
      origin: this.#origin,
      interceptorId,
      serverId: this.serverId,
      role: 'server',
      threadId
    }
  }

  #handleUpgrade (message: UpgradeMessage): void {
    if (this.#closed || this.#state !== 'available' || !this.#server || this.#getMode() === 'tcp') {
      this.#rejectUpgradeInBand(message, 503, 'Service Unavailable')
      return
    }

    const emitter = this.#resolveUpgradeEmitter()

    if (!emitter) {
      this.#rejectUpgradeInBand(message, 501, 'Not Implemented')
      return
    }

    const socket = new FakeSocket({ port: message.socketPort })
    // Guard against 'error' with no listeners attached yet, which would
    // otherwise crash the thread; upgrade consumers add their own listeners.
    socket.on('error', () => {})
    this.#activeSockets.add(socket)
    socket.on('close', () => {
      this.#activeSockets.delete(socket)

      if (this.#activeSockets.size === 0) {
        this.#onSocketsEmpty?.()
      }

      if (channels.serverUpgradeClosed.hasSubscribers) {
        channels.serverUpgradeClosed.publish(this.#upgradeDiagnostics(message))
      }
    })

    const headers: Record<string, string | string[]> = {
      connection: 'Upgrade',
      upgrade: message.protocol
    }

    for (const [name, value] of Object.entries(message.headers)) {
      if (value !== undefined && value !== null) {
        headers[name.toLowerCase()] = Array.isArray(value) ? value : String(value)
      }
    }

    const req = buildFakeRequest(message.method, message.path, headers, socket)
    const head = message.head
      ? Buffer.from(message.head.buffer, message.head.byteOffset, message.head.byteLength)
      : Buffer.alloc(0)

    if (channels.serverUpgradeStart.hasSubscribers) {
      channels.serverUpgradeStart.publish({ ...this.#upgradeDiagnostics(message), request: req, server: this.#server })
    }

    try {
      runHooks(this.#hooks.onRequest, req)
      emitter(req, socket, head)
    } catch (error) {
      runHooks(this.#hooks.onError, req, null, error as Error)
      socket.destroy(error as Error)
    }
  }

  #upgradeDiagnostics (message: UpgradeMessage): Record<string, unknown> {
    return {
      meshId: this.#options.meshId,
      origin: this.#origin,
      interceptorId: message.interceptorId,
      serverId: this.serverId,
      method: message.method,
      path: message.path
    }
  }

  #resolveUpgradeEmitter (): ((req: FakeIncomingMessage, socket: FakeSocket, head: Buffer) => void) | null {
    if (this.#options.upgrade) {
      return this.#options.upgrade
    }

    const target = this.#server

    if (
      typeof target?.emit === 'function' &&
      typeof target?.listenerCount === 'function' &&
      target.listenerCount('upgrade') > 0
    ) {
      return (req, socket, head) => target.emit('upgrade', req, socket, head)
    }

    // Fastify exposes its http.Server (where @fastify/websocket listens) as .server.
    const inner = target?.server

    if (
      typeof inner?.emit === 'function' &&
      typeof inner?.listenerCount === 'function' &&
      inner.listenerCount('upgrade') > 0
    ) {
      return (req, socket, head) => inner.emit('upgrade', req, socket, head)
    }

    return null
  }

  #rejectUpgradeInBand (message: UpgradeMessage, statusCode: number, statusMessage: string): void {
    if (channels.serverUpgradeReject.hasSubscribers) {
      channels.serverUpgradeReject.publish({ ...this.#upgradeDiagnostics(message), statusCode })
    }

    // The response travels through the socket port as raw HTTP bytes, the
    // same way a real server would answer before hanging up.
    const socket = new MessagePortDuplex({ port: message.socketPort })
    socket.on('error', () => {})
    socket.resume()
    // Hang up once the rejection has been flushed, like a real server would.
    socket.once('finish', () => socket.destroy())
    socket.end(`HTTP/1.1 ${statusCode} ${statusMessage}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`)
  }

  async #processQueuedRequest ({ port, message, rejected, waitForDrain }: QueuedRequest): Promise<void> {
    if (waitForDrain) {
      await this.#peerDrainPromises.get(port)
    }

    rejected = rejected || this.#isMessageRejected(message, port)
    const request = this.#handleRequest(port, message, rejected)
    this.#activeRequests.add(request)

    request
      .catch(error => {
        port.postMessage({ type: Message.ERROR, id: message.id, error })
      })
      .finally(() => {
        this.#activeRequests.delete(request)
      })

    await request
  }

  async #handleRequest (port: MessagePort, message: RequestMessage, rejected: boolean): Promise<void> {
    const bodies = this.#bodies.get(port)

    // The peer left while the request was queued: its streamed body cannot be read anymore.
    if (message.bodyRing !== undefined && !bodies) {
      return
    }

    if (rejected || (!this.#draining && this.#state !== 'available') || !this.#server || this.#getMode() === 'tcp') {
      if (message.bodyRing !== undefined) {
        bodies!.discard(message.id, message.bodyRing)
      }

      port.postMessage({
        type: Message.RESPONSE,
        id: message.id,
        statusCode: 503,
        statusMessage: 'Service Unavailable',
        headers: {},
        body: Buffer.alloc(0)
      })

      return
    }

    const body = message.bodyRing !== undefined ? bodies!.receive(message.id, message.bodyRing) : message.body
    const headers: Record<string, string | string[] | number> = {}

    for (const [key, value] of Object.entries(message.headers)) {
      if (value !== undefined && value !== null) {
        headers[key] = value
      }
    }

    const req = {
      method: message.method,
      url: message.path,
      headers,
      query: message.query,
      // The body was cloned or transferred for this thread: wrap it, do not copy it
      body: !Buffer.isBuffer(body) && body instanceof Uint8Array
        ? Buffer.from(body.buffer, body.byteOffset, body.byteLength)
        : body,
      payloadAsStream: true
    }

    if (channels.serverRequestStart.hasSubscribers) {
      channels.serverRequestStart.publish({ request: req, server: this.#server })
    }

    await new Promise<void>(resolve => {
      let completed = false
      const next = () => {
        const onInject = async (error: Error | undefined, res: any) => {
          if (completed) {
            return
          }
          completed = true

          if (error) {
            runHooks(this.#hooks.onError, req, res, error)
            port.postMessage({ type: Message.ERROR, id: message.id, error })
            resolve()
            return
          }

          try {
            runHooks(this.#hooks.onResponse, req, res)
            await this.#sendResponse(port, message.id, res)
            if (channels.serverResponseFinish.hasSubscribers) {
              channels.serverResponseFinish.publish({ request: req, response: res, server: this.#server })
            }
          } catch (error) {
            runHooks(this.#hooks.onError, req, res, error as Error)
            port.postMessage({ type: Message.ERROR, id: message.id, error })
          }
          resolve()
        }

        if (typeof this.#server?.inject === 'function') {
          this.#server.inject(req, onInject)
        } else if (typeof this.#server !== 'function' && typeof this.#server?.emit === 'function') {
          // http.Server-like targets: replay the request through their
          // 'request' listeners, which light-my-request cannot do directly.
          const target = this.#server
          inject((request: any, response: any) => target.emit('request', request, response), req as any, onInject)
        } else {
          inject(this.#server, req as any, onInject)
        }
      }

      runHooks(this.#hooks.onRequest, req)
      next()
    })
  }

  #onWorkerMessage (value: unknown): void {
    const message = value as Partial<PeerConnectMessage>
    if (message?.type !== Message.PEER_CONNECT || message.serverId !== this.serverId || !message.port) {
      return
    }

    this.addPeer(message.port, message.interceptorId)
  }

  async #sendResponse (port: MessagePort, id: string, res: any): Promise<void> {
    const headers = res.headers ?? {}
    const message: ResponseMessage = {
      type: Message.RESPONSE,
      id,
      statusCode: res.statusCode,
      statusMessage: res.statusMessage,
      headers
    }
    const contentLength = headers['content-length']
    const length = contentLength === undefined ? undefined : Number(contentLength)
    const transferList: ArrayBuffer[] = []

    if (length !== undefined && length >= 0 && length < MAX_BODY) {
      message.body = packBody(await this.#collectBody(res.stream()), transferList)
    } else {
      const bodies = this.#bodies.get(port)

      // The peer left while the request was running: nobody is waiting for the response.
      if (!bodies) {
        res.stream().destroy()
        return
      }

      message.bodyRing = bodies.send(id, res.stream())
    }

    port.postMessage(message, transferList)
  }

  async #collectBody (stream: Readable): Promise<Buffer[]> {
    const chunks: Buffer[] = []

    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }

    return chunks
  }
}

export function createServer (options: ServerOptions): Server {
  return new Server(options)
}
