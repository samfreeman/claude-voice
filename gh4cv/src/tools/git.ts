import { fromBase64 } from '../../../shared/text'
import { encodePath, GitHubError, repoPath } from '../github/client'
import type { GhBlob, GhContent, GhRef, GhRepo } from '../github/types'
import { ToolError, type ToolContext } from './context'

export interface RepoId {
	owner: string
	repo: string
}

const notFound = (error: unknown) =>
	error instanceof GitHubError && (error.status == 404 || error.status == 422)

export async function defaultBranch(ctx: ToolContext, id: RepoId) {
	const repo = await ctx.github.json<GhRepo>('GET', repoPath(id.owner, id.repo))
	return repo.default_branch
}

export async function resolveCommit(ctx: ToolContext, id: RepoId, ref?: string) {
	const name = ref ?? await defaultBranch(ctx, id)
	try {
		const sha = await ctx.github.text(
			'GET',
			`${repoPath(id.owner, id.repo)}/commits/${encodePath(name)}`,
			{ accept: 'application/vnd.github.sha' })
		return { ref: name, sha: sha.trim() }
	}
	catch (error) {
		if (notFound(error))
			throw new ToolError(`REF_NOT_FOUND: ${id.owner}/${id.repo} has no branch, tag or commit named ${name}.`)
		throw error
	}
}

export async function branchHead(ctx: ToolContext, id: RepoId, branch: string) {
	try {
		const ref = await ctx.github.json<GhRef>('GET', `${repoPath(id.owner, id.repo)}/git/ref/heads/${encodePath(branch)}`)
		return ref.object.sha
	}
	catch (error) {
		if (notFound(error))
			throw new ToolError(`BRANCH_NOT_FOUND: ${id.owner}/${id.repo} has no branch named ${branch}.`)
		throw error
	}
}

export async function readFile(ctx: ToolContext, id: RepoId, path: string, commitSha: string) {
	let content: GhContent
	try {
		content = await ctx.github.json<GhContent>(
			'GET',
			`${repoPath(id.owner, id.repo)}/contents/${encodePath(path)}`,
			{ query: { ref: commitSha } })
	}
	catch (error) {
		if (notFound(error))
			throw new ToolError(`FILE_NOT_FOUND: ${path} doesn't exist at ${commitSha} in ${id.owner}/${id.repo}.`)
		throw error
	}
	if (Array.isArray(content))
		throw new ToolError(`IS_DIRECTORY: ${path} is a directory. Use get_tree to list it.`)
	if (content.type != 'file')
		throw new ToolError(`NOT_A_FILE: ${path} is a ${content.type}, not a file.`)
	if (content.size > ctx.maxReadBytes)
		throw new ToolError(`TOO_LARGE: ${path} is ${content.size} bytes; the limit is ${ctx.maxReadBytes}.`)
	if (content.encoding == 'base64')
		return { sha: content.sha, size: content.size, bytes: fromBase64(content.content) }
	const blob = await ctx.github.json<GhBlob>('GET', `${repoPath(id.owner, id.repo)}/git/blobs/${content.sha}`)
	if (blob.encoding != 'base64')
		throw new ToolError(`UNEXPECTED_ENCODING: GitHub returned ${path}'s blob as ${blob.encoding}, not base64.`)
	return { sha: content.sha, size: content.size, bytes: fromBase64(blob.content) }
}
