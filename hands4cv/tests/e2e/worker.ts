import worker from '../../src/index.ts'
import type { Env } from '../../src/env.ts'
import { hubStub } from '../../src/mcp.ts'

export { HubObject } from '../../src/hub-object.ts'

// Local end-to-end runs only, under `wrangler dev -c tests/e2e/wrangler.jsonc`. Never deployed: it adds /test/* routes
// with no sign-in, so a script can reach the hub the way the MCP tools do while a real agent is connected.

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext) {
		const url = new URL(request.url)
		const hub = hubStub(env)
		if (url.pathname == '/test/machines')
			return Response.json(await hub.machines())
		if (url.pathname == '/test/dispatch') {
			const body = await request.json() as { request: never, options: { machine?: string, waitMs: number } }
			try {
				return Response.json(await hub.dispatch(body.request, body.options))
			}
			catch (error) {
				return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 })
			}
		}
		if (url.pathname == '/test/job')
			return Response.json(await hub.job(url.searchParams.get('id') ?? '') ?? null)
		return worker.fetch(request, env, ctx)
	}
}
