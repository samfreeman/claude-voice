import { accountRefusal, escapeHtml, page } from './auth-policy.ts'
import { BrowserRefusal, removeSite, ruleFor, setSite, type BrowserRules, type SiteRule } from './browser-rules.ts'
import type { FetchFn } from '../../shared/dropbox/client'
import { authorizeUrl, exchangeCode, revokeToken, type DropboxApp } from '../../shared/dropbox/oauth'
import type { Env } from './env.ts'

// Sam's browser settings page. Only he can open it: he signs in with Dropbox, the same app and account as the connector.
// It is the only place the browser rules change. No MCP tool changes them, so a page can't talk Claude into allowing itself.
// A refusal's ask_sam link opens it on the question, worded in Sam's terms: the page he sees, and the frame on it.

export interface SettingsHub {
	browserRules(): Promise<BrowserRules>
	saveBrowserRules(rules: BrowserRules): Promise<void>
}

interface Session {
	accountId: string
	csrf: string
}

const cookieName = '__Host-hands_session'
const sessionSeconds = 30 * 24 * 60 * 60
const loginSeconds = 10 * 60
export const loginStatePrefix = 'browser.'

const workerFetch: FetchFn = (input, init) =>
	fetch(input, init)

const app = (env: Env): DropboxApp => ({ appKey: env.DROPBOX_APP_KEY, appSecret: env.DROPBOX_APP_SECRET })

const callbackUrl = (env: Env) =>
	new URL('/callback', env.PUBLIC_URL).toString()

