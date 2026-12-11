import { createMcpHandler } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'
import { accountRefusal, redirectAllowed } from '../src/auth-policy'
import { VercelClient } from '../src/sandbox-api'
import { buildServer } from '../src/server'
import { FakeVercel } from './fake-vercel'

async function call(handler: ReturnType<typeof createMcpHandler>, method: string, params?: unknown) {
	const response = await handler.fetch(new Request('https://vercel.example/mcp', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Accept': 'application/json, text/event-stream',
			'MCP-Protocol-Version': '2025-06-18'
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
	}))
	const text = await response.text()
	return response.headers.get('content-type')?.includes('text/event-stream')
		? text.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6))).find(m => m.id == 1)
		: JSON.parse(text)
}

function handler() {
	const fake = new FakeVercel()
	const api = new VercelClient(fake.fetch, { token: 'test-token', projectId: 'prj_x', baseUrl: 'https://api.vercel.test' })
	return { fake, handler: createMcpHandler(() => buildServer({ api, sandboxName: 'vorhand', sleep: async () => {} })) }
}

describe('MCP endpoint', () => {
	it('advertises exactly the expected tools, none labelled destructive', async () => {
		const listed = await call(handler().handler, 'tools/list')
		const tools = listed.result.tools as { name: string, annotations: { destructiveHint?: boolean, readOnlyHint?: boolean } }[]
		expect(tools.map(t => t.name).sort()).toEqual([
			'click', 'commands', 'extend', 'key', 'launch', 'logs', 'run', 'screen', 'screenshot', 'scroll', 'status', 'stop', 'type', 'wake'
		])
		for (const tool of tools)
			expect(tool.annotations.destructiveHint, tool.name).toBe(false)
		const readOnly = tools.filter(t => t.annotations.readOnlyHint).map(t => t.name).sort()
		expect(readOnly).toEqual(['commands', 'logs', 'screenshot', 'status'])
	})

	it('runs a command over HTTP', async () => {
		const { fake, handler: h } = handler()
		fake.nextOutput = { lines: [{ stream: 'stdout', data: 'v22\n' }], exitCode: 0 }
		const result = await call(h, 'tools/call', { name: 'run', arguments: { command: 'node --version' } })
		const text = JSON.parse(result.result.content[0].text)
		expect(text).toMatchObject({ finished: true, exit_code: 0, stdout: 'v22\n' })
	})
})

describe('auth policy', () => {
	it('admits only the configured account and only Claude\'s redirect hosts', () => {
		expect(accountRefusal('dbid:me', 'dbid:me')).toBeUndefined()
		expect(accountRefusal('dbid:other', 'dbid:me')).toMatch(/isn't allowed/)
		expect(accountRefusal('dbid:me', undefined)).toMatch(/admits no one/)
		expect(redirectAllowed('https://claude.ai/api/mcp/auth_callback', 'claude.ai,claude.com')).toBe(true)
		expect(redirectAllowed('https://evil.com/cb', 'claude.ai,claude.com')).toBe(false)
	})
})
