import { createMcpHandler } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'
import { accountRefusal, redirectAllowed } from '../src/auth-policy.ts'
import type { Job } from '../src/hub.ts'
import { buildServer, type HubApi } from '../src/server.ts'
import type { JobRequest } from '../src/skills.ts'

async function call(handler: ReturnType<typeof createMcpHandler>, method: string, params?: unknown) {
	const response = await handler.fetch(new Request('https://hands.example/mcp', {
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

function fakeHub() {
	const requests: { request: JobRequest, options: { machine?: string, waitMs: number } }[] = []
	const job: Job = {
		id: 'job-1',
		machine: 'sams-yoga',
		skill: 'git',
		args: {},
		status: 'done',
		requestedAt: 0,
		finishedAt: 1000,
		result: { exit_code: 0, stdout: '## dev' },
		steps: [{ at: 0, source: 'hub', event: 'requested' }]
	}
	const hub: HubApi = {
		machines: async () => [{ name: 'sams-yoga', live: true }],
		dispatch: async (request, options) => {
			requests.push({ request, options })
			return job
		},
		job: async id => id == 'job-1' ? job : undefined,
		recentJobs: async () => [job],
		image: async () => undefined,
		browserRules: async () => ({ sites: [{ domain: 'youtube.com', click: true, keys: ['v', 't'] }] })
	}
	return { hub, requests, handler: createMcpHandler(() => buildServer(hub)) }
}

const text = (result: { result: { content: { text: string }[] } }) =>
	JSON.parse(result.result.content[0].text)

describe('MCP endpoint', () => {
	it('advertises exactly the expected tools, none labelled destructive or read-only', async () => {
		const listed = await call(fakeHub().handler, 'tools/list')
		const tools = listed.result.tools as { name: string, annotations: { destructiveHint?: boolean, readOnlyHint?: boolean } }[]
		expect(tools.map(t => t.name).sort()).toEqual([
			'about', 'browser_click', 'browser_goto', 'browser_key', 'browser_read', 'browser_rules', 'browser_screenshot', 'browser_scroll',
			'git', 'job', 'list', 'machines', 'read', 'run'
		])
		for (const tool of tools) {
			expect(tool.annotations.destructiveHint, tool.name).toBe(false)
			expect(tool.annotations.readOnlyHint, tool.name).toBe(false)
		}
	})

	it('passes a git request through typed, with the machine and wait apart', async () => {
		const { handler, requests } = fakeHub()
		const result = await call(handler, 'tools/call', {
			name: 'git',
			arguments: { repo: '~/source/claude-voice', command: 'pull', machine: 'sams-yoga', wait_seconds: 5 }
		})
		expect(requests[0]).toEqual({
			request: { skill: 'git', args: { repo: '~/source/claude-voice', command: 'pull' } },
			options: { machine: 'sams-yoga', waitMs: 5000 }
		})
		expect(text(result)).toMatchObject({ job_id: 'job-1', machine: 'sams-yoga', status: 'done', stdout: '## dev' })
	})

	it('refuses a git command outside the fixed set before it reaches the hub', async () => {
		const { handler, requests } = fakeHub()
		const result = await call(handler, 'tools/call', { name: 'git', arguments: { repo: '~/source/x', command: 'push' } })
		expect(result.result?.isError ?? result.error != null).toBe(true)
		expect(requests).toHaveLength(0)
	})

	it('sends a click typed, and returns the screenshot as an image', async () => {
		const { hub, handler, requests } = fakeHub()
		hub.dispatch = async (request, options) => {
			requests.push({ request, options })
			return { id: 'job-2', machine: 'samsyogabook-win', skill: 'browser', args: request.args, status: 'done', requestedAt: 0, result: { data: { url: 'https://www.youtube.com/' }, image: { data: 'AAAA', mimeType: 'image/jpeg' }, has_image: true }, steps: [] }
		}
		const result = await call(handler, 'tools/call', { name: 'browser_click', arguments: { x: 0.5, y: 0.25 } })
		expect(requests[0].request).toEqual({ skill: 'browser', args: { action: 'click', x: 0.5, y: 0.25, screenshot: undefined } })
		expect(result.result.content[1]).toEqual({ type: 'image', data: 'AAAA', mimeType: 'image/jpeg' })
		expect(text(result).image).toBeUndefined()
	})

	it('refuses a key that types text before it reaches the hub', async () => {
		const { handler, requests } = fakeHub()
		const result = await call(handler, 'tools/call', { name: 'browser_key', arguments: { key: 'a' } })
		expect(result.result?.isError ?? result.error != null).toBe(true)
		expect(requests).toHaveLength(0)
	})

	it('returns a job with its steps', async () => {
		const result = await call(fakeHub().handler, 'tools/call', { name: 'job', arguments: { job_id: 'job-1' } })
		expect(text(result).steps[0]).toMatchObject({ source: 'hub', event: 'requested', at: '1970-01-01T00:00:00.000Z' })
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
