import { describe, expect, it } from 'vitest'
import { DropboxClient } from '../../shared/dropbox/client'
import { makeScope } from '../../shared/scope'
import { memoryStore } from '../../shared/store'
import { contentType, cookieName, isViewPath, isViewState, serveView, viewCallback, viewRequest, type ViewConfig } from '../src/view'
import { accountId, FakeDropbox, rootNamespaceId } from './fake-dropbox'

const scope = makeScope('/Claude', rootNamespaceId)
const maxBytes = 1024 * 1024

const get = (path: string, init?: RequestInit) =>
	new Request(`https://db4cv.example${path}`, init)

function fixture() {
	const fake = new FakeDropbox()
	const dropbox = new DropboxClient(fake.fetch, async () => 'test-token')
	return { fake, dropbox }
}

function config(fake: FakeDropbox, options?: { allowedAccountId?: string, refresh?: 'ok' | 'revoked' }) {
	const store = memoryStore()
	const tokenRequests: string[] = []
	const revoked: string[] = []
	const fetchFn = async (input: string, init?: RequestInit) => {
		if (input == 'https://api.dropboxapi.com/oauth2/token') {
			const body = String(init?.body)
			tokenRequests.push(body)
			if (body.includes('grant_type=refresh_token') && options?.refresh == 'revoked')
				return new Response('{"error":"invalid_grant"}', { status: 400 })
			return Response.json({ access_token: 'test-token', expires_in: 14400, refresh_token: 'refresh-me', account_id: accountId })
		}
		if (input == 'https://api.dropboxapi.com/2/auth/token/revoke') {
			revoked.push(input)
			return new Response(null)
		}
		return fake.fetch(input, init)
	}
	const cfg: ViewConfig = {
		store,
		fetchFn,
		app: { appKey: 'key', appSecret: 'secret' },
		callbackUrl: 'https://db4cv.example/callback',
		scopeRoot: '/Claude',
		allowedAccountId: options && 'allowedAccountId' in options ? options.allowedAccountId : accountId,
		maxBytes
	}
	return { cfg, store, tokenRequests, revoked }
}

async function signIn(cfg: ViewConfig, path: string) {
	const start = await viewRequest(get(path), cfg)
	const state = new URL(start.headers.get('Location')!).searchParams.get('state')!
	return viewCallback(get(`/callback?state=${state}&code=the-code`), cfg)
}

const sessionCookie = (response: Response) =>
	response.headers.get('Set-Cookie')!.split(';')[0]

describe('routing helpers', () => {
	it('recognises /view paths and view sign-in states', () => {
		expect(isViewPath('/view')).toBe(true)
		expect(isViewPath('/view/TGW/proto/index.html')).toBe(true)
		expect(isViewPath('/viewer')).toBe(false)
		expect(isViewPath('/mcp')).toBe(false)
		expect(isViewState('view.abc')).toBe(true)
		expect(isViewState('provider-state')).toBe(false)
		expect(isViewState(null)).toBe(false)
	})

	it('picks content types by extension', () => {
		expect(contentType('/Claude/a/index.html')).toBe('text/html; charset=utf-8')
		expect(contentType('/Claude/a/scripts/core.js')).toBe('text/javascript; charset=utf-8')
		expect(contentType('/Claude/a/style.CSS')).toBe('text/css; charset=utf-8')
		expect(contentType('/Claude/a/data/levels.json')).toBe('application/json; charset=utf-8')
		expect(contentType('/Claude/a/shot.png')).toBe('image/png')
		expect(contentType('/Claude/a/README')).toBe('application/octet-stream')
	})
})

describe('serveView', () => {
	it('serves a file under the scope root with its content type and no caching', async () => {
		const { fake, dropbox } = fixture()
		await fake.addFile('/Claude/TGW/proto/index.html', '<!doctype html><script src="scripts/core.js"></script>')
		const response = await serveView(dropbox, scope, get('/view/TGW/proto/index.html'), maxBytes)
		expect(response.status).toBe(200)
		expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
		expect(response.headers.get('Cache-Control')).toBe('no-store')
		expect(await response.text()).toContain('scripts/core.js')
	})

	it('serves relative assets through the same door', async () => {
		const { fake, dropbox } = fixture()
		await fake.addFile('/Claude/TGW/proto/scripts/core.js', 'export const x = 1')
		const response = await serveView(dropbox, scope, get('/view/TGW/proto/scripts/core.js'), maxBytes)
		expect(response.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8')
		expect(await response.text()).toBe('export const x = 1')
	})

	it('serves bytes unchanged', async () => {
		const { fake, dropbox } = fixture()
		const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 255])
		await fake.addFile('/Claude/a/shot.png', png)
		const response = await serveView(dropbox, scope, get('/view/a/shot.png'), maxBytes)
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(png)
	})

	it('decodes non-ASCII paths', async () => {
		const { fake, dropbox } = fixture()
		await fake.addFile('/Claude/VÖRSANN/page.html', 'hi')
		const response = await serveView(dropbox, scope, get('/view/V%C3%96RSANN/page.html'), maxBytes)
		expect(response.status).toBe(200)
	})

	it('serves index.html for a folder path, and adds the slash a folder needs', async () => {
		const { fake, dropbox } = fixture()
		fake.addFolder('/Claude/TGW')
		fake.addFolder('/Claude/TGW/proto')
		await fake.addFile('/Claude/TGW/proto/index.html', 'index')
		const slash = await serveView(dropbox, scope, get('/view/TGW/proto/'), maxBytes)
		expect(await slash.text()).toBe('index')
		const bare = await serveView(dropbox, scope, get('/view/TGW/proto'), maxBytes)
		expect(bare.status).toBe(302)
		expect(bare.headers.get('Location')).toBe('/view/TGW/proto/')
	})

	it('returns 404 for a missing file', async () => {
		const { dropbox } = fixture()
		const response = await serveView(dropbox, scope, get('/view/nope.html'), maxBytes)
		expect(response.status).toBe(404)
	})

	it('never leaves the scope root', async () => {
		const { fake, dropbox } = fixture()
		await fake.addFile('/Private/secret.txt', 'secret')
		const encoded = await serveView(dropbox, scope, get('/view/%2E%2E/Private/secret.txt'), maxBytes)
		expect(encoded.status).not.toBe(200)
		const slashes = await serveView(dropbox, scope, get('/view/a%2F..%2F..%2FPrivate/secret.txt'), maxBytes)
		expect(slashes.status).toBe(403)
		expect(fake.calls).not.toContain('files/download')
	})

	it('refuses files over the size limit', async () => {
		const { fake, dropbox } = fixture()
		await fake.addFile('/Claude/big.bin', new Uint8Array(20))
		const response = await serveView(dropbox, scope, get('/view/big.bin'), 10)
		expect(response.status).toBe(413)
	})
})

