import { McpServer, type CallToolResult, type ToolAnnotations } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { pressableKeys, type BrowserRules } from './browser-rules.ts'
import type { Image, Job } from './hub.ts'
import { roots } from './paths.ts'
import { defaultRunTimeout, gitCommands, maxCommandChars, maxRunTimeout, type BrowserArgs, type JobRequest } from './skills.ts'

export const serverVersion = '0.1.0'

export interface HubApi {
	machines(): Promise<unknown[]>
	dispatch(request: JobRequest, options: { machine?: string, waitMs: number }): Promise<Job>
	job(id: string): Promise<Job | undefined>
	recentJobs(limit: number): Promise<Job[]>
	image(jobId: string): Promise<Image | undefined>
	browserRules(): Promise<BrowserRules>
}

const instructions = `Tools that run skills on Sam's own machines. Use them when a job needs a machine: listing folders and reading files on it, running git, and running any command with run.

machines lists Sam's machines, which are live, and what each can run. Every other tool takes an optional machine; without one, the first live machine that can do the job does it, in Sam's order of preference. Every result names the machine that did the work.

Paths start with a tilde and sit inside ${roots.join(', ')}. A request outside that is refused and logged, never worked around.

run runs any command through bash, like a terminal, inside a sandbox on a Linux machine (Sam, 2026-12-20). The sandbox sees only ${roots.join(', ')}, writable, and the system read-only: nothing else on the machine and nothing on Windows. Secrets can't be opened or changed (Claude Code's sign-in, .env files, .dev.vars, keys); opening one says permission denied. Claude Code's settings, hooks, .mcp.json, plugins and MCP servers, every repo's .git/hooks and .git/config, and the Hands agent's own code are read-only. There is no sudo, and git push has no credentials. The home folder starts empty for each command and is gone after it. When something fails because of these limits, say so plainly; don't try to get around them.

A tool waits up to wait_seconds (default 20) for the job. If it is still running then, the result says so with its job_id: call job with it to check on it. job also returns every step the machine logged, for answering Sam's questions about what happened. Don't recite the steps to Sam unless he asks.

The browser tools drive a Chromium browser profile kept for Claude on whichever of Sam's machines is live. Sam's rules: Claude can read any site. Claude never types text and never fills in forms. Clicking and keys work only on sites Sam has allowed, judged by the frame clicked, not the page around it. Every domain allows only the query string keys Sam has set for it; a new domain allows none. When a tool refuses because Sam hasn't decided about a site, its result has an ask_sam link: give Sam that link in plain words (what page, what you want to do), and try again once he has answered. Never try to get around a refusal another way. browser_rules shows the rules as they stand.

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
	const { image: _image, ...result } = job.result ?? {}
	return {
		job_id: job.id,
		machine: job.machine,
		skill: job.skill,
		args: job.args,
		status: job.status,
		requested_at: iso(job.requestedAt),
		finished_at: iso(job.finishedAt),
		...result,
		...(running ? { note: 'Still running. Call job with this job_id to check on it.' } : {})
	}
}

// A job's summary as text, with its screenshot as an image after it when there is one.
async function withImage(hub: HubApi, job: Job): Promise<CallToolResult> {
	const image = job.result?.image ?? (job.result?.has_image ? await hub.image(job.id) : undefined)
	const result = json(summary(job))
	if (image != null)
		result.content.push({ type: 'image', data: image.data, mimeType: image.mimeType })
	return result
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
		'run',
		'Run any command through bash in the sandbox on a Linux machine, and return its output and exit code. '
		+ 'The sandbox sees only ~/source, ~/.claude and ~/Dropbox/Claude, with secrets hidden, settings and hooks read-only, and no sudo. '
		+ 'If the command is still running after wait_seconds, the result has its job_id and the output so far: call job with it to follow it. '
		+ 'Output keeps the last 60,000 characters of each stream.',
		z.object({
			command: z.string().min(1).max(maxCommandChars).describe('The command, as typed in a terminal, such as npm test or node tools/check.js && npx playwright test.'),
			cwd: z.string().min(1).optional().describe('Where it starts, a ~ path such as ~/Dropbox/Claude/TGW/proto. Default ~/source.'),
			timeout_seconds: z.number().int().min(1).max(maxRunTimeout).optional().describe(`Stopped after this long. Default ${defaultRunTimeout}.`),
			machine,
			wait_seconds: waitSeconds
		}),
		async args => {
			const { machine: wanted, wait_seconds, ...runArgs } = args
			return json(summary(await hub.dispatch({ skill: 'run', args: runArgs }, { machine: wanted, waitMs: waitMs(wait_seconds) })))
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
			const result = await withImage(hub, job)
			result.content[0] = { type: 'text', text: JSON.stringify({ ...summary(job), steps: job.steps.map(s => ({ ...s, at: iso(s.at) })) }, null, 2) }
			return result
		})

	const browse = async (args: BrowserArgs, wanted: string | undefined, wait: number | undefined) =>
		withImage(hub, await hub.dispatch({ skill: 'browser', args }, { machine: wanted, waitMs: waitMs(wait) }))
	const screenshot = z.boolean().optional().describe('Return a screenshot afterwards. Default true.')
	const where = 'Coordinates are fractions of the view from 0 to 1, from the top left, as seen in the last screenshot.'

	register(
		server,
		'browser_goto',
		'Open a web address in the browser and return a screenshot. Any site can be read. The address may carry only the query string keys its domain allows; '
		+ 'a new domain allows none. Never addresses on Sam\'s own network or machines, and only http and https.',
		z.object({ url: z.string().min(1).describe('The full address, starting with https:// or http://.'), screenshot, machine, wait_seconds: waitSeconds }),
		async args => browse({ action: 'goto', url: args.url, screenshot: args.screenshot }, args.machine, args.wait_seconds))

	register(
		server,
		'browser_screenshot',
		'A screenshot of the page the browser is on now.',
		z.object({ machine, wait_seconds: waitSeconds }),
		async args => browse({ action: 'screenshot' }, args.machine, args.wait_seconds))

	register(
		server,
		'browser_read',
		'The page\'s title, address and visible text, up to about 100,000 characters. Text inside frames from other sites isn\'t included.',
		z.object({ machine, wait_seconds: waitSeconds }),
		async args => browse({ action: 'read' }, args.machine, args.wait_seconds))

	register(
		server,
		'browser_click',
		`Click a point on the page, then return a screenshot. ${where} Only on sites Sam allows clicking, judged by the frame under the point. `
		+ 'Where the click leads is checked too: its address may carry only the keys that site allows. Clicking never types text.',
		z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), screenshot, machine, wait_seconds: waitSeconds }),
		async args => browse({ action: 'click', x: args.x, y: args.y, screenshot: args.screenshot }, args.machine, args.wait_seconds))

	register(
		server,
		'browser_scroll',
		'Scroll the page by a number of screens (negative scrolls up), then return a screenshot. Works on any site.',
		z.object({ screens: z.number().min(-20).max(20).optional().describe('How far. Default 1.'), screenshot, machine, wait_seconds: waitSeconds }),
		async args => browse({ action: 'scroll', screens: args.screens, screenshot: args.screenshot }, args.machine, args.wait_seconds))

	register(
		server,
		'browser_key',
		`Press one key, then return a screenshot. Only ${pressableKeys.join(', ')}, which never type text, and only on sites Sam allows clicking. `
		+ 'Refused while a text box has focus, except Tab and Escape.',
		z.object({ key: z.enum(pressableKeys), screenshot, machine, wait_seconds: waitSeconds }),
		async args => browse({ action: 'key', key: args.key, screenshot: args.screenshot }, args.machine, args.wait_seconds))

	register(
		server,
		'browser_rules',
		'Sam\'s browser rules as they stand: for each domain he has set, whether Claude may click there and which query string keys it may use. '
		+ 'Only Sam changes them, on his settings page.',
		z.object({}),
		async () => json({ rules: (await hub.browserRules()).sites, default: 'Any other domain: read only, no query string keys.' }))

	return server
}
