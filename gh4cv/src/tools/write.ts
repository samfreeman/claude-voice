import { countOccurrences, decodeText, encodeText, fromBase64, insertAtLine, toBase64 } from '../../../shared/text'
import { encodePath, GitHubError, repoPath } from '../github/client'
import type { GhGitCommit, GhPutContents, GhTree, GhTreeEntry } from '../github/types'
import { json, repoFilePath, ToolError, withTrailer, writableBranch, type ToolContext } from './context'
import { branchHead, readFile, type RepoId } from './git'

export interface EditArgs extends RepoId {
	branch: string
	path: string
	expected_sha: string
	message: string
	mode: 'replace' | 'insert' | 'append'
	old_str?: string
	new_str?: string
	line?: number
	text?: string
}

function edited(args: EditArgs, path: string, text: string) {
	if (args.mode == 'replace') {
		if (args.old_str == null || args.old_str == '' || args.new_str == null)
			throw new ToolError('INVALID_ARGUMENTS: replace needs old_str (not empty) and new_str.')
		const count = countOccurrences(text, args.old_str)
		if (count != 1)
			throw new ToolError(count == 0
				? `NO_MATCH: old_str doesn't appear in ${path}. Nothing was committed.`
				: `MULTIPLE_MATCHES: old_str appears ${count} times in ${path}; it must match exactly once. Nothing was committed.`)
		const at = text.indexOf(args.old_str)
		return text.slice(0, at) + args.new_str + text.slice(at + args.old_str.length)
	}
	if (args.text == null)
		throw new ToolError(`INVALID_ARGUMENTS: ${args.mode} needs text.`)
	if (args.mode == 'append')
		return text + args.text
	if (args.line == null)
		throw new ToolError('INVALID_ARGUMENTS: insert needs line.')
	return insertAtLine(text, args.line, args.text)
}

export async function editFile(ctx: ToolContext, args: EditArgs) {
	const branch = writableBranch(ctx, args.branch)
	const path = repoFilePath(args.path)
	const head = await branchHead(ctx, args, branch)
	const file = await readFile(ctx, args, path, head)
	if (file.sha != args.expected_sha)
		throw new ToolError(
			`STALE_SHA: ${path} on ${branch} is blob ${file.sha}, not ${args.expected_sha}. `
			+ 'It changed since you read it. Re-read it, then edit again. Nothing was committed.')
	const text = decodeText(file.bytes)
	if (text == null)
		throw new ToolError(`NOT_TEXT: ${path} isn't UTF-8 text, so it can't be edited in place. Use commit_changes to replace it.`)
	const bytes = encodeText(edited(args, path, text))
	if (bytes.length > ctx.maxWriteBytes)
		throw new ToolError(`TOO_LARGE: the edited file would be ${bytes.length} bytes; the limit is ${ctx.maxWriteBytes}.`)
	let result: GhPutContents
	try {
		result = await ctx.github.json<GhPutContents>(
			'PUT',
			`${repoPath(args.owner, args.repo)}/contents/${encodePath(path)}`,
			{
				body: {
					message: withTrailer(args.message),
					content: toBase64(bytes),
					sha: args.expected_sha,
					branch
				}
			})
	}
	catch (error) {
		if (error instanceof GitHubError && error.status == 409)
			throw new ToolError(`STALE_SHA: ${path} changed on ${branch} while editing. Re-read it, then edit again. Nothing was committed.`)
		throw error
	}
	return json({
		branch,
		path,
		commit_sha: result.commit.sha,
		html_url: result.commit.html_url,
		previous_blob_sha: file.sha,
		blob_sha: result.content.sha,
		size: bytes.length
	})
}

export interface Change {
	action: 'add' | 'modify' | 'delete' | 'rename'
	path: string
	from?: string
	content?: string
	encoding?: 'utf-8' | 'base64'
}

export interface CommitArgs extends RepoId {
	branch: string
	expected_head_sha: string
	message: string
	changes: Change[]
}

type NewEntry = { path: string, mode: string, type: 'blob', sha: string | null }

function contentBytes(change: Change) {
	if (change.content == null)
		throw new ToolError(`INVALID_ARGUMENTS: ${change.action} of ${change.path} needs content.`)
	if (change.encoding != 'base64')
		return encodeText(change.content)
	try {
		return fromBase64(change.content)
	}
	catch {
		throw new ToolError(`INVALID_BASE64: the content for ${change.path} isn't valid base64.`)
	}
}

