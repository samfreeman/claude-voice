import type { CallToolResult } from '@modelcontextprotocol/server'
import { VercelError, type Command, type SandboxAndSession, type VercelClient } from './sandbox-api'

export interface ToolContext {
	api: VercelClient
	sandboxName: string
	sleep?: (ms: number) => Promise<void>
}

export class ToolError extends Error {}

export const json = (data: unknown): CallToolResult => ({
	content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]
})

export function errorMessage(error: unknown) {
	if (error instanceof ToolError || error instanceof VercelError)
		return error.message
	return error instanceof Error
		? error.message
		: String(error)
}

export const failure = (error: unknown): CallToolResult => ({
	isError: true,
	content: [{ type: 'text', text: errorMessage(error) }]
})

const defaultSleep = (ms: number) =>
	new Promise<void>(resolve => setTimeout(resolve, ms))

function describe(found: SandboxAndSession, now = Date.now()) {
	const session = found.session
	const endsAt = session.startedAt == undefined ? undefined : session.startedAt + session.timeout
	return {
		sandbox: found.sandbox.name,
		sandbox_status: found.sandbox.status,
		session_id: session.id,
		session_status: session.status,
		resumed: found.resumed,
		minutes_left: endsAt == undefined || session.status != 'running'
			? undefined
			: Math.max(0, Math.round((endsAt - now) / 60000)),
		cwd: session.cwd,
		routes: found.routes
	}
}

export async function status(ctx: ToolContext) {
	return json(describe(await ctx.api.getSandbox(ctx.sandboxName, false)))
}

export async function wake(ctx: ToolContext, args: { extend_minutes?: number }) {
	const found = await ctx.api.getSandbox(ctx.sandboxName, true)
	if (args.extend_minutes)
		found.session = (await ctx.api.extendTimeout(found.session.id, args.extend_minutes * 60000)).session
	return json(describe(found))
}

async function runningSession(ctx: ToolContext) {
	const found = await ctx.api.getSandbox(ctx.sandboxName, false)
	if (found.session.status != 'running')
		throw new ToolError(`NOT_RUNNING: ${ctx.sandboxName}'s session ${found.session.id} is ${found.session.status}. Call wake first.`)
	return found
}

export async function extend(ctx: ToolContext, args: { minutes: number }) {
	const found = await runningSession(ctx)
	found.session = (await ctx.api.extendTimeout(found.session.id, args.minutes * 60000)).session
	return json(describe(found))
}

export async function stop(ctx: ToolContext) {
	const found = await ctx.api.getSandbox(ctx.sandboxName, false)
	if (found.session.status != 'running')
		return json({ ...describe(found), note: 'Already not running; nothing stopped.' })
	const stopped = await ctx.api.stopSession(found.session.id)
	return json({ ...describe({ ...found, session: stopped.session }), stopped: true })
}

interface Output {
	stdout: string
	stderr: string
	stdout_truncated_chars: number
	stderr_truncated_chars: number
}

// Keeps the last maxChars of each stream: the end of a long output is usually what matters.
function collector(maxChars: number) {
	const parts = { stdout: '', stderr: '' }
	const dropped = { stdout: 0, stderr: 0 }
	return {
		add(stream: 'stdout' | 'stderr', data: string) {
			parts[stream] += data
			const excess = parts[stream].length - maxChars
			if (excess > 0) {
				parts[stream] = parts[stream].slice(excess)
				dropped[stream] += excess
			}
		},
		result(): Output {
			return {
				stdout: parts.stdout,
				stderr: parts.stderr,
				stdout_truncated_chars: dropped.stdout,
				stderr_truncated_chars: dropped.stderr
			}
		}
	}
}

