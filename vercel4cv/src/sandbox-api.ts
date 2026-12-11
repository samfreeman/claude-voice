// A small client for Vercel's Sandbox REST API: only the calls this server needs.
// Shapes follow @vercel/sandbox 5.3.0's own api-client and validators.

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>

export interface VercelConfig {
	token: string
	projectId: string
	teamId?: string
	baseUrl?: string
}

export interface Session {
	id: string
	status: string
	timeout: number
	startedAt?: number
	requestedAt: number
	region: string
	cwd: string
}

export interface Sandbox {
	name: string
	status: string
	currentSessionId: string
	persistent: boolean
	timeout?: number
}

export interface Route {
	url: string
	subdomain: string
	port: number
}

export interface SandboxAndSession {
	sandbox: Sandbox
	session: Session
	routes: Route[]
	resumed?: boolean
}

export interface Command {
	id: string
	name: string
	args: string[]
	cwd: string
	sessionId: string
	exitCode: number | null
	durationMs?: number
	startedAt: number
}

export interface LogLine {
	stream: 'stdout' | 'stderr'
	data: string
}

export class VercelError extends Error {
	constructor(readonly endpoint: string, readonly status: number, readonly detail: string) {
		super(`Vercel rejected ${endpoint} (${status}): ${detail}`)
	}
}

export class VercelClient {
	private readonly baseUrl: string

	constructor(private readonly fetchFn: FetchFn, private readonly config: VercelConfig) {
		this.baseUrl = config.baseUrl ?? 'https://api.vercel.com'
	}

	private url(path: string, query?: Record<string, string | undefined>) {
		const url = new URL(path, this.baseUrl)
		if (this.config.teamId)
			url.searchParams.set('teamId', this.config.teamId)
		for (const [key, value] of Object.entries(query ?? {}))
			if (value != undefined)
				url.searchParams.set(key, value)
		return url.toString()
	}

	private async send(path: string, init: RequestInit & { query?: Record<string, string | undefined> } = {}) {
		const { query, ...rest } = init
		const response = await this.fetchFn(
			this.url(path, query),
			{
				...rest,
				headers: {
					Authorization: `Bearer ${this.config.token}`,
					'Content-Type': 'application/json',
					...rest.headers
				}
			})
		if (!response.ok) {
			const text = await response.text().catch(() => '')
			throw new VercelError(`${rest.method ?? 'GET'} ${path}`, response.status, errorDetail(text) || response.statusText)
		}
		return response
	}

	private async json<T>(path: string, init?: RequestInit & { query?: Record<string, string | undefined> }) {
		const response = await this.send(path, init)
		return await response.json() as T
	}

	getSandbox(name: string, resume: boolean) {
		return this.json<SandboxAndSession>(
			`/v2/sandboxes/${encodeURIComponent(name)}`,
			{ query: { projectId: this.config.projectId, resume: String(resume) } })
	}

	extendTimeout(sessionId: string, durationMs: number) {
		return this.json<{ session: Session }>(
			`/v2/sandboxes/sessions/${sessionId}/extend-timeout`,
			{ method: 'POST', body: JSON.stringify({ duration: durationMs }) })
	}

	stopSession(sessionId: string) {
		return this.json<{ session: Session }>(
			`/v2/sandboxes/sessions/${sessionId}/stop`,
			{ method: 'POST' })
	}

	// Runs a command in wait mode, as @vercel/sandbox does: Vercel streams the started command, its output,
	// then the command again with its exit code. A command's exit code is only recorded by a waiting read:
	// started without one, a plain read of it reports exitCode null forever (seen on the real API, 2026-12-11).
	// signal stops reading early; the command keeps running.
	async *runCommand(sessionId: string, command: CommandRequest, signal?: AbortSignal): AsyncGenerator<CommandEvent> {
		const response = await this.send(
			`/v2/sandboxes/sessions/${sessionId}/cmd`,
			{ method: 'POST', body: JSON.stringify({ ...command, wait: true, logs: true }), signal })
		if (response.body == null)
			throw new VercelError(`POST /v2/sandboxes/sessions/${sessionId}/cmd`, response.status, 'no response body')
		let started = false
		for await (const record of jsonLines(response.body, signal)) {
			const value = record as { command?: Command, stream?: string, data?: unknown }
			if (value.command != undefined) {
				yield started
					? { type: 'finished', command: value.command }
					: { type: 'started', command: value.command }
				started = true
			}
			else
				yield* logLine(value)
		}
	}

