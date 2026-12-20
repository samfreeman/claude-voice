// The browser rules (Sam, 2026-12-19; the record is /Claude/VÖRHAND/browser-permissions.md, section "Decided").
// Reading is open on every site. Typing is never allowed. Interacting is what's controlled, one domain at a time:
// whether Claude may click there, and which query string keys Claude may use there.
// A domain that isn't configured yet can be read, can't be clicked, and allows no query string keys.
// Shared by the Worker (which checks a request before sending it) and the agent (which checks it again, against the page it really sees).

export interface SiteRule {
	// The domain, lowercased, with no www. It covers its subdomains: youtube.com covers www.youtube.com and m.youtube.com.
	domain: string
	click: boolean
	// The query string keys allowed on this domain, or '*' for any.
	keys: string[] | '*'
	// When Sam set it.
	setAt?: number
}

export interface BrowserRules {
	sites: SiteRule[]
}

// The first configuration (Sam, 2026-12-19).
export const defaultRules: BrowserRules = {
	sites: [{ domain: 'youtube.com', click: true, keys: ['v', 't'] }]
}

// What Claude needs Sam to decide, so it can send him a link to the settings page.
export interface Ask {
	domain: string
	want: 'click' | 'keys'
	keys?: string[]
	// The page Sam is looking at, and the frame on it, so the question is in his terms, not just a domain's.
	page?: string
	frame?: string
}

export class BrowserRefusal extends Error {
	ask?: Ask

	constructor(message: string, ask?: Ask) {
		super(message)
		this.ask = ask
	}
}

// Keys Claude may press, on sites it may click. None of them types text, and Enter isn't one: it submits forms.
export const pressableKeys = ['Escape', 'Tab', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'] as const
export type PressableKey = typeof pressableKeys[number]

export function normalizeDomain(input: string) {
	const domain = input.trim().toLowerCase().replace(/^\*\./, '').replace(/^www\./, '').replace(/\.$/, '')
	if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(domain))
		throw new BrowserRefusal(`Not a domain: ${input}`)
	return domain
}

const covers = (domain: string, host: string) =>
	host == domain || host.endsWith('.' + domain)

// The most specific rule for a host: a rule for music.youtube.com beats one for youtube.com.
export function ruleFor(rules: BrowserRules, host: string) {
	const h = host.toLowerCase().replace(/\.$/, '')
	return rules.sites
		.filter(s => covers(s.domain, h))
		.sort((a, b) => b.domain.length - a.domain.length)[0]
}

// The domain to name when asking Sam about a host that has no rule: the host without www.
export const askDomain = (host: string) =>
	host.toLowerCase().replace(/^www\./, '').replace(/\.$/, '')

// Sam's machines and home network are never browsed: a page can't send Claude to his router or a local server.
export function privateHost(host: string) {
	const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
	if (h == 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan') || h.endsWith('.home.arpa'))
		return true
	if (h == '::1' || h == '::' || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h) || h.startsWith('::ffff:'))
		return true
	const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
	if (v4 == null)
		return !h.includes('.')
	const [a, b] = [Number(v4[1]), Number(v4[2])]
	return a == 0 || a == 10 || a == 127 || (a == 100 && b >= 64 && b <= 127) || (a == 169 && b == 254)
		|| (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168) || a >= 224
}

export function parseWebUrl(input: string) {
	let url: URL
	try {
		url = new URL(input)
	}
	catch {
		throw new BrowserRefusal(`Not a web address: ${input}`)
	}
	if (url.protocol != 'http:' && url.protocol != 'https:')
		throw new BrowserRefusal(`Only http and https addresses are browsed, not ${url.protocol}`)
	if (url.username != '' || url.password != '')
		throw new BrowserRefusal('Addresses with a user name or password in them aren\'t browsed.')
	if (privateHost(url.hostname))
		throw new BrowserRefusal(`${url.hostname} is on Sam's own network or machine, which the browser never goes to.`)
	return url
}

const queryKeys = (url: URL) =>
	[...new Set([...url.searchParams.keys()])]

