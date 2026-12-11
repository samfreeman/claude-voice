import type { Command, Session } from '../src/sandbox-api'

// An in-memory stand-in for the parts of Vercel's Sandbox API this server calls.
export class FakeVercel {
	sessionStatus = 'stopped'
	sessionId = 'sbx_1'
	timeout = 5 * 60000
	startedAt = 1_000_000
	commands = new Map<string, Command & { lines: { stream: string, data: string }[], hangs?: boolean }>()
	requests: { method: string, url: URL, body?: unknown }[] = []
	nextOutput: { lines: { stream: string, data: string }[], exitCode: number | null, hangs?: boolean } = { lines: [], exitCode: 0 }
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

	files = new Map<string, Uint8Array>()
	routes = [{ url: 'https://sb-viewer.vercel.run', subdomain: 'sb-viewer', port: 8080 }]

	private sandboxBody(resumed?: boolean) {
		return {
			sandbox: { name: 'vorhand', status: this.sessionStatus, currentSessionId: this.sessionId, persistent: true },
			session: this.session(),
			routes: this.routes,
			resumed
		}
	}

	fetch = async (input: string, init?: RequestInit): Promise<Response> => {
		const url = new URL(input)
		const method = init?.method ?? 'GET'
		const body = typeof init?.body == 'string' ? JSON.parse(init.body) : undefined
		this.requests.push({ method, url, body })
		if (new Headers(init?.headers).get('Authorization') != 'Bearer test-token')
			return Response.json({ error: { code: 'forbidden', message: 'bad token' } }, { status: 403 })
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
			const file = this.files.get((body as { path: string }).path)
			return file == undefined
				? Response.json({ error: { code: 'not_found', message: 'no such file' } }, { status: 404 })
				: new Response(file, { headers: { 'Content-Type': 'application/octet-stream' } })
		}
		if (rest == '/stop') {
			this.sessionStatus = 'stopped'
			return Response.json({ session: this.session() })
		}
		if (rest == '/cmd' && method == 'POST') {
			const { command, args } = body as { command: string, args: string[] }
			const cmd = {
				id: `cmd_${++this.count}`,
				name: command,
				args,
				cwd: '/vercel/sandbox',
				sessionId: id,
				exitCode: this.nextOutput.exitCode,
				startedAt: 2_000_000,
				durationMs: 12,
				lines: this.nextOutput.lines,
				hangs: this.nextOutput.hangs
			}
			this.commands.set(cmd.id, cmd)
			return Response.json({ command: { ...cmd, exitCode: null, lines: undefined } })
		}
		if (rest == '/cmd')
			return Response.json({ commands: [...this.commands.values()].reverse().map(c => ({ ...c, lines: undefined })) })
		const cmdMatch = rest?.match(/^\/cmd\/([^/]+)(\/logs)?$/)
		const cmd = cmdMatch == null ? undefined : this.commands.get(cmdMatch[1])
		if (cmd == undefined)
			return Response.json({ error: { code: 'not_found', message: 'no such command' } }, { status: 404 })
		if (cmdMatch?.[2] == '/logs')
			return this.logStream(cmd, init?.signal ?? undefined)
		return Response.json({ command: { ...cmd, lines: undefined } })
	}

	private logStream(cmd: { lines: { stream: string, data: string }[], hangs?: boolean }, signal?: AbortSignal) {
		const encoder = new TextEncoder()
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const line of cmd.lines)
					controller.enqueue(encoder.encode(JSON.stringify(line) + '\n'))
				if (!cmd.hangs)
					controller.close()
				else
					signal?.addEventListener('abort', () => controller.error(new Error('aborted')))
			}
		})
		return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } })
	}
}
