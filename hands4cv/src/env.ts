import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider'
import type { HubObject } from './hub-object.ts'

export interface Env {
	OAUTH_KV: KVNamespace
	OAUTH_PROVIDER: OAuthHelpers
	HUB: DurableObjectNamespace<HubObject>
	PUBLIC_URL: string
	ALLOWED_REDIRECT_HOSTS?: string
	// Sign-in: Sam proves who he is with Dropbox, the same app and account db4cv uses.
	DROPBOX_APP_KEY: string
	DROPBOX_APP_SECRET: string
	ALLOWED_ACCOUNT_ID?: string
	// A machine enrolls with this key once and gets its own secret. The key sits in the root of Sam's Dropbox, outside /Claude.
	ENROLL_KEY?: string
	// Machine names, most preferred first, comma-separated. Machines not listed come after, by name.
	PRIORITY?: string
}

export interface Props {
	accountId: string
}

export const defaultRedirectHosts = 'claude.ai,claude.com'
export const maxRequestBodyBytes = 1024 * 1024