describe('viewRequest and viewCallback', () => {
	it('sends a browser with no session to Dropbox sign-in, marked as a view sign-in', async () => {
		const { cfg } = config(new FakeDropbox())
		const response = await viewRequest(get('/view/TGW/proto/index.html'), cfg)
		expect(response.status).toBe(302)
		const location = new URL(response.headers.get('Location')!)
		expect(location.hostname).toBe('www.dropbox.com')
		expect(location.searchParams.get('redirect_uri')).toBe('https://db4cv.example/callback')
		expect(isViewState(location.searchParams.get('state'))).toBe(true)
	})

	it('signs the allowed account in with a /view-scoped HttpOnly Secure cookie, back to the page it asked for', async () => {
		const { cfg } = config(new FakeDropbox())
		const response = await signIn(cfg, '/view/TGW/proto/index.html')
		expect(response.status).toBe(302)
		expect(response.headers.get('Location')).toBe('/view/TGW/proto/index.html')
		const cookie = response.headers.get('Set-Cookie')!
		expect(cookie).toMatch(new RegExp(`^${cookieName}=[0-9a-f]{64};`))
		expect(cookie).toContain('Path=/view')
		expect(cookie).toContain('HttpOnly')
		expect(cookie).toContain('Secure')
	})

	it('serves pages to a signed-in browser', async () => {
		const fake = new FakeDropbox()
		await fake.addFile('/Claude/TGW/proto/index.html', 'proto')
		const { cfg } = config(fake)
		const cookie = sessionCookie(await signIn(cfg, '/view/TGW/proto/index.html'))
		const response = await viewRequest(get('/view/TGW/proto/index.html', { headers: { Cookie: cookie } }), cfg)
		expect(response.status).toBe(200)
		expect(await response.text()).toBe('proto')
	})

	it('refuses another account and revokes its token', async () => {
		const { cfg, revoked } = config(new FakeDropbox(), { allowedAccountId: 'dbid:someone-else' })
		const response = await signIn(cfg, '/view/a.html')
		expect(response.status).toBe(403)
		expect(response.headers.get('Set-Cookie')).toBeNull()
		expect(revoked).toHaveLength(1)
	})

	it('admits no one when ALLOWED_ACCOUNT_ID is unset', async () => {
		const { cfg } = config(new FakeDropbox(), { allowedAccountId: undefined })
		const response = await signIn(cfg, '/view/a.html')
		expect(response.status).toBe(403)
	})

	it('uses a sign-in state once', async () => {
		const { cfg } = config(new FakeDropbox())
		const start = await viewRequest(get('/view/a.html'), cfg)
		const state = new URL(start.headers.get('Location')!).searchParams.get('state')!
		await viewCallback(get(`/callback?state=${state}&code=c`), cfg)
		const again = await viewCallback(get(`/callback?state=${state}&code=c`), cfg)
		expect(again.status).toBe(400)
	})

	it('ignores a forged cookie', async () => {
		const { cfg } = config(new FakeDropbox())
		const response = await viewRequest(get('/view/a.html', { headers: { Cookie: `${cookieName}=${'0'.repeat(64)}` } }), cfg)
		expect(response.status).toBe(302)
		expect(new URL(response.headers.get('Location')!).hostname).toBe('www.dropbox.com')
	})

	it('signs in again when Dropbox has revoked the session', async () => {
		const fake = new FakeDropbox()
		await fake.addFile('/Claude/a.html', 'a')
		const signedIn = config(fake)
		const cookie = sessionCookie(await signIn(signedIn.cfg, '/view/a.html'))
		await signedIn.store.delete(`dropbox-access:${accountId}`)
		const revokedCfg = { ...signedIn.cfg, fetchFn: config(fake, { refresh: 'revoked' }).cfg.fetchFn }
		const response = await viewRequest(get('/view/a.html', { headers: { Cookie: cookie } }), revokedCfg)
		expect(response.status).toBe(302)
		expect(new URL(response.headers.get('Location')!).hostname).toBe('www.dropbox.com')
		expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0')
	})

	it('allows only GET and HEAD', async () => {
		const { cfg } = config(new FakeDropbox())
		const response = await viewRequest(get('/view/a.html', { method: 'POST' }), cfg)
		expect(response.status).toBe(405)
	})
})
