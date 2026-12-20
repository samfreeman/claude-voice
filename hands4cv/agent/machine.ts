import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir, hostname, platform, release } from 'node:os'
import { delimiter, dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultRules, type BrowserRules } from '../src/browser-rules.ts'
import { checkPath } from '../src/paths.ts'
import { checkRequest, gitArgv, secretReason, type JobRequest, type ReadArgs, type RunArgs } from '../src/skills.ts'
import { BrowserDriver, browserSetup } from './browser.ts'
import { bwrapArgs, findBwrap, foundFor, type Found } from './sandbox.ts'

export const agentVersion = '0.1.0'
export const programs = ['git', 'node', 'npm', 'npx', 'claude']
const maxOutputChars = 60_000
const gitTimeoutMs = 120_000

export type Report = (event: string, detail?: unknown) => void

export interface Outcome {
	ok: boolean
	result: { exit_code?: number, stdout?: string, stderr?: string, error?: string, data?: unknown, image?: { data: string, mimeType: string }, ask?: unknown }
}

// The browser, on a machine that has one (Windows, next to Sam's desktop). Started on the first browser job.
let driver: BrowserDriver | undefined
const setup = browserSetup()
export const hasBrowser = () =>
	setup != null

export function browserDriver() {
	if (setup == null)
		return undefined
	driver ??= new BrowserDriver(setup)
	return driver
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
		programs: { ...findPrograms(), browser: hasBrowser(), sandbox: hasSandbox() },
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

// run's sandbox needs Linux and bubblewrap. Windows never has it, so run never goes to the Windows agent.
export const hasSandbox = () =>
	platform() == 'linux' && findBwrap() != null

// The agent's own folder (hands4cv), kept read-only inside the sandbox so a command can't change what the agent runs next.
export const agentDir = () =>
	dirname(dirname(fileURLToPath(import.meta.url)))

export type Progress = (output: { stdout: string, stderr: string }) => void
const progressMs = 5_000

export interface RunOptions {
	home?: string
	agentDir?: string
	bwrap?: string
	found?: (root: string) => Found
	spawnFn?: Spawn
	progress?: Progress
}

// Runs one command in the sandbox. Output is capped to its last characters and sent as it comes, every few seconds;
// at timeout_seconds the whole sandbox is stopped.
export function runSandboxed(args: RunArgs, cwd: string, roots: Record<string, string>, report: Report, options: RunOptions = {}): Promise<Outcome> {
	const bwrap = options.bwrap ?? findBwrap()
	if (platform() != 'linux' || bwrap == null) {
		report('refused', { reason: 'no sandbox on this machine' })
		return Promise.resolve({ ok: false, result: { error: 'REFUSED on this machine: run needs bubblewrap (bwrap) on Linux, and this machine has none.' } })
	}
	const home = options.home ?? homedir()
	const timeoutMs = (args.timeout_seconds ?? 600) * 1000
	return findAll(roots, options.found).then(found => new Promise(resolve => {
		const argv = bwrapArgs({ home, roots, agentDir: options.agentDir ?? agentDir(), cwd }, args.command, root => {
			const hit = found.get(root)
			if (hit == null)
				throw new Error(`no scan of ${root}`)
			return hit
		})
		const started = Date.now()
		report('started', { command: args.command, cwd: args.cwd, timeout_seconds: args.timeout_seconds })
		let stdout = ''
		let stderr = ''
		let timedOut = false
		let changed = false
		const child = (options.spawnFn ?? spawn)(bwrap, argv, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '' } })
		const timer = setTimeout(() => {
			timedOut = true
			child.kill('SIGKILL')
		}, timeoutMs)
		const ticker = setInterval(() => {
			if (changed && options.progress != null)
				options.progress({ stdout, stderr })
			changed = false
		}, progressMs)
		child.stdout?.on('data', chunk => {
			stdout = keepTail(stdout + chunk)
			changed = true
		})
		child.stderr?.on('data', chunk => {
			stderr = keepTail(stderr + chunk)
			changed = true
		})
		let settled = false
		const stop = () => {
			clearTimeout(timer)
			clearInterval(ticker)
		}
		child.on('error', error => {
			stop()
			if (settled)
				return
			settled = true
			report('could not start', { error: error.message })
			resolve({ ok: false, result: { error: `Couldn't start the sandbox: ${error.message}` } })
		})
		child.on('close', code => {
			stop()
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
					...(timedOut ? { error: `Stopped after ${args.timeout_seconds} seconds (timeout_seconds).` } : {})
				}
			})
		})
	}))
}

// Every root's secrets and repos, from its last scan (agent/sandbox.ts). A root with no scan isn't run against: fail closed.
async function findAll(roots: Record<string, string>, found?: (root: string) => Found) {
	const all = new Map<string, Found>()
	for (const real of Object.values(roots))
		if (existsSync(real))
			all.set(real, found == null ? await foundFor(real) : found(real))
	return all
}

const maxEntries = 1000
const maxReadBytes = 5 * 1024 * 1024
const maxTextChars = 200_000

class Refusal extends Error {}

const iso = (time: Date) =>
	time.toISOString()

