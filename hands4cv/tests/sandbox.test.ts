import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runSandboxed } from '../agent/machine.ts'
import { bwrapArgs, findBwrap, scan, scanAsync } from '../agent/sandbox.ts'
import { checkRequest, SkillError } from '../src/skills.ts'

// A pretend machine: a home with the three folders, Dropbox elsewhere (as on WSL), and secrets and hooks to hide or lock.
function machine() {
	const top = mkdtempSync(join(tmpdir(), 'hands-run-'))
	const home = join(top, 'home')
	const dropbox = join(top, 'mnt', 'Dropbox')
	const roots = {
		'~/Dropbox/Claude': join(dropbox, 'Claude'),
		'~/source': join(home, 'source'),
		'~/.claude': join(home, '.claude')
	}
	for (const root of Object.values(roots))
		mkdirSync(root, { recursive: true })
	const app = join(roots['~/source'], 'app')
	mkdirSync(join(app, '.git', 'hooks'), { recursive: true })
	writeFileSync(join(app, '.git', 'config'), '[core]\n')
	writeFileSync(join(app, '.env.local'), 'TOKEN=abc')
	writeFileSync(join(app, 'package.json'), '{}')
	mkdirSync(join(app, 'node_modules', 'pkg'), { recursive: true })
	writeFileSync(join(app, 'node_modules', 'pkg', '.env'), 'IGNORED=1')
	writeFileSync(join(roots['~/.claude'], '.credentials.json'), '{"token":"abc"}')
	writeFileSync(join(roots['~/.claude'], 'settings.json'), '{}')
	mkdirSync(join(roots['~/.claude'], 'hooks'))
	mkdirSync(join(roots['~/.claude'], 'backups'))
	writeFileSync(join(roots['~/.claude'], 'CLAUDE.md'), '# rules')
	mkdirSync(join(home, '.ssh'))
	writeFileSync(join(home, '.ssh', 'id_ed25519'), 'PRIVATE')
	const agentDir = join(roots['~/source'], 'claude-voice', 'hands4cv')
	mkdirSync(agentDir, { recursive: true })
	return { top, home, roots, app, agentDir }
}

// The pairs that follow a flag, such as ['--ro-bind', from, to].
const mounts = (args: string[], flag: string) => {
	const out: string[][] = []
	for (let i = 0; i < args.length; i++)
		if (args[i] == flag)
			out.push(flag == '--tmpfs' ? [args[i + 1]] : [args[i + 1], args[i + 2]])
	return out
}

describe('scan', () => {
	it('finds secret names and .git folders, and skips node_modules', () => {
		const { roots, app } = machine()
		const found = scan(roots['~/source'])
		expect(found.secrets).toEqual([join(app, '.env.local')])
		expect(found.gitDirs).toEqual([join(app, '.git')])
	})

	it('scanAsync finds the same as scan', async () => {
		const { roots } = machine()
		for (const root of Object.values(roots))
			expect(await scanAsync(root)).toEqual(scan(root))
	})
})

describe('bwrapArgs', () => {
	it('mounts the three folders writable, at ~ and at their real place, and nothing else of home', () => {
		const { home, roots, agentDir } = machine()
		const args = bwrapArgs({ home, roots, agentDir, cwd: roots['~/source'] }, 'true')
		const binds = mounts(args, '--bind')
		expect(binds).toContainEqual([roots['~/source'], join(home, 'source')])
		expect(binds).toContainEqual([roots['~/.claude'], join(home, '.claude')])
		expect(binds).toContainEqual([roots['~/Dropbox/Claude'], join(home, 'Dropbox', 'Claude')])
		expect(binds).toContainEqual([roots['~/Dropbox/Claude'], roots['~/Dropbox/Claude']])
		expect(mounts(args, '--tmpfs')).toContainEqual([home])
		expect(args.join(' ')).not.toContain('.ssh')
	})

	it('hides secrets, and locks what would run later as Sam', () => {
		const { home, roots, app, agentDir } = machine()
		const args = bwrapArgs({ home, roots, agentDir, cwd: app }, 'true')
		const ro = mounts(args, '--ro-bind')
		expect(ro).toContainEqual(['/dev/null', join(app, '.env.local')])
		expect(ro).toContainEqual(['/dev/null', join(roots['~/.claude'], '.credentials.json')])
		expect(mounts(args, '--tmpfs')).toContainEqual([join(roots['~/.claude'], 'backups')])
		for (const path of [join(app, '.git', 'hooks'), join(app, '.git', 'config'), join(roots['~/.claude'], 'settings.json'), join(roots['~/.claude'], 'hooks'), agentDir])
			expect(ro).toContainEqual([path, path])
		expect(ro.some(([, to]) => to == join(roots['~/.claude'], 'CLAUDE.md'))).toBe(false)
		expect(ro.some(([, to]) => to == join(app, 'package.json'))).toBe(false)
	})

	it('hides a Dropbox secret at both the ~ path and the real one', () => {
		const { home, roots, agentDir } = machine()
		writeFileSync(join(roots['~/Dropbox/Claude'], '.dev.vars'), 'KEY=1')
		const args = bwrapArgs({ home, roots, agentDir, cwd: roots['~/source'] }, 'true')
		const ro = mounts(args, '--ro-bind')
		expect(ro).toContainEqual(['/dev/null', join(roots['~/Dropbox/Claude'], '.dev.vars')])
		expect(ro).toContainEqual(['/dev/null', join(home, 'Dropbox', 'Claude', '.dev.vars')])
	})

	it('clears the environment and runs the command through bash, last', () => {
		const { home, roots, agentDir } = machine()
		const args = bwrapArgs({ home, roots, agentDir, cwd: roots['~/source'] }, 'echo "a && b"; ls')
		expect(args).toContain('--clearenv')
		expect(args.slice(-4)).toEqual(['--', '/bin/bash', '-c', 'echo "a && b"; ls'])
		expect(args).not.toContain('--share-net')
		expect(args.join(' ')).not.toContain('/mnt/c')
	})
})

