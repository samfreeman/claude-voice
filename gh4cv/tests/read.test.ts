import { describe, expect, it } from 'vitest'
import { fromBase64 } from '../../shared/text'
import { compare, getTree, readFiles } from '../src/tools/read'
import { block, body, expectToolError, owner, repo, setup } from './helpers'

const html = '﻿<!doctype html>\r\n<div class="a">&amp; <b>bold</b></div>\r\n'

async function seeded(limits?: { maxReadBytes?: number }) {
	const { fake, ctx } = setup(limits)
	const first = await fake.createRepo(owner, repo, {
		'README.md': 'hello\n',
		'site/index.html': html,
		'src/a.ts': 'export const a = 1\n',
		'src/deep/b.ts': 'export const b = 2\n',
		'logo.bin': new Uint8Array([0, 255, 1, 254, 10])
	})
	return { fake, ctx, first }
}

describe('read_files', () => {
	it('returns each file verbatim with its path, blob SHA and the resolved commit', async () => {
		const { ctx, first } = await seeded()
		const result = await readFiles(ctx, { owner, repo, paths: ['README.md', 'site/index.html'] })
		const header = body(result)
		expect(header.ref).toBe('main')
		expect(header.commit_sha).toBe(first)
		expect(header.files[0]).toMatchObject({ path: 'README.md', blob_sha: 'ce013625030ba8dba906f756967f9e9ca394464a', binary: false, block: 1 })
		expect(block(result, 1)).toBe('hello\n')
		expect(block(result, 2)).toBe(html)
	})

	it('returns binary files as base64, flagged binary', async () => {
		const { ctx } = await seeded()
		const result = await readFiles(ctx, { owner, repo, paths: ['logo.bin'] })
		expect(body(result).files[0]).toMatchObject({ binary: true, encoding: 'base64' })
		expect(Array.from(fromBase64(block(result, 1)))).toEqual([0, 255, 1, 254, 10])
	})

	it('reads from a branch, a tag or a commit SHA', async () => {
		const { fake, ctx, first } = await seeded()
		fake.tag(owner, repo, 'v1', 'main')
		fake.branch(owner, repo, 'feature', 'main')
		const second = await fake.commitOn(owner, repo, 'feature', { 'README.md': 'changed\n' })
		expect(block(await readFiles(ctx, { owner, repo, paths: ['README.md'], ref: 'feature' }), 1)).toBe('changed\n')
		expect(block(await readFiles(ctx, { owner, repo, paths: ['README.md'], ref: 'v1' }), 1)).toBe('hello\n')
		expect(body(await readFiles(ctx, { owner, repo, paths: ['README.md'], ref: second })).commit_sha).toBe(second)
		expect(body(await readFiles(ctx, { owner, repo, paths: ['README.md'], ref: first })).commit_sha).toBe(first)
	})

	it('falls back to the blob API for files the contents API won\'t inline', async () => {
		const { fake, ctx } = await seeded()
		fake.contentsLimit = 4
		const result = await readFiles(ctx, { owner, repo, paths: ['site/index.html'] })
		expect(block(result, 1)).toBe(html)
		expect(fake.calls.some(c => c.includes('/git/blobs/'))).toBe(true)
	})

	it('fails plainly on a missing file, a directory, an unknown ref or a bad path', async () => {
		const { ctx } = await seeded()
		await expectToolError(readFiles(ctx, { owner, repo, paths: ['nope.md'] }), /FILE_NOT_FOUND: nope\.md/)
		await expectToolError(readFiles(ctx, { owner, repo, paths: ['src'] }), /IS_DIRECTORY/)
		await expectToolError(readFiles(ctx, { owner, repo, paths: ['README.md'], ref: 'ghost' }), /REF_NOT_FOUND/)
		await expectToolError(readFiles(ctx, { owner, repo, paths: ['src/../README.md'] }), /INVALID_PATH/)
	})

	it('refuses reads over the size limit', async () => {
		const { ctx } = await seeded({ maxReadBytes: 8 })
		await expectToolError(readFiles(ctx, { owner, repo, paths: ['site/index.html'] }), /TOO_LARGE/)
		await expectToolError(readFiles(ctx, { owner, repo, paths: ['README.md', 'src/a.ts'] }), /TOO_LARGE/)
	})
})

