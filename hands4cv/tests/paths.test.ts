import { describe, expect, it } from 'vitest'
import { checkPath } from '../src/paths.ts'
import { gitArgv, checkRequest } from '../src/skills.ts'

describe('checkPath', () => {
	it('accepts the three roots and paths inside them', () => {
		expect(checkPath('~/source')).toMatchObject({ root: '~/source', rest: '' })
		expect(checkPath('~/source/claude-voice/')).toMatchObject({ path: '~/source/claude-voice', rest: 'claude-voice' })
		expect(checkPath('~/.claude')).toMatchObject({ root: '~/.claude' })
		expect(checkPath('~/Dropbox/Claude/VÖRSANN')).toMatchObject({ root: '~/Dropbox/Claude', rest: 'VÖRSANN' })
	})

	it('refuses anything outside them, or that could climb out', () => {
		for (const bad of [
			'',
			'/etc/passwd',
			'~',
			'~/',
			'~/Dropbox',
			'~/Dropbox/Private',
			'~/sourcery',
			'~/.claude-old',
			'~/source/../.ssh',
			'~/source/./x',
			'~/source//x',
			'~\\source',
			'~/source/x\0'
		])
			expect(() => checkPath(bad), bad).toThrow()
	})
})

describe('list and read', () => {
	it('lets list name any folder in the roots', () => {
		expect(checkRequest({ skill: 'list', args: { path: '~/source/' } })).toEqual({ skill: 'list', args: { path: '~/source' } })
		expect(() => checkRequest({ skill: 'list', args: { path: '~/Documents' } })).toThrow(/outside/)
	})

	it('refuses to read secrets by name, and anything inside .git', () => {
		for (const secret of [
			'~/.claude/.credentials.json',
			'~/source/app/.env',
			'~/source/app/.env.local',
			'~/source/app/certs/server.pem',
			'~/source/app/server.key',
			'~/Dropbox/Claude/keys/id_ed25519',
			'~/source/app/.npmrc',
			'~/source/app/.git/config'
		])
			expect(() => checkRequest({ skill: 'read', args: { path: secret } }), secret).toThrow(/read refuses/)
		expect(checkRequest({ skill: 'read', args: { path: '~/source/app/README.md', offset: 10, limit: 5 } }))
			.toEqual({ skill: 'read', args: { path: '~/source/app/README.md', offset: 10, limit: 5 } })
		expect(checkRequest({ skill: 'read', args: { path: '~/Dropbox/Claude/keys/id_ed25519.pub' } }).skill).toBe('read')
		expect(() => checkRequest({ skill: 'read', args: { path: '~/source/x.md', offset: 0 } })).toThrow(/offset/)
	})
})

describe('git skill', () => {
	it('maps each command to a fixed argument list', () => {
		expect(gitArgv({ repo: '~/source/x', command: 'status' })).toEqual(['status', '--short', '--branch'])
		expect(gitArgv({ repo: '~/source/x', command: 'log', count: 5 })).toEqual(['log', '--oneline', '--decorate', '-n', '5'])
		expect(gitArgv({ repo: '~/source/x', command: 'diff', staged: true, stat: true })).toEqual(['diff', '--cached', '--stat'])
	})

	it('pulls fast-forward only', () => {
		expect(gitArgv({ repo: '~/source/x', command: 'pull' })).toEqual(['pull', '--ff-only'])
	})

	it('refuses an unknown command, a bad count and a repo outside the roots', () => {
		expect(() => gitArgv({ repo: '~/source/x', command: 'push' as never })).toThrow(/Unknown git command/)
		expect(() => gitArgv({ repo: '~/source/x', command: 'log', count: 0 })).toThrow(/count/)
		expect(() => checkRequest({ skill: 'git', args: { repo: '/home/samfr/.ssh', command: 'status' } })).toThrow()
		expect(() => checkRequest({ skill: 'shell' } as never)).toThrow(/Unknown skill/)
	})
})
