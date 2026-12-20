import { describe, expect, it } from 'vitest'
import { Hub, sha256, type HubMessage, type HubStorage, type Link, type MachineInfo } from '../src/hub.ts'

function memoryStorage(): HubStorage & { values: Map<string, unknown> } {
	const values = new Map<string, unknown>()
	return {
		values,
		get: async <T>(key: string) =>
			structuredClone(values.get(key)) as T | undefined,
		put: async (key, value) => {
			values.set(key, structuredClone(value))
		},
		list: async <T>(options: { prefix: string, reverse?: boolean, limit?: number }) => {
			const keys = [...values.keys()].filter(k => k.startsWith(options.prefix)).sort()
			if (options.reverse)
				keys.reverse()
			return new Map(keys.slice(0, options.limit ?? keys.length).map(k => [k, structuredClone(values.get(k)) as T]))
		}
	}
}

const info = (programs: Record<string, boolean>): MachineInfo => ({
	agent_version: '0.1.0',
	hostname: 'x',
	os: 'linux',
	platform: 'linux',
	node: 'v24',
	programs,
	roots: {}
})

function setup(priority: string[] = []) {
	const storage = memoryStorage()
	let now = 1_000_000
	const sent: { to: string, message: HubMessage }[] = []
	const links: Link[] = []
	let ids = 0
	const hub = new Hub(storage, { links: () => links }, { priority, now: () => now, newId: () => `job-${++ids}` })
	const connect = async (name: string, programs: Record<string, boolean>) => {
		await hub.enroll(name, await sha256(`secret-${name}`))
		links.push({ name, lastSeen: now, send: message => sent.push({ to: name, message }) })
		await hub.connected(name)
		await hub.receive(name, { type: 'hello', info: info(programs) })
	}
	return { hub, storage, sent, links, connect, advance: (ms: number) => (now += ms) }
}