	// wait: block until the command finishes (or signal aborts the read).
	getCommand(sessionId: string, commandId: string, options?: { wait?: boolean, signal?: AbortSignal }) {
		return this.json<{ command: Command }>(
			`/v2/sandboxes/sessions/${sessionId}/cmd/${commandId}`,
			{ query: { wait: options?.wait ? 'true' : undefined }, signal: options?.signal })
	}

	listCommands(sessionId: string) {
		return this.json<{ commands: Command[] }>(`/v2/sandboxes/sessions/${sessionId}/cmd`)
	}

	// Reads a file from the sandbox as bytes; null when it doesn't exist.
	async readFile(sessionId: string, path: string) {
		const response = await this.fetchFn(
			this.url(`/v2/sandboxes/sessions/${sessionId}/fs/read`),
			{
				method: 'POST',
				headers: { Authorization: `Bearer ${this.config.token}`, 'Content-Type': 'application/json' },
				body: JSON.stringify({ path })
			})
		if (response.status == 404)
			return null
		if (!response.ok) {
			const text = await response.text().catch(() => '')
			throw new VercelError(`POST /v2/sandboxes/sessions/${sessionId}/fs/read`, response.status, errorDetail(text) || response.statusText)
		}
		return new Uint8Array(await response.arrayBuffer())
	}

	// Streams a command's output. The stream ends when the command finishes,
	// so a read that reaches the end has every line. signal stops reading early;
	// it doesn't stop the command.
	async *logs(sessionId: string, commandId: string, signal?: AbortSignal): AsyncGenerator<LogLine> {
		const response = await this.send(`/v2/sandboxes/sessions/${sessionId}/cmd/${commandId}/logs`, { signal })
		if (response.body == null)
			return
		for await (const record of jsonLines(response.body, signal))
			for (const event of logLine(record as { stream?: string, data?: unknown }))
				yield { stream: event.stream, data: event.data }
	}
}

export interface CommandRequest {
	command: string
	args: string[]
	cwd?: string
	env?: Record<string, string>
	sudo?: boolean
}

export type CommandEvent =
	| { type: 'started', command: Command }
	| { type: 'finished', command: Command }
	| { type: 'log', stream: 'stdout' | 'stderr', data: string }

function* logLine(line: { stream?: string, data?: unknown }): Generator<{ type: 'log', stream: 'stdout' | 'stderr', data: string }> {
	if (line.stream == 'error') {
		const error = line.data as { code?: string, message?: string }
		throw new VercelError('command stream', 0, `${error.code ?? 'error'}: ${error.message ?? ''}`)
	}
	if (line.stream == 'stdout' || line.stream == 'stderr')
		yield { type: 'log', stream: line.stream, data: String(line.data) }
}

// Keeps Vercel's whole error, so flags like invalidToken name themselves.
function errorDetail(text: string) {
	try {
		const body = JSON.parse(text) as { error?: Record<string, unknown> & { code?: string, message?: string } }
		if (body.error != null) {
			const { code, message, ...rest } = body.error
			const extra = Object.keys(rest).length == 0 ? '' : ` ${JSON.stringify(rest)}`
			return [code, message].filter(Boolean).join(': ') + extra
		}
	}
	catch {
	}
	return text.slice(0, 500)
}

async function* jsonLines(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
	const reader = body.getReader()
	const decoder = new TextDecoder()
	const onAbort = () => {
		reader.cancel().catch(() => {})
	}
	signal?.addEventListener('abort', onAbort, { once: true })
	let buffer = ''
	try {
		while (true) {
			if (signal?.aborted)
				return
			let read
			try {
				read = await reader.read()
			}
			catch (error) {
				if (signal?.aborted)
					return
				throw error
			}
			if (read.value != undefined)
				buffer += decoder.decode(read.value, { stream: true })
			let newline = buffer.indexOf('\n')
			while (newline >= 0) {
				const line = buffer.slice(0, newline).trim()
				buffer = buffer.slice(newline + 1)
				if (line != '')
					yield JSON.parse(line) as unknown
				newline = buffer.indexOf('\n')
			}
			if (read.done) {
				buffer += decoder.decode()
				if (buffer.trim() != '')
					yield JSON.parse(buffer) as unknown
				return
			}
		}
	}
	finally {
		signal?.removeEventListener('abort', onAbort)
		reader.releaseLock()
	}
}