const randomToken = () =>
	[...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('')

function cookie(request: Request) {
	const header = request.headers.get('Cookie') ?? ''
	for (const part of header.split(';')) {
		const [name, ...rest] = part.trim().split('=')
		if (name == cookieName)
			return rest.join('=')
	}
	return undefined
}

async function session(request: Request, env: Env) {
	const id = cookie(request)
	if (id == null || !/^[0-9a-f]{64}$/.test(id))
		return undefined
	const found = await env.OAUTH_KV.get<Session>(`browser-session:${id}`, 'json')
	return found != null && accountRefusal(found.accountId, env.ALLOWED_ACCOUNT_ID) == null ? found : undefined
}

// Only paths on this page come back after sign-in, never another site.
const safeReturn = (path: string | null) =>
	path != null && path.startsWith('/browser') && !path.startsWith('//') ? path : '/browser'

async function login(request: Request, env: Env) {
	const url = new URL(request.url)
	const state = loginStatePrefix + randomToken()
	await env.OAUTH_KV.put(`browser-login:${state}`, safeReturn(url.searchParams.get('return')), { expirationTtl: loginSeconds })
	return Response.redirect(authorizeUrl(app(env), callbackUrl(env), state), 302)
}

// The Dropbox sign-in comes back to /callback, shared with the connector's sign-in; a state starting browser. is this page's.
export async function loginCallback(request: Request, env: Env) {
	const url = new URL(request.url)
	const state = url.searchParams.get('state') ?? ''
	const back = await env.OAUTH_KV.get(`browser-login:${state}`)
	if (back == null)
		return page(400, 'Sign-in expired', 'Open the settings link again.')
	await env.OAUTH_KV.delete(`browser-login:${state}`)
	const code = url.searchParams.get('code')
	if (code == null)
		return page(400, 'Dropbox sign-in didn\'t complete', url.searchParams.get('error_description') ?? 'Dropbox returned no authorization code.')
	let grant
	try {
		grant = await exchangeCode(workerFetch, app(env), code, callbackUrl(env))
	}
	catch (error) {
		return page(502, 'Dropbox sign-in failed', error instanceof Error ? error.message : String(error))
	}
	await revokeToken(workerFetch, grant.accessToken)
	const refusal = accountRefusal(grant.accountId, env.ALLOWED_ACCOUNT_ID)
	if (refusal != null)
		return page(403, 'Account not allowed', refusal)
	const id = randomToken()
	await env.OAUTH_KV.put(`browser-session:${id}`, JSON.stringify({ accountId: grant.accountId, csrf: randomToken() } satisfies Session), { expirationTtl: sessionSeconds })
	return new Response(null, {
		status: 302,
		headers: {
			'Location': safeReturn(back),
			'Set-Cookie': `${cookieName}=${id}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${sessionSeconds}`
		}
	})
}

export interface AskQuery {
	domain: string
	want: 'click' | 'keys'
	keys: string[]
	page?: string
	frame?: string
}

export function readAsk(url: URL): AskQuery | undefined {
	const domain = url.searchParams.get('ask')
	if (domain == null || domain == '')
		return undefined
	const keys = (url.searchParams.get('keys') ?? '').split(',').map(k => k.trim()).filter(k => k != '')
	return {
		domain,
		want: url.searchParams.get('want') == 'keys' ? 'keys' : 'click',
		keys,
		page: url.searchParams.get('page') ?? undefined,
		frame: url.searchParams.get('frame') ?? undefined
	}
}

const keysText = (keys: SiteRule['keys']) =>
	keys == '*' ? 'any' : keys.length == 0 ? 'none' : keys.join(', ')

// The question, in Sam's terms: what he'd be looking at, then the domain it comes down to.
export function askQuestion(ask: AskQuery) {
	const where = ask.frame != null && ask.page != null
		? `On ${ask.page}, there's a frame from ${ask.frame}.`
		: ask.page != null
			? `The page is ${ask.page}.`
			: ''
	const what = ask.want == 'click'
		? `Claude wants to click there. Can it click on ${ask.domain}?`
		: `Claude wants to use ${ask.keys.join(', ')} in the address on ${ask.domain}.`
	return `${where} ${what}`.trim()
}

function siteForm(csrf: string, rule: { domain: string, click: boolean, keys: SiteRule['keys'] }, button: string, fixedDomain: boolean) {
	const keys = rule.keys == '*' ? '' : rule.keys.join(', ')
	return `<form method="post" action="/browser/site" class="site">`
		+ `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`
		+ (fixedDomain
			? `<input type="hidden" name="domain" value="${escapeHtml(rule.domain)}"><div class="domain">${escapeHtml(rule.domain)}</div>`
			: `<label>Domain <input name="domain" value="${escapeHtml(rule.domain)}" placeholder="example.com" required></label>`)
		+ `<fieldset><legend>Clicking</legend>`
		+ `<label><input type="radio" name="click" value="yes"${rule.click ? ' checked' : ''}> Claude can click</label>`
		+ `<label><input type="radio" name="click" value="no"${rule.click ? '' : ' checked'}> No clicking</label></fieldset>`
		+ `<fieldset><legend>Query string keys</legend>`
		+ `<label><input type="radio" name="keys_mode" value="list"${rule.keys == '*' ? '' : ' checked'}> Only these: <input name="keys" value="${escapeHtml(keys)}" placeholder="v, t"></label>`
		+ `<label><input type="radio" name="keys_mode" value="any"${rule.keys == '*' ? ' checked' : ''}> Any key</label></fieldset>`
		+ `<button>${escapeHtml(button)}</button></form>`
}

export function renderSettings(rules: BrowserRules, csrf: string, ask?: AskQuery, saved?: string) {
	const askBlock = ask == null
		? ''
		: (() => {
			const existing = ruleFor(rules, ask.domain.replace(/^www\./, ''))
			const start = {
				domain: existing?.domain ?? ask.domain.replace(/^www\./, ''),
				click: existing?.click ?? ask.want == 'click',
				keys: existing?.keys == '*' ? '*' as const : [...new Set([...(existing?.keys ?? []), ...ask.keys])]
			}
			return `<section class="ask"><h2>Claude is asking</h2><p>${escapeHtml(askQuestion(ask))}</p>${siteForm(csrf, start, 'Save', false)}</section>`
		})()
	const rows = rules.sites.length == 0
		? '<p>No sites set yet.</p>'
		: rules.sites.map(s =>
			`<details><summary><b>${escapeHtml(s.domain)}</b>: ${s.click ? 'can click' : 'no clicking'}; keys: ${escapeHtml(keysText(s.keys))}</summary>`
			+ siteForm(csrf, s, 'Save', true)
			+ `<form method="post" action="/browser/remove"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`
			+ `<input type="hidden" name="domain" value="${escapeHtml(s.domain)}"><button class="remove">Remove</button></form></details>`).join('')
	const body = (saved == null ? '' : `<p class="saved">Saved ${escapeHtml(saved)}. Claude can try again now.</p>`)
		+ askBlock
		+ `<section><h2>Sites</h2><p class="note">Claude can read any site. It never types text or fills in forms. `
		+ `It clicks only where you allow it, and an address can carry only the keys you list. A site not listed: read only, no keys.</p>${rows}</section>`
		+ `<section><h2>Add a site</h2>${siteForm(csrf, { domain: '', click: false, keys: [] }, 'Add', false)}</section>`
	const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
		+ `<title>Claude's browser: your rules</title><style>`
		+ `body{font-family:system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;line-height:1.4}`
		+ `section{margin:1.5rem 0}.ask{border:2px solid #c60;border-radius:8px;padding:0 1rem 1rem}`
		+ `.saved{background:#e6f4ea;padding:.5rem 1rem;border-radius:6px}.note{color:#555}`
		+ `form.site{display:grid;gap:.5rem;margin:.5rem 0}fieldset{border:1px solid #ccc;border-radius:6px}fieldset label{display:block;margin:.25rem 0}`
		+ `button{font-size:1rem;padding:.5rem 1.25rem}.remove{background:none;border:1px solid #c00;color:#c00}.domain{font-weight:bold}`
		+ `details{border-bottom:1px solid #eee;padding:.5rem 0}input[name=domain],input[name=keys]{font-size:1rem;padding:.25rem}`
		+ `</style></head><body><h1>Claude's browser: your rules</h1>${body}</body></html>`
	return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } })
}