describe('checkRequest for run', () => {
	it('defaults cwd and timeout, and refuses what it must', () => {
		expect(checkRequest({ skill: 'run', args: { command: 'ls' } })).toEqual({ skill: 'run', args: { command: 'ls', cwd: '~/source', timeout_seconds: 600 } })
		expect(() => checkRequest({ skill: 'run', args: { command: '  ' } })).toThrow(SkillError)
		expect(() => checkRequest({ skill: 'run', args: { command: 'ls', cwd: '/etc' } })).toThrow()
		expect(() => checkRequest({ skill: 'run', args: { command: 'ls', timeout_seconds: 4000 } })).toThrow(/timeout_seconds/)
	})
})

// The real thing, where bubblewrap is installed. HANDS_BWRAP points at a bwrap binary outside PATH.
const bwrap = process.env.HANDS_BWRAP ?? findBwrap()

describe.skipIf(bwrap == null)('runSandboxed with real bubblewrap', () => {
	const run = (command: string, m = machine(), cwd = '~/source') =>
		runSandboxed({ command, cwd, timeout_seconds: 30 }, m.roots[cwd as '~/source'] ?? m.roots['~/source'], m.roots, () => {}, { home: m.home, agentDir: m.agentDir, bwrap })

	it('runs a command with pipes and && and returns its output and exit code', async () => {
		const outcome = await run('echo one | tr a-z A-Z && echo two >&2; exit 3')
		expect(outcome.result).toMatchObject({ exit_code: 3, stdout: 'ONE\n', stderr: 'two\n' })
	})

	it('writes inside the folders, and the change is really there', async () => {
		const m = machine()
		const outcome = await run('echo hi > made.txt', m)
		expect(outcome.ok).toBe(true)
		expect(readFileSync(join(m.roots['~/source'], 'made.txt'), 'utf8')).toBe('hi\n')
	})

	it('can\'t see home outside the folders, Windows, or secrets', async () => {
		const m = machine()
		const outcome = await run([
			'ls -a ~',
			'test -e ~/.ssh && echo SSH',
			'test -e /mnt/c && echo MNT',
			`test -e ${m.top}/home/.ssh && echo REALSSH`,
			'cat ~/.claude/.credentials.json; echo "[cred]"',
			'cat app/.env.local; echo "[env]"',
			'ls ~/.claude/backups | wc -l'
		].join('; '), m)
		expect(outcome.result.stdout).not.toMatch(/SSH|MNT|abc|TOKEN/)
		expect(outcome.result.stdout).toContain('[cred]')
		expect(outcome.result.stdout).toContain('[env]')
	})

	it('can\'t change hooks, git config, Claude Code settings, secrets or the agent, but can change CLAUDE.md', async () => {
		const m = machine()
		const outcome = await run([
			'echo x > app/.git/hooks/pre-commit && echo HOOK',
			'echo x >> app/.git/config && echo GITCONFIG',
			'echo x > ~/.claude/settings.json && echo SETTINGS',
			'echo x > app/.env.local && echo ENV',
			'echo x > claude-voice/hands4cv/agent.ts && echo AGENT',
			'echo more >> ~/.claude/CLAUDE.md && echo CLAUDEMD'
		].join('; '), m)
		expect(outcome.result.stdout?.trim()).toBe('CLAUDEMD')
		expect(readFileSync(join(m.roots['~/.claude'], 'settings.json'), 'utf8')).toBe('{}')
		expect(readFileSync(join(m.app, '.env.local'), 'utf8')).toBe('TOKEN=abc')
	})

	it('has no sudo', async () => {
		const outcome = await run('sudo -n true; echo "[$?]"')
		expect(outcome.result.stdout).not.toContain('[0]')
	})

	it('stops a command at its timeout', async () => {
		const m = machine()
		const outcome = await runSandboxed({ command: 'sleep 30', cwd: '~/source', timeout_seconds: 1 }, m.roots['~/source'], m.roots, () => {}, { home: m.home, bwrap })
		expect(outcome.ok).toBe(false)
		expect(outcome.result.error).toMatch(/Stopped after 1 seconds/)
	})
})
