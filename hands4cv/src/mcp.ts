import { createMcpHandler } from '@modelcontextprotocol/server'
import { maxRequestBodyBytes, type Env } from './env.ts'
import { buildServer, type HubApi } from './server.ts'

export const hubStub = (env: Env) =>
	env.HUB.get(env.HUB.idFromName('hub'))

export const mcpApiHandler = {
	async fetch(request: Request, env: Env): Promise<Response> {
		const hub = hubStub(env) as unknown as HubApi
		const handler = createMcpHandler(() => buildServer(hub), { maxRequestBodySize: maxRequestBodyBytes })
		return handler.fetch(request)
	}
}
