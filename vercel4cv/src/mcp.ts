import { createMcpHandler } from '@modelcontextprotocol/server'
import { refreshAccessToken } from '../../shared/dropbox/oauth'
import { deployProjects, maxRequestBodyBytes, type Env, type Props } from './env'
import { VercelClient } from './sandbox-api'
import { buildServer } from './server'
import { ToolError } from './tools'

export const mcpApiHandler = {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const props = (ctx as unknown as { props?: Props }).props
		const api = new VercelClient(
			(input, init) => fetch(input, init),
			{ token: env.VERCEL_TOKEN, projectId: env.VERCEL_PROJECT_ID, teamId: env.VERCEL_TEAM_ID })
		const deploy = {
			teamId: env.VERCEL_TEAM_ID,
			projects: deployProjects(env),
			async dropboxToken() {
				if (!props?.refreshToken)
					throw new ToolError('RECONNECT: this sign-in predates deploy and keeps no Dropbox access. Sam: reconnect Vercel for CV in Claude\'s connector settings once, then try again.')
				const fresh = await refreshAccessToken(
					(input, init) => fetch(input, init),
					{ appKey: env.DROPBOX_APP_KEY, appSecret: env.DROPBOX_APP_SECRET },
					props.refreshToken)
				return fresh.accessToken
			}
		}
		const handler = createMcpHandler(
			() => buildServer({ api, sandboxName: env.SANDBOX_NAME, deploy }),
			{ maxRequestBodySize: maxRequestBodyBytes })
		return handler.fetch(request)
	}
}
