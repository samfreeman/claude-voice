import type { CallToolResult } from '@modelcontextprotocol/server'
import { GitHubClient } from '../src/github/client'
import type { ToolContext } from '../src/tools/context'
import { FakeGitHub } from './fake-github'

export const owner = 'samfreeman'
export const repo = 'gh4cv-sandbox'

export function setup(limits?: { maxReadBytes?: number, maxWriteBytes?: number }) {
	const fake = new FakeGitHub()
	const ctx: ToolContext = {
		github: new GitHubClient(fake.fetch, async () => 'test-token'),
		maxReadBytes: limits?.maxReadBytes ?? 5 * 1024 * 1024,
		maxWriteBytes: limits?.maxWriteBytes ?? 5 * 1024 * 1024,
		protectedBranches: ['main']
	}
	return { fake, ctx }
}

export const block = (result: CallToolResult, index = 0) =>
	(result.content[index] as { type: 'text', text: string }).text

export const body = (result: CallToolResult) =>
	JSON.parse(block(result))

export async function expectToolError(promise: Promise<unknown>, pattern: RegExp) {
	let message: string | undefined
	try {
		await promise
	}
	catch (error) {
		message = error instanceof Error ? error.message : String(error)
	}
	if (message == null)
		throw new Error(`expected a failure matching ${pattern}, but the call succeeded`)
	if (!pattern.test(message))
		throw new Error(`expected a failure matching ${pattern}, got: ${message}`)
}
