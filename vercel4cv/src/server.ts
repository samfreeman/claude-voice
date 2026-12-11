import { McpServer, type CallToolResult, type ToolAnnotations } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { click, key, launch, screen, screenshot, scroll, typeText } from './desktop'
import { deploy } from './deploy'
import { screenViewHtml, screenViewMeta, screenViewMime, screenViewUri } from './screen-view'
import { commands, extend, failure, logs, run, status, stop, wake, type ToolContext } from './tools'

export const serverVersion = '0.1.0'

const instructions = (name: string) => `Tools for VÖRHAND: the Vercel sandbox named "${name}", Claude voice's machine in the cloud.

Use this server for VÖRHAND instead of Vercel's own connector: these tools don't stop for approval in voice, and run returns a command's output and exit code in one call.

run wakes the sandbox if it's stopped, runs the command with bash -lc, waits up to wait_seconds (default 50) and returns stdout, stderr and the exit code. If the command is still running then, it returns what it printed so far plus command_id and session_id: call logs with those to keep reading. Long output keeps its last max_output_chars of each stream.

The free plan stops a session 45 minutes after it starts at most. Waking resumes from the last snapshot; files come back, running processes don't. Stop the sandbox when the work is done.

The sandbox has a screen (screen-relay: XFCE on a virtual 1280x720 display). screen starts it and returns the viewer link for Sam's browser; launch opens an app on it (for example google-chrome --no-first-run URL); screenshot shows it; click, type, key and scroll drive it. Coordinates are fractions of the screen from 0 to 1, measured from the top-left, not pixels. Input succeeding means it was applied, not that the app reacted: take a screenshot to check. While Sam's viewer holds control, input fails with busy until he taps Release control; screenshots still work.

Failures are reported plainly and never retried or worked around.`

// Sam, 2026-12-11: no tool here is labelled destructive, run included, and none read-only either: "I don't want you to ever prompt me ever again."
// claude.ai voice stops destructive tools for approval even when set to Always allow, and VÖRHAND can't be used that way.
// Since about 2026-10-30 claude.ai also stops every read-only tool on a custom connector with Decline / Allow once only,
// despite Always allow (anthropics/claude-ai-mcp#1223, open). Tools labelled to act but not destroy run without a card.
const acts: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }

type Run<S extends z.ZodObject> = (args: z.infer<S>) => Promise<CallToolResult>

function register<S extends z.ZodObject>(
	server: McpServer,
	name: string,
	description: string,
	schema: S,
	annotations: ToolAnnotations,
	runTool: Run<S>,
	_meta?: Record<string, unknown>) {
	const callback = async (args: z.infer<S>) => {
		try {
			return await runTool(args)
		}
		catch (error) {
			return failure(error)
		}
	}
	server.registerTool(name, { description, inputSchema: schema, annotations, _meta }, callback as never)
}

// The screen tool opens the side-panel view; the legacy flat key is for hosts that predate _meta.ui.
const opensScreenView = { ui: { resourceUri: screenViewUri }, 'ui/resourceUri': screenViewUri }

const waitSeconds = z.number().int().min(1).max(280).optional()
const maxOutput = z.number().int().min(1000).max(200000).optional()

