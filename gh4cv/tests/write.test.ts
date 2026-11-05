import { describe, expect, it } from 'vitest'
import { toBase64 } from '../../shared/text'
import { commitTrailer } from '../src/tools/context'
import { commitChanges, editFile, type EditArgs } from '../src/tools/write'
import { gitBlobSha } from './fake-github'
import { body, expectToolError, owner, repo, setup } from './helpers'

const html = '﻿<!doctype html>\r\n<ul>\r\n\t<li class="x">one &amp; two</li>\r\n</ul>\r\n'

async function seeded() {
	const { fake, ctx } = setup()
	await fake.createRepo(owner, repo, {
		'README.md': 'line one\nline two\nline two\n',
		'site/index.html': html,
		'scripts/run.sh': { content: '#!/bin/sh\necho hi\n', mode: '100755' },
		'logo.bin': new Uint8Array([0, 255, 1])
	})
	fake.branch(owner, repo, 'dev', 'main')
	return { fake, ctx }
}

const sha = (fake: Awaited<ReturnType<typeof seeded>>['fake'], path: string, ref = 'dev') =>
	fake.file(owner, repo, ref, path)!.sha

const edit = (fake: Awaited<ReturnType<typeof seeded>>['fake'], args: Partial<EditArgs> & Pick<EditArgs, 'path' | 'mode'>): EditArgs => ({
	owner,
	repo,
	branch: 'dev',
	expected_sha: sha(fake, args.path),
	message: 'Edit',
	...args
})

describe('edit_file', () => {
	it('replaces a string that matches exactly once and commits it with the trailer', async () => {
		const { fake, ctx } = await seeded()
		const before = fake.head(owner, repo, 'dev')!
		const result = body(await editFile(ctx, edit(fake, { path: 'README.md', mode: 'replace', old_str: 'line one', new_str: 'first line', message: 'Reword' })))
		expect(fake.text(owner, repo, 'dev', 'README.md')).toBe('first line\nline two\nline two\n')
		expect(result.commit_sha).toBe(fake.head(owner, repo, 'dev'))
		const commit = fake.commit(owner, repo, result.commit_sha)!
		expect(commit.parents).toEqual([before])
		expect(commit.message).toBe(`Reword\n\n${commitTrailer}`)
		expect(fake.head(owner, repo, 'main')).toBe(before)
	})

	it('preserves every byte outside the edit, including a BOM and CRLF line endings', async () => {
		const { fake, ctx } = await seeded()
		await editFile(ctx, edit(fake, { path: 'site/index.html', mode: 'replace', old_str: 'one &amp; two', new_str: '<b>three</b>' }))
		const expected = html.replace('one &amp; two', '<b>three</b>')
		const bytes = fake.file(owner, repo, 'dev', 'site/index.html')!.bytes
		expect(Array.from(bytes)).toEqual(Array.from(new TextEncoder().encode(expected)))
	})

	it('fails on zero matches and on several, committing nothing', async () => {
		const { fake, ctx } = await seeded()
		const before = fake.head(owner, repo, 'dev')
		await expectToolError(editFile(ctx, edit(fake, { path: 'README.md', mode: 'replace', old_str: 'absent', new_str: 'x' })), /NO_MATCH/)
		await expectToolError(editFile(ctx, edit(fake, { path: 'README.md', mode: 'replace', old_str: 'line two', new_str: 'x' })), /MULTIPLE_MATCHES: old_str appears 2 times/)
		expect(fake.head(owner, repo, 'dev')).toBe(before)
	})

	it('fails on a stale blob SHA, committing nothing', async () => {
		const { fake, ctx } = await seeded()
		const stale = sha(fake, 'README.md')
		await fake.commitOn(owner, repo, 'dev', { 'README.md': 'someone else\n' })
		const before = fake.head(owner, repo, 'dev')
		await expectToolError(
			editFile(ctx, edit(fake, { path: 'README.md', mode: 'append', text: 'more\n', expected_sha: stale })),
			/STALE_SHA: README\.md on dev is blob/)
		expect(fake.head(owner, repo, 'dev')).toBe(before)
	})

	it('fails when the file changes between the read and the write', async () => {
		const { fake, ctx } = await seeded()
		fake.beforeContentsWrite = async () => {
			fake.beforeContentsWrite = undefined
			await fake.commitOn(owner, repo, 'dev', { 'README.md': 'raced\n' })
		}
		await expectToolError(editFile(ctx, edit(fake, { path: 'README.md', mode: 'append', text: 'more\n' })), /STALE_SHA: README\.md changed on dev while editing/)
		expect(fake.text(owner, repo, 'dev', 'README.md')).toBe('raced\n')
	})

	it('inserts at a line and appends, exactly as given', async () => {
		const { fake, ctx } = await seeded()
		await editFile(ctx, edit(fake, { path: 'README.md', mode: 'insert', line: 2, text: 'inserted\n' }))
		expect(fake.text(owner, repo, 'dev', 'README.md')).toBe('line one\ninserted\nline two\nline two\n')
		await editFile(ctx, edit(fake, { path: 'README.md', mode: 'append', text: 'end' }))
		expect(fake.text(owner, repo, 'dev', 'README.md')).toBe('line one\ninserted\nline two\nline two\nend')
		await expectToolError(editFile(ctx, edit(fake, { path: 'README.md', mode: 'insert', line: 99, text: 'x' })), /line must be between 1 and/)
	})

	it('keeps a file\'s mode', async () => {
		const { fake, ctx } = await seeded()
		await editFile(ctx, edit(fake, { path: 'scripts/run.sh', mode: 'append', text: 'echo bye\n' }))
		expect(fake.file(owner, repo, 'dev', 'scripts/run.sh')!.mode).toBe('100755')
	})

	it('refuses protected branches, missing branches, binary files and missing arguments', async () => {
		const { fake, ctx } = await seeded()
		const main = sha(fake, 'README.md', 'main')
		await expectToolError(editFile(ctx, edit(fake, { path: 'README.md', mode: 'append', text: 'x', branch: 'main', expected_sha: main })), /PROTECTED_BRANCH/)
		await expectToolError(editFile(ctx, edit(fake, { path: 'README.md', mode: 'append', text: 'x', branch: 'refs/heads/main', expected_sha: main })), /PROTECTED_BRANCH/)
		await expectToolError(editFile(ctx, edit(fake, { path: 'README.md', mode: 'append', text: 'x', branch: 'ghost' })), /BRANCH_NOT_FOUND/)
		await expectToolError(editFile(ctx, edit(fake, { path: 'logo.bin', mode: 'append', text: 'x' })), /NOT_TEXT/)
		await expectToolError(editFile(ctx, edit(fake, { path: 'README.md', mode: 'replace', old_str: 'line one' })), /INVALID_ARGUMENTS/)
	})

	it('doesn\'t repeat a trailer that\'s already there', async () => {
		const { fake, ctx } = await seeded()
		const result = body(await editFile(ctx, edit(fake, { path: 'README.md', mode: 'append', text: 'x', message: `Tidy\n\n${commitTrailer}\n` })))
		expect(fake.commit(owner, repo, result.commit_sha)!.message).toBe(`Tidy\n\n${commitTrailer}`)
	})
})

