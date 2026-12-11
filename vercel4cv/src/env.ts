import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider'

export interface Env {
	OAUTH_KV: KVNamespace
	OAUTH_PROVIDER: OAuthHelpers
	PUBLIC_URL: string
	ALLOWED_REDIRECT_HOSTS?: string
	// Sign-in: Sam proves who he is with Dropbox, the same app and account db4cv uses.
	DROPBOX_APP_KEY: string
	DROPBOX_APP_SECRET: string
	ALLOWED_ACCOUNT_ID?: string
	// The one sandbox this server drives, and a Vercel token scoped to its project.
	VERCEL_TOKEN: string
	VERCEL_PROJECT_ID: string
	VERCEL_TEAM_ID?: string
	SANDBOX_NAME: string
	// deploy: the projects it may publish a POC to, as name=projectId pairs separated by commas.
	// Each project's own token is a secret named DEPLOY_TOKEN_<NAME>, e.g. DEPLOY_TOKEN_VORWAY.
	DEPLOY_PROJECTS?: string
}

export interface Props {
	accountId: string
	// Kept from the Dropbox sign-in so deploy can hand VÖRHAND a short-lived token to download a folder.
	// Sign-ins from before deploy existed don't have it: reconnect the connector once.
	refreshToken?: string
}

export function deployProjects(env: Env) {
	const secrets = env as unknown as Record<string, unknown>
	const projects: Record<string, { projectId: string, token?: string }> = {}
	for (const pair of (env.DEPLOY_PROJECTS ?? '').split(',')) {
		const [name, projectId] = pair.split('=').map(s => s.trim())
		if (name && projectId) {
			const token = secrets[`DEPLOY_TOKEN_${name.toUpperCase().replace(/-/g, '_')}`]
			projects[name] = { projectId, token: typeof token == 'string' && token != '' ? token : undefined }
		}
	}
	return projects
}

export const defaultRedirectHosts = 'claude.ai,claude.com'
export const maxRequestBodyBytes = 1024 * 1024
