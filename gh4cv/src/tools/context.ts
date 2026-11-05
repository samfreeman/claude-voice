import type { CallToolResult } from '@modelcontextprotocol/server'
import { GitHubError, type GitHubClient } from '../github/client'

export interface ToolContext {
	github: GitHubClient
	maxReadBytes: number
	maxWriteBytes: number
	protectedBranches: string[]
}

export class ToolError extends Error {}

export const json = (data: unknown): CallToolResult => ({
	content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]
})

export function errorMessage(error: unknown) {
	if (error instanceof ToolError)
		return error.message
	if (error instanceof GitHubError)
		return `GitHub rejected ${error.method} ${error.path} (HTTP ${error.status}): ${error.detail}`
	return error instanceof Error
		? error.message
		: String(error)
}

export const failure = (error: unknown): CallToolResult => ({
	isError: true,
	content: [{ type: 'text', text: errorMessage(error) }]
})

export function repoFilePath(input: string) {
	const path = input.startsWith('/')
		? input.slice(1)
		: input
	const segments = path.split('/')
	if (path == '' || segments.some(s => s == '' || s == '.' || s == '..'))
		throw new ToolError(`INVALID_PATH: ${input} has an empty, "." or ".." segment. Give a path relative to the repo root, like "src/index.ts".`)
	if (segments.some(s => s.toLowerCase() == '.git'))
		throw new ToolError(`INVALID_PATH: ${input} is inside .git, which isn't part of a commit.`)
	return path
}

export function writableBranch(ctx: ToolContext, input: string) {
	const branch = input.startsWith('refs/heads/')
		? input.slice('refs/heads/'.length)
		: input
	if (branch == '' || branch.startsWith('refs/'))
		throw new ToolError(`INVALID_BRANCH: ${input} isn't a branch name.`)
	if (ctx.protectedBranches.includes(branch))
		throw new ToolError(`PROTECTED_BRANCH: gh4cv never commits to ${branch}. Commit to another branch and open a pull request.`)
	return branch
}

export const commitTrailer = '🎙️ Generated with Claude voice via gh4cv\n\n'
	+ 'Co-Authored-By: Claude <noreply@anthropic.com>\n'
	+ 'Co-Authored-By: Sam Freeman <sam.freeman.55@gmail.com>'

export function withTrailer(message: string) {
	const trimmed = message.trimEnd()
	if (trimmed == '')
		throw new ToolError('EMPTY_MESSAGE: a commit needs a message.')
	return trimmed.endsWith(commitTrailer)
		? trimmed
		: `${trimmed}\n\n${commitTrailer}`
}