describe('commit_changes', () => {
	it('adds, modifies, deletes and renames in one commit', async () => {
		const { fake, ctx } = await seeded()
		const head = fake.head(owner, repo, 'dev')!
		const runSha = sha(fake, 'scripts/run.sh')
		const result = body(await commitChanges(ctx, {
			owner,
			repo,
			branch: 'dev',
			expected_head_sha: head,
			message: 'Reshape',
			changes: [
				{ action: 'add', path: 'docs/new.md', content: 'new\r\n' },
				{ action: 'modify', path: 'README.md', content: 'rewritten\n' },
				{ action: 'delete', path: 'logo.bin' },
				{ action: 'rename', from: 'scripts/run.sh', path: 'bin/run.sh' },
				{ action: 'add', path: 'data.bin', content: toBase64(new Uint8Array([9, 0, 200])), encoding: 'base64' }
			]
		}))
		expect(result.commit_sha).toBe(fake.head(owner, repo, 'dev'))
		expect(result.parent_sha).toBe(head)
		const commit = fake.commit(owner, repo, result.commit_sha)!
		expect(commit.parents).toEqual([head])
		expect(commit.message).toBe(`Reshape\n\n${commitTrailer}`)
		expect(fake.paths(owner, repo, 'dev')).toEqual(['README.md', 'bin/run.sh', 'data.bin', 'docs/new.md', 'site/index.html'])
		expect(fake.text(owner, repo, 'dev', 'docs/new.md')).toBe('new\r\n')
		expect(fake.text(owner, repo, 'dev', 'README.md')).toBe('rewritten\n')
		expect(fake.file(owner, repo, 'dev', 'bin/run.sh')).toMatchObject({ mode: '100755', sha: runSha })
		expect(Array.from(fake.file(owner, repo, 'dev', 'data.bin')!.bytes)).toEqual([9, 0, 200])
		expect(fake.file(owner, repo, 'dev', 'docs/new.md')!.sha).toBe(await gitBlobSha(new TextEncoder().encode('new\r\n')))
	})

	it('rejects a stale branch head, writing nothing', async () => {
		const { fake, ctx } = await seeded()
		const stale = fake.head(owner, repo, 'dev')!
		const moved = await fake.commitOn(owner, repo, 'dev', { 'other.md': 'x' })
		await expectToolError(
			commitChanges(ctx, { owner, repo, branch: 'dev', expected_head_sha: stale, message: 'm', changes: [{ action: 'add', path: 'a.md', content: 'a' }] }),
			/BRANCH_MOVED: dev is at/)
		expect(fake.head(owner, repo, 'dev')).toBe(moved)
		expect(fake.calls.some(c => c.startsWith('POST'))).toBe(false)
	})

	it('leaves the branch alone when it moves while the commit is being made', async () => {
		const { fake, ctx } = await seeded()
		const head = fake.head(owner, repo, 'dev')!
		let raced: string | undefined
		fake.beforeRefUpdate = async () => {
			fake.beforeRefUpdate = undefined
			raced = await fake.commitOn(owner, repo, 'dev', { 'race.md': 'r' })
		}
		await expectToolError(
			commitChanges(ctx, {
				owner,
				repo,
				branch: 'dev',
				expected_head_sha: head,
				message: 'm',
				changes: [{ action: 'add', path: 'a.md', content: 'a' }, { action: 'delete', path: 'README.md' }]
			}),
			/BRANCH_MOVED: dev moved while this commit was being made/)
		expect(fake.head(owner, repo, 'dev')).toBe(raced)
		expect(fake.paths(owner, repo, 'dev')).toContain('README.md')
		expect(fake.paths(owner, repo, 'dev')).not.toContain('a.md')
	})

	it('fails the whole commit if any one change is invalid', async () => {
		const { fake, ctx } = await seeded()
		const head = fake.head(owner, repo, 'dev')!
		const attempt = (changes: Parameters<typeof commitChanges>[1]['changes']) =>
			commitChanges(ctx, { owner, repo, branch: 'dev', expected_head_sha: head, message: 'm', changes })
		await expectToolError(attempt([{ action: 'add', path: 'ok.md', content: 'x' }, { action: 'add', path: 'README.md', content: 'x' }]), /ALREADY_EXISTS: README\.md/)
		await expectToolError(attempt([{ action: 'add', path: 'ok.md', content: 'x' }, { action: 'modify', path: 'ghost.md', content: 'x' }]), /NOT_FOUND: ghost\.md/)
		await expectToolError(attempt([{ action: 'delete', path: 'site' }]), /NOT_FOUND: site/)
		await expectToolError(attempt([{ action: 'add', path: 'site', content: 'x' }]), /ALREADY_EXISTS: site already exists on dev as a directory/)
		await expectToolError(attempt([{ action: 'add', path: 'README.md/x', content: 'x' }]), /PATH_CONFLICT/)
		await expectToolError(attempt([{ action: 'modify', path: 'README.md', content: 'a' }, { action: 'delete', path: 'README.md' }]), /DUPLICATE_PATH/)
		await expectToolError(attempt([{ action: 'rename', from: 'README.md', path: 'site/index.html' }]), /ALREADY_EXISTS/)
		await expectToolError(attempt([{ action: 'add', path: '.git/config', content: 'x' }]), /INVALID_PATH/)
		await expectToolError(attempt([{ action: 'add', path: 'x.bin', content: '***', encoding: 'base64' }]), /INVALID_BASE64/)
		await expectToolError(attempt([{ action: 'add', path: 'x.md' }]), /needs content/)
		expect(fake.head(owner, repo, 'dev')).toBe(head)
		expect(fake.paths(owner, repo, 'dev')).not.toContain('ok.md')
	})

	it('refuses an empty change and protected branches', async () => {
		const { fake, ctx } = await seeded()
		const head = fake.head(owner, repo, 'dev')!
		await expectToolError(
			commitChanges(ctx, { owner, repo, branch: 'dev', expected_head_sha: head, message: 'm', changes: [{ action: 'modify', path: 'README.md', content: 'line one\nline two\nline two\n' }] }),
			/NO_CHANGES/)
		await expectToolError(
			commitChanges(ctx, { owner, repo, branch: 'main', expected_head_sha: fake.head(owner, repo, 'main')!, message: 'm', changes: [{ action: 'add', path: 'a.md', content: 'a' }] }),
			/PROTECTED_BRANCH: gh4cv never commits to main/)
		expect(fake.head(owner, repo, 'dev')).toBe(head)
	})

	it('refuses commits over the write limit', async () => {
		const { fake } = await seeded()
		const small = setup({ maxWriteBytes: 4 })
		small.fake.repos.set(`${owner}/${repo}`, fake.repos.get(`${owner}/${repo}`)!)
		await expectToolError(
			commitChanges(small.ctx, {
				owner,
				repo,
				branch: 'dev',
				expected_head_sha: fake.head(owner, repo, 'dev')!,
				message: 'm',
				changes: [{ action: 'add', path: 'big.md', content: 'too big' }]
			}),
			/TOO_LARGE/)
	})
})
