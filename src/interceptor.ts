import hyperid from 'hyperid'
import { AsyncResource } from 'node:async_hooks'
import { Agent as HttpAgent } from 'node:http'
import { connect as netConnect } from 'node:net'
import type { Duplex, Readable } from 'node:stream'
import type { MessagePort } from 'node:worker_threads'
import { MessageChannel, threadId } from 'node:worker_threads'
import type { Dispatcher } from 'undici'

import { BodyTransport } from './body-transport.ts'
import {
  channels,
  getWrappedRequest,
  kWrappedRequest,
  publishRequestHeaders,
  type PeerDiagnosticsPayload
} from './diagnostics.ts'
import { ConnectTimeoutError, NoAvailableTargetError, TargetChangedError } from './errors.ts'
import { FakeSocket } from './fake-socket.ts'
import {
  HttpRequestHeadParser,
  HttpResponseHeadParser,
  type ParsedRequestHead,
  type ParsedResponseHead
} from './http-head-parser.ts'
import { MessagePortDuplex, packBody, toBufferChunk } from './message-port-streams.ts'
import {
  Message,
  type CoordinatorConnectMessage,
  type ErrorMessage,
  type Mesh,
  type MeshServer,
  type PeerConnectMessage,
  type RequestMessage,
  type ResponseMessage,
  type UpgradeMessage,
  type OperationErrorMessage
} from './protocol.ts'
import {
  createId,
  executeWithTimeout,
  kTimeout,
  normalizeHook,
  normalizeHooks,
  normalizeOrigin,
  runHooks,
  sanitizeHeaders,
  sendThreadMessage,
  type Hooks
} from './utils.ts'

// A server which can receive a request, as seen by the selectTarget hook
export type SelectableTarget = MeshServer & {
  // Requests sent by this interceptor to the server whose response has not ended yet
  readonly inflight: number
}

export type SelectTargetHook = (
  req: any,
  targets: SelectableTarget[],
  ctx: Record<PropertyKey, unknown>
) => SelectableTarget | null | undefined | void

export interface InterceptorOptions {
  meshId: string
  interceptorId?: string
  domain?: string
  connectTimeout?: number
  coordinatorThreadId?: number
  bootstrapTimeout?: number
  metadata?: unknown
  onRequest?: Hooks<(req: any, ctx: Record<PropertyKey, unknown>) => void>
  allowTarget?: Hooks<(req: any, target: MeshServer, ctx: Record<PropertyKey, unknown>) => boolean | void>
  selectTarget?: SelectTargetHook
  onResponse?: Hooks<(req: any, res: any, ctx: Record<PropertyKey, unknown>) => void>
  onResponseEnd?: Hooks<(req: any, res: any, ctx: Record<PropertyKey, unknown>) => void>
  onError?: Hooks<(req: any, res: any, ctx: Record<PropertyKey, unknown>, error: Error) => void>
}

interface InterceptorHooks {
  onRequest: Array<(req: any, ctx: Record<PropertyKey, unknown>) => void>
  allowTarget: Array<(req: any, target: MeshServer, ctx: Record<PropertyKey, unknown>) => boolean | void>
  onResponse: Array<(req: any, res: any, ctx: Record<PropertyKey, unknown>) => void>
  onResponseEnd: Array<(req: any, res: any, ctx: Record<PropertyKey, unknown>) => void>
  onError: Array<(req: any, res: any, ctx: Record<PropertyKey, unknown>, error: Error) => void>
}

export interface InterceptorFunction extends Dispatcher.DispatcherComposeInterceptor {
  interceptorId: string
  ready: Promise<void>
  close: () => Promise<void>
  ref: () => InterceptorFunction
  unref: () => InterceptorFunction
  updateMetadata: (metadata: unknown) => Promise<void>
  getMesh: () => Mesh | null
  createUpgradeAgent: () => HttpAgent
}

type Dispatch = Dispatcher.Dispatch
type DispatchOptions = Dispatcher.DispatchOptions
type DispatchHandler = Dispatcher.DispatchHandler

interface TargetLoad {
  inflight: number
}

interface PendingRequest {
  id: string
  // Carries the streamed bodies of the peer the request was sent to.
  bodies: BodyTransport
  request: DispatchOptions
  handler: DispatchHandler
  context: Record<PropertyKey, unknown>
  controller: any
  resolve: () => void
  reject: (error: Error) => void
  onMessage: (value: unknown) => void
  pauseResponse?: () => void
  resumeResponse?: () => void
  abortResponse?: (reason: Error) => void
}

interface Peer {
  serverId: string
  port: MessagePort
  bodies: BodyTransport
  pending: Map<string, PendingRequest>
  tunnels: Set<MessagePortDuplex>
  closed: boolean
  diagnostics: PeerDiagnosticsPayload
  // Highest dispatchIndex assigned to a message sent on this peer.
  lastDispatchIndex: number
  draining: boolean
}

interface UpgradeController {
  aborted: boolean
  paused: boolean
  reason: Error | null
  // Undici's fetch layer builds the response HeadersList exclusively from
  // controller.rawHeaders, so the parsed head must be exposed here.
  rawHeaders: Buffer[] | null
  abort: (reason: Error) => void
  pause: () => void
  resume: () => void
}

class HookHandler {
  #handler: DispatchHandler
  #hooks: InterceptorHooks
  #request: DispatchOptions
  #context: Record<PropertyKey, unknown>
  #statusCode: number | undefined
  #onComplete?: () => void

  constructor (
    handler: DispatchHandler,
    hooks: InterceptorHooks,
    request: DispatchOptions,
    context: Record<PropertyKey, unknown>,
    onComplete?: () => void
  ) {
    this.#handler = handler
    this.#hooks = hooks
    this.#request = request
    this.#context = context
    this.#onComplete = onComplete
  }

  onRequestStart (controller: any, context: any): void {
    this.#handler.onRequestStart?.(controller, context)
  }

