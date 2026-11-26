import { accountRefusal, page } from './auth-policy'
import { DropboxClient, DropboxError, type FetchFn } from '../../shared/dropbox/client'
import { authorizeUrl, exchangeCode, revokeToken, type DropboxApp } from '../../shared/dropbox/oauth'
import { accessTokenSource, cacheAccessToken } from '../../shared/dropbox/token'
import type { DbxAccount } from '../../shared/dropbox/types'
import { makeScope, resolvePath, ScopeError, type Scope } from '../../shared/scope'
import type { Store } from '../../shared/store'

// The browser door: GET /view/<path> serves <SCOPE_ROOT>/<path> straight from Dropbox, so
// Sam can open a POC in Safari and see what's in Dropbox on every refresh. It signs a browser
// in with the same Dropbox app and ALLOWED_ACCOUNT_ID check as the MCP side, and keeps the
// session behind a cookie scoped to /view. Its sign-in shares /callback, told apart by state.

export interface ViewConfig {
	store: Store
	fetchFn: FetchFn
	app: DropboxApp
	callbackUrl: string
	scopeRoot: string
	allowedAccountId?: string
	maxBytes: number
}

interface Session {
	accountId: string
	refreshToken: string
	rootNamespaceId: string
}

export const viewPrefix = '/view'
export const cookieName = 'db4cv_view'
const statePrefix = 'view.'
const sessionTtl = 30 * 24 * 60 * 60
const stateTtl = 10 * 60

const sessionKey = (id: string) =>
	`view-session:${id}`

const stateKey = (state: string) =>
	`view-state:${state}`

const contentTypes: Record<string, string> = {
	html: 'text/html; charset=utf-8',
	htm: 'text/html; charset=utf-8',
	js: 'text/javascript; charset=utf-8',
	mjs: 'text/javascript; charset=utf-8',
	css: 'text/css; charset=utf-8',
	json: 'application/json; charset=utf-8',
	map: 'application/json; charset=utf-8',
	txt: 'text/plain; charset=utf-8',
	md: 'text/plain; charset=utf-8',
	csv: 'text/csv; charset=utf-8',
	xml: 'application/xml; charset=utf-8',
	svg: 'image/svg+xml',
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
	avif: 'image/avif',
	ico: 'image/x-icon',
	glb: 'model/gltf-binary',
	gltf: 'model/gltf+json',
	wasm: 'application/wasm',
	woff: 'font/woff',
	woff2: 'font/woff2',
	ttf: 'font/ttf',
	otf: 'font/otf',
	mp3: 'audio/mpeg',
	wav: 'audio/wav',
	ogg: 'audio/ogg',
	mp4: 'video/mp4',
	webm: 'video/webm',
	pdf: 'application/pdf'
}

export function contentType(path: string) {
	const name = path.slice(path.lastIndexOf('/') + 1)
	const dot = name.lastIndexOf('.')
	return dot == -1
		? 'application/octet-stream'
		: contentTypes[name.slice(dot + 1).toLowerCase()] ?? 'application/octet-stream'
}

export const isViewPath = (pathname: string) =>
	pathname == viewPrefix || pathname.startsWith(viewPrefix + '/')

export const isViewState = (state: string | null) =>
	state != null && state.startsWith(statePrefix)

function randomId() {
	const bytes = crypto.getRandomValues(new Uint8Array(32))
	return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('')
}

function cookieValue(request: Request) {
	const header = request.headers.get('Cookie')
	if (header == null)
		return undefined
	for (const part of header.split(';')) {
		const [name, ...rest] = part.trim().split('=')
		if (name == cookieName)
			return rest.join('=')
	}
	return undefined
}

const sessionCookie = (id: string) =>
	`${cookieName}=${id}; Path=${viewPrefix}; Max-Age=${sessionTtl}; HttpOnly; Secure; SameSite=Lax`

const clearedCookie = () =>
	`${cookieName}=; Path=${viewPrefix}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`

const redirect = (location: string, cookie?: string) => {
	const headers = new Headers({ 'Location': location, 'Cache-Control': 'no-store' })
	if (cookie != null)
		headers.set('Set-Cookie', cookie)
	return new Response(null, { status: 302, headers })
}

const message = (error: unknown) =>
	error instanceof Error ? error.message : String(error)

async function beginSignIn(config: ViewConfig, returnTo: string, cookie?: string) {
	const state = statePrefix + randomId()
	await config.store.put(stateKey(state), returnTo, stateTtl)
	return redirect(authorizeUrl(config.app, config.callbackUrl, state), cookie)
}

async function loadSession(config: ViewConfig, id: string | undefined) {
	if (id == null || !/^[0-9a-f]{64}$/.test(id))
		return undefined
	const raw = await config.store.get(sessionKey(id))
	return raw == null ? undefined : JSON.parse(raw) as Session
}

