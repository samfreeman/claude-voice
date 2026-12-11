import type { CallToolResult } from '@modelcontextprotocol/server'
import { VercelError, type Command, type CommandRequest, type SandboxAndSession, type VercelClient } from './sandbox-api'

export interface ToolContext {
	api: VercelClient
	sandboxName: string
	deploy?: DeployContext
}

// What deploy needs: the projects it may deploy to, each with its own project-scoped token,
// and a fresh Dropbox access token for VÖRHAND to download the folder with.
export interface DeployContext {
	teamId?: string
	projects: Record<string, { projectId: string, token?: string }>
	dropboxToken: () => Promise<string>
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

export async function runningSession(ctx: ToolContext) {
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

// Runs work with a signal that aborts after ms. An abort ends the work quietly: aborted reads never stop a command.
async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), ms)
	try {
		return await work(controller.signal)
	}
	catch (error) {
		if (controller.signal.aborted)
			return undefined
		throw error
	}
	finally {
		clearTimeout(timer)
	}
}

// Waits up to ms for a command to finish. A waiting read is also what makes Vercel record the exit code.
async function awaitCommand(ctx: ToolContext, sessionId: string, commandId: string, ms: number): Promise<Command> {
	const finished = await within(ms, signal => ctx.api.getCommand(sessionId, commandId, { wait: true, signal }))
	return (finished ?? await ctx.api.getCommand(sessionId, commandId)).command
}

interface Execution {
	command: Command
	output: Output
}

// Starts a command and reads its output until it finishes or waitMs passes.
export async function execute(ctx: ToolContext, sessionId: string, request: CommandRequest, waitMs: number, maxChars: number): Promise<Execution> {
	const deadline = Date.now() + waitMs
	const output = collector(maxChars)
	let started: Command | undefined
	let finished: Command | undefined
	const completed = await within(waitMs, async signal => {
		for await (const event of ctx.api.runCommand(sessionId, request, signal)) {
			if (event.type == 'started')
				started = event.command
			else if (event.type == 'finished')
				finished = event.command
			else
				output.add(event.stream, event.data)
		}
		return true
	})
	if (started == undefined)
		throw new ToolError(`NOT_STARTED: no command id came back from Vercel within ${Math.round(waitMs / 1000)}s.`)
	// Out of time: report where it stands. Stream over without the final record (a dropped connection): ask for the result.
	const command = finished
		?? (completed
			? await awaitCommand(ctx, sessionId, started.id, Math.max(1000, deadline - Date.now()))
			: (await ctx.api.getCommand(sessionId, started.id)).command)
	return { command, output: output.result() }
}

export function report(sessionId: string, run: Execution, waitSeconds: number) {
	const finished = run.command.exitCode != null
	return json({
		finished,
		exit_code: run.command.exitCode,
		duration_ms: run.command.durationMs,
		command_id: run.command.id,
		session_id: sessionId,
		...run.output,
		note: finished
			? undefined
			: `Still running after ${waitSeconds}s. Call logs with this command_id and session_id for the rest; the output above is what it printed so far.`
	})
}

// Runs a script with bash -lc in a session and waits for it, for tools built on shell commands.
export async function exec(ctx: ToolContext, sessionId: string, script: string, env: Record<string, string> | undefined, waitSeconds: number) {
	const { command, output } = await execute(ctx, sessionId, { command: 'bash', args: ['-lc', script], env }, waitSeconds * 1000, 20000)
	return { exitCode: command.exitCode, stdout: output.stdout, stderr: output.stderr }
}

export async function run(ctx: ToolContext, args: { command: string, cwd?: string, sudo?: boolean, env?: Record<string, string>, wait_seconds?: number, max_output_chars?: number }) {
	const found = await ctx.api.getSandbox(ctx.sandboxName, true)
	const waitSeconds = args.wait_seconds ?? 50
	const execution = await execute(
		ctx,
		found.session.id,
		{ command: 'bash', args: ['-lc', args.command], cwd: args.cwd, env: args.env, sudo: args.sudo },
		waitSeconds * 1000,
		args.max_output_chars ?? 60000)
	return report(found.session.id, execution, waitSeconds)
}

export async function logs(ctx: ToolContext, args: { command_id: string, session_id?: string, wait_seconds?: number, max_output_chars?: number }) {
	const sessionId = args.session_id ?? (await ctx.api.getSandbox(ctx.sandboxName, false)).session.id
	const waitSeconds = args.wait_seconds ?? 20
	const command = await awaitCommand(ctx, sessionId, args.command_id, waitSeconds * 1000)
	// A finished command's log stream ends on its own; a running one's stays open, so read only what's there now.
	const output = collector(args.max_output_chars ?? 60000)
	await within(command.exitCode == null ? 3000 : 15000, async signal => {
		for await (const line of ctx.api.logs(sessionId, args.command_id, signal))
			output.add(line.stream, line.data)
	})
	return report(sessionId, { command, output: output.result() }, waitSeconds)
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