describe('get_tree', () => {
	it('lists the whole repo recursively by default', async () => {
		const { ctx } = await seeded()
		const tree = body(await getTree(ctx, { owner, repo }))
		expect(tree.entries.map((e: { path: string }) => e.path)).toEqual([
			'README.md',
			'logo.bin',
			'site',
			'site/index.html',
			'src',
			'src/a.ts',
			'src/deep',
			'src/deep/b.ts'
		])
		expect(tree.truncated).toBe(false)
	})

	it('limits to one directory, recursively or not', async () => {
		const { ctx } = await seeded()
		const deep = body(await getTree(ctx, { owner, repo, path: 'src' }))
		expect(deep.entries.map((e: { path: string }) => e.path)).toEqual(['src/a.ts', 'src/deep', 'src/deep/b.ts'])
		const shallow = body(await getTree(ctx, { owner, repo, path: 'src', recursive: false }))
		expect(shallow.entries.map((e: { path: string }) => e.path)).toEqual(['src/a.ts', 'src/deep'])
		const top = body(await getTree(ctx, { owner, repo, recursive: false }))
		expect(top.entries.map((e: { path: string }) => e.path)).toEqual(['README.md', 'logo.bin', 'site', 'src'])
	})

	it('fails plainly on a directory that doesn\'t exist', async () => {
		const { ctx } = await seeded()
		await expectToolError(getTree(ctx, { owner, repo, path: 'docs' }), /DIRECTORY_NOT_FOUND: docs/)
		await expectToolError(getTree(ctx, { owner, repo, path: 'README.md' }), /DIRECTORY_NOT_FOUND/)
	})
})

describe('compare', () => {
	it('reports ahead, behind, diverged and identical', async () => {
		const { fake, ctx } = await seeded()
		fake.branch(owner, repo, 'feature', 'main')
		expect(body(await compare(ctx, { owner, repo, base: 'main', head: 'feature' })).status).toBe('identical')
		await fake.commitOn(owner, repo, 'feature', { 'new.md': 'new\n' }, 'Add new.md')
		const ahead = body(await compare(ctx, { owner, repo, base: 'main', head: 'feature' }))
		expect(ahead).toMatchObject({ status: 'ahead', ahead_by: 1, behind_by: 0, commits_truncated: false })
		expect(ahead.commits[0].message).toBe('Add new.md')
		expect(ahead.files).toEqual([expect.objectContaining({ path: 'new.md', status: 'added' })])
		expect(body(await compare(ctx, { owner, repo, base: 'feature', head: 'main' })).status).toBe('behind')
		await fake.commitOn(owner, repo, 'main', { 'README.md': 'main moved\n' })
		expect(body(await compare(ctx, { owner, repo, base: 'main', head: 'feature' })).status).toBe('diverged')
	})

	it('omits patches when include_patches is false', async () => {
		const { fake, ctx } = await seeded()
		fake.branch(owner, repo, 'feature', 'main')
		await fake.commitOn(owner, repo, 'feature', { 'README.md': 'changed\n', 'src/a.ts': null })
		const withPatches = body(await compare(ctx, { owner, repo, base: 'main', head: 'feature' }))
		expect(withPatches.files.map((f: { status: string }) => f.status)).toEqual(['modified', 'removed'])
		expect(withPatches.files[0].patch).toBeDefined()
		const without = body(await compare(ctx, { owner, repo, base: 'main', head: 'feature', include_patches: false }))
		expect(without.files[0].patch).toBeUndefined()
	})
})