describe('hub', () => {
	it('admits a machine only with its own secret', async () => {
		const { hub } = setup()
		await hub.enroll('sams-yoga', await sha256('right'))
		expect(await hub.authenticate('sams-yoga', 'right')).toBe(true)
		expect(await hub.authenticate('sams-yoga', 'wrong')).toBe(false)
		expect(await hub.authenticate('unknown', 'right')).toBe(false)
		await expect(hub.enroll('Bad Name', await sha256('x'))).rejects.toThrow(/lowercase/)
	})

	it('sends a job to the preferred live machine that has the program, and returns its result', async () => {
		const { hub, sent, connect } = setup(['samsyogabook', 'sams-yoga'])
		await connect('sams-yoga', { git: true })
		await connect('samsyogabook', { git: false })
		const pending = hub.dispatch({ skill: 'git', args: { repo: '~/source/x', command: 'status' } }, { waitMs: 1000 })
		await new Promise(resolve => setTimeout(resolve, 0))
		expect(sent).toHaveLength(1)
		expect(sent[0].to).toBe('sams-yoga')
		expect(sent[0].message.job).toMatchObject({ id: 'job-1', skill: 'git', args: { repo: '~/source/x', command: 'status' } })
		await hub.receive('sams-yoga', { type: 'step', job: 'job-1', event: 'started', detail: { argv: ['status'] } })
		await hub.receive('sams-yoga', { type: 'result', job: 'job-1', ok: true, result: { exit_code: 0, stdout: '## dev' } })
		const job = await pending
		expect(job).toMatchObject({ status: 'done', machine: 'sams-yoga', result: { exit_code: 0, stdout: '## dev' } })
		expect(job.steps.map(s => s.event)).toEqual(['requested', 'sent', 'started', 'done'])
	})

	it('ignores results for a job from a machine it wasn\'t sent to', async () => {
		const { hub, connect } = setup()
		await connect('a', { git: true })
		await connect('b', { git: true })
		const pending = hub.dispatch({ skill: 'about', args: {} }, { machine: 'a', waitMs: 20 })
		await new Promise(resolve => setTimeout(resolve, 0))
		await hub.receive('b', { type: 'result', job: 'job-1', ok: true, result: { stdout: 'forged' } })
		expect((await pending).status).toBe('sent')
	})

	it('refuses a path outside the roots, records the refusal, and sends nothing', async () => {
		const { hub, sent, connect } = setup()
		await connect('sams-yoga', { git: true })
		await expect(hub.dispatch({ skill: 'git', args: { repo: '~/../etc', command: 'status' } }, { waitMs: 10 }))
			.rejects.toThrow(/REFUSED \(job job-1\)/)
		expect(sent).toHaveLength(0)
		expect(await hub.job('job-1')).toMatchObject({ status: 'refused' })
	})

	it('returns a still-running job when the wait runs out, and finishes it later', async () => {
		const { hub, connect } = setup()
		await connect('sams-yoga', { git: true })
		const job = await hub.dispatch({ skill: 'git', args: { repo: '~/source/x', command: 'pull' } }, { waitMs: 5 })
		expect(job.status).toBe('sent')
		await hub.receive('sams-yoga', { type: 'result', job: 'job-1', ok: false, result: { exit_code: 128, stderr: 'fatal: Not possible to fast-forward' } })
		expect(await hub.job('job-1')).toMatchObject({ status: 'failed', result: { exit_code: 128 } })
	})

	it('sends run only to a machine with the sandbox, and shows its output while it runs', async () => {
		const { hub, sent, connect } = setup()
		await connect('samsyogabook-win', { git: true, browser: true })
		await connect('sams-yoga', { git: true, sandbox: true })
		const job = await hub.dispatch({ skill: 'run', args: { command: 'npm test' } }, { waitMs: 5 })
		expect(sent[0].to).toBe('sams-yoga')
		expect(sent[0].message.job).toMatchObject({ skill: 'run', args: { command: 'npm test', cwd: '~/source', timeout_seconds: 600 } })
		expect(job.status).toBe('sent')
		await hub.receive('sams-yoga', { type: 'progress', job: 'job-1', result: { stdout: '3 passed', stderr: '' } })
		expect(await hub.job('job-1')).toMatchObject({ status: 'running', result: { stdout: '3 passed' } })
		expect((await hub.job('job-1'))?.steps.map(s => s.event)).toEqual(['requested', 'sent'])
		await hub.receive('sams-yoga', { type: 'result', job: 'job-1', ok: true, result: { exit_code: 0, stdout: '4 passed', stderr: '' } })
		expect(await hub.job('job-1')).toMatchObject({ status: 'done', result: { exit_code: 0, stdout: '4 passed' } })
	})

	it('refuses run when no live machine has the sandbox', async () => {
		const { hub, connect } = setup()
		await connect('samsyogabook-win', { git: true, browser: true })
		await expect(hub.dispatch({ skill: 'run', args: { command: 'ls' } }, { waitMs: 5 })).rejects.toThrow(/no connected machine has sandbox/)
	})

	it('marks a machine\'s unfinished jobs lost when it disconnects', async () => {
		const { hub, links, connect } = setup()
		await connect('sams-yoga', { git: true })
		await hub.dispatch({ skill: 'about', args: {} }, { waitMs: 5 })
		links.splice(0)
		await hub.disconnected('sams-yoga')
		expect(await hub.job('job-1')).toMatchObject({ status: 'lost' })
		expect((await hub.machines())[0]).toMatchObject({ live: false, last_seen: new Date(1_000_000).toISOString() })
	})

	it('says plainly when no machine is live, or the named one isn\'t, or none has the program', async () => {
		const { hub, advance, connect } = setup()
		await expect(hub.dispatch({ skill: 'about', args: {} }, { waitMs: 5 })).rejects.toThrow(/NO_MACHINE: none/)
		await connect('sams-yoga', { git: false })
		await expect(hub.dispatch({ skill: 'git', args: { repo: '~/source/x', command: 'log' } }, { waitMs: 5 })).rejects.toThrow(/no connected machine has git/)
		await expect(hub.dispatch({ skill: 'about', args: {} }, { machine: 'samsyogabook', waitMs: 5 })).rejects.toThrow(/NOT_LIVE/)
		advance(80_000)
		expect((await hub.machines())[0]).toMatchObject({ name: 'sams-yoga', live: false })
	})

	it('sends a browser job only to a machine with a browser, with the rules attached', async () => {
		const { hub, sent, connect } = setup()
		await connect('samsyogabook', { git: true })
		await connect('samsyogabook-win', { browser: true })
		const pending = hub.dispatch({ skill: 'browser', args: { action: 'goto', url: 'https://www.youtube.com/watch?v=abc' } }, { waitMs: 1000 })
		await new Promise(resolve => setTimeout(resolve, 0))
		expect(sent[0].to).toBe('samsyogabook-win')
		expect(sent[0].message.rules?.sites[0]).toMatchObject({ domain: 'youtube.com', click: true })
		await hub.receive('samsyogabook-win', { type: 'result', job: 'job-1', ok: true, result: { data: { url: 'https://www.youtube.com/watch?v=abc' }, image: { data: 'AAAA', mimeType: 'image/jpeg' } } })
		const job = await pending
		expect(job.result?.image).toEqual({ data: 'AAAA', mimeType: 'image/jpeg' })
		expect((await hub.job('job-1'))?.result).toMatchObject({ has_image: true })
		expect((await hub.job('job-1'))?.result?.image).toBeUndefined()
		expect(await hub.image('job-1')).toEqual({ data: 'AAAA', mimeType: 'image/jpeg' })
	})

	it('refuses an address with a key its domain doesn\'t allow, with a link for Sam, and sends nothing', async () => {
		const { hub, sent, connect } = setup()
		await connect('samsyogabook-win', { browser: true })
		await expect(hub.dispatch({ skill: 'browser', args: { action: 'goto', url: 'https://www.google.com/search?q=x' } }, { waitMs: 10 }))
			.rejects.toThrow(/q.*send him this link: https:\/\/hands-mcp\.samfreeman55\.workers\.dev\/browser\?ask=google\.com&want=keys&keys=q/)
		expect(sent).toHaveLength(0)
	})

	it('follows the rules Sam saved, and links a refusal from the machine to his settings page', async () => {
		const { hub, connect } = setup()
		await connect('samsyogabook-win', { browser: true })
		await hub.saveBrowserRules({ sites: [{ domain: 'google.com', click: false, keys: ['q'] }] })
		const pending = hub.dispatch({ skill: 'browser', args: { action: 'goto', url: 'https://www.google.com/search?q=x' } }, { waitMs: 1000 })
		await new Promise(resolve => setTimeout(resolve, 0))
		await hub.receive('samsyogabook-win', { type: 'result', job: 'job-1', ok: false, result: { error: 'REFUSED', ask: { domain: 'unity.com', want: 'click' } } })
		expect((await pending).result?.ask_sam).toBe('https://hands-mcp.samfreeman55.workers.dev/browser?ask=unity.com&want=click')
	})

	it('lists machines in Sam\'s order', async () => {
		const { hub, connect } = setup(['samsyogabook', 'sams-yoga'])
		await connect('aaa', {})
		await connect('sams-yoga', {})
		await connect('samsyogabook', {})
		expect((await hub.machines()).map(m => m.name)).toEqual(['samsyogabook', 'sams-yoga', 'aaa'])
	})
})
