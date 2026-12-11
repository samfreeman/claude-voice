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
