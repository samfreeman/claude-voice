import { DurableObject } from 'cloudflare:workers'
import type { BrowserRules } from './browser-rules.ts'
import type { Env } from './env.ts'
import { Hub, HubError, type AgentMessage, type HubStorage, type Link } from './hub.ts'
import type { JobRequest } from './skills.ts'

// One Durable Object holds every machine's connection. Agents keep a WebSocket open; between messages the object hibernates,
// and their 20-second pings are answered by Cloudflare without waking it.

interface Attachment {
	name: string
	connectedAt: number
	lastMessageAt: number
}

const agentTypes = ['hello', 'step', 'progress', 'result']

export class HubObject extends DurableObject<Env> {
	private hub: Hub

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env)
		this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
		this.hub = new Hub(
			this.ctx.storage as unknown as HubStorage,
			{ links: () => this.links() },
			{ priority: (env.PRIORITY ?? '').split(','), publicUrl: env.PUBLIC_URL })
	}

	private links(): Link[] {
		return this.ctx.getWebSockets()
			.filter(ws => ws.readyState == WebSocket.OPEN)
			.map(ws => {
				const attachment = ws.deserializeAttachment() as Attachment
				const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0
				return {
					name: attachment.name,
					lastSeen: Math.max(attachment.connectedAt, attachment.lastMessageAt, pinged),
					send: message => ws.send(JSON.stringify(message))
				}
			})
	}

	async fetch(request: Request) {
		const { pathname } = new URL(request.url)
		if (pathname == '/agent/enroll')
			return this.enrollAgent(request)
		if (pathname == '/agent/connect')
			return this.connectAgent(request)
		return new Response('Not found', { status: 404 })
	}

	private async enrollAgent(request: Request) {
		const body = await request.json().catch(() => null) as { name?: string, secret_hash?: string } | null
		try {
			await this.hub.enroll(String(body?.name ?? ''), String(body?.secret_hash ?? ''))
		}
		catch (error) {
			return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 })
		}
		return Response.json({ enrolled: body?.name })
	}

	private async connectAgent(request: Request) {
		if (request.headers.get('Upgrade')?.toLowerCase() != 'websocket')
			return new Response('Expected a WebSocket upgrade', { status: 426 })
		const match = /^Bearer ([a-z0-9-]+):(\S+)$/.exec(request.headers.get('Authorization') ?? '')
		if (match == null || !await this.hub.authenticate(match[1], match[2]))
			return new Response('Unknown machine or wrong secret', { status: 401 })
		const name = match[1]
		for (const old of this.ctx.getWebSockets(name))
			old.close(1000, 'Replaced by a newer connection from the same machine')
		const pair = new WebSocketPair()
		const now = Date.now()
		this.ctx.acceptWebSocket(pair[1], [name])
		pair[1].serializeAttachment({ name, connectedAt: now, lastMessageAt: now } satisfies Attachment)
		await this.hub.connected(name)
		return new Response(null, { status: 101, webSocket: pair[0] })
	}

	async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
		const attachment = ws.deserializeAttachment() as Attachment
		ws.serializeAttachment({ ...attachment, lastMessageAt: Date.now() } satisfies Attachment)
		if (typeof data != 'string' || data == 'ping')
			return
		let message: AgentMessage
		try {
			message = JSON.parse(data)
		}
		catch {
			return
		}
		if (!agentTypes.includes((message as { type?: string })?.type ?? ''))
			return
		await this.hub.receive(attachment.name, message)
	}

	async webSocketClose(ws: WebSocket) {
		const attachment = ws.deserializeAttachment() as Attachment | null
		if (attachment != null)
			await this.hub.disconnected(attachment.name)
	}

	async webSocketError(ws: WebSocket) {
		await this.webSocketClose(ws)
	}

	// Called by the MCP tools over RPC. Errors cross RPC as their message.

	machines() {
		return this.hub.machines()
	}

	async dispatch(request: JobRequest, options: { machine?: string, waitMs: number }) {
		try {
			return await this.hub.dispatch(request, options)
		}
		catch (error) {
			throw new Error(error instanceof HubError ? error.message : String(error))
		}
	}

	job(id: string) {
		return this.hub.job(id)
	}

	recentJobs(limit: number) {
		return this.hub.recentJobs(limit)
	}

	events(limit: number) {
		return this.hub.events(limit)
	}

	image(jobId: string) {
		return this.hub.image(jobId)
	}

	// The browser rules. Read by the settings page and the MCP tools; changed only by the settings page, behind Sam's sign-in.

	browserRules() {
		return this.hub.browserRules()
	}

	saveBrowserRules(rules: BrowserRules) {
		return this.hub.saveBrowserRules(rules)
	}
}
