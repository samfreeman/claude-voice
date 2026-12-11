import type { CallToolResult } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'
import { VercelClient } from '../src/sandbox-api'
import { commands, extend, logs, run, status, stop, wake, type ToolContext } from '../src/tools'
import { FakeVercel } from './fake-vercel'

function setup(token = 'test-token') {
	const fake = new FakeVercel()
	const ctx: ToolContext = {
		api: new VercelClient(fake.fetch, { token, projectId: 'prj_x', teamId: 'team_x', baseUrl: 'https://api.vercel.test' }),
		sandboxName: 'vorhand'
	}
	return { fake, ctx }
}

const body = (result: CallToolResult) =>
	JSON.parse((result.content[0] as { text: string }).text)

describe('status', () => {
	it('reads the sandbox without resuming it, scoped to the project and team', async () => {
		const { fake, ctx } = setup()
		const result = body(await status(ctx))
		expect(result.session_status).toBe('stopped')
		const request = fake.requests[0]
		expect(request.url.searchParams.get('resume')).toBe('false')
		expect(request.url.searchParams.get('projectId')).toBe('prj_x')
		expect(request.url.searchParams.get('teamId')).toBe('team_x')
	})
})

describe('wake', () => {
	it('resumes a stopped sandbox and can extend it in the same call', async () => {
		const { fake, ctx } = setup()
		const result = body(await wake(ctx, { extend_minutes: 15 }))
		expect(result.session_status).toBe('running')
		expect(result.resumed).toBe(true)
		expect(fake.timeout).toBe(20 * 60000)
	})
})

describe('extend', () => {
	it('refuses when the sandbox isn\'t running', async () => {
		const { ctx } = setup()
		await expect(extend(ctx, { minutes: 10 })).rejects.toThrow(/NOT_RUNNING/)
	})
})

describe('run', () => {
	it('wakes the sandbox, runs through bash -lc and returns output and exit code in one call', async () => {
		const { fake, ctx } = setup()
		fake.nextOutput = { lines: [{ stream: 'stdout', data: '/usr/bin/firefox\n' }, { stream: 'stderr', data: 'warn\n' }], exitCode: 0 }
		const result = body(await run(ctx, { command: 'which firefox' }))
		expect(result).toMatchObject({ finished: true, exit_code: 0, stdout: '/usr/bin/firefox\n', stderr: 'warn\n' })
		const started = fake.requests.find(r => r.method == 'POST' && r.url.pathname.endsWith('/cmd'))
		expect(started?.body).toMatchObject({ command: 'bash', args: ['-lc', 'which firefox'] })
		expect(fake.sessionStatus).toBe('running')
	})

	it('reports a failing command\'s exit code without treating it as a tool failure', async () => {
		const { fake, ctx } = setup()
		fake.nextOutput = { lines: [{ stream: 'stderr', data: 'nope\n' }], exitCode: 2 }
		const result = await run(ctx, { command: 'false' })
		expect(result.isError).toBeUndefined()
		expect(body(result)).toMatchObject({ finished: true, exit_code: 2, stderr: 'nope\n' })
	})

	it('returns what it has and the command id when the command outlasts the wait', async () => {
		const { fake, ctx } = setup()
		fake.nextOutput = { lines: [{ stream: 'stdout', data: 'building...\n' }], exitCode: null, hangs: true }
		const result = body(await run(ctx, { command: 'npm run build', wait_seconds: 1 }))
		expect(result.finished).toBe(false)
		expect(result.stdout).toBe('building...\n')
		expect(result.command_id).toMatch(/^cmd_/)
		expect(result.note).toMatch(/Call logs/)
	})

	it('keeps the end of long output and says how much was dropped', async () => {
		const { fake, ctx } = setup()
		fake.nextOutput = { lines: [{ stream: 'stdout', data: 'a'.repeat(1500) }, { stream: 'stdout', data: 'END' }], exitCode: 0 }
		const result = body(await run(ctx, { command: 'cat big', max_output_chars: 1000 }))
		expect(result.stdout).toHaveLength(1000)
		expect(result.stdout.endsWith('END')).toBe(true)
		expect(result.stdout_truncated_chars).toBe(503)
	})

	it('reports Vercel\'s refusal plainly', async () => {
		const { ctx } = setup('wrong-token')
		await expect(run(ctx, { command: 'ls' })).rejects.toThrow('Vercel rejected GET /v2/sandboxes/vorhand (403): forbidden: Not authorized {"invalidToken":true}')
	})

	it('runs in wait mode, so Vercel records the exit code (a plain start never gets one)', async () => {
		const { fake, ctx } = setup()
		fake.nextOutput = { lines: [{ stream: 'stdout', data: '4\n' }], exitCode: 0 }
		const result = body(await run(ctx, { command: 'nproc; free -g', wait_seconds: 20 }))
		expect(result).toMatchObject({ finished: true, exit_code: 0, stdout: '4\n' })
		const started = fake.requests.find(r => r.method == 'POST' && r.url.pathname.endsWith('/cmd'))
		expect(started?.body).toMatchObject({ wait: true, logs: true })
	})
})

describe('logs and commands', () => {
	it('reads a finished command\'s output and lists the session\'s commands', async () => {
		const { fake, ctx } = setup()
		fake.nextOutput = { lines: [{ stream: 'stdout', data: 'hi\n' }], exitCode: 0 }
		const ran = body(await run(ctx, { command: 'echo hi' }))
		const read = body(await logs(ctx, { command_id: ran.command_id }))
		expect(read).toMatchObject({ finished: true, exit_code: 0, stdout: 'hi\n', session_id: ran.session_id })
		const listed = body(await commands(ctx, {}))
		expect(listed.commands[0]).toMatchObject({ command_id: ran.command_id, command: 'echo hi', exit_code: 0 })
	})

	it('reports a command still running, with what it has printed, once the wait runs out', async () => {
		const { fake, ctx } = setup()
		fake.nextOutput = { lines: [{ stream: 'stdout', data: 'step 1\n' }], exitCode: null, hangs: true }
		const ran = body(await run(ctx, { command: 'npm run build', wait_seconds: 1 }))
		const read = body(await logs(ctx, { command_id: ran.command_id, wait_seconds: 1 }))
		expect(read).toMatchObject({ finished: false, exit_code: null, stdout: 'step 1\n' })
	}, 10000)
})

describe('stop', () => {
	it('stops a running session, and does nothing when none is running', async () => {
		const { fake, ctx } = setup()
		expect(body(await stop(ctx)).note).toMatch(/nothing stopped/)
		await wake(ctx, {})
		expect(body(await stop(ctx)).stopped).toBe(true)
		expect(fake.sessionStatus).toBe('stopped')
	})
})
