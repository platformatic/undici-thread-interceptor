import type { MessagePort } from 'node:worker_threads'

export const MAX_BODY = 32 * 1024

export const Message = {
  COORDINATOR_CONNECT: 'undici-thread-interceptor.coordinator.connect',
  INTERCEPTOR_UPDATE: 'undici-thread-interceptor.interceptor.update',
  INTERCEPTOR_LEAVE: 'undici-thread-interceptor.interceptor.leave',
  SERVER_UPDATE: 'undici-thread-interceptor.server.update',
  SERVER_LEAVE: 'undici-thread-interceptor.server.leave',
  GET_MESH: 'undici-thread-interceptor.mesh.get',
  MESH: 'undici-thread-interceptor.mesh',
  MESH_ACK: 'undici-thread-interceptor.mesh.ack',
  MESH_APPLIED: 'undici-thread-interceptor.mesh.applied',
  OPERATION_ERROR: 'undici-thread-interceptor.operation.error',
  PAUSE: 'undici-thread-interceptor.pause',
  RESUME: 'undici-thread-interceptor.resume',
  CLOSE: 'undici-thread-interceptor.close',
  PEER_CONNECT: 'undici-thread-interceptor.peer.connect',
  PEER_DISCONNECT: 'undici-thread-interceptor.peer.disconnect',
  PEER_DRAIN: 'undici-thread-interceptor.peer.drain',
  PEER_DRAIN_ACK: 'undici-thread-interceptor.peer.drain.ack',
  REQUEST: 'undici-thread-interceptor.request',
  RESPONSE: 'undici-thread-interceptor.response',
  UPGRADE: 'undici-thread-interceptor.upgrade',
  BODY_RING: 'undici-thread-interceptor.body.ring',
  BODY_WAKE: 'undici-thread-interceptor.body.wake',
  BODY_RESUME: 'undici-thread-interceptor.body.resume',
  BODY_ABORT: 'undici-thread-interceptor.body.abort',
  BODY_ERROR: 'undici-thread-interceptor.body.error',
  ERROR: 'undici-thread-interceptor.error'
} as const

export type MessageLabel = keyof typeof Message
export type MessageValue = (typeof Message)[MessageLabel]

export type State = 'available' | 'paused' | 'closing' | 'closed'
export type Mode = 'thread' | 'tcp'

export type Role = 'interceptor' | 'server'

export interface ServerCapabilities {
  upgrade: boolean
}

interface BaseServer {
  serverId: string
  threadId: number
  origin: string
  state: State
  metadata?: unknown
  capabilities?: ServerCapabilities
}

export interface ThreadServer extends BaseServer {
  mode: 'thread'
}

export interface TcpServer extends BaseServer {
  mode: 'tcp'
  address: string
}

export type MeshServer = ThreadServer | TcpServer

export interface MeshInterceptor {
  interceptorId: string
  threadId: number
  metadata?: unknown
}

export interface MeshOrigin {
  origin: string
  servers: string[]
}

export interface Mesh {
  meshId: string
  version: number
  servers: Record<string, MeshServer>
  origins: Record<string, MeshOrigin>
  interceptors: Record<string, MeshInterceptor>
}

export interface CoordinatorConnectMessage {
  type: typeof Message.COORDINATOR_CONNECT
  operationId: string
  meshId: string
  role: Role
  metadata?: unknown
  interceptor?: {
    id: string
  }
  server?: {
    id: string
    origin: string
    state: State
    mode: Mode
    address?: string
    capabilities?: ServerCapabilities
  }
  threadId: number
  port: MessagePort
}

export interface MeshMessage {
  type: typeof Message.MESH
  operationId?: string
  mesh: Mesh
}

export interface MeshAckMessage {
  type: typeof Message.MESH_ACK
  operationId: string
}

export interface MeshAppliedMessage {
  type: typeof Message.MESH_APPLIED
  operationId: string
}

export interface OperationErrorMessage {
  type: typeof Message.OPERATION_ERROR
  operationId: string
  error: Error
  code?: string
}

export interface PeerConnectMessage {
  type: typeof Message.PEER_CONNECT
  meshId: string
  origin: string
  interceptorId: string
  serverId: string
  port: MessagePort
}

export interface RequestMessage {
  type: typeof Message.REQUEST
  id: string
  // Monotonic per-peer order used to separate pre-drain dispatches from new ones.
  dispatchIndex: number
  meshId: string
  interceptorId: string
  origin: string
  path: string
  method: string
  query?: Record<string, unknown>
  headers: Record<string, string | string[] | number | undefined>
  body?: Buffer | Uint8Array | string
  // Index of the ring, announced by the interceptor on this port, that carries a streamed body.
  bodyRing?: number
}

export interface ResponseMessage {
  type: typeof Message.RESPONSE
  id: string
  statusCode: number
  statusMessage?: string
  headers?: Record<string, string | string[] | number | undefined>
  body?: Buffer | Uint8Array | string
  // Index of the ring, announced by the server on this port, that carries a streamed body.
  bodyRing?: number
}

// Shares a ring the sender will write bodies to, or without a buffer tells the receiver to forget it.
export interface BodyRingMessage {
  type: typeof Message.BODY_RING
  index: number
  buffer?: SharedArrayBuffer
}

// BODY_WAKE goes to the reader of a body and BODY_RESUME to its writer, when they sleep on the ring.
// BODY_ABORT tells the writer that the reader gave up and BODY_ERROR tells the reader that the writer failed.
// A request and its response share the id: the role of the receiver tells which body is meant. BODY_ERROR
// also carries the index of the ring, for a reader that does not exist yet.
export interface BodySignalMessage {
  type:
    | typeof Message.BODY_WAKE
    | typeof Message.BODY_RESUME
    | typeof Message.BODY_ABORT
    | typeof Message.BODY_ERROR
  id: string
  index?: number
  error?: Error
}

export interface UpgradeMessage {
  type: typeof Message.UPGRADE
  id: string
  // Shares the request ordering space so upgrades participate in shutdown draining.
  dispatchIndex: number
  meshId: string
  interceptorId: string
  origin: string
  path: string
  method: string
  // Value of the upgrade dispatch option, e.g. 'websocket'. Restored as the
  // upgrade request header on the server side, since undici only adds the
  // connection/upgrade headers at wire-write time.
  protocol: string
  headers: Record<string, string | string[] | number | undefined>
  // Bytes received after the request head, per the http.Server 'upgrade'
  // event contract. Always empty for WebSocket clients.
  head?: Uint8Array
  // Transferred port carrying the connection's raw bytes in both directions.
  // The handshake response travels in-band through this port as HTTP bytes.
  socketPort: MessagePort
}

export interface PeerDrainAckMessage {
  type: typeof Message.PEER_DRAIN_ACK
  // Highest dispatchIndex sent before this peer entered the draining state.
  lastDispatchIndex: number
}

export interface ErrorMessage {
  type: typeof Message.ERROR
  id: string
  error: Error
}

export function prepareMesh (meshId: string): Mesh {
  return {
    meshId,
    version: 0,
    servers: {},
    origins: {},
    interceptors: {}
  }
}
