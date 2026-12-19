import { describe, expect, it } from 'vitest'
import {
	BrowserRefusal,
	checkClick,
	checkClickNavigation,
	checkGoto,
	checkKey,
	defaultRules,
	normalizeDomain,
	privateHost,
	removeSite,
	ruleFor,
	setSite,
	type BrowserRules
} from '../src/browser-rules.ts'

const refusal = (fn: () => unknown) => {
	try {
		fn()
	}
	catch (error) {
		if (error instanceof BrowserRefusal)
			return error
		throw error
	}
	throw new Error('Expected a refusal')
}

const rules: BrowserRules = {
	sites: [
		{ domain: 'youtube.com', click: true, keys: ['v', 't'] },
		{ domain: 'sketchfab.com', click: true, keys: '*' },
		{ domain: 'paypal.com', click: false, keys: [] }
	]
}

describe('reading', () => {
	it('goes to any site with no query string', () => {
		expect(checkGoto(rules, 'https://www.usaa.com/')).toBe('https://www.usaa.com/')
		expect(checkGoto(rules, 'https://assetstore.unity.com/packages/3d/animations/ultimate-animation-collection-195459')).toContain('assetstore.unity.com')
		expect(checkGoto(rules, 'https://www.paypal.com/myaccount')).toContain('paypal.com')
	})

	it('allows only the query keys a domain allows, and none on a new domain', () => {
		expect(checkGoto(rules, 'https://www.youtube.com/watch?v=SQAZFsIQA7g&t=42')).toContain('v=SQAZFsIQA7g')
		const youtube = refusal(() => checkGoto(rules, 'https://www.youtube.com/watch?v=x&list=y'))
		expect(youtube.message).toMatch(/list/)
		expect(youtube.ask).toMatchObject({ domain: 'youtube.com', want: 'keys', keys: ['list'] })
		const google = refusal(() => checkGoto(rules, 'https://www.google.com/search?q=ultimate+animation'))
		expect(google.ask).toMatchObject({ domain: 'google.com', want: 'keys', keys: ['q'], page: 'https://www.google.com/search' })
		expect(checkGoto(rules, 'https://sketchfab.com/models/abc?anything=1&else=2')).toContain('anything=1')
	})

	it('keeps the part after # (it never leaves the browser)', () => {
		expect(checkGoto(rules, 'https://example.com/page#section')).toBe('https://example.com/page#section')
	})

	it('refuses anything but http and https, and Sam\'s own network', () => {
		for (const bad of [
			'file:///C:/Users/samfr/secret.txt',
			'javascript:alert(1)',
			'chrome://settings',
			'http://localhost:8080/',
			'http://127.0.0.1/',
			'http://192.168.1.1/',
			'http://10.0.0.5/',
			'http://172.20.0.1/',
			'http://169.254.169.254/latest/meta-data',
			'http://[::1]/',
			'http://router/',
			'http://printer.local/',
			'https://user:pass@example.com/',
			'not a url'
		])
			expect(() => checkGoto(rules, bad), bad).toThrow(BrowserRefusal)
	})
})

describe('clicking', () => {
	it('is allowed only on domains Sam allowed, subdomains included', () => {
		expect(checkClick(rules, 'https://www.youtube.com/watch?v=x').domain).toBe('youtube.com')
		expect(checkClick(rules, 'https://m.youtube.com/').domain).toBe('youtube.com')
		expect(() => checkClick(rules, 'https://notyoutube.com/')).toThrow(BrowserRefusal)
	})

	it('asks about a new domain, and names the page around a frame', () => {
		const unity = refusal(() => checkClick(rules, 'https://assetstore.unity.com/packages/x?y=1'))
		expect(unity.ask).toEqual({ domain: 'assetstore.unity.com', want: 'click', page: undefined, frame: undefined })
		const framed = refusal(() => checkClick(rules, 'https://player.vimeo.com/video/1?token=secret', 'https://assetstore.unity.com/packages/x?q=1'))
		expect(framed.message).toMatch(/a frame on https:\/\/assetstore\.unity\.com\/packages\/x/)
		expect(framed.ask).toEqual({ domain: 'player.vimeo.com', want: 'click', page: 'https://assetstore.unity.com/packages/x', frame: 'https://player.vimeo.com/video/1' })
	})

	it('judges a click in a frame by the frame, not the page around it', () => {
		expect(checkClick(rules, 'https://sketchfab.com/models/abc/embed', 'https://assetstore.unity.com/packages/x').domain).toBe('sketchfab.com')
		const payment = refusal(() => checkClick(rules, 'https://www.paypal.com/checkout', 'https://www.youtube.com/watch?v=x'))
		expect(payment.message).toMatch(/no clicking/)
		expect(payment.ask).toBeUndefined()
	})

	it('lets a click lead anywhere, but only with allowed query keys', () => {
		expect(checkClickNavigation(rules, 'https://www.youtube.com/watch?v=abc').hostname).toBe('www.youtube.com')
		expect(checkClickNavigation(rules, 'https://example.com/article').hostname).toBe('example.com')
		const loaded = refusal(() => checkClickNavigation(rules, 'https://www.paypal.com/send?amount=100&to=someone'))
		expect(loaded.ask).toMatchObject({ domain: 'paypal.com', want: 'keys', keys: ['amount', 'to'] })
	})

	it('presses only keys that never type text, and not Enter', () => {
		expect(checkKey('Space')).toBe('Space')
		expect(checkKey('PageDown')).toBe('PageDown')
		for (const bad of ['Enter', 'a', 'A', 'Control+v', 'Backspace', ''])
			expect(() => checkKey(bad), bad).toThrow(/never types text/)
	})
})

describe('the rules themselves', () => {
	it('start with youtube.com, clicking allowed, keys v and t', () => {
		expect(defaultRules.sites).toEqual([{ domain: 'youtube.com', click: true, keys: ['v', 't'] }])
	})

	it('pick the most specific rule', () => {
		const both: BrowserRules = { sites: [{ domain: 'google.com', click: false, keys: ['q'] }, { domain: 'docs.google.com', click: true, keys: [] }] }
		expect(ruleFor(both, 'docs.google.com')?.domain).toBe('docs.google.com')
		expect(ruleFor(both, 'www.google.com')?.domain).toBe('google.com')
		expect(ruleFor(both, 'google.co.uk')).toBeUndefined()
	})

	it('save Sam\'s answer, replacing an earlier one for the same domain', () => {
		const once = setSite(rules, { domain: 'www.Google.com', click: false, keys: ['q', 'q', ' '] }, 1)
		expect(ruleFor(once, 'www.google.com')).toEqual({ domain: 'google.com', click: false, keys: ['q'], setAt: 1 })
		const twice = setSite(once, { domain: 'google.com', click: true, keys: '*' }, 2)
		expect(twice.sites.filter(s => s.domain == 'google.com')).toEqual([{ domain: 'google.com', click: true, keys: '*', setAt: 2 }])
		expect(removeSite(twice, 'google.com').sites.some(s => s.domain == 'google.com')).toBe(false)
	})

	it('refuse a bad domain or key', () => {
		for (const bad of ['', 'localhost', 'http://x.com', 'a b.com', '-x.com'])
			expect(() => normalizeDomain(bad), bad).toThrow(BrowserRefusal)
		expect(() => setSite(rules, { domain: 'x.com', click: true, keys: ['a=b'] })).toThrow(/key/)
	})

	it('know Sam\'s own network', () => {
		expect(privateHost('192.168.0.10')).toBe(true)
		expect(privateHost('8.8.8.8')).toBe(false)
		expect(privateHost('youtube.com')).toBe(false)
	})
})
