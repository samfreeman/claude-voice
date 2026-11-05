import type { CallToolResult } from '@modelcontextprotocol/server'
import { decodeText, toBase64 } from '../../../shared/text'
import { encodePath, repoPath } from '../github/client'
import type { GhCompare, GhTree } from '../github/types'
import { json, repoFilePath, ToolError, type ToolContext } from './context'
import { readFile, resolveCommit, type RepoId } from './git'

export async function readFiles(ctx: ToolContext, args: RepoId & { paths: string[], ref?: string }): Promise<CallToolResult> {
	const commit = await resolveCommit(ctx, args, args.ref)
	const files = []
	const blocks: string[] = []
	let total = 0
	for (const input of args.paths) {
		const path = repoFilePath(input)
		const file = await readFile(ctx, args, path, commit.sha)
		total += file.size
		if (total > ctx.maxReadBytes)
			throw new ToolError(`TOO_LARGE: these files total more than ${ctx.maxReadBytes} bytes. Read fewer at once.`)
		const text = decodeText(file.bytes)
		files.push({
			path,
			blob_sha: file.sha,
			size: file.size,
			binary: text == null,
			encoding: text == null ? 'base64' : 'utf-8',
			block: blocks.length + 1
		})
		blocks.push(text ?? toBase64(file.bytes))
	}
	const header = { owner: args.owner, repo: args.repo, ref: commit.ref, commit_sha: commit.sha, files }
	return {
		content: [
			{ type: 'text', text: JSON.stringify(header, null, 2) },
			...blocks.map(text => ({ type: 'text' as const, text }))
		]
	}
}

export async function getTree(ctx: ToolContext, args: RepoId & { ref?: string, path?: string, recursive?: boolean }) {
	const commit = await resolveCommit(ctx, args, args.ref)
	const recursive = args.recursive ?? true
	const path = args.path == null || args.path == '' || args.path == '/'
		? undefined
		: repoFilePath(args.path)
	const tree = await ctx.github.json<GhTree>(
		'GET',
		`${repoPath(args.owner, args.repo)}/git/trees/${commit.sha}`,
		{ query: { recursive: recursive || path != null ? 1 : undefined } })
	if (path != null && !tree.truncated && !tree.tree.some(e => e.path == path && e.type == 'tree'))
		throw new ToolError(`DIRECTORY_NOT_FOUND: ${path} isn't a directory at ${commit.ref} (${commit.sha}).`)
	const prefix = path == null ? '' : path + '/'
	const entries = tree.tree
		.filter(e => e.path.startsWith(prefix))
		.filter(e => recursive || !e.path.slice(prefix.length).includes('/'))
		.map(e => ({ path: e.path, type: e.type, mode: e.mode, sha: e.sha, size: e.size }))
	return json({
		owner: args.owner,
		repo: args.repo,
		ref: commit.ref,
		commit_sha: commit.sha,
		path: path ?? '',
		recursive,
		truncated: tree.truncated,
		entries
	})
}

export async function compare(ctx: ToolContext, args: RepoId & { base: string, head: string, include_patches?: boolean }) {
	const result = await ctx.github.json<GhCompare>(
		'GET',
		`${repoPath(args.owner, args.repo)}/compare/${encodePath(args.base)}...${encodePath(args.head)}`)
	const files = result.files ?? []
	return json({
		base: args.base,
		head: args.head,
		status: result.status,
		ahead_by: result.ahead_by,
		behind_by: result.behind_by,
		merge_base_sha: result.merge_base_commit.sha,
		html_url: result.html_url,
		total_commits: result.total_commits,
		commits_truncated: result.commits.length < result.total_commits,
		commits: result.commits.map(c => ({
			sha: c.sha,
			message: c.commit.message,
			author: c.commit.author?.name,
			date: c.commit.author?.date,
			html_url: c.html_url
		})),
		files_may_be_truncated: files.length >= 300,
		files: files.map(f => ({
			path: f.filename,
			previous_path: f.previous_filename,
			status: f.status,
			additions: f.additions,
			deletions: f.deletions,
			patch: args.include_patches == false ? undefined : f.patch
		}))
	})
}