// Maps /view/<rest> to <scope root>/<rest>; a trailing slash means the folder's index.html.
export function viewTarget(pathname: string, scope: Scope) {
	let rest = pathname.slice(viewPrefix.length)
	if (rest == '' || rest.endsWith('/'))
		rest += 'index.html'
	const decoded = rest.split('/').map(segment => decodeURIComponent(segment)).join('/')
	return scope.root + decoded
}

const isNotFile = (error: unknown) =>
	error instanceof DropboxError && /not_file/.test(error.summary)

const isNotFound = (error: unknown) =>
	error instanceof DropboxError && /not_found/.test(error.summary)

export async function serveView(dropbox: DropboxClient, scope: Scope, request: Request, maxBytes: number) {
	const url = new URL(request.url)
	if (url.pathname == viewPrefix)
		return redirect(viewPrefix + '/')
	let target: string
	try {
		target = viewTarget(url.pathname, scope)
	}
	catch {
		return page(400, 'Bad path', 'That address isn\'t a valid path.')
	}
	let path: string
	try {
		path = await resolvePath(scope, target, async () => {
			throw new ScopeError('File ids aren\'t served here.')
		})
	}
	catch (error) {
		return page(403, 'Not allowed', message(error))
	}
	let file
	try {
		file = await dropbox.download(path)
	}
	catch (error) {
		if (isNotFile(error))
			return redirect(url.pathname + '/' + url.search)
		if (isNotFound(error))
			return page(404, 'Not found', `${path} isn't in Dropbox.`)
		throw error
	}
	if (file.bytes.length > maxBytes)
		return page(413, 'Too large', `${path} is over the ${maxBytes} byte limit for viewing.`)
	return new Response(request.method == 'HEAD' ? null : file.bytes as Uint8Array<ArrayBuffer>, {
		status: 200,
		headers: {
			'Content-Type': contentType(path),
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff'
		}
	})
}

export async function viewRequest(request: Request, config: ViewConfig) {
	if (request.method != 'GET' && request.method != 'HEAD')
		return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } })
	const url = new URL(request.url)
	const returnTo = url.pathname + url.search
	const id = cookieValue(request)
	const session = await loadSession(config, id)
	if (session == null)
		return beginSignIn(config, returnTo)
	const getToken = accessTokenSource(config.store, config.fetchFn, config.app, session)
	const dropbox = new DropboxClient(config.fetchFn, getToken)
	const scope = makeScope(config.scopeRoot, session.rootNamespaceId)
	try {
		return await serveView(dropbox, scope, request, config.maxBytes)
	}
	catch (error) {
		// A refused refresh means Dropbox revoked the session's access: sign in again.
		if (error instanceof DropboxError && error.endpoint == 'oauth2/token') {
			await config.store.delete(sessionKey(id!))
			return beginSignIn(config, returnTo, clearedCookie())
		}
		return page(502, 'Dropbox request failed', message(error))
	}
}

export async function viewCallback(request: Request, config: ViewConfig) {
	const url = new URL(request.url)
	const state = url.searchParams.get('state')!
	const returnTo = await config.store.get(stateKey(state))
	if (returnTo == null)
		return page(400, 'Sign-in expired or was already used', 'Open the page again to sign in.')
	await config.store.delete(stateKey(state))
	const denied = url.searchParams.get('error')
	if (denied != null)
		return page(400, 'Dropbox sign-in didn\'t complete', url.searchParams.get('error_description') ?? denied)
	const code = url.searchParams.get('code')
	if (code == null)
		return page(400, 'Dropbox sign-in didn\'t complete', 'Dropbox returned no authorization code.')
	let grant
	try {
		grant = await exchangeCode(config.fetchFn, config.app, code, config.callbackUrl)
	}
	catch (error) {
		return page(502, 'Dropbox sign-in failed', message(error))
	}
	const refusal = accountRefusal(grant.accountId, config.allowedAccountId)
	if (refusal != null) {
		await revokeToken(config.fetchFn, grant.accessToken)
		return page(403, 'Account not allowed', refusal)
	}
	let account: DbxAccount
	try {
		account = await new DropboxClient(config.fetchFn, async () => grant.accessToken).rpc<DbxAccount>('users/get_current_account')
	}
	catch (error) {
		return page(502, 'Dropbox sign-in failed', message(error))
	}
	await cacheAccessToken(config.store, grant.accountId, grant.accessToken, grant.expiresIn)
	const id = randomId()
	const session: Session = {
		accountId: grant.accountId,
		refreshToken: grant.refreshToken,
		rootNamespaceId: account.root_info.root_namespace_id
	}
	await config.store.put(sessionKey(id), JSON.stringify(session), sessionTtl)
	return redirect(isViewPath(returnTo.split('?')[0]) ? returnTo : viewPrefix + '/', sessionCookie(id))
}