  onResponseStart (controller: any, statusCode: number, headers: any, statusMessage?: string): void {
    this.#statusCode = statusCode
    const response = { statusCode, headers, statusMessage }
    runHooks(this.#hooks.onResponse, this.#request, response, this.#context)
    this.#handler.onResponseStart?.(controller, statusCode, headers, statusMessage)
  }

  onResponseData (controller: any, chunk: Buffer): void {
    this.#handler.onResponseData?.(controller, chunk)
  }

  onResponseEnd (controller: any, trailers: any): void {
    try {
      runHooks(this.#hooks.onResponseEnd, this.#request, { statusCode: this.#statusCode }, this.#context)
      this.#handler.onResponseEnd?.(controller, trailers)
    } finally {
      this.#onComplete?.()
    }
  }

  onResponseError (controller: any, error: Error): void {
    try {
      runHooks(this.#hooks.onError, this.#request, null, this.#context, error)
      this.#handler.onResponseError?.(controller, error)
    } finally {
      this.#onComplete?.()
    }
  }

  onRequestUpgrade (controller: any, statusCode: number, headers: any, socket: any): void {
    try {
      runHooks(this.#hooks.onResponse, this.#request, { statusCode, headers }, this.#context)
      this.#handler.onRequestUpgrade?.(controller, statusCode, headers, socket)
    } finally {
      this.#onComplete?.()
    }
  }
}

function toRawHeaders (headers: ResponseMessage['headers']): Buffer[] {
  const rawHeaders: Buffer[] = []

  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value === undefined) {
      continue
    }

    for (const entry of Array.isArray(value) ? value : [value]) {
      rawHeaders.push(Buffer.from(name), Buffer.from(String(entry)))
    }
  }

  return rawHeaders
}

function respondInBand (port: MessagePort, statusCode: number, statusMessage: string): void {
  port.postMessage({
    chunks: [Buffer.from(`HTTP/1.1 ${statusCode} ${statusMessage}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`)]
  })
  port.postMessage({ fin: true })
  setImmediate(() => port.close())
}

function noop (): void {}

function createTarget (server: MeshServer, load: TargetLoad): SelectableTarget {
  return Object.defineProperty({ ...server }, 'inflight', {
    enumerable: true,
    get: () => load.inflight
  }) as SelectableTarget
}

function isStreamBody (body: unknown): body is Readable {
  return (
    typeof (body as Readable)?.pipe === 'function' ||
    typeof (body as AsyncIterable<unknown>)?.[Symbol.asyncIterator] === 'function'
  )
}

export function createInterceptor (options: InterceptorOptions): InterceptorFunction {
  return new Interceptor(options).asFunction()
}

export class Interceptor {
  readonly interceptorId: string
  readonly ready: Promise<void>

  #options: InterceptorOptions
  #hooks: InterceptorHooks
  #selectTarget?: SelectTargetHook
  #domain?: string
  #connectTimeout: number
  #port: MessagePort
  #mesh: Mesh | null
  #cursors: Map<string, number>
  // The in-flight requests of each server, by server id. Requests hold their entry, so one can be dropped at any time.
  #loads = new Map<string, TargetLoad>()
  // What the selectTarget hook receives. The map is rebuilt for each mesh snapshot, the lists for each request.
  #targets = new Map<string, SelectableTarget>()
  #candidateServers: MeshServer[] = []
  #candidateTargets: SelectableTarget[] = []
  #peers: Map<string, Peer>
  #requestId: () => string
  #closed: boolean
  #operations: Map<string, { resolve: () => void; reject: (error: Error) => void }>
  #closePromise: Promise<void> | null
  #controlPortClosed: boolean
  #activeTcpRequests: Map<string, Set<Promise<void>>>
  #coordinatorAvailable: boolean
  #referenced = true
  #pendingDispatches = 0
  #peerPorts = new Map<MessagePort, BodyTransport>()

  constructor (options: InterceptorOptions) {
    this.#options = options
    this.#hooks = {
      onRequest: normalizeHooks(options.onRequest),
      allowTarget: normalizeHooks(options.allowTarget),
      onResponse: normalizeHooks(options.onResponse),
      onResponseEnd: normalizeHooks(options.onResponseEnd),
      onError: normalizeHooks(options.onError)
    }
    this.#selectTarget = normalizeHook(options.selectTarget)
    this.interceptorId = options.interceptorId ?? createId()
    this.#domain = options.domain?.toLowerCase()
    this.#connectTimeout = options.connectTimeout ?? 5000
    this.#mesh = null
    this.#cursors = new Map()
    this.#peers = new Map()
    this.#requestId = hyperid()
    this.#closed = false
    this.#operations = new Map()
    this.#closePromise = null
    this.#controlPortClosed = false
    this.#activeTcpRequests = new Map()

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

    const coordinatorThreadId = options.coordinatorThreadId ?? 0
    const bootstrapTimeout = options.bootstrapTimeout ?? 100
    const connectMessage: CoordinatorConnectMessage = {
      type: Message.COORDINATOR_CONNECT,
      operationId: '',
      meshId: options.meshId,
      role: 'interceptor' as const,
      threadId,
      port: channel.port2,
      metadata: options.metadata,
      interceptor: {
        id: this.interceptorId
      }
    }

    const operation = this.#createOperation()
    connectMessage.operationId = operation.operationId
    const transport = sendThreadMessage(coordinatorThreadId, connectMessage, [channel.port2], bootstrapTimeout)
    this.#coordinatorAvailable = coordinatorThreadId !== threadId || process.listenerCount('workerMessage') > 0
    this.ready = this.#coordinatorAvailable ? transport.then(() => operation.promise) : transport
    this.ready.catch(error => runHooks(this.#hooks.onError, null, null, {}, error as Error))
  }

  asFunction (): InterceptorFunction {
    const fn = ((dispatch: Dispatch): Dispatch => {
      return (opts: DispatchOptions, handler: DispatchHandler): boolean => this.dispatch(dispatch, opts, handler)
    }) as InterceptorFunction

    fn.interceptorId = this.interceptorId
    fn.ready = this.ready
    fn.close = this.close.bind(this)
    fn.ref = () => {
      this.ref()
      return fn
    }
    fn.unref = () => {
      this.unref()
      return fn
    }
    fn.updateMetadata = this.updateMetadata.bind(this)
    fn.getMesh = this.getMesh.bind(this)
    fn.createUpgradeAgent = this.createUpgradeAgent.bind(this)
    return fn
  }

  getMesh (): Mesh | null {
    return this.#mesh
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
    // The control port owns the reference for pending work, including TCP mesh convergence.
    const active = this.#referenced || this.#pendingDispatches > 0 || this.#operations.size > 0 ||
      this.#activeTcpRequests.size > 0 || this.#closePromise !== null
    this.#port[active ? 'ref' : 'unref']()
    for (const [port, bodies] of this.#peerPorts) {
      // The signals of a body in transit arrive on the port, which must not let the thread exit meanwhile.
      port[this.#referenced || bodies.active > 0 ? 'ref' : 'unref']()
    }
  }

  close (): Promise<void> {
    if (this.#closed) {
      return this.#closePromise ?? Promise.resolve()
    }

    this.#closed = true
    const operation = this.#createOperation()
    this.#port.postMessage({
      type: Message.INTERCEPTOR_LEAVE,
      operationId: operation.operationId,
      meshId: this.#options.meshId,
      interceptorId: this.interceptorId
    })

    const convergence = this.#controlPortClosed || !this.#coordinatorAvailable ? Promise.resolve() : operation.promise
    this.#closePromise = convergence.then(() => {
      this.#port.close()

      for (const peer of this.#peers.values()) {
        const disconnect = (): void => {
          peer.port.postMessage({ type: Message.PEER_DISCONNECT })
          peer.port.close()
        }

        // The bodies in transit need the port for their signals, so it outlives them.
        if (peer.bodies.active === 0) {
          disconnect()
        } else {
          peer.bodies.idle().then(disconnect)
        }
      }
    })
    return this.#closePromise
  }

