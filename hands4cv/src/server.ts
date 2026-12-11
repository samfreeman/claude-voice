import { McpServer, type CallToolResult, type ToolAnnotations } from '@modelcontextprotocol/server'
import * as z from 'zod'
import type { Job } from './hub.ts'
import { roots } from './paths.ts'
import { gitCommands, type JobRequest } from './skills.ts'

export const serverVersion = '0.1.0'

export interface HubApi {
	machines(): Promise<unknown[]>
	dispatch(request: JobRequest, options: { machine?: string, waitMs: number }): Promise<Job>
	job(id: string): Promise<Job | undefined>
	recentJobs(limit: number): Promise<Job[]>
}

const instructions = `Tools that run typed skills on Sam's own machines. Use them when a job needs a machine: listing folders and reading files on it, running git, and later npm and Claude Code.

machines lists Sam's machines, which are live, and what each can run. Every other tool takes an optional machine; without one, the first live machine that can do the job does it, in Sam's order of preference. Every result names the machine that did the work.

There is no shell and no command line. Each skill takes typed parameters, and paths start with a tilde and sit inside ${roots.join(', ')}. A request outside that is refused and logged, never worked around.

A tool waits up to wait_seconds (default 20) for the job. If it is still running then, the result says so with its job_id: call job with it to check on it. job also returns every step the machine logged, for answering Sam's questions about what happened. Don't recite the steps to Sam unless he asks.

Failures are reported plainly and never retried or worked around.`

// Labelled the Vercel for CV way (Sam, 2026-12-11): no tool destructive, none read-only.
// claude.ai stops destructive tools for approval even under Always allow, and since about 2026-10-30 it also stops
// every read-only tool on a custom connector (anthropics/claude-ai-mcp#1223). Tools labelled to act but not destroy run without a card.
const acts: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }

const json = (data: unknown): CallToolResult => ({
	content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]
})

const failure = (error: unknown): CallToolResult => ({
	isError: true,
	content: [{ type: 'text', text: (error instanceof Error ? error.message : String(error)).replace(/^Error: /, '') }]
})

const iso = (time?: number) =>
	time == null ? undefined : new Date(time).toISOString()

export function summary(job: Job) {
	const running = job.status == 'sent' || job.status == 'running'
	return {
		job_id: job.id,
		machine: job.machine,
		skill: job.skill,
		args: job.args,
		status: job.status,
		requested_at: iso(job.requestedAt),
		finished_at: iso(job.finishedAt),
		...(job.result ?? {}),
		...(running ? { note: 'Still running. Call job with this job_id to check on it.' } : {})
	}
}

type Run<S extends z.ZodObject> = (args: z.infer<S>) => Promise<CallToolResult>

function register<S extends z.ZodObject>(server: McpServer, name: string, description: string, schema: S, run: Run<S>) {
	const callback = async (args: z.infer<S>) => {
		try {
			return await run(args)
		}
		catch (error) {
			return failure(error)
		}
	}
	server.registerTool(name, { description, inputSchema: schema, annotations: acts }, callback as never)
}

const machine = z.string().min(1).optional().describe('A machine name from machines. Omit to let the first live machine that can do it.')
const waitSeconds = z.number().int().min(1).max(28).optional().describe('How long to wait for the job before returning its job_id. Default 20.')
const waitMs = (seconds?: number) =>
	(seconds ?? 20) * 1000

export function buildServer(hub: HubApi) {
	const server = new McpServer({ name: 'hands', version: serverVersion }, { instructions })

	register(
		server,
		'machines',
		'List Sam\'s machines: which are live now, when each was last seen, its operating system, the programs it has and where its folders are.',
		z.object({}),
		async () => json({ machines: await hub.machines() }))

	register(
		server,
		'about',
		'Ask a machine who it is and what it can do: its name, operating system, the programs it has, and where ~/Dropbox/Claude, ~/source and ~/.claude are on it.',
		z.object({ machine, wait_seconds: waitSeconds }),
		async args => json(summary(await hub.dispatch({ skill: 'about', args: {} }, { machine: args.machine, waitMs: waitMs(args.wait_seconds) }))))

	register(
		server,
		'git',
		'Run one git command in a repo on a machine. status: branch and changed files. log: the last count commits (default 20). '
		+ 'diff: unstaged changes, or staged ones with staged; stat for a summary. '
		+ 'pull: fast-forward only. If the repo has local commits or has split from its remote, pull stops and says so, and nothing is merged.',
		z.object({
			repo: z.string().min(1).describe('The repo folder, starting with a tilde, such as ~/source/claude-voice or ~/.claude.'),
			command: z.enum(gitCommands),
			count: z.number().int().min(1).max(200).optional().describe('log only: how many commits. Default 20.'),
			staged: z.boolean().optional().describe('diff only: show staged changes.'),
			stat: z.boolean().optional().describe('diff only: a summary of changed files instead of the full diff.'),
			machine,
			wait_seconds: waitSeconds
		}),
		async args => {
			const { machine: wanted, wait_seconds, ...gitArgs } = args
			return json(summary(await hub.dispatch({ skill: 'git', args: gitArgs }, { machine: wanted, waitMs: waitMs(wait_seconds) })))
		})

	register(
		server,
		'list',
		'List one folder on a machine: each entry\'s name, whether it is a folder, file or link, its size and when it was last modified. '
		+ 'One level, up to 1000 entries by name. Links are shown, not followed.',
		z.object({
			path: z.string().min(1).describe('The folder, starting with a tilde, such as ~/source or ~/Dropbox/Claude/VÖRSANN.'),
			machine,
			wait_seconds: waitSeconds
		}),
		async args => json(summary(await hub.dispatch({ skill: 'list', args: { path: args.path } }, { machine: args.machine, waitMs: waitMs(args.wait_seconds) }))))

	register(
		server,
		'read',
		'Read one text file on a machine, up to about 200,000 characters at a time; offset and limit pick lines, counted from 1. '
		+ 'It refuses secrets: any file git ignores (where .env files and the like live), anything inside .git, and secret-named files '
		+ '(.credentials.json, .env files, *.pem, *.key, SSH keys, .netrc, .npmrc, .pypirc, .git-credentials). It refuses binary files and files over 5 MB.',
		z.object({
			path: z.string().min(1).describe('The file, starting with a tilde, such as ~/source/claude-voice/README.md.'),
			offset: z.number().int().min(1).optional().describe('The first line to return, counted from 1. Default 1.'),
			limit: z.number().int().min(1).optional().describe('How many lines at most. Default: as many as fit.'),
			machine,
			wait_seconds: waitSeconds
		}),
		async args => {
			const { machine: wanted, wait_seconds, ...readArgs } = args
			return json(summary(await hub.dispatch({ skill: 'read', args: readArgs }, { machine: wanted, waitMs: waitMs(wait_seconds) })))
		})

	register(
		server,
		'job',
		'With job_id: a job\'s status, its result, and every step the hub and the machine logged. Without it: the most recent jobs, newest first.',
		z.object({
			job_id: z.string().min(1).optional(),
			limit: z.number().int().min(1).max(50).optional().describe('Without job_id: how many recent jobs. Default 10.')
		}),
		async args => {
			if (args.job_id == null)
				return json({ jobs: (await hub.recentJobs(args.limit ?? 10)).map(summary) })
			const job = await hub.job(args.job_id)
			if (job == null)
				throw new Error(`No job ${args.job_id}.`)
			return json({ ...summary(job), steps: job.steps.map(s => ({ ...s, at: iso(s.at) })) })
		})

	return server
}
