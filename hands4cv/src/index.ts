import { OAuthProvider } from '@cloudflare/workers-oauth-provider'
import { authHandler } from './auth.ts'
import type { Env } from './env.ts'
import { sameText } from './hub.ts'
import { hubStub, mcpApiHandler } from './mcp.ts'

export { HubObject } from './hub-object.ts'

let provider: OAuthProvider<Env> | undefined
let providerUrl: string | undefined

function getProvider(env: Env) {
	if (provider == null || providerUrl != env.PUBLIC_URL) {
		providerUrl = env.PUBLIC_URL
		provider = new OAuthProvider<Env>({
			apiRoute: '/mcp',
			apiHandler: mcpApiHandler as never,
			defaultHandler: authHandler as never,
			authorizeEndpoint: '/authorize',
			tokenEndpoint: '/token',
			clientRegistrationEndpoint: '/register',
			clientIdMetadataDocumentEnabled: true,
			scopesSupported: ['hands'],
			refreshTokenTTL: undefined,
			clientRegistrationTTL: undefined,
			resourceMetadata: {
				resource: new URL('/mcp', env.PUBLIC_URL).toString(),
				resource_name: 'Hands for CV'
			}
		})
	}
	return provider
}

// The agents on Sam's machines: /agent/enroll once per machine with the enroll key, then /agent/connect with the machine's own secret.
function agent(request: Request, env: Env, pathname: string) {
	if (pathname == '/agent/enroll') {
		if (!env.ENROLL_KEY)
			return new Response('ENROLL_KEY is not configured, so no machine can enroll', { status: 503 })
		const presented = /^Bearer (\S+)$/.exec(request.headers.get('Authorization') ?? '')?.[1] ?? ''
		if (request.method != 'POST' || !sameText(presented, env.ENROLL_KEY))
			return new Response('Wrong enroll key', { status: 401 })
		return hubStub(env).fetch(request)
	}
	if (pathname == '/agent/connect')
		return hubStub(env).fetch(request)
	return new Response('Not found', { status: 404 })
}

export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext) {
		if (!env.PUBLIC_URL)
			return new Response('PUBLIC_URL is not configured', { status: 500 })
		const { pathname } = new URL(request.url)
		if (pathname.startsWith('/agent/'))
			return agent(request, env, pathname)
		return getProvider(env).fetch(request, env, ctx)
	}
} satisfies ExportedHandler<Env>