// Reads a command's output until it finishes or waitMs passes. Stopping early never stops the command.
async function gather(ctx: ToolContext, sessionId: string, commandId: string, waitMs: number, maxChars: number) {
	const output = collector(maxChars)
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), waitMs)
	let ended = false
	try {
		for await (const line of ctx.api.logs(sessionId, commandId, controller.signal))
			output.add(line.stream, line.data)
		ended = !controller.signal.aborted
	}
	catch (error) {
		if (!controller.signal.aborted)
			throw error
	}
	finally {
		clearTimeout(timer)
	}
	return { ended, output: output.result() }
}

// The logs stream can end a moment before the exit code is recorded.
async function finalCommand(ctx: ToolContext, sessionId: string, commandId: string) {
	const sleep = ctx.sleep ?? defaultSleep
	let command: Command = (await ctx.api.getCommand(sessionId, commandId)).command
	for (let attempt = 0; command.exitCode == null && attempt < 5; attempt++) {
		await sleep(300)
		command = (await ctx.api.getCommand(sessionId, commandId)).command
	}
	return command
}

async function report(ctx: ToolContext, sessionId: string, commandId: string, waitSeconds: number, maxChars: number) {
	const { ended, output } = await gather(ctx, sessionId, commandId, waitSeconds * 1000, maxChars)
	const command = ended
		? await finalCommand(ctx, sessionId, commandId)
		: (await ctx.api.getCommand(sessionId, commandId)).command
	const finished = command.exitCode != null
	return json({
		finished,
		exit_code: command.exitCode,
		duration_ms: command.durationMs,
		command_id: command.id,
		session_id: sessionId,
		...output,
		note: finished
			? undefined
			: `Still running after ${waitSeconds}s. Call logs with this command_id and session_id for the rest; the output above is what it printed so far.`
	})
}

// Runs a script with bash -lc in a session and waits for it, for tools built on shell commands.
export async function exec(ctx: ToolContext, sessionId: string, script: string, env: Record<string, string> | undefined, waitSeconds: number) {
	const started = await ctx.api.startCommand(sessionId, { command: 'bash', args: ['-lc', script], env })
	const { ended, output } = await gather(ctx, sessionId, started.command.id, waitSeconds * 1000, 20000)
	const command = ended
		? await finalCommand(ctx, sessionId, started.command.id)
		: (await ctx.api.getCommand(sessionId, started.command.id)).command
	return { exitCode: command.exitCode, stdout: output.stdout, stderr: output.stderr }
}

export async function run(ctx: ToolContext, args: { command: string, cwd?: string, sudo?: boolean, env?: Record<string, string>, wait_seconds?: number, max_output_chars?: number }) {
	const found = await ctx.api.getSandbox(ctx.sandboxName, true)
	const sessionId = found.session.id
	const started = await ctx.api.startCommand(
		sessionId,
		{ command: 'bash', args: ['-lc', args.command], cwd: args.cwd, env: args.env, sudo: args.sudo })
	return report(ctx, sessionId, started.command.id, args.wait_seconds ?? 50, args.max_output_chars ?? 60000)
}

export async function logs(ctx: ToolContext, args: { command_id: string, session_id?: string, wait_seconds?: number, max_output_chars?: number }) {
	const sessionId = args.session_id ?? (await ctx.api.getSandbox(ctx.sandboxName, false)).session.id
	return report(ctx, sessionId, args.command_id, args.wait_seconds ?? 20, args.max_output_chars ?? 60000)
}

export async function commands(ctx: ToolContext, args: { session_id?: string }) {
	const sessionId = args.session_id ?? (await ctx.api.getSandbox(ctx.sandboxName, false)).session.id
	const listed = await ctx.api.listCommands(sessionId)
	return json({
		session_id: sessionId,
		commands: listed.commands.map(c => ({
			command_id: c.id,
			command: c.name == 'bash' && c.args[0] == '-lc' ? c.args[1] : [c.name, ...c.args].join(' '),
			exit_code: c.exitCode,
			duration_ms: c.durationMs,
			started_at: new Date(c.startedAt).toISOString()
		}))
	})
}
