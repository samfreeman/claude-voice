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
}

export interface Props {
	accountId: string
}

export const defaultRedirectHosts = 'claude.ai,claude.com'
export const maxRequestBodyBytes = 1024 * 1024