// The query string keys an address uses that its domain doesn't allow.
export function disallowedKeys(rules: BrowserRules, url: URL) {
	const allowed = ruleFor(rules, url.hostname)?.keys ?? []
	return allowed == '*'
		? []
		: queryKeys(url).filter(k => !allowed.includes(k))
}

// Going to an address. Any site can be read, but only with the query string keys its domain allows.
export function checkGoto(rules: BrowserRules, input: string) {
	const url = parseWebUrl(input)
	const bad = disallowedKeys(rules, url)
	if (bad.length > 0) {
		const domain = ruleFor(rules, url.hostname)?.domain ?? askDomain(url.hostname)
		throw new BrowserRefusal(
			`${domain} doesn't allow the query string key${bad.length == 1 ? '' : 's'} ${bad.join(', ')}. `
			+ 'Go to the address without them, or ask Sam to allow them.',
			{ domain, want: 'keys', keys: bad, page: url.origin + url.pathname })
	}
	return url.toString()
}

// A click lands in a frame. It's judged by that frame's domain, not the page around it,
// so a payment frame on an allowed site still gets the payment site's rule.
export function checkClick(rules: BrowserRules, frameUrl: string, pageUrl?: string) {
	const frame = parseWebUrl(frameUrl)
	const rule = ruleFor(rules, frame.hostname)
	if (rule?.click == true)
		return rule
	const domain = rule?.domain ?? askDomain(frame.hostname)
	const page = pageUrl == null ? undefined : safeShort(pageUrl)
	const inFrame = page != null && new URL(pageUrl!).hostname != frame.hostname
	throw new BrowserRefusal(
		rule == null
			? `Claude hasn't been allowed to click on ${domain} yet${inFrame ? ` (a frame on ${page})` : ''}. Ask Sam.`
			: `Sam has set ${domain} to no clicking.`,
		rule == null ? { domain, want: 'click', page, frame: inFrame ? safeShort(frameUrl) : undefined } : undefined)
}

// A page Claude's click sends the browser to: reading it is free, but its address may carry only the keys its domain allows.
export function checkClickNavigation(rules: BrowserRules, input: string) {
	const url = parseWebUrl(input)
	const bad = disallowedKeys(rules, url)
	if (bad.length > 0) {
		const domain = ruleFor(rules, url.hostname)?.domain ?? askDomain(url.hostname)
		throw new BrowserRefusal(
			`The click led to ${domain} with the query string key${bad.length == 1 ? '' : 's'} ${bad.join(', ')}, which ${domain} doesn't allow, so the browser didn't go there.`,
			{ domain, want: 'keys', keys: bad, page: url.origin + url.pathname })
	}
	return url
}

export function checkKey(key: string): PressableKey {
	if (!(pressableKeys as readonly string[]).includes(key))
		throw new BrowserRefusal(`Claude can press only ${pressableKeys.join(', ')}. It never types text.`)
	return key as PressableKey
}

// A page's address without its query string, for showing Sam: query values can be long, or private.
function safeShort(input: string) {
	try {
		const url = new URL(input)
		return url.origin + url.pathname
	}
	catch {
		return undefined
	}
}

// Sam's answer from the settings page, checked and merged into the rules. Only the settings page calls this, never a tool.
export function setSite(rules: BrowserRules, input: { domain: string, click: boolean, keys: string[] | '*' }, now = Date.now()): BrowserRules {
	const domain = normalizeDomain(input.domain)
	const keys: SiteRule['keys'] = input.keys == '*'
		? '*'
		: [...new Set(input.keys.map(k => k.trim()).filter(k => k != ''))]
	if (keys != '*')
		for (const key of keys)
			if (key.length > 100 || /[\s&=#]/.test(key))
				throw new BrowserRefusal(`Not a query string key: ${key}`)
	const others = rules.sites.filter(s => s.domain != domain)
	return { sites: [...others, { domain, click: input.click, keys, setAt: now }].sort((a, b) => a.domain.localeCompare(b.domain)) }
}

export function removeSite(rules: BrowserRules, domain: string): BrowserRules {
	const d = normalizeDomain(domain)
	return { sites: rules.sites.filter(s => s.domain != d) }
}
