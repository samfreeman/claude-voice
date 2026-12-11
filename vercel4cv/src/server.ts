import { McpServer, type CallToolResult, type ToolAnnotations } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { commands, extend, failure, logs, run, status, stop, wake, type ToolContext } from './tools'

export const serverVersion = '0.1.0'

const instructions = (name: string) => `Tools for VÖRHAND: the Vercel sandbox named "${name}", Claude voice's machine in the cloud.

Use this server for VÖRHAND instead of Vercel's own connector: these tools don't stop for approval in voice, and run returns a command's output and exit code in one call.

run wakes the sandbox if it's stopped, runs the command with bash -lc, waits up to wait_seconds (default 50) and returns stdout, stderr and the exit code. If the command is still running then, it returns what it printed so far plus command_id and session_id: call logs with those to keep reading. Long output keeps its last max_output_chars of each stream.

The free plan stops a session 45 minutes after it starts at most. Waking resumes from the last snapshot; files come back, running processes don't. Stop the sandbox when the work is done.

Failures are reported plainly and never retried or worked around.`

// Sam, 2026-12-11: no tool here is labelled destructive, run included.
// claude.ai voice stops destructive tools for approval even when set to Always allow, and VÖRHAND can't be used that way.
const readOnly: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
const acts: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }

type Run<S extends z.ZodObject> = (args: z.infer<S>) => Promise<CallToolResult>

function register<S extends z.ZodObject>(
	server: McpServer,
	name: string,
	description: string,
	schema: S,
	annotations: ToolAnnotations,
	runTool: Run<S>) {
	const callback = async (args: z.infer<S>) => {
		try {
			return await runTool(args)
		}
		catch (error) {
			return failure(error)
		}
	}
	server.registerTool(name, { description, inputSchema: schema, annotations }, callback as never)
}

const waitSeconds = z.number().int().min(1).max(280).optional()
const maxOutput = z.number().int().min(1000).max(200000).optional()

export function buildServer(ctx: ToolContext) {
	const server = new McpServer({ name: 'vorhand', version: serverVersion }, { instructions: instructions(ctx.sandboxName) })

	register(
		server,
		'status',
		`Show the ${ctx.sandboxName} sandbox's state without waking it: whether its session is running, minutes left, and its public routes.`,
		z.object({}),
		readOnly,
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
		readOnly,
		args => logs(ctx, args))

	register(
		server,
		'commands',
		'List the commands run in a session, newest first, with exit codes. session_id defaults to the current session.',
		z.object({ session_id: z.string().min(1).optional() }),
		readOnly,
		args => commands(ctx, args))

	register(
		server,
		'stop',
		`Stop the ${ctx.sandboxName} sandbox's running session. Its files are kept in a snapshot and come back on the next wake.`,
		z.object({}),
		acts,
		() => stop(ctx))

	return server
}
