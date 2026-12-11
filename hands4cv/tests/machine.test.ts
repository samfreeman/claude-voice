import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolvePath, runSkill } from '../agent/machine.ts'

function machine() {
	const top = mkdtempSync(join(tmpdir(), 'hands-'))
	const home = join(top, 'home')
	const roots = {
		'~/Dropbox/Claude': join(top, 'Dropbox', 'Claude'),
		'~/source': join(home, 'source'),
		'~/.claude': join(home, '.claude')
	}
	for (const root of Object.values(roots))
		mkdirSync(root, { recursive: true })
	mkdirSync(join(home, '.ssh'))
	return { top, home, roots }
}

const steps = () => {
	const events: string[] = []
	return { events, report: (event: string) => events.push(event) }
}

describe('resolvePath on the machine', () => {
	it('finds a folder inside a root', () => {
		const { roots } = machine()
		mkdirSync(join(roots['~/source'], 'repo'))
		expect(resolvePath('~/source/repo', roots)).toBe(join(roots['~/source'], 'repo'))
	})

	it('refuses a link that leads outside its root', () => {
		const { home, roots } = machine()
		symlinkSync(join(home, '.ssh'), join(roots['~/source'], 'sneaky'))
		expect(() => resolvePath('~/source/sneaky', roots)).toThrow(/leads outside/)
	})

	it('refuses a path that doesn\'t exist', () => {
		const { roots } = machine()
		expect(() => resolvePath('~/source/nothing', roots)).toThrow(/doesn't exist/)
	})
})

describe('runSkill', () => {
	it('checks the request again and refuses it on the machine', async () => {
		const { roots } = machine()
		const { events, report } = steps()
		const outcome = await runSkill({ skill: 'git', args: { repo: '/etc', command: 'status' } }, roots, report)
		expect(outcome).toMatchObject({ ok: false, result: { error: expect.stringMatching(/^REFUSED on this machine/) } })
		expect(events).toEqual(['refused'])
	})

	it('runs git status in a real repo and logs each step', async () => {
		const { roots } = machine()
		const repo = join(roots['~/source'], 'repo')
		mkdirSync(repo)
		execFileSync('git', ['init', '-q', '-b', 'dev'], { cwd: repo })
		writeFileSync(join(repo, 'a.txt'), 'a')
		const { events, report } = steps()
		const outcome = await runSkill({ skill: 'git', args: { repo: '~/source/repo', command: 'status' } }, roots, report)
		expect(outcome.ok).toBe(true)
		expect(outcome.result.stdout).toContain('## No commits yet on dev')
		expect(outcome.result.stdout).toContain('?? a.txt')
		expect(events).toEqual(['checked', 'started', 'exited'])
	})

	it('answers about with what this machine has', async () => {
		const { roots } = machine()
		const outcome = await runSkill({ skill: 'about', args: {} }, roots, () => {})
		expect(outcome.result.data).toMatchObject({ agent_version: '0.1.0', roots, programs: { git: true, node: true } })
	})
})