export async function commitChanges(ctx: ToolContext, args: CommitArgs) {
	const branch = writableBranch(ctx, args.branch)
	const message = withTrailer(args.message)
	const base = repoPath(args.owner, args.repo)
	const changes = args.changes.map(c => ({ ...c, path: repoFilePath(c.path), from: c.from == null ? undefined : repoFilePath(c.from) }))

	const touched = new Set<string>()
	for (const path of changes.flatMap(c => c.from == null ? [c.path] : [c.from, c.path])) {
		if (touched.has(path))
			throw new ToolError(`DUPLICATE_PATH: ${path} appears in more than one change. Nothing was committed.`)
		touched.add(path)
	}

	const head = await branchHead(ctx, args, branch)
	if (head != args.expected_head_sha)
		throw new ToolError(
			`BRANCH_MOVED: ${branch} is at ${head}, not ${args.expected_head_sha}. `
			+ 'Someone committed since you looked. Check what changed, then commit again. Nothing was committed.')
	const parent = await ctx.github.json<GhGitCommit>('GET', `${base}/git/commits/${head}`)
	const tree = await ctx.github.json<GhTree>('GET', `${base}/git/trees/${parent.tree.sha}`, { query: { recursive: 1 } })
	if (tree.truncated)
		throw new ToolError('TREE_TOO_LARGE: this repo\'s tree is too big for GitHub to list in one call, so the changes can\'t be checked. Nothing was committed.')
	const existing = new Map<string, GhTreeEntry>(tree.tree.map(e => [e.path, e]))

	const blobFor = (path: string) => {
		const entry = existing.get(path)
		if (entry == null || entry.type != 'blob')
			throw new ToolError(`NOT_FOUND: ${path} isn't a file on ${branch}. Nothing was committed.`)
		return entry
	}
	const mustBeFree = (path: string) => {
		const entry = existing.get(path)
		if (entry != null)
			throw new ToolError(`ALREADY_EXISTS: ${path} already exists on ${branch} as a ${entry.type == 'tree' ? 'directory' : 'file'}. Nothing was committed.`)
		const segments = path.split('/')
		for (let depth = 1; depth < segments.length; depth++) {
			const ancestor = segments.slice(0, depth).join('/')
			if (existing.get(ancestor)?.type == 'blob')
				throw new ToolError(`PATH_CONFLICT: ${ancestor} is a file on ${branch}, so ${path} can't be created under it. Nothing was committed.`)
		}
	}

	let written = 0
	const upload = async (change: Change) => {
		const bytes = contentBytes(change)
		written += bytes.length
		if (written > ctx.maxWriteBytes)
			throw new ToolError(`TOO_LARGE: the changes total more than ${ctx.maxWriteBytes} bytes. Nothing was committed.`)
		const blob = await ctx.github.json<{ sha: string }>('POST', `${base}/git/blobs`, { body: { content: toBase64(bytes), encoding: 'base64' } })
		return blob.sha
	}

	const entries: NewEntry[] = []
	for (const change of changes) {
		if (change.action == 'add') {
			mustBeFree(change.path)
			entries.push({ path: change.path, mode: '100644', type: 'blob', sha: await upload(change) })
		}
		else if (change.action == 'modify') {
			const current = blobFor(change.path)
			entries.push({ path: change.path, mode: current.mode, type: 'blob', sha: await upload(change) })
		}
		else if (change.action == 'delete') {
			const current = blobFor(change.path)
			entries.push({ path: change.path, mode: current.mode, type: 'blob', sha: null })
		}
		else {
			if (change.from == null)
				throw new ToolError(`INVALID_ARGUMENTS: rename to ${change.path} needs from.`)
			const source = blobFor(change.from)
			mustBeFree(change.path)
			const sha = change.content == null
				? source.sha
				: await upload(change)
			entries.push({ path: change.from, mode: source.mode, type: 'blob', sha: null })
			entries.push({ path: change.path, mode: source.mode, type: 'blob', sha })
		}
	}

	const newTree = await ctx.github.json<GhTree>('POST', `${base}/git/trees`, { body: { base_tree: parent.tree.sha, tree: entries } })
	if (newTree.sha == parent.tree.sha)
		throw new ToolError(`NO_CHANGES: these changes leave ${branch} exactly as it is. Nothing was committed.`)
	const commit = await ctx.github.json<GhGitCommit>(
		'POST',
		`${base}/git/commits`,
		{ body: { message, tree: newTree.sha, parents: [head] } })
	try {
		await ctx.github.json('PATCH', `${base}/git/refs/heads/${encodePath(branch)}`, { body: { sha: commit.sha, force: false } })
	}
	catch (error) {
		if (error instanceof GitHubError && error.status == 422)
			throw new ToolError(
				`BRANCH_MOVED: ${branch} moved while this commit was being made, so it wasn't added to the branch. `
				+ `Check what changed, then commit again. GitHub said: ${error.detail}`)
		throw error
	}
	return json({
		branch,
		commit_sha: commit.sha,
		html_url: commit.html_url,
		parent_sha: head,
		changes: changes.map(c => c.from == null ? { action: c.action, path: c.path } : { action: c.action, from: c.from, path: c.path })
	})
}
