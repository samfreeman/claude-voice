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

	it('lists a folder one level deep, showing links without following them', async () => {
		const { home, roots } = machine()
		const source = roots['~/source']
		mkdirSync(join(source, 'beta'))
		writeFileSync(join(source, 'alpha.txt'), 'hello')
		symlinkSync(join(home, '.ssh'), join(source, 'gamma'))
		const { events, report } = steps()
		const outcome = await runSkill({ skill: 'list', args: { path: '~/source' } }, roots, report)
		expect(outcome.ok).toBe(true)
		const data = outcome.result.data as { total: number, entries: { name: string, type: string, size?: number }[] }
		expect(data.total).toBe(3)
		expect(data.entries.map(e => [e.name, e.type, e.size])).toEqual([['alpha.txt', 'file', 5], ['beta', 'folder', undefined], ['gamma', 'link', undefined]])
		expect(events).toEqual(['checked', 'listed'])
	})

	it('reads a text file, and picks lines with offset and limit', async () => {
		const { roots } = machine()
		writeFileSync(join(roots['~/source'], 'notes.md'), 'one\ntwo\nthree\nfour')
		const outcome = await runSkill({ skill: 'read', args: { path: '~/source/notes.md', offset: 2, limit: 2 } }, roots, () => {})
		expect(outcome.result.data).toMatchObject({ path: '~/source/notes.md', total_lines: 4, from_line: 2, to_line: 3, text: 'two\nthree' })
	})

	it('refuses a file git ignores, a link to a secret, a binary file, and a folder', async () => {
		const { roots } = machine()
		const repo = join(roots['~/source'], 'app')
		mkdirSync(repo)
		execFileSync('git', ['init', '-q'], { cwd: repo })
		writeFileSync(join(repo, '.gitignore'), 'local-settings.json\n')
		writeFileSync(join(repo, 'local-settings.json'), '{"token":"abc"}')
		mkdirSync(join(roots['~/source'], 'stash'))
		writeFileSync(join(roots['~/source'], 'stash', '.credentials.json'), '{"token":"abc"}')
		symlinkSync(join(roots['~/source'], 'stash', '.credentials.json'), join(repo, 'innocent.json'))
		writeFileSync(join(repo, 'image.bin'), Buffer.from([1, 0, 2, 0]))
		for (const [path, why] of [
			['~/source/app/local-settings.json', /git ignores/],
			['~/source/app/innocent.json', /secret file by its name/],
			['~/source/app/image.bin', /binary/],
			['~/source/app', /takes a file/]
		] as const) {
			const outcome = await runSkill({ skill: 'read', args: { path } }, roots, () => {})
			expect(outcome.ok, path).toBe(false)
			expect(outcome.result.error, path).toMatch(why)
		}
	})

	it('answers about with what this machine has', async () => {
		const { roots } = machine()
		const outcome = await runSkill({ skill: 'about', args: {} }, roots, () => {})
		expect(outcome.result.data).toMatchObject({ agent_version: '0.1.0', roots, programs: { git: true, node: true } })
	})
})
