import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BrowserDriver, viewport } from '../agent/browser.ts'
import type { BrowserRules } from '../src/browser-rules.ts'

// The browser driver against a real Chromium, headless, with test domains mapped to a local server.
// a.test can be clicked (no keys); c.test can be clicked (any key); b.test and d.test aren't configured.
// Set CHROMIUM to a Chromium binary; without one these tests are skipped.

const chromium = process.env.CHROMIUM ?? join(process.env.HOME ?? '', '.cache/ms-playwright/chromium-1182/chrome-linux/chrome')
const run = existsSync(chromium) ? describe : describe.skip

const rules: BrowserRules = {
	sites: [
		{ domain: 'a.test', click: true, keys: [] },
		{ domain: 'c.test', click: true, keys: '*' }
	]
}

// Points on the test page, as fractions of the view.
const at = (x: number, y: number) =>
	({ x: x / viewport.width, y: y / viewport.height })

let server: Server
let port = 0
let driver: BrowserDriver
let profile: string
const steps: string[] = []
const report = (event: string) => {
	steps.push(event)
}

const box = (top: number, left: number, inner: string) =>
	`<div style="position:absolute;top:${top}px;left:${left}px;width:300px;height:60px">${inner}</div>`

function page(host: string, path: string) {
	const url = (h: string, p: string) =>
		`http://${h}:${port}${p}`
	if (host == 'a.test' && path == '/')
		return `<!doctype html><title>A home</title><body style="margin:0">`
			+ box(0, 0, `<a href="${url('b.test', '/plain')}" style="display:block;height:60px">plain link</a>`)
			+ box(100, 0, `<a href="${url('b.test', '/landing?amount=100')}" style="display:block;height:60px">loaded link</a>`)
			+ box(200, 0, `<form method="post" action="${url('b.test', '/pay')}"><input type="hidden" name="amount" value="100"><button style="width:300px;height:60px">pay</button></form>`)
			+ box(300, 0, '<input id="name" style="width:300px;height:50px">')
			+ `<iframe src="${url('c.test', '/frame')}" style="position:absolute;top:0;left:400px;width:400px;height:200px;border:0"></iframe>`
			+ `<iframe src="${url('d.test', '/frame')}" style="position:absolute;top:300px;left:400px;width:400px;height:200px;border:0"></iframe>`
			+ '<p style="position:absolute;top:600px">Readable words on A.</p></body>'
	if (path == '/frame')
		return `<!doctype html><body style="margin:0"><button id="b" style="width:400px;height:200px" onclick="this.textContent='clicked ${host}'">frame ${host}</button></body>`
	return `<!doctype html><title>${host} ${path}</title><body>${host} ${path}</body>`
}

