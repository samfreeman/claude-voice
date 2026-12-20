// A small Chrome DevTools Protocol client over Node's own WebSocket: no dependencies, like the rest of the agent.
// One connection to the browser; pages and frames are reached through flat sessions (Target.attachToTarget with flatten).

export type CdpListener = (method: string, params: Record<string, unknown>, sessionId?: string) => void

interface Pending {
	resolve: (value: unknown) => void
	reject: (error: Error) => void
	method: string
	timer: ReturnType<typeof setTimeout>
}

export class CdpError extends Error {}

export class Cdp {
	private socket: WebSocket
	private nextId = 1
	private pending = new Map<number, Pending>()
	private listeners = new Set<CdpListener>()
	closed = false

	private constructor(socket: WebSocket) {
		this.socket = socket
		socket.addEventListener('message', event => this.receive(String(event.data)))
		socket.addEventListener('close', () => {
			this.closed = true
			for (const [, p] of this.pending) {
				clearTimeout(p.timer)
				p.reject(new CdpError(`The browser connection closed during ${p.method}.`))
			}
			this.pending.clear()
		})
	}

	static connect(url: string, timeoutMs = 10_000) {
		return new Promise<Cdp>((resolve, reject) => {
			const socket = new WebSocket(url)
			const timer = setTimeout(() => {
				socket.close()
				reject(new CdpError(`Couldn't connect to the browser at ${url} within ${timeoutMs / 1000} seconds.`))
			}, timeoutMs)
			socket.addEventListener('open', () => {
				clearTimeout(timer)
				resolve(new Cdp(socket))
			})
			socket.addEventListener('error', () => {
				clearTimeout(timer)
				reject(new CdpError(`Couldn't connect to the browser at ${url}.`))
			})
		})
	}

	send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000) {
		if (this.closed)
			return Promise.reject(new CdpError(`The browser connection is closed (${method}).`))
		const id = this.nextId++
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id)
				reject(new CdpError(`${method} got no answer from the browser within ${timeoutMs / 1000} seconds.`))
			}, timeoutMs)
			this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, method, timer })
			this.socket.send(JSON.stringify({ id, method, params, ...(sessionId == null ? {} : { sessionId }) }))
		})
	}

	on(listener: CdpListener) {
		this.listeners.add(listener)
		return () => {
			this.listeners.delete(listener)
		}
	}

	// Waits for the first event that matches, or undefined when the time runs out.
	waitFor(match: (method: string, params: Record<string, unknown>, sessionId?: string) => boolean, timeoutMs: number) {
		return new Promise<Record<string, unknown> | undefined>(resolve => {
			const timer = setTimeout(() => {
				off()
				resolve(undefined)
			}, timeoutMs)
			const off = this.on((method, params, sessionId) => {
				if (!match(method, params, sessionId))
					return
				clearTimeout(timer)
				off()
				resolve(params)
			})
		})
	}

	close() {
		this.socket.close()
	}

	private receive(text: string) {
		let message: { id?: number, result?: unknown, error?: { message: string }, method?: string, params?: Record<string, unknown>, sessionId?: string }
		try {
			message = JSON.parse(text)
		}
		catch {
			return
		}
		if (message.id != null) {
			const p = this.pending.get(message.id)
			if (p == null)
				return
			this.pending.delete(message.id)
			clearTimeout(p.timer)
			if (message.error != null)
				p.reject(new CdpError(`${p.method}: ${message.error.message}`))
			else
				p.resolve(message.result ?? {})
			return
		}
		if (message.method != null)
			for (const listener of [...this.listeners])
				try {
					listener(message.method, message.params ?? {}, message.sessionId)
				}
				catch {
					// A listener's failure never stops the others.
				}
	}
}