  updateMetadata (metadata: unknown): Promise<void> {
    const operation = this.#createOperation()
    this.#port.postMessage({
      type: Message.INTERCEPTOR_UPDATE,
      operationId: operation.operationId,
      meshId: this.#options.meshId,
      interceptorId: this.interceptorId,
      metadata
    })
    return operation.promise
  }

  dispatch (dispatch: Dispatch, opts: DispatchOptions, handler: DispatchHandler): boolean {
    if (!opts.origin) {
      return dispatch(opts, handler)
    }

    /* c8 ignore next - else */
    const url = opts.origin instanceof URL ? opts.origin : new URL(opts.path, opts.origin)
    const key = normalizeOrigin(url)

    if (this.#domain === undefined || !url.hostname.toLowerCase().endsWith(this.#domain)) {
      return dispatch(opts, handler)
    }

    const meshOrigin = this.#mesh?.origins[key]
    if (!meshOrigin) {
      throw new NoAvailableTargetError(key)
    }

    if (opts.method === 'CONNECT') {
      throw new Error('CONNECT is not supported for mesh targets')
    }

    const context: Record<PropertyKey, unknown> = {}
    const request = {
      ...opts,
      headers: sanitizeHeaders(opts.headers as any, url.host)
    } as DispatchOptions
    runHooks(this.#hooks.onRequest, request, context)

    const server = this.#selectServer(key, meshOrigin.servers, request, context, Boolean(opts.upgrade))
    if (!server) {
      throw new NoAvailableTargetError(key)
    }

    if (server.mode === 'tcp') {
      const current = this.#currentServer(server, key, Boolean(opts.upgrade))
      if (!current) {
        const replacement = this.#selectServer(key, this.#mesh?.origins[key]?.servers ?? [], request, context, Boolean(opts.upgrade))
        if (!replacement) {
          throw new NoAvailableTargetError(key)
        }
        if (replacement.mode === 'thread') {
          this.#dispatchViaMessagePort(replacement, url, request, context, handler).catch(error => {
            this.#publishRequestError(request, context, error as Error)
            runHooks(this.#hooks.onError, request, null, context, error as Error)
            handler.onResponseError?.(null as any, error as Error)
          })
          return true
        }
        return this.#dispatchViaTcp(dispatch, replacement, request, context, handler)
      }
      return this.#dispatchViaTcp(
        dispatch,
        current as Extract<MeshServer, { mode: 'tcp' }>,
        request,
        context,
        handler
      )
    }

    if (opts.upgrade) {
      this.#dispatchUpgradeViaMessagePort(server, url, request, context, handler).catch(error => {
        this.#publishRequestError(request, context, error as Error)
        runHooks(this.#hooks.onError, request, null, context, error as Error)
        handler.onResponseError?.(null as any, error as Error)
      })

      return true
    }

    if (channels.requestCreate.hasSubscribers) {
      channels.requestCreate.publish({ request: getWrappedRequest(request, context) })
    }

    this.#dispatchViaMessagePort(server, url, request, context, handler).catch(error => {
      this.#publishRequestError(request, context, error as Error)
      runHooks(this.#hooks.onError, request, null, context, error as Error)
      handler.onResponseError?.(null as any, error as Error)
    })

    return true
  }

  #onCoordinatorMessage (value: unknown): void {
    const message = value as { type?: string; mesh?: Mesh; operationId?: string }

    if (message.type === Message.MESH_APPLIED) {
      this.#operations.get(message.operationId as string)?.resolve()
      return
    }

    if (message.type === Message.OPERATION_ERROR) {
      const operation = message as unknown as OperationErrorMessage
      const error = operation.error as Error & { code?: string }
      if (operation.code) {
        error.code = operation.code
      }
      this.#operations.get(operation.operationId)?.reject(error)
      return
    }

    /* c8 ignore next 3 - hard to test */
    if (message.type !== Message.MESH || !message.mesh) {
      return
    }

    /* c8 ignore next 3 - hard to test */
    let tcpDrain: Promise<void> | undefined
    if (!this.#mesh || message.mesh.version > this.#mesh.version) {
      tcpDrain = this.#captureTcpDrain(this.#mesh, message.mesh)
      this.#retireStalePeers(this.#mesh, message.mesh)
      this.#mesh = message.mesh
      this.#cursors.clear()
      this.#targets.clear()
      for (const serverId of this.#loads.keys()) {
        if (!message.mesh.servers[serverId]) {
          this.#loads.delete(serverId)
        }
      }
    }

    if (message.operationId) {
      const operationId = message.operationId
      const acknowledge = tcpDrain ?? Promise.resolve()
      acknowledge
        .then(() => {
          if (!this.#controlPortClosed) {
            this.#port.postMessage({ type: Message.MESH_ACK, operationId })
          }
        })
        .catch(error => runHooks(this.#hooks.onError, null, null, {}, error as Error))
    }
  }

  #captureTcpDrain (previous: Mesh | null, next: Mesh): Promise<void> | undefined {
    if (!previous) {
      return
    }

    const requests: Promise<void>[] = []
    for (const server of Object.values(previous.servers)) {
      if (server.mode !== 'tcp') {
        continue
      }

      const replacement = next.servers[server.serverId]
      if (replacement?.mode === 'tcp' && replacement.address === server.address) {
        continue
      }

      requests.push(...(this.#activeTcpRequests.get(server.serverId) ?? []))
    }

    return requests.length > 0 ? Promise.all(requests).then(() => {}) : undefined
  }

  #dispatchViaTcp (
    dispatch: Dispatch,
    server: Extract<MeshServer, { mode: 'tcp' }>,
    request: DispatchOptions,
    context: Record<PropertyKey, unknown>,
    handler: DispatchHandler
  ): boolean {
    const { promise, resolve } = Promise.withResolvers<void>()
    let requests = this.#activeTcpRequests.get(server.serverId)
    if (!requests) {
      requests = new Set()
      this.#activeTcpRequests.set(server.serverId, requests)
    }

    requests.add(promise)
    this.#updateRef()
    const untrack = this.#trackInflight(server.serverId)
    let completed = false
    const complete = (): void => {
      if (completed) {
        return
      }

      completed = true
      untrack()
      requests.delete(promise)
      if (requests.size === 0) {
        this.#activeTcpRequests.delete(server.serverId)
      }
      this.#updateRef()
      resolve()
    }

    try {
      return dispatch(
        { ...request, origin: server.address } as DispatchOptions,
        new HookHandler(handler, this.#hooks, request, context, complete)
      )
    } catch (error) {
      complete()
      throw error
    }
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

  #retireStalePeers (previous: Mesh | null, next: Mesh): void {
    if (!previous) {
      return
    }

    for (const [key, peer] of this.#peers) {
      const before = previous.servers[peer.serverId]
      const after = next.servers[peer.serverId]
      const changed =
        !after ||
        !before ||
        before.mode !== after.mode ||
        (before.mode === 'thread' && after.mode === 'thread' && before.threadId !== after.threadId) ||
        (before.mode === 'tcp' && after.mode === 'tcp' && before.address !== after.address)

      if (changed) {
        this.#peers.delete(key)
        peer.draining = true
      }
    }
  }

  #selectServer (
    origin: string,
    serverIds: string[],
    request: DispatchOptions,
    context: Record<PropertyKey, unknown>,
    needsUpgrade = false
  ): MeshServer | null {
    const cursor = this.#cursors.get(origin) ?? Math.floor(Math.random() * serverIds.length)
    const selectTarget = this.#selectTarget
    const servers = this.#candidateServers
    const targets = this.#candidateTargets
    servers.length = 0
    targets.length = 0

    for (let i = 0; i < serverIds.length; i++) {
      const index = (cursor + i) % serverIds.length
      const server = this.#mesh?.servers[serverIds[index]]

      if (
        server?.state !== 'available' ||
        (needsUpgrade && server.capabilities?.upgrade === false) ||
        !this.#isTargetAllowed(request, server, context)
      ) {
        continue
      }

      // The cursor always moves past the round-robin choice, whatever the hook then selects
      if (servers.length === 0) {
        this.#cursors.set(origin, (index + 1) % serverIds.length)
      }

      if (!selectTarget) {
        return server
      }

      servers.push(server)
      targets.push(this.#getTarget(server))
    }

    if (servers.length === 0) {
      return null
    }

    // Anything which is not one of the candidates selects the first one, which is the round-robin choice
    const selected = targets.indexOf(selectTarget!(request, targets, context) as SelectableTarget)
    return servers[selected === -1 ? 0 : selected]
  }

  #getTarget (server: MeshServer): SelectableTarget {
    let target = this.#targets.get(server.serverId)

    if (!target) {
      target = createTarget(server, this.#getLoad(server.serverId))
      this.#targets.set(server.serverId, target)
    }

    return target
  }

  #getLoad (serverId: string): TargetLoad {
    let load = this.#loads.get(serverId)

    if (!load) {
      load = { inflight: 0 }
      this.#loads.set(serverId, load)
    }

    return load
  }

  // Counts a request as in flight for a server. The returned function, which can be called
  // more than once, must be invoked when the response ends or the request fails. An upgrade
  // has no response body, so it stops counting when its handshake is answered.
  #trackInflight (serverId: string): () => void {
    // Nobody reads the counters without the hook
    if (!this.#selectTarget) {
      return noop
    }

    const load = this.#getLoad(serverId)
    let inflight = true
    load.inflight++

    return () => {
      if (inflight) {
        inflight = false
        load.inflight--
      }
    }
  }

  async #dispatchViaMessagePort (
    server: Extract<MeshServer, { mode: 'thread' }>,
    url: URL,
    request: DispatchOptions,
    context: Record<PropertyKey, unknown>,
    handler: DispatchHandler
  ): Promise<void> {
    this.#pendingDispatches++
    this.#updateRef()
    const untrack = this.#trackInflight(server.serverId)
    try {
      const peer = await this.#ensurePeerMessagePort(server)
      const current = this.#currentServer(server, server.origin)
      if (!current || current.mode !== 'thread') {
        const replacement = this.#selectServer(server.origin, this.#mesh?.origins[server.origin]?.servers ?? [], request, context)
        if (!replacement) {
          throw new NoAvailableTargetError(server.origin)
        }
        if (replacement.mode === 'tcp') {
          throw new TargetChangedError('Mesh target changed from thread to TCP during dispatch.')
        }
        return this.#dispatchViaMessagePort(replacement, url, request, context, handler)
      }
      const id = this.#requestId()
      const { promise: responsePromise, resolve, reject } = Promise.withResolvers<void>()

      const pending: PendingRequest = {
        id,
        bodies: peer.bodies,
        request,
        handler,
        context,
        controller: {
          aborted: false,
          paused: false,
          reason: null as Error | null,
          abort (reason: Error) {
            this.aborted = true
            this.reason = reason
            pending.abortResponse?.(reason)
          },
          pause () {
            this.paused = true
            pending.pauseResponse?.()
          },
          resume () {
            this.paused = false
            pending.resumeResponse?.()
          }
        },
        resolve,
        reject,
        onMessage: AsyncResource.bind((value: unknown) => this.#handlePeerMessage(pending, value))
      }
      peer.pending.set(id, pending)

      let responseTimeout: ReturnType<typeof setTimeout> | null = null
      if (this.#connectTimeout > 0) {
        responseTimeout = setTimeout(() => {
          peer.pending.delete(id)
          pending.reject(new ConnectTimeoutError(`Timeout while waiting for response from ${server.serverId}.`))
        }, this.#connectTimeout)
      }
      responseTimeout?.unref()

      const message: RequestMessage = {
        type: Message.REQUEST,
        id,
        dispatchIndex: ++peer.lastDispatchIndex,
        meshId: this.#options.meshId,
        interceptorId: this.interceptorId,
        origin: server.origin,
        path: url.pathname + url.search,
        method: request.method,
        headers: request.headers as Record<string, string | string[] | number | undefined>
      }
      const transferList: ArrayBuffer[] = []

      if (request.body) {
        if (isStreamBody(request.body)) {
          message.bodyRing = peer.bodies.send(id, request.body)
        } else if (request.body instanceof Uint8Array) {
          message.body = packBody([request.body], transferList)
        } else {
          message.body = request.body as RequestMessage['body']
        }
      }

      if ((request as any).query !== undefined) {
        message.query = (request as any).query
      }

      try {
        handler.onRequestStart?.(pending.controller as any, {})
        peer.port.postMessage(message, transferList)
        await responsePromise
      } catch (error) {
        peer.pending.delete(id)
        throw error
      } finally {
        if (responseTimeout !== null) {
          clearTimeout(responseTimeout)
        }
      }
    } finally {
      untrack()
      this.#pendingDispatches--
      this.#updateRef()
    }
  }

  async #dispatchUpgradeViaMessagePort (
    server: Extract<MeshServer, { mode: 'thread' }>,
    url: URL,
    request: DispatchOptions,
    context: Record<PropertyKey, unknown>,
    handler: DispatchHandler
  ): Promise<void> {
    this.#pendingDispatches++
    this.#updateRef()
    const untrack = this.#trackInflight(server.serverId)
    try {
      const selected = this.#currentServer(server, server.origin, true)
      if (!selected || selected.mode !== 'thread') {
        const replacement = this.#selectServer(server.origin, this.#mesh?.origins[server.origin]?.servers ?? [], request, context, true)
        if (!replacement || replacement.mode !== 'thread') {
          throw new NoAvailableTargetError(server.origin)
        }
        return this.#dispatchUpgradeViaMessagePort(replacement, url, request, context, handler)
      }

      const peer = await this.#ensurePeerMessagePort(server)
      const current = this.#currentServer(server, server.origin, true)
      if (!current || current.mode !== 'thread') {
        const replacement = this.#selectServer(server.origin, this.#mesh?.origins[server.origin]?.servers ?? [], request, context, true)
        if (!replacement || replacement.mode !== 'thread') {
          throw new NoAvailableTargetError(server.origin)
        }
        return this.#dispatchUpgradeViaMessagePort(replacement, url, request, context, handler)
      }
      const id = this.#requestId()
      const channel = new MessageChannel()
      const { promise, resolve, reject } = Promise.withResolvers<void>()

      const controller: UpgradeController = {
        aborted: false,
        paused: false,
        reason: null,
        rawHeaders: null,
        abort (reason: Error) {
          this.aborted = true
          this.reason = reason
        },
        pause () {
          this.paused = true
        },
        resume () {
          this.paused = false
        }
      }

      const parser = new HttpResponseHeadParser()
      let head: ParsedResponseHead | null = null
      let replaying = false
      let settled = false
      let responseTimeout: ReturnType<typeof setTimeout> | null = null

      const upgradeDiagnostics = {
        meshId: this.#options.meshId,
        origin: server.origin,
        interceptorId: this.interceptorId,
        serverId: server.serverId,
        method: request.method,
        path: url.pathname + url.search
      }

      const finish = (error?: Error): void => {
        if (settled) {
          return
        }

        settled = true
        peer.pending.delete(id)

        if (responseTimeout !== null) {
          clearTimeout(responseTimeout)
        }

        if (error) {
          channel.port1.close()
          reject(error)
        } else {
          resolve()
        }
      }

      const endReplay = (): void => {
        try {
          handler.onResponseEnd?.(controller as any, {})
        } catch (error) {
          finish(error as Error)
          return
        }

        runHooks(this.#hooks.onResponseEnd, request, { statusCode: head?.statusCode }, context)
        channel.port1.close()
        finish()
      }

      const onPortClose = (): void => {
        if (settled) {
          return
        }

        if (replaying) {
        // Connection-close terminated response body.
          endReplay()
        } else {
          finish(new Error('connection closed before response head'))
        }
      }

      const establish = (parsedHead: ParsedResponseHead, remainingChunks: unknown[]): void => {
        channel.port1.off('message', onPortMessage)
        channel.port1.off('close', onPortClose)

        const socket = new MessagePortDuplex({ port: channel.port1 })

        if (parsedHead.rest.length > 0) {
          socket.push(parsedHead.rest)
        }

        for (const chunk of remainingChunks) {
          socket.push(toBufferChunk(chunk))
        }

        peer.tunnels.add(socket)
        socket.on('close', () => {
          peer.tunnels.delete(socket)

          if (channels.upgradeClosed.hasSubscribers) {
            channels.upgradeClosed.publish({ ...upgradeDiagnostics })
          }
        })

        if (channels.upgradeEstablished.hasSubscribers) {
          channels.upgradeEstablished.publish({ ...upgradeDiagnostics, statusCode: parsedHead.statusCode })
        }

        controller.rawHeaders = parsedHead.rawHeaders
        runHooks(this.#hooks.onResponse, request, parsedHead, context)
        handler.onRequestUpgrade?.(controller as any, parsedHead.statusCode, parsedHead.headers as any, socket)
        finish()
      }

      const onPortMessage = (control: { chunks?: unknown[]; fin?: boolean; err?: Error }): void => {
        if (settled) {
          return
        }

        try {
          if (control.err) {
            finish(control.err)
            return
          }

          if (control.fin) {
            if (replaying) {
              endReplay()
            } else {
              finish(new Error('connection closed before response head'))
            }
            return
          }

          if (!Array.isArray(control.chunks)) {
            return
          }

          for (let i = 0; i < control.chunks.length; i++) {
            const raw = toBufferChunk(control.chunks[i])
            const buffer = typeof raw === 'string' ? Buffer.from(raw) : raw

            if (replaying) {
              handler.onResponseData?.(controller as any, buffer)
              continue
            }

            head = parser.feed(buffer)

            if (!head) {
              continue
            }

            controller.rawHeaders = head.rawHeaders

            if (responseTimeout !== null) {
              clearTimeout(responseTimeout)
              responseTimeout = null
            }

            peer.pending.delete(id)
            untrack()

            if (head.statusCode === 101) {
              establish(head, control.chunks.slice(i + 1))
              return
            }

            // Non-101 handshake rejection: replay it as a regular HTTP
            // response so it surfaces exactly like a network response would.
            replaying = true

            if (channels.upgradeRejected.hasSubscribers) {
              channels.upgradeRejected.publish({ ...upgradeDiagnostics, statusCode: head.statusCode })
            }

            runHooks(this.#hooks.onResponse, request, head, context)
            handler.onResponseStart?.(controller as any, head.statusCode, head.headers as any, head.statusMessage)

            if (head.rest.length > 0) {
              handler.onResponseData?.(controller as any, Buffer.from(head.rest))
            }
          }

          // Grant write credit so the server keeps sending head or body bytes.
          channel.port1.postMessage({ more: true })
        } catch (error) {
          finish(error as Error)
        }
      }

      channel.port1.on('message', onPortMessage)
      channel.port1.on('close', onPortClose)

      peer.pending.set(id, {
        request,
        handler,
        context,
        controller,
        resolve: () => finish(),
        reject: (error: Error) => finish(error),
        onMessage: AsyncResource.bind((value: unknown) => {
          const message = value as { type?: string }

          if (message.type === Message.ERROR) {
            finish((value as ErrorMessage).error)
          }
        })
      } as unknown as PendingRequest)

      if (this.#connectTimeout > 0) {
        responseTimeout = setTimeout(() => {
          finish(new ConnectTimeoutError(`Timeout while waiting for upgrade from ${server.serverId}.`))
        }, this.#connectTimeout)
        responseTimeout.unref()
      }

      const message: UpgradeMessage = {
        type: Message.UPGRADE,
        id,
        dispatchIndex: ++peer.lastDispatchIndex,
        meshId: this.#options.meshId,
        interceptorId: this.interceptorId,
        origin: server.origin,
        path: url.pathname + url.search,
        method: request.method,
        protocol: typeof request.upgrade === 'string' ? request.upgrade : 'websocket',
        headers: request.headers as Record<string, string | string[] | number | undefined>,
        socketPort: channel.port2
      }

      if (channels.upgradeStart.hasSubscribers) {
        channels.upgradeStart.publish({ ...upgradeDiagnostics })
      }

      handler.onRequestStart?.(controller as any, {})
      peer.port.postMessage(message, [channel.port2])
      await promise
    } finally {
      untrack()
      this.#pendingDispatches--
      this.#updateRef()
    }
  }

  /**
   * A node:http Agent that routes HTTP upgrade requests for mesh domains
   * through the mesh. This makes node:http-based WebSocket clients — most
   * notably the ws package, and therefore @fastify/http-proxy's WebSocket
   * proxying via wsClientOptions — work against mesh targets. Hosts outside
   * the configured domain fall back to a real TCP connection, so the agent
   * is safe to use for mixed upstreams.
   */
  createUpgradeAgent (): HttpAgent {
    const agent = new HttpAgent({ keepAlive: false })

    ;(agent as any).createConnection = (options: any, callback?: (err: Error | null, stream?: Duplex) => void) => {
      const socket = this.#createUpgradeConnection(options) ?? netConnect(options)

      if (callback) {
        callback(null, socket)
        return
      }

      return socket
    }

    return agent
  }

  #createUpgradeConnection (options: { host?: string }): Duplex | null {
    const hostname = String(options.host ?? '').toLowerCase()

    if (this.#domain === undefined || !hostname.endsWith(this.#domain)) {
      return null
    }

    const key = normalizeOrigin(hostname)

    if (!this.#mesh?.origins[key]) {
      throw new NoAvailableTargetError(key)
    }

    const channel = new MessageChannel()
    const clientSocket = new FakeSocket({ port: channel.port1 })
    const port = channel.port2
    const parser = new HttpRequestHeadParser()

    const onMessage = (control: { chunks?: unknown[]; fin?: boolean; err?: Error }): void => {
      if (control.err || control.fin) {
        port.off('message', onMessage)
        port.close()
        return
      }

      if (!Array.isArray(control.chunks)) {
        return
      }

      try {
        for (let i = 0; i < control.chunks.length; i++) {
          const raw = toBufferChunk(control.chunks[i])
          const head = parser.feed(typeof raw === 'string' ? Buffer.from(raw) : raw)

          if (!head) {
            continue
          }

          port.off('message', onMessage)

          const rest = Buffer.concat([
            head.rest,
            ...control.chunks.slice(i + 1).map(chunk => {
              const value = toBufferChunk(chunk)
              return typeof value === 'string' ? Buffer.from(value) : value
            })
          ])

          this.#routeAgentUpgrade(clientSocket, port, key, hostname, head, rest).catch(() => {
            respondInBand(port, 502, 'Bad Gateway')
          })

          return
        }

        // Head incomplete: grant write credit so node:http can keep writing.
        port.postMessage({ more: true })
      } catch {
        port.off('message', onMessage)
        respondInBand(port, 400, 'Bad Request')
      }
    }

    port.on('message', onMessage)
    return clientSocket
  }

  async #routeAgentUpgrade (
    clientSocket: FakeSocket,
    port: MessagePort,
    key: string,
    host: string,
    head: ParsedRequestHead,
    rest: Buffer
  ): Promise<void> {
    const upgradeHeader = head.headers.upgrade

    if (!upgradeHeader) {
      respondInBand(port, 501, 'Not Implemented')
      return
    }

    const request = {
      origin: `http://${host}`,
      method: head.method,
      path: head.path,
      headers: sanitizeHeaders(head.headers, host),
      upgrade: Array.isArray(upgradeHeader) ? upgradeHeader[0] : upgradeHeader
    }
    const context: Record<PropertyKey, unknown> = {}
    runHooks(this.#hooks.onRequest, request, context)

    const meshOrigin = this.#mesh?.origins[key]
    const server = meshOrigin
      ? this.#selectServer(key, meshOrigin.servers, request as unknown as DispatchOptions, context, true)
      : null

    if (!server) {
      respondInBand(port, 503, 'Service Unavailable')
      return
    }

    const untrack = this.#trackInflight(server.serverId)

    if (server.mode === 'tcp') {
      this.#spliceAgentUpgradeToTcp(port, server.address, head, rest, untrack)
      return
    }

    let peer: Peer
    try {
      peer = await this.#ensurePeerMessagePort(server)
    } catch (error) {
      untrack()
      throw error
    }

    const id = this.#requestId()

    const upgradeDiagnostics = {
      meshId: this.#options.meshId,
      origin: server.origin,
      interceptorId: this.interceptorId,
      serverId: server.serverId,
      method: head.method,
      path: head.path
    }

    peer.tunnels.add(clientSocket)
    clientSocket.on('close', () => {
      peer.tunnels.delete(clientSocket)

      if (channels.upgradeClosed.hasSubscribers) {
        channels.upgradeClosed.publish({ ...upgradeDiagnostics })
      }
    })

    let responseTimeout: ReturnType<typeof setTimeout> | null = null
    const settle = (): void => {
      untrack()
      peer.pending.delete(id)

      if (responseTimeout !== null) {
        clearTimeout(responseTimeout)
        responseTimeout = null
      }
    }

    // After the port transfer the response bytes flow straight to the
    // client, so the first readable data doubles as the "response started"
    // signal that disarms the timeout and the pending ERROR entry.
    clientSocket.once('data', settle)
    clientSocket.once('close', settle)

    peer.pending.set(id, {
      request,
      handler: {},
      context,
      controller: null,
      resolve: settle,
      reject: (error: Error) => {
        settle()
        clientSocket.destroy(error)
      },
      onMessage: AsyncResource.bind((value: unknown) => {
        const message = value as { type?: string }

        if (message.type === Message.ERROR) {
          settle()
          clientSocket.destroy((value as ErrorMessage).error)
        }
      })
    } as unknown as PendingRequest)

    if (this.#connectTimeout > 0) {
      responseTimeout = setTimeout(() => {
        settle()
        clientSocket.destroy(new ConnectTimeoutError(`Timeout while waiting for upgrade from ${server.serverId}.`))
      }, this.#connectTimeout)
      responseTimeout.unref()
    }

    const message: UpgradeMessage = {
      type: Message.UPGRADE,
      id,
      dispatchIndex: ++peer.lastDispatchIndex,
      meshId: this.#options.meshId,
      interceptorId: this.interceptorId,
      origin: server.origin,
      path: head.path,
      method: head.method,
      protocol: request.upgrade,
      headers: request.headers as Record<string, string | string[] | number | undefined>,
      socketPort: port
    }

    if (rest.length > 0) {
      message.head = rest
    }

    if (channels.upgradeStart.hasSubscribers) {
      channels.upgradeStart.publish({ ...upgradeDiagnostics })
    }

    // Transferring the port turns the client socket into a direct pipe to
    // the server thread; the handshake response and all frames flow through
    // without another hop in this thread.
    peer.port.postMessage(message, [port])
  }

  #spliceAgentUpgradeToTcp (
    port: MessagePort,
    address: string,
    head: ParsedRequestHead,
    rest: Buffer,
    untrack: () => void
  ): void {
    const url = new URL(address)
    const tcp = netConnect({ host: url.hostname, port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80) })
    const local = new MessagePortDuplex({ port })

    local.on('error', () => {})
    tcp.on('error', () => {})
    tcp.once('data', untrack)
    tcp.once('close', untrack)
    tcp.on('connect', () => {
      tcp.write(head.raw)

      if (rest.length > 0) {
        tcp.write(rest)
      }

      local.pipe(tcp)
      tcp.pipe(local)
    })
    tcp.on('close', () => local.destroy())
    local.on('close', () => tcp.destroy())
  }

  async #ensurePeerMessagePort (server: Extract<MeshServer, { mode: 'thread' }>): Promise<Peer> {
    const key = `${server.serverId}:${server.origin}`
    const existing = this.#peers.get(key)

    if (existing && !existing.closed && !existing.draining) {
      return existing
    }

    if (existing?.draining) {
      throw new Error('message port is draining')
    }

    if (this.#connectTimeout <= 0) {
      return this.#getPeerMessagePort(server.serverId, server.origin, server.threadId)
    }

    const peer = await executeWithTimeout(
      this.#getPeerMessagePort(server.serverId, server.origin, server.threadId),
      this.#connectTimeout,
      kTimeout
    )

    /* c8 ignore next 3 - hard to test */
    if (peer === kTimeout) {
      throw new ConnectTimeoutError(`Timeout while connecting to ${server.serverId}.`)
    }

    return peer
  }

  async #getPeerMessagePort (serverId: string, origin: string, serverThreadId: number): Promise<Peer> {
    const key = `${serverId}:${origin}`
    const channel = new MessageChannel()
    const diagnostics = {
      meshId: this.#options.meshId,
      origin,
      interceptorId: this.interceptorId,
      serverId,
      role: 'interceptor' as const,
      threadId
    }

    const peer: Peer = {
      serverId,
      port: channel.port1,
      bodies: new BodyTransport(channel.port1, () => this.#updateRef()),
      pending: new Map(),
      tunnels: new Set(),
      closed: false,
      diagnostics,
      lastDispatchIndex: 0,
      draining: false
    }
    this.#peers.set(key, peer)
    // Track ports only on peer connection and close, not on individual requests.
    // Retired peers can outlive their routing entry while existing requests finish.
    this.#peerPorts.set(channel.port1, peer.bodies)

    channel.port1.on('message', value => this.#onPeerMessage(peer, value))
    channel.port1.on('close', () => {
      this.#peerPorts.delete(channel.port1)
      peer.closed = true
      if (this.#peers.get(key) === peer) {
        this.#peers.delete(key)
      }

      if (channels.peerDisconnect.hasSubscribers) {
        channels.peerDisconnect.publish(diagnostics)
      }

      for (const pending of peer.pending.values()) {
        pending.reject(new Error('message port closed'))
      }

      peer.pending.clear()

      for (const tunnel of peer.tunnels) {
        tunnel.destroy(new Error('message port closed'))
      }

      peer.tunnels.clear()
      peer.bodies.destroy(new Error('message port closed'))
    })
    channel.port1.start()
    this.#updateRef()

    const connectMessage: PeerConnectMessage = {
      type: Message.PEER_CONNECT,
      meshId: this.#options.meshId,
      origin,
      interceptorId: this.interceptorId,
      serverId,
      port: channel.port2
    }

    await sendThreadMessage(
      serverThreadId,
      connectMessage,
      [channel.port2],
      this.#connectTimeout > 0 ? this.#connectTimeout : undefined
    )

    if (channels.peerConnect.hasSubscribers) {
      channels.peerConnect.publish(diagnostics)
    }

    return peer
  }

  #onPeerMessage (peer: Peer, value: unknown): void {
    const message = value as { type?: string; id?: string }

    if (peer.bodies.handle(message)) {
      return
    }

    if (message.type === Message.PEER_DRAIN) {
      peer.draining = true
      peer.port.postMessage({ type: Message.PEER_DRAIN_ACK, lastDispatchIndex: peer.lastDispatchIndex })
      return
    }

    if (!message.id) {
      return
    }

    const pending = peer.pending.get(message.id)
    if (!pending) {
      // A response that arrives after its request timed out has no consumer:
      // give up its body so the sending side stops writing it.
      if (message.type === Message.RESPONSE) {
        const { bodyRing } = value as ResponseMessage
        if (bodyRing !== undefined) {
          peer.bodies.discard(message.id, bodyRing)
        }
      }
      return
    }

    peer.pending.delete(message.id)
    pending.onMessage(value)
  }

  #handlePeerMessage (pending: PendingRequest, value: unknown): void {
    const message = value as { type?: string }

    if (message.type === Message.ERROR) {
      const error = (value as ErrorMessage).error
      this.#publishRequestError(pending.request, pending.context, error)

      runHooks(this.#hooks.onError, pending.request, null, pending.context, error)

      pending.handler.onResponseError?.(pending.controller, error)
      pending.resolve()

      return
    }

    if (message.type === Message.RESPONSE) {
      this.#handleResponse(pending, value as ResponseMessage)
    }
  }

  #handleResponse (pending: PendingRequest, response: ResponseMessage): void {
    pending.controller.rawHeaders = toRawHeaders(response.headers)
    publishRequestHeaders(pending.request, response, pending.context)
    runHooks(this.#hooks.onResponse, pending.request, response, pending.context)

    try {
      if (pending.controller.aborted) {
        this.#discardBody(pending, response)
        pending.handler.onResponseError?.(pending.controller, pending.controller.reason as Error)
        pending.resolve()
        return
      }

      pending.handler.onResponseStart?.(
        pending.controller as any,
        response.statusCode,
        response.headers as any,
        response.statusMessage
      )

      if (pending.controller.aborted) {
        this.#discardBody(pending, response)
        pending.handler.onResponseError?.(pending.controller, pending.controller.reason as Error)
        pending.resolve()
        return
      }
    } catch (error) {
      this.#discardBody(pending, response)
      this.#publishRequestError(pending.request, pending.context, error as Error)
      pending.handler.onResponseError?.(pending.controller, error as Error)
      pending.resolve()
      return
    }

    if (response.bodyRing !== undefined) {
      const body = pending.bodies.receive(pending.id, response.bodyRing)
      pending.pauseResponse = () => body.pause()
      pending.resumeResponse = () => body.resume()
      pending.abortResponse = reason => {
        // Tear down the body stream: this notifies the sending side, which
        // stops writing and can reuse the ring.
        body.destroy(reason)

        // The request is over, and no longer in flight. The body reports the error to the
        // handler only later, and not at all without a reason, which would keep it pending.
        pending.resolve()
      }

      body.on('data', (chunk: Buffer) => {
        try {
          pending.handler.onResponseData?.(pending.controller as any, chunk)
        } catch (error) {
          body.destroy()
          this.#publishRequestError(pending.request, pending.context, error as Error)
          pending.handler.onResponseError?.(pending.controller, error as Error)
          pending.resolve()
        }
      })

      body.on('end', () => {
        // The body is complete: a later abort must not tear down a stream whose
        // terminal event was already delivered.
        pending.abortResponse = undefined

        try {
          pending.handler.onResponseEnd?.(pending.controller as any, {})
        } catch (error) {
          this.#publishRequestError(pending.request, pending.context, error as Error)
          pending.handler.onResponseError?.(pending.controller, error as Error)
          pending.resolve()
          return
        }

        this.#finishResponse(pending, response)
      })

      body.on('error', error => {
        this.#publishRequestError(pending.request, pending.context, error)
        pending.handler.onResponseError?.(pending.controller as any, error)
        pending.resolve()
      })

      return
    }

    try {
      if (response.body !== undefined) {
        const body =
          typeof response.body === 'string'
            ? Buffer.from(response.body)
            : Buffer.from(response.body.buffer, response.body.byteOffset, response.body.byteLength)
        pending.handler.onResponseData?.(pending.controller as any, body)
      }

      pending.handler.onResponseEnd?.(pending.controller as any, {})
    } catch (error) {
      this.#publishRequestError(pending.request, pending.context, error as Error)
      pending.handler.onResponseError?.(pending.controller, error as Error)
      pending.resolve()
      return
    }

    this.#finishResponse(pending, response)
  }

  // Gives up the streamed body of a response nobody is going to read, so the sending side stops writing it.
  #discardBody (pending: PendingRequest, response: ResponseMessage): void {
    if (response.bodyRing !== undefined) {
      pending.bodies.discard(pending.id, response.bodyRing)
    }
  }

  #finishResponse (pending: PendingRequest, response: ResponseMessage): void {
    runHooks(this.#hooks.onResponseEnd, pending.request, response, pending.context)

    if (channels.requestTrailers.hasSubscribers && pending.context[kWrappedRequest]) {
      const wrappedRequest = pending.context[kWrappedRequest] as { completed?: boolean } | undefined

      if (wrappedRequest) {
        wrappedRequest.completed = true
        channels.requestTrailers.publish({ request: wrappedRequest, trailers: [] })
      }
    }

    pending.resolve()
  }

  #isTargetAllowed (request: DispatchOptions, target: MeshServer, context: Record<PropertyKey, unknown>): boolean {
    for (const hook of this.#hooks.allowTarget) {
      if (hook(request, target, context) === false) {
        return false
      }
    }

    return true
  }

  #currentServer (
    selected: MeshServer,
    origin: string,
    needsUpgrade = false
  ): MeshServer | null {
    const current = this.#mesh?.servers[selected.serverId]
    if (!current || current.state !== 'available' || current.origin !== origin || current.mode !== selected.mode) {
      return null
    }

    if (current.mode === 'thread' && selected.mode === 'thread' && current.threadId !== selected.threadId) {
      return null
    }

    if (current.mode === 'tcp' && selected.mode === 'tcp' && current.address !== selected.address) {
      return null
    }

    if (needsUpgrade && current.capabilities?.upgrade === false) {
      return null
    }

    return current
  }

  #publishRequestError (request: any, context: Record<PropertyKey, unknown>, error: Error): void {
    if (!channels.requestError.hasSubscribers) {
      return
    }

    channels.requestError.publish({ request: getWrappedRequest(request, context), error })
  }
}