export function listFolder(folder: string) {
	if (!statSync(folder).isDirectory())
		throw new Refusal('list takes a folder; that is a file. Use read for a file.')
	const names = readdirSync(folder).sort((a, b) => a.localeCompare(b))
	const entries = names.slice(0, maxEntries).map(name => {
		try {
			const info = lstatSync(join(folder, name))
			const type = info.isSymbolicLink() ? 'link' : info.isDirectory() ? 'folder' : info.isFile() ? 'file' : 'other'
			return { name, type, ...(type == 'file' ? { size: info.size } : {}), modified: iso(info.mtime) }
		}
		catch (error) {
			return { name, type: 'unreadable', error: error instanceof Error ? error.message : String(error) }
		}
	})
	return { total: names.length, ...(names.length > maxEntries ? { truncated: true, note: `Only the first ${maxEntries} entries, by name.` } : {}), entries }
}

// git check-ignore exits 0 when git ignores the file, 1 when it doesn't, and 128 outside a repo.
export function gitIgnores(file: string) {
	const result = spawnSync('git', ['check-ignore', '-q', '--', file], { cwd: dirname(file), shell: false, timeout: 10_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
	if (result.error != null)
		throw new Refusal(`can't check whether git ignores this file (${result.error.message}), so it isn't read.`)
	return result.status == 0
}

export function readText(file: string, args: Pick<ReadArgs, 'offset' | 'limit'>, report: Report) {
	const segments = file.split(sep)
	const reason = secretReason(segments)
	if (reason != null)
		throw new Refusal(`read refuses this file: ${reason}.`)
	const info = statSync(file)
	if (!info.isFile())
		throw new Refusal('read takes a file; that is a folder. Use list for a folder.')
	if (gitIgnores(file))
		throw new Refusal('git ignores this file, and read never opens ignored files (they are where secrets like .env live).')
	report('ignore checked', { ignored: false })
	if (info.size > maxReadBytes)
		throw new Refusal(`the file is ${info.size} bytes; read opens files up to ${maxReadBytes}.`)
	const handle = openSync(file, 'r')
	const head = Buffer.alloc(Math.min(info.size, 8000))
	readSync(handle, head, 0, head.length, 0)
	closeSync(handle)
	if (head.includes(0))
		throw new Refusal('it looks like a binary file, and read returns only text.')
	const lines = readFileSync(file, 'utf8').split('\n')
	const from = args.offset ?? 1
	const last = Math.min(lines.length, args.limit == null ? lines.length : from + args.limit - 1)
	const picked: string[] = []
	let chars = 0
	let to = from - 1
	for (let n = from; n <= last; n++) {
		const line = lines[n - 1]
		if (chars + line.length + 1 > maxTextChars && picked.length > 0)
			break
		picked.push(line)
		chars += line.length + 1
		to = n
	}
	const truncated = to < last
	return {
		total_lines: lines.length,
		from_line: from,
		to_line: to,
		...(truncated ? { truncated: true, next_offset: to + 1, note: `Stopped at about ${maxTextChars} characters; call read again with offset ${to + 1}.` } : {}),
		text: picked.join('\n')
	}
}

// The agent checks every request again before running it: the Worker's check is not trusted on its own.
export async function runSkill(request: JobRequest, roots: Record<string, string>, report: Report, spawnFn: Spawn = spawn, rules: BrowserRules = defaultRules, progress?: Progress): Promise<Outcome> {
	if (request.skill == 'browser') {
		const browser = browserDriver()
		if (browser == null) {
			report('refused', { reason: 'no browser on this machine' })
			return { ok: false, result: { error: 'REFUSED on this machine: it has no browser set up.' } }
		}
		return browser.run(request.args, rules, report)
	}
	const refused = (error: unknown): Outcome => {
		const reason = error instanceof Error ? error.message : String(error)
		report('refused', { reason })
		return { ok: false, result: { error: `REFUSED on this machine: ${reason}` } }
	}
	let checked: JobRequest
	let path = ''
	try {
		checked = checkRequest(request)
		if (checked.skill == 'git')
			path = resolvePath(checked.args.repo, roots)
		if (checked.skill == 'list' || checked.skill == 'read')
			path = resolvePath(checked.args.path, roots)
		if (checked.skill == 'run') {
			path = resolvePath(checked.args.cwd!, roots)
			if (!statSync(path).isDirectory())
				throw new Error(`cwd must be a folder: ${checked.args.cwd}`)
		}
	}
	catch (error) {
		return refused(error)
	}
	report('checked', { skill: checked.skill, ...(path == '' ? {} : { path }) })
	if (checked.skill == 'about')
		return { ok: true, result: { data: machineInfo(roots) } }
	if (checked.skill == 'git')
		return runProgram('git', gitArgv(checked.args), path, report, spawnFn)
	if (checked.skill == 'run')
		return runSandboxed(checked.args, path, roots, report, { spawnFn, progress })
	if (checked.skill == 'browser')
		return refused(new Error('a browser job reached the file skills'))
	try {
		const data = checked.skill == 'list'
			? { path: checked.args.path, ...listFolder(path) }
			: { path: checked.args.path, ...readText(path, checked.args, report) }
		report(checked.skill == 'list' ? 'listed' : 'read', checked.skill == 'list' ? { entries: (data as { total: number }).total } : { to_line: (data as { to_line: number }).to_line })
		return { ok: true, result: { data } }
	}
	catch (error) {
		if (error instanceof Refusal)
			return refused(error)
		throw error
	}
}