run('browser driver, real Chromium', () => {
	beforeAll(async () => {
		server = createServer((request, response) => {
			const host = (request.headers.host ?? '').split(':')[0]
			const path = request.url ?? '/'
			response.writeHead(200, { 'Content-Type': 'text/html' })
			response.end(page(host, path.split('?')[0] == '/landing' ? '/landing' : path))
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		port = (server.address() as { port: number }).port
		profile = mkdtempSync(join(tmpdir(), 'hands-browser-'))
		driver = new BrowserDriver({
			exe: chromium,
			profile,
			port: 9500 + Math.floor(Math.random() * 400),
			headless: true,
			extraArgs: ['--host-resolver-rules=MAP *.test 127.0.0.1', '--no-sandbox']
		})
	}, 30_000)

	afterAll(async () => {
		driver?.close()
		server?.close()
		await new Promise(resolve => setTimeout(resolve, 500))
		rmSync(profile, { recursive: true, force: true })
	})

	const go = (path = '/') =>
		driver.run({ action: 'goto', url: `http://a.test:${port}${path}` }, rules, report)

	it('opens a page and returns a screenshot', async () => {
		const outcome = await go()
		expect(outcome.ok, JSON.stringify(outcome.result.error)).toBe(true)
		expect(outcome.result.data).toMatchObject({ title: 'A home' })
		expect(outcome.result.image?.mimeType).toBe('image/jpeg')
		expect(outcome.result.image!.data.length).toBeGreaterThan(1000)
	}, 30_000)

	it('reads the page\'s text', async () => {
		const outcome = await driver.run({ action: 'read' }, rules, report)
		expect((outcome.result.data as { text: string }).text).toContain('Readable words on A.')
	}, 30_000)

	it('refuses an address with a key its domain doesn\'t allow, and Sam\'s own network', async () => {
		const keyed = await driver.run({ action: 'goto', url: `http://b.test:${port}/?x=1` }, rules, report)
		expect(keyed.ok).toBe(false)
		expect(keyed.result.ask).toMatchObject({ domain: 'b.test', want: 'keys', keys: ['x'] })
		const local = await driver.run({ action: 'goto', url: `http://127.0.0.1:${port}/` }, rules, report)
		expect(local.result.error).toMatch(/own network/)
	}, 30_000)

	it('follows a click to a page with no query string', async () => {
		await go()
		const outcome = await driver.run({ action: 'click', ...at(150, 30), screenshot: false }, rules, report)
		expect(outcome.ok, JSON.stringify(outcome.result)).toBe(true)
		expect(outcome.result.data).toMatchObject({ url: `http://b.test:${port}/plain` })
	}, 30_000)

	it('blocks a click that leads to an address carrying a key, and says what to ask Sam', async () => {
		await go()
		const outcome = await driver.run({ action: 'click', ...at(150, 130), screenshot: false }, rules, report)
		expect(outcome.result.data).toMatchObject({ url: `http://a.test:${port}/` })
		expect((outcome.result.data as { blocked: string[] }).blocked[0]).toMatch(/amount/)
		expect(outcome.result.ask).toMatchObject({ domain: 'b.test', want: 'keys', keys: ['amount'] })
	}, 30_000)

	it('blocks a click that would send a form to a site Claude can\'t click', async () => {
		await go()
		const outcome = await driver.run({ action: 'click', ...at(150, 230), screenshot: false }, rules, report)
		expect(outcome.result.data).toMatchObject({ url: `http://a.test:${port}/` })
		expect((outcome.result.data as { blocked: string[] }).blocked[0]).toMatch(/form/)
	}, 30_000)

	it('judges a click in a frame by the frame: allowed in c.test, asked about in d.test', async () => {
		await go()
		await new Promise(resolve => setTimeout(resolve, 500))
		const allowed = await driver.run({ action: 'click', ...at(600, 100), screenshot: false }, rules, report)
		expect(allowed.ok, JSON.stringify(allowed.result)).toBe(true)
		expect(allowed.result.data).toMatchObject({ clicked: { frame: `http://c.test:${port}/frame` } })
		const asked = await driver.run({ action: 'click', ...at(600, 400), screenshot: false }, rules, report)
		expect(asked.ok).toBe(false)
		expect(asked.result.ask).toEqual({ domain: 'd.test', want: 'click', page: `http://a.test:${port}/`, frame: `http://d.test:${port}/frame` })
	}, 30_000)

	it('never types: refuses Space while a text box has the keyboard', async () => {
		await go()
		await driver.run({ action: 'click', ...at(150, 325), screenshot: false }, rules, report)
		const space = await driver.run({ action: 'key', key: 'Space', screenshot: false }, rules, report)
		expect(space.ok).toBe(false)
		expect(space.result.error).toMatch(/never types/)
		const letter = await driver.run({ action: 'key', key: 'a', screenshot: false }, rules, report)
		expect(letter.result.error).toMatch(/never types text/)
		const tab = await driver.run({ action: 'key', key: 'Tab', screenshot: false }, rules, report)
		expect(tab.ok, JSON.stringify(tab.result)).toBe(true)
	}, 30_000)
})