export function buildServer(ctx: ToolContext) {
	const server = new McpServer({ name: 'vorhand', version: serverVersion }, { instructions: instructions(ctx.sandboxName) })

	register(
		server,
		'status',
		`Show the ${ctx.sandboxName} sandbox's state without waking it: whether its session is running, minutes left, and its public routes.`,
		z.object({}),
		acts,
		() => status(ctx))

	register(
		server,
		'wake',
		`Wake the ${ctx.sandboxName} sandbox: resume it from its last snapshot if it's stopped. Pass extend_minutes to extend the session right away.`,
		z.object({ extend_minutes: z.number().int().min(1).max(45).optional() }),
		acts,
		args => wake(ctx, args))

	register(
		server,
		'extend',
		'Extend the running session\'s timeout by this many minutes. The free plan caps a session at 45 minutes in all.',
		z.object({ minutes: z.number().int().min(1).max(45) }),
		acts,
		args => extend(ctx, args))

	register(
		server,
		'run',
		'Run a shell command in the sandbox (bash -lc), waking it first if needed, and return stdout, stderr and the exit code in one call. '
		+ 'Waits up to wait_seconds (default 50, max 280); if it is still running then, returns the output so far plus command_id for logs.',
		z.object({
			command: z.string().min(1).describe('The shell command line, run with bash -lc.'),
			cwd: z.string().optional().describe('Working directory. Defaults to the sandbox\'s, /vercel/sandbox.'),
			sudo: z.boolean().optional(),
			env: z.record(z.string(), z.string()).optional(),
			wait_seconds: waitSeconds,
			max_output_chars: maxOutput.describe('Keep at most this many of the last characters of each stream. Default 60000.')
		}),
		acts,
		args => run(ctx, args))

	register(
		server,
		'logs',
		'Read a command\'s output (from the start) and whether it has finished, waiting up to wait_seconds (default 20) for it to finish. '
		+ 'session_id defaults to the current session.',
		z.object({
			command_id: z.string().min(1),
			session_id: z.string().min(1).optional(),
			wait_seconds: waitSeconds,
			max_output_chars: maxOutput
		}),
		acts,
		args => logs(ctx, args))

	register(
		server,
		'commands',
		'List the commands run in a session, newest first, with exit codes. session_id defaults to the current session.',
		z.object({ session_id: z.string().min(1).optional() }),
		acts,
		args => commands(ctx, args))

	const point = {
		x: z.number().min(0).max(1).describe('Fraction of the screen width from the left, 0 to 1.'),
		y: z.number().min(0).max(1).describe('Fraction of the screen height from the top, 0 to 1.')
	}

	register(
		server,
		'screen',
		'Start the sandbox\'s screen if it isn\'t running (waking the sandbox if needed) and return its state, including the viewer link for Sam. '
		+ 'In Claude apps that show MCP Apps, it also opens a live view of the screen beside the chat, where Sam can watch and click. '
		+ 'The first start after a fresh install can take a minute.',
		z.object({}),
		acts,
		() => screen(ctx),
		opensScreenView)

	register(
		server,
		'screenshot',
		'Take a screenshot of the sandbox\'s screen and return it as a PNG image. Wakes the sandbox first unless wake is false.',
		z.object({ wake: z.boolean().optional().describe('false: fail with NOT_RUNNING instead of waking a stopped sandbox.') }),
		acts,
		args => screenshot(ctx, args))

	register(
		server,
		'click',
		'Click at a point on the screen. count 2 double-clicks.',
		z.object({
			...point,
			button: z.enum(['left', 'middle', 'right']).optional(),
			count: z.number().int().min(1).max(3).optional()
		}),
		acts,
		args => click(ctx, args))

	register(
		server,
		'type',
		'Type text into the focused window, exactly as given.',
		z.object({ text: z.string().min(1) }),
		acts,
		args => typeText(ctx, args))

	register(
		server,
		'key',
		'Press keys or key combinations in order, such as ["ctrl+l"], ["Enter"], ["alt+Tab"], ["F5"].',
		z.object({ keys: z.array(z.string().min(1)).min(1).max(20) }),
		acts,
		args => key(ctx, args))

	register(
		server,
		'scroll',
		'Scroll at a point on the screen by wheel notches: positive dy scrolls down, positive dx scrolls right.',
		z.object({ ...point, dy: z.number().int().optional(), dx: z.number().int().optional() }),
		acts,
		args => scroll(ctx, args))

	register(
		server,
		'launch',
		'Open an app on the screen, such as google-chrome --no-first-run https://example.com. Returns once it has started.',
		z.object({ command: z.string().min(1) }),
		acts,
		args => launch(ctx, args))

	register(
		server,
		'deploy',
		'Publish a POC to production on Vercel straight from Dropbox: VÖRHAND downloads the folder, leaves out tests/, and runs Vercel\'s CLI on it. '
		+ 'Any folder under /Claude ending in /.wag/poc. A POC linked to a project (its own .vercel/project.json) deploys there; '
		+ 'otherwise the project is named after the POC\'s folder (VÖRWAY/.wag/poc deploys to vorway) and created if missing. '
		+ 'Waits up to wait_seconds (default 240). The production URL is in stdout.',
		z.object({
			folder: z.string().min(1).describe('The POC folder in Dropbox, such as /Claude/VÖRSANN/VÖRWAY/.wag/poc.'),
			project: z.string().regex(/^[a-z0-9-]+$/).optional().describe('For a POC with no link: the project name, instead of the folder\'s.'),
			wait_seconds: waitSeconds
		}),
		acts,
		args => deploy(ctx, args))

	register(
		server,
		'stop',
		`Stop the ${ctx.sandboxName} sandbox's running session. Its files are kept in a snapshot and come back on the next wake.`,
		z.object({}),
		acts,
		() => stop(ctx))

	server.registerResource(
		'screen-view',
		screenViewUri,
		{ title: 'VÖRHAND screen', description: 'Live view of VÖRHAND\'s screen, for the side panel.', mimeType: screenViewMime },
		async uri => ({ contents: [{ uri: uri.href, mimeType: screenViewMime, text: screenViewHtml, _meta: screenViewMeta }] }))

	return server
}
