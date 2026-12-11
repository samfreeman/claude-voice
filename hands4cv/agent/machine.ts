import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir, hostname, platform, release } from 'node:os'
import { delimiter, join, sep } from 'node:path'
import { checkPath } from '../src/paths.ts'
import { checkRequest, gitArgv, type JobRequest } from '../src/skills.ts'

export const agentVersion = '0.1.0'
export const programs = ['git', 'node', 'npm', 'npx', 'claude']
const maxOutputChars = 60_000
const gitTimeoutMs = 120_000

export type Report = (event: string, detail?: unknown) => void

export interface Outcome {
	ok: boolean
	result: { exit_code?: number, stdout?: string, stderr?: string, error?: string, data?: unknown }
}

export const isWsl = () =>
	platform() == 'linux' && existsSync('/proc/version') && /microsoft/i.test(readFileSync('/proc/version', 'utf8'))

// Where Sam's Dropbox is on this machine: VORHAND_DROPBOX if set, ~/Dropbox, or under WSL the Windows profile's Dropbox.
export function findDropbox(env = process.env, home = homedir()) {
	const candidates = [
		env.VORHAND_DROPBOX,
		join(home, 'Dropbox'),
		isWsl() ? `/mnt/c/Users/${env.VORHAND_WINDOWS_USER ?? env.USER ?? ''}/Dropbox` : undefined
	]
	const found = candidates.find(c => c != null && c != '' && existsSync(c))
	if (found == null)
		throw new Error('Can\'t find Sam\'s Dropbox on this machine. Set VORHAND_DROPBOX to its folder.')
	return found
}

export const machineRoots = (dropbox: string, home = homedir()): Record<string, string> => ({
	'~/Dropbox/Claude': join(dropbox, 'Claude'),
	'~/source': join(home, 'source'),
	'~/.claude': join(home, '.claude')
})

// Turns a ~ path into a real folder on this machine, refusing anything that resolves (through links too) outside its root.
export function resolvePath(input: string, roots: Record<string, string>) {
	const { root, rest } = checkPath(input)
	const base = roots[root]
	if (base == null || !existsSync(base))
		throw new Error(`${root} doesn't exist on this machine.`)
	const target = rest == '' ? base : join(base, ...rest.split('/'))
	if (!existsSync(target))
		throw new Error(`${input} doesn't exist on this machine.`)
	const realBase = realpathSync(base)
	const realTarget = realpathSync(target)
	if (realTarget != realBase && !realTarget.startsWith(realBase + sep))
		throw new Error(`${input} leads outside ${root} on this machine (to ${realTarget}).`)
	return realTarget
}

export function findPrograms(env = process.env) {
	const dirs = (env.PATH ?? '').split(delimiter).filter(d => d != '')
	const found: Record<string, boolean> = {}
	for (const program of programs)
		found[program] = dirs.some(d => {
			try {
				return statSync(join(d, program)).isFile()
			}
			catch {
				return false
			}
		})
	return found
}

export function machineInfo(roots: Record<string, string>) {
	return {
		agent_version: agentVersion,
		hostname: hostname(),
		os: isWsl() ? `WSL on Windows (${release()})` : `${platform()} ${release()}`,
		platform: platform(),
		node: process.version,
		programs: findPrograms(),
		roots
	}
}

const keepTail = (text: string) =>
	text.length <= maxOutputChars
		? text
		: `[${text.length - maxOutputChars} earlier characters dropped]\n` + text.slice(-maxOutputChars)

export type Spawn = typeof spawn

// Runs a program with its arguments as a list: no shell, no prompts, a time limit, and output capped.
export function runProgram(program: string, argv: string[], cwd: string, report: Report, spawnFn: Spawn = spawn): Promise<Outcome> {
	return new Promise(resolve => {
		const started = Date.now()
		report('started', { program, argv, cwd })
		let stdout = ''
		let stderr = ''
		let timedOut = false
		const child = spawnFn(program, argv, {
			cwd,
			shell: false,
			stdio: ['ignore', 'pipe', 'pipe'],
			env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
		})
		const timer = setTimeout(() => {
			timedOut = true
			child.kill('SIGTERM')
		}, gitTimeoutMs)
		child.stdout?.on('data', chunk => {
			stdout = keepTail(stdout + chunk)
		})
		child.stderr?.on('data', chunk => {
			stderr = keepTail(stderr + chunk)
		})
		let settled = false
		child.on('error', error => {
			clearTimeout(timer)
			if (settled)
				return
			settled = true
			report('could not start', { error: error.message })
			resolve({ ok: false, result: { error: `Couldn't start ${program}: ${error.message}` } })
		})
		child.on('close', code => {
			clearTimeout(timer)
			if (settled)
				return
			settled = true
			const ms = Date.now() - started
			report('exited', { exit_code: code, ms, timed_out: timedOut })
			resolve({
				ok: code == 0 && !timedOut,
				result: {
					exit_code: code ?? undefined,
					stdout,
					stderr,
					...(timedOut ? { error: `Stopped after ${gitTimeoutMs / 1000} seconds.` } : {})
				}
			})
		})
	})
}

// The agent checks every request again before running it: the Worker's check is not trusted on its own.
export async function runSkill(request: JobRequest, roots: Record<string, string>, report: Report, spawnFn: Spawn = spawn): Promise<Outcome> {
	let checked: JobRequest
	let cwd = ''
	try {
		checked = checkRequest(request)
		if (checked.skill == 'git')
			cwd = resolvePath(checked.args.repo, roots)
	}
	catch (error) {
		const reason = error instanceof Error ? error.message : String(error)
		report('refused', { reason })
		return { ok: false, result: { error: `REFUSED on this machine: ${reason}` } }
	}
	report('checked', { skill: checked.skill, ...(cwd == '' ? {} : { path: cwd }) })
	if (checked.skill == 'about')
		return { ok: true, result: { data: machineInfo(roots) } }
	return runProgram('git', gitArgv(checked.args), cwd, report, spawnFn)
}