// Turns a submitted form into the change to the rules.
export function applyForm(rules: BrowserRules, path: string, form: FormData, now = Date.now()) {
	const domain = String(form.get('domain') ?? '')
	if (path == '/browser/remove')
		return { rules: removeSite(rules, domain), domain }
	const keys = form.get('keys_mode') == 'any'
		? '*' as const
		: String(form.get('keys') ?? '').split(',')
	const next = setSite(rules, { domain, click: form.get('click') == 'yes', keys }, now)
	return { rules: next, domain: next.sites.find(s => s.domain == domain.trim().toLowerCase().replace(/^www\./, ''))?.domain ?? domain }
}

export async function settings(request: Request, env: Env, hub: SettingsHub) {
	const url = new URL(request.url)
	if (url.pathname == '/browser/login')
		return login(request, env)
	const found = await session(request, env)
	if (found == null)
		return request.method == 'GET'
			? Response.redirect(new URL(`/browser/login?return=${encodeURIComponent(url.pathname + url.search)}`, env.PUBLIC_URL).toString(), 302)
			: page(401, 'Signed out', 'Open the settings link again to sign in.')
	if (request.method == 'GET' && url.pathname == '/browser')
		return renderSettings(await hub.browserRules(), found.csrf, readAsk(url), url.searchParams.get('saved') ?? undefined)
	if (request.method == 'POST' && (url.pathname == '/browser/site' || url.pathname == '/browser/remove')) {
		const form = await request.formData()
		if (form.get('csrf') != found.csrf)
			return page(403, 'Form expired', 'Reload the settings page and try again.')
		try {
			const { rules, domain } = applyForm(await hub.browserRules(), url.pathname, form)
			await hub.saveBrowserRules(rules)
			return Response.redirect(new URL(`/browser?saved=${encodeURIComponent(domain)}`, env.PUBLIC_URL).toString(), 303)
		}
		catch (error) {
			if (error instanceof BrowserRefusal)
				return page(400, 'Not saved', error.message)
			throw error
		}
	}
	return new Response('Not found', { status: 404 })
}
