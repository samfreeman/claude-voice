import type { Command, Session } from '../src/sandbox-api'

interface FakeCommand extends Command {
	finalExitCode: number | null
	lines: { stream: string, data: string }[]
	hangs?: boolean
	waited: boolean
}

// An in-memory stand-in for the parts of Vercel's Sandbox API this server calls.
// It copies what the real API did on 2026-12-11: a plain read of a command reports exitCode null
// until something has read it with wait=true; a wait-mode POST streams the command, its output,
// then the command again with its exit code; a running command's log stream stays open.
export class FakeVercel {
	sessionStatus = 'stopped'
	sessionId = 'sbx_1'
	timeout = 5 * 60000
	startedAt = 1_000_000
	commands = new Map<string, FakeCommand>()
	requests: { method: string, url: URL, body?: unknown }[] = []
	nextOutput: { lines: { stream: string, data: string }[], exitCode: number | null, hangs?: boolean } = { lines: [], exitCode: 0 }
	files = new Map<string, Uint8Array>()
	screenshot?: Uint8Array
	routes = [{ url: 'https://sb-viewer.vercel.run', subdomain: 'sb-viewer', port: 8080 }]
	private count = 0

	session(): Session {
		return {
			id: this.sessionId,
			status: this.sessionStatus,
			timeout: this.timeout,
			startedAt: this.startedAt,
			requestedAt: this.startedAt,
			region: 'iad1',
			cwd: '/vercel/sandbox'
		}
	}

	private sandboxBody(resumed?: boolean) {
		return {
			sandbox: { name: 'vorhand', status: this.sessionStatus, currentSessionId: this.sessionId, persistent: true },
			session: this.session(),
			routes: this.routes,
			resumed
		}
	}

	private visible(cmd: FakeCommand): Command {
		return {
			id: cmd.id,
			name: cmd.name,
			args: cmd.args,
			cwd: cmd.cwd,
			sessionId: cmd.sessionId,
			startedAt: cmd.startedAt,
			exitCode: cmd.waited ? cmd.finalExitCode : null,
			durationMs: cmd.waited && cmd.finalExitCode != null ? 12 : undefined
		}
	}

	fetch = async (input: string, init?: RequestInit): Promise<Response> => {
		const url = new URL(input)
		const method = init?.method ?? 'GET'
		const body = typeof init?.body == 'string' ? JSON.parse(init.body) : undefined
		this.requests.push({ method, url, body })
		if (new Headers(init?.headers).get('Authorization') != 'Bearer test-token')
			return Response.json({ error: { code: 'forbidden', message: 'Not authorized', invalidToken: true } }, { status: 403 })
		const path = url.pathname
		if (path == '/v2/sandboxes/vorhand') {
			let resumed = false
			if (url.searchParams.get('resume') == 'true' && this.sessionStatus != 'running') {
				this.sessionId = `sbx_${++this.count + 1}`
				this.sessionStatus = 'running'
				resumed = true
			}
			return Response.json(this.sandboxBody(resumed))
		}
		const session = path.match(/^\/v2\/sandboxes\/sessions\/([^/]+)(\/.*)?$/)
		if (session == null)
			return Response.json({ error: { code: 'not_found', message: path } }, { status: 404 })
		const [, id, rest] = session
		if (rest == '/extend-timeout') {
			this.timeout += (body as { duration: number }).duration
			return Response.json({ session: this.session() })
		}
		if (rest == '/fs/read') {
			const wanted = (body as { path: string }).path
			// Each screenshot gets its own file name, so the fake serves its screenshot under any of them.
			const file = this.files.get(wanted) ?? (wanted.startsWith('/tmp/vercel4cv-shot-') ? this.screenshot : undefined)
			return file == undefined
				? Response.json({ error: { code: 'not_found', message: 'no such file' } }, { status: 404 })
				: new Response(file, { headers: { 'Content-Type': 'application/octet-stream' } })
		}
		if (rest == '/stop') {
			this.sessionStatus = 'stopped'
			return Response.json({ session: this.session() })
		}
		if (rest == '/cmd' && method == 'POST')
			return this.start(id, body as { command: string, args: string[], wait?: boolean }, init?.signal ?? undefined)
		if (rest == '/cmd')
			return Response.json({ commands: [...this.commands.values()].reverse().map(c => this.visible(c)) })
		const cmdMatch = rest?.match(/^\/cmd\/([^/]+)(\/logs)?$/)
		const cmd = cmdMatch == null ? undefined : this.commands.get(cmdMatch[1])
		if (cmd == undefined)
			return Response.json({ error: { code: 'not_found', message: 'no such command' } }, { status: 404 })
		if (cmdMatch?.[2] == '/logs')
			return this.stream(cmd.lines.map(l => JSON.stringify(l)), !!cmd.hangs, init?.signal ?? undefined)
		if (url.searchParams.get('wait') == 'true') {
			if (cmd.hangs)
				return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
			cmd.waited = true
		}
		return Response.json({ command: this.visible(cmd) })
	}

	private start(sessionId: string, request: { command: string, args: string[], wait?: boolean }, signal?: AbortSignal) {
		const cmd: FakeCommand = {
			id: `cmd_${++this.count}`,
			name: request.command,
			args: request.args,
			cwd: '/vercel/sandbox',
			sessionId,
			exitCode: null,
			startedAt: 2_000_000,
			finalExitCode: this.nextOutput.exitCode,
			lines: this.nextOutput.lines,
			hangs: this.nextOutput.hangs,
			waited: false
		}
		this.commands.set(cmd.id, cmd)
		if (!request.wait)
			return Response.json({ command: this.visible(cmd) })
		const records = [JSON.stringify({ command: this.visible(cmd) }), ...cmd.lines.map(l => JSON.stringify(l))]
		if (!cmd.hangs) {
			cmd.waited = true
			records.push(JSON.stringify({ command: this.visible(cmd) }))
		}
		return this.stream(records, !!cmd.hangs, signal)
	}

	private stream(records: string[], hangs: boolean, signal?: AbortSignal) {
		const encoder = new TextEncoder()
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const record of records)
					controller.enqueue(encoder.encode(record + '\n'))
				if (!hangs)
					controller.close()
				else
					signal?.addEventListener('abort', () => controller.error(new Error('aborted')))
			}
		})
		return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } })
	}
}
