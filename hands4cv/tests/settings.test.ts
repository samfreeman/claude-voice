import { describe, expect, it } from 'vitest'
import { applyForm, askQuestion, readAsk, renderSettings } from '../src/settings.ts'
import type { BrowserRules } from '../src/browser-rules.ts'

const rules: BrowserRules = { sites: [{ domain: 'youtube.com', click: true, keys: ['v', 't'] }] }

const form = (fields: Record<string, string>) => {
	const data = new FormData()
	for (const [k, v] of Object.entries(fields))
		data.set(k, v)
	return data
}

describe('settings page', () => {
	it('reads the question from a refusal\'s link and words it in Sam\'s terms', () => {
		const ask = readAsk(new URL('https://h.example/browser?ask=sketchfab.com&want=click&page=https%3A%2F%2Fassetstore.unity.com%2Fpackages%2Fx&frame=https%3A%2F%2Fsketchfab.com%2Fmodels%2F1%2Fembed'))!
		expect(ask).toEqual({ domain: 'sketchfab.com', want: 'click', keys: [], page: 'https://assetstore.unity.com/packages/x', frame: 'https://sketchfab.com/models/1/embed' })
		expect(askQuestion(ask)).toBe('On https://assetstore.unity.com/packages/x, there\'s a frame from https://sketchfab.com/models/1/embed. Claude wants to click there. Can it click on sketchfab.com?')
		expect(askQuestion({ domain: 'google.com', want: 'keys', keys: ['q'], page: 'https://www.google.com/search' }))
			.toBe('The page is https://www.google.com/search. Claude wants to use q in the address on google.com.')
	})

	it('saves Sam\'s answer, and removes a site', () => {
		const added = applyForm(rules, '/browser/site', form({ domain: 'www.Sketchfab.com', click: 'yes', keys_mode: 'any' }), 5)
		expect(added.domain).toBe('sketchfab.com')
		expect(added.rules.sites).toContainEqual({ domain: 'sketchfab.com', click: true, keys: '*', setAt: 5 })
		const listed = applyForm(added.rules, '/browser/site', form({ domain: 'google.com', click: 'no', keys_mode: 'list', keys: 'q, hl' }), 6)
		expect(listed.rules.sites).toContainEqual({ domain: 'google.com', click: false, keys: ['q', 'hl'], setAt: 6 })
		expect(applyForm(listed.rules, '/browser/remove', form({ domain: 'google.com' })).rules.sites.map(s => s.domain)).toEqual(['sketchfab.com', 'youtube.com'])
	})

	it('escapes everything from a link before showing it', async () => {
		const ask = readAsk(new URL('https://h.example/browser?ask=x.com&want=click&page=%3Cscript%3Ealert(1)%3C%2Fscript%3E'))
		const html = await renderSettings(rules, 'tok"en', ask).text()
		expect(html).not.toContain('<script>')
		expect(html).toContain('&#60;script&#62;')
		expect(html).not.toContain('tok"en')
	})
})
