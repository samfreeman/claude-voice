import { createMcpHandler } from '@modelcontextprotocol/server'
import { maxRequestBodyBytes, type Env } from './env'
import { VercelClient } from './sandbox-api'
import { buildServer } from './server'

export const mcpApiHandler = {
	async fetch(request: Request, env: Env): Promise<Response> {
		const api = new VercelClient(
			(input, init) => fetch(input, init),
			{ token: env.VERCEL_TOKEN, projectId: env.VERCEL_PROJECT_ID, teamId: env.VERCEL_TEAM_ID })
		const handler = createMcpHandler(
			() => buildServer({ api, sandboxName: env.SANDBOX_NAME }),
			{ maxRequestBodySize: maxRequestBodyBytes })
		return handler.fetch(request)
	}
}
