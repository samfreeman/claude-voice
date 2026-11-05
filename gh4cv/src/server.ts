import { McpServer, type CallToolResult, type ToolAnnotations } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { failure, type ToolContext } from './tools/context'
import { compare, getTree, readFiles } from './tools/read'
import { commitChanges, editFile } from './tools/write'

export const serverVersion = '0.1.0'

const instructions = (protectedBranches: string[]) => `Git and GitHub tools for Sam's repos.

Use this server for GitHub work instead of any other GitHub connector. If it can't do something, say so; don't fall back to another connector.

Reads are verbatim. read_files returns a JSON header (ref, commit_sha, and each file's path and blob_sha) followed by one content block per file, holding the file exactly as stored. Binary files come back base64, flagged binary: true.

Writes are checked. edit_file takes the blob_sha you read and fails if the file changed since. commit_changes takes the branch head SHA you saw and fails if the branch moved; all of its changes land in one commit, or none do. Every commit message gets the Claude voice trailer appended.

gh4cv never commits to ${protectedBranches.join(', ')}. Work on another branch and open a pull request.

Failures are reported plainly and never retried or worked around.`

const readOnly: ToolAnnotations = { readOnlyHint: true, openWorldHint: false }
const commits: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false }

type Run<S extends z.ZodObject> = (args: z.infer<S>) => Promise<CallToolResult>

function register<S extends z.ZodObject>(
	server: McpServer,
	name: string,
	description: string,
	schema: S,
	annotations: ToolAnnotations,
	run: Run<S>) {
	const callback = async (args: z.infer<S>) => {
		try {
			return await run(args)
		}
		catch (error) {
			return failure(error)
		}
	}
	server.registerTool(name, { description, inputSchema: schema, annotations }, callback as never)
}

const owner = z.string().min(1).describe('Repository owner, e.g. "samfreeman".')
const repo = z.string().min(1).describe('Repository name, without the owner.')
const ref = z.string().min(1).optional().describe('Branch, tag or commit SHA. Defaults to the repo\'s default branch.')
const path = z.string().min(1).describe('Path relative to the repo root, e.g. "src/index.ts".')
const branch = z.string().min(1).describe('The branch to commit to. It must already exist.')
const message = z.string().min(1).describe('The commit message. The Claude voice trailer is appended automatically.')

export function buildServer(ctx: ToolContext) {
	const server = new McpServer({ name: 'gh4cv', version: serverVersion }, { instructions: instructions(ctx.protectedBranches) })

	register(
		server,
		'read_files',
		'Read one or more files verbatim from a single commit. Returns a JSON header (ref, commit_sha, and each file\'s path, blob_sha, size and encoding) '
		+ 'followed by one content block per file, in order, holding the file exactly as stored. Binary files come back base64, flagged binary: true. '
		+ `Pass a file's blob_sha to edit_file to change it. Max ${ctx.maxReadBytes} bytes in total.`,
		z.object({
			owner,
			repo,
			paths: z.array(path).min(1).max(50),
			ref
		}),
		readOnly,
		args => readFiles(ctx, args))

	register(
		server,
		'get_tree',
		'List the files and directories of a repo at a branch, tag or commit, with each entry\'s type, mode, blob SHA and size. '
		+ 'recursive defaults to true; path limits the listing to one directory. truncated: true means GitHub cut the listing short.',
		z.object({
			owner,
			repo,
			ref,
			path: z.string().optional().describe('Directory to list, relative to the repo root. Omit for the whole repo.'),
			recursive: z.boolean().optional()
		}),
		readOnly,
		args => getTree(ctx, args))

	register(
		server,
		'compare',
		'Compare two branches, tags or commits: status (ahead, behind, diverged, identical), the commits on head that base lacks, and the files that differ, '
		+ 'with unified-diff patches unless include_patches is false.',
		z.object({
			owner,
			repo,
			base: z.string().min(1),
			head: z.string().min(1),
			include_patches: z.boolean().optional()
		}),
		readOnly,
		args => compare(ctx, args))

	register(
		server,
		'edit_file',
		'Edit one UTF-8 text file and commit it to a branch. mode "replace" swaps old_str, which must match exactly once, for new_str. '
		+ 'mode "insert" puts text at the start of line N (1-based; one past the last line adds at the end). mode "append" adds text at the end. '
		+ 'Text is used exactly as given, and everything else in the file is preserved byte for byte. expected_sha is the blob_sha from read_files; '
		+ 'if the file changed since, nothing is committed. Never commits to a protected branch.',
		z.object({
			owner,
			repo,
			branch,
			path,
			expected_sha: z.string().min(1).describe('The blob_sha from your latest read_files of this file.'),
			message,
			mode: z.enum(['replace', 'insert', 'append']),
			old_str: z.string().optional(),
			new_str: z.string().optional(),
			line: z.number().int().min(1).optional(),
			text: z.string().optional()
		}),
		commits,
		args => editFile(ctx, args))

	register(
		server,
		'commit_changes',
		'Make one commit on a branch from a list of changes: add (new file), modify (replace a file\'s contents), delete, and rename '
		+ '(from → path, optionally with new content). All of them land in one commit, or none do. expected_head_sha is the branch head you saw; '
		+ 'if the branch moved, nothing is committed. content is UTF-8 text unless encoding is "base64". Never commits to a protected branch.',
		z.object({
			owner,
			repo,
			branch,
			expected_head_sha: z.string().min(1),
			message,
			changes: z.array(z.object({
				action: z.enum(['add', 'modify', 'delete', 'rename']),
				path: path.describe('The file to add, modify or delete, or the new path of a rename.'),
				from: z.string().min(1).optional().describe('For rename only: the file\'s current path.'),
				content: z.string().optional(),
				encoding: z.enum(['utf-8', 'base64']).optional()
			})).min(1).max(100)
		}),
		commits,
		args => commitChanges(ctx, args))

	return server
}
