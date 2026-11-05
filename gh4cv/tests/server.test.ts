import { createMcpHandler } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'
import { buildServer } from '../src/server'
import { owner, repo, setup } from './helpers'

const expectedTools = [
	'commit_changes',
	'compare',
	'edit_file',
	'get_tree',
	'read_files'
]

async function call(handler: ReturnType<typeof createMcpHandler>, method: string, params?: unknown) {
	const response = await handler.fetch(new Request('https://gh4cv.example/mcp', {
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

describe('MCP endpoint', () => {
	it('advertises exactly the expected tools', async () => {
		const { ctx } = setup()
		const handler = createMcpHandler(() => buildServer(ctx))
		const listed = await call(handler, 'tools/list')
		expect(listed.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(expectedTools)
	})

	it('serves read_files over HTTP with the file verbatim in the second block', async () => {
		const { fake, ctx } = setup()
		const html = '<div class="a">&amp; <b>bold</b></div>\r\n'
		await fake.createRepo(owner, repo, { 'x.html': html })
		const handler = createMcpHandler(() => buildServer(ctx))
		const response = await call(handler, 'tools/call', { name: 'read_files', arguments: { owner, repo, paths: ['x.html'] } })
		expect(response.result.isError).toBeFalsy()
		expect(response.result.content[1].text).toBe(html)
	})

	it('reports tool failures plainly as isError results', async () => {
		const { fake, ctx } = setup()
		await fake.createRepo(owner, repo, { 'a.md': 'a' })
		const handler = createMcpHandler(() => buildServer(ctx))
		const response = await call(handler, 'tools/call', {
			name: 'edit_file',
			arguments: { owner, repo, branch: 'main', path: 'a.md', expected_sha: 'x', message: 'm', mode: 'append', text: 'b' }
		})
		expect(response.result.isError).toBe(true)
		expect(response.result.content[0].text).toMatch(/PROTECTED_BRANCH/)
	})
})
