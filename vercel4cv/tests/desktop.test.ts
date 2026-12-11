import type { CallToolResult } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'
import { click, key, launch, screen, screenshot, scroll, typeText } from '../src/desktop'
import { VercelClient } from '../src/sandbox-api'
import type { ToolContext } from '../src/tools'
import { FakeVercel } from './fake-vercel'

function setup() {
	const fake = new FakeVercel()
	const ctx: ToolContext = {
		api: new VercelClient(fake.fetch, { token: 'test-token', projectId: 'prj_x', baseUrl: 'https://api.vercel.test' }),
		sandboxName: 'vorhand'
	}
	return { fake, ctx }
}

const scripts = (fake: FakeVercel) =>
	fake.requests
		.filter(r => r.method == 'POST' && r.url.pathname.endsWith('/cmd'))
		.map(r => r.body as { args: string[], env?: Record<string, string> })

const text = (result: CallToolResult) =>
	JSON.parse((result.content[0] as { text: string }).text)

describe('screen', () => {
	it('starts screen-relay on the 8080 route when it isn\'t running and returns its state', async () => {
		const { fake, ctx } = setup()
		fake.nextOutput = { lines: [{ stream: 'stdout', data: '{"viewer":"https://sb-viewer.vercel.run/#token=abc","resolution":"1280x720"}\n' }], exitCode: 0 }
		const result = text(await screen(ctx))
		expect(result.viewer).toBe('https://sb-viewer.vercel.run/#token=abc')
		expect(result.note).toMatch(/Release control/)
		const [sent] = scripts(fake)
		expect(sent.args[1]).toContain('process.exit(s && s.running ? 0 : 1)')
		expect(sent.args[1]).toContain('screen-relay up -d --yes --bind 0.0.0.0 --public "$VIEWER_URL"')
		expect(sent.env).toEqual({ VIEWER_URL: 'https://sb-viewer.vercel.run' })
	})

	it('says so when the sandbox has no viewer port', async () => {
		const { fake, ctx } = setup()
		fake.routes = []
		await expect(screen(ctx)).rejects.toThrow(/NO_VIEWER_PORT/)
	})
})

describe('screenshot', () => {
	it('returns the PNG as an image, from a file of its own', async () => {
		const { fake, ctx } = setup()
		fake.screenshot = new Uint8Array([137, 80, 78, 71])
		const result = await screenshot(ctx)
		expect(result.content[0]).toEqual({ type: 'image', data: 'iVBORw==', mimeType: 'image/png' })
		await screenshot(ctx)
		const [first, second] = scripts(fake)
		expect(first.env?.SHOT).toMatch(/^\/tmp\/vercel4cv-shot-[0-9a-f-]{36}\.png$/)
		expect(second.env?.SHOT).not.toBe(first.env?.SHOT)
		const reads = fake.requests.filter(r => r.url.pathname.endsWith('/fs/read')).map(r => (r.body as { path: string }).path)
		expect(reads).toEqual([first.env?.SHOT, second.env?.SHOT])
	})

	it('waits for a screenshot already in flight instead of failing busy, and says so if it never clears', async () => {
		const { fake, ctx } = setup()
		fake.screenshot = new Uint8Array([137])
		await screenshot(ctx)
		const [sent] = scripts(fake)
		expect(sent.args[1]).toContain('grep -qi busy')
		expect(sent.args[1]).toContain('BUSY: another screenshot was still being taken')
		fake.nextOutput = { lines: [{ stream: 'stderr', data: 'BUSY: another screenshot was still being taken after 3 seconds.' }], exitCode: 1 }
		await expect(screenshot(ctx)).rejects.toThrow(/BUSY: another screenshot/)
	})

	it('with wake false, reports NOT_RUNNING and leaves a stopped sandbox stopped', async () => {
		const { fake, ctx } = setup()
		fake.sessionStatus = 'stopped'
		await expect(screenshot(ctx, { wake: false })).rejects.toThrow(/NOT_RUNNING/)
		expect(fake.sessionStatus).toBe('stopped')
		expect(scripts(fake)).toEqual([])
	})

	it('reports screen-relay\'s failure plainly', async () => {
		const { fake, ctx } = setup()
		fake.nextOutput = { lines: [{ stream: 'stderr', data: 'not_running: start it with screen-relay up' }], exitCode: 1 }
		await expect(screenshot(ctx)).rejects.toThrow(/Screenshot failed \(exit 1\): not_running/)
	})
})

describe('input', () => {
	it('clicks with fractions, repeats for a double click, and refuses pixels', async () => {
		const { fake, ctx } = setup()
		await click(ctx, { x: 0.5, y: 0.25, count: 2 })
		expect(scripts(fake)[0].args[1]).toBe('screen-relay click 0.5 0.25 --button left && screen-relay click 0.5 0.25 --button left')
		await expect(click(ctx, { x: 640, y: 0.5 })).rejects.toThrow(/fraction/)
	})

	it('passes typed text and launched commands through the environment, never the command line', async () => {
		const { fake, ctx } = setup()
		await typeText(ctx, { text: 'it\'s "quoted"; rm -rf /' })
		await launch(ctx, { command: 'google-chrome --no-first-run https://example.com' })
		const [typed, launched] = scripts(fake)
		expect(typed.args[1]).toBe('screen-relay type "$TEXT"')
		expect(typed.env).toEqual({ TEXT: 'it\'s "quoted"; rm -rf /' })
		expect(launched.env).toEqual({ APP: 'google-chrome --no-first-run https://example.com' })
	})

	it('accepts key names and refuses anything else', async () => {
		const { fake, ctx } = setup()
		await key(ctx, { keys: ['ctrl+l', 'Enter'] })
		expect(scripts(fake)[0].args[1]).toBe('screen-relay key ctrl+l Enter')
		await expect(key(ctx, { keys: ['Enter; reboot'] })).rejects.toThrow(/Not a key name/)
	})

	it('scrolls by notches and needs a direction', async () => {
		const { fake, ctx } = setup()
		await scroll(ctx, { x: 0.5, y: 0.5, dy: 3 })
		expect(scripts(fake)[0].args[1]).toBe('screen-relay scroll 0.5 0.5 --dy 3 --dx 0')
		await expect(scroll(ctx, { x: 0.5, y: 0.5 })).rejects.toThrow(/needs dy or dx/)
	})
})
