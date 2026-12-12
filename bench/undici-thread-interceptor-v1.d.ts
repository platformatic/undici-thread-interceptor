// The v1 line is installed under an alias only as a benchmark baseline, and it ships no type declarations.
declare module 'undici-thread-interceptor-v1' {
  import type { MessagePort, Worker } from 'node:worker_threads'
  import type { Dispatcher } from 'undici'

  export interface ThreadInterceptorOptions {
    domain: string
  }

  export interface ThreadInterceptor extends Dispatcher.DispatcherComposeInterceptor {
    route (name: string, worker: Worker): Promise<void>
    close (): Promise<void>
  }

  export interface WireOptions {
    server: unknown
    port: MessagePort | null
  }

  export function createThreadInterceptor (options: ThreadInterceptorOptions): ThreadInterceptor
  export function wire (options: WireOptions): unknown
}
