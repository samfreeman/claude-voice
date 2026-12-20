import { BrowserRefusal, checkKey, parseWebUrl } from './browser-rules.ts'
import { checkPath } from './paths.ts'

// The TSkills a machine can run. Each one is typed, with no shell, except run, which takes a command line and runs it in a sandbox.
// Shared by the Worker (which checks a request before sending it) and the agent (which checks it again before running it).

export const gitCommands = ['status', 'log', 'diff', 'pull'] as const
export type GitCommand = typeof gitCommands[number]

export interface GitArgs {
	repo: string
	command: GitCommand
	count?: number
	staged?: boolean
	stat?: boolean
}

export interface ListArgs {
	path: string
}

export interface ReadArgs {
	path: string
	offset?: number
	limit?: number
}

// The browser (Sam, 2026-12-19). Coordinates are fractions of the page's view, from 0 to 1, measured from the top left.
// Reading is free on any site; clicking and keys are checked against the browser rules, by the hub and again on the machine.
export const browserActions = ['goto', 'screenshot', 'read', 'click', 'scroll', 'key'] as const
export type BrowserAction = typeof browserActions[number]

export interface BrowserArgs {
	action: BrowserAction
	url?: string
	x?: number
	y?: number
	// scroll: how far, in screens; negative scrolls up.
	screens?: number
	key?: string
	// Every action but read returns a screenshot afterwards unless this is false.
	screenshot?: boolean
}

// run (Sam, 2026-12-20): any command, through bash, inside the sandbox on a Linux machine that has bubblewrap.
// The sandbox sees only ~/source, ~/.claude and ~/Dropbox/Claude, with secrets hidden and no sudo (agent/sandbox.ts).
export interface RunArgs {
	command: string
	// Where it starts, a ~ path. Default ~/source.
	cwd?: string
	// Stopped after this long. Default 600, at most 3600.
	timeout_seconds?: number
}

export const maxCommandChars = 20_000
export const defaultRunTimeout = 600
export const maxRunTimeout = 3600

export type JobRequest =
	| { skill: 'about', args: Record<string, never> }
	| { skill: 'git', args: GitArgs }
	| { skill: 'list', args: ListArgs }
	| { skill: 'read', args: ReadArgs }
	| { skill: 'browser', args: BrowserArgs }
	| { skill: 'run', args: RunArgs }

export class SkillError extends Error {}

// read never opens these, wherever they are (Sam, 2026-12-11). On the machine it also refuses anything git ignores.
// list still shows their names.
const secretNames = [
	/^\.credentials\.json$/i,
	/^\.env(\..*)?$/i,
	/\.(pem|key|p12|pfx)$/i,
	/^id_(rsa|ed25519|ecdsa|dsa)$/i,
	/^\.(netrc|git-credentials|npmrc|pypirc)$/i
]

// Takes a path's segments (a ~ path, or a real path on the machine) and says why read must refuse it, if it must.
export function secretReason(segments: string[]) {
	if (segments.includes('.git'))
		return 'it is inside a .git folder, which can hold tokens'
	const name = segments[segments.length - 1] ?? ''
	return secretName(name)
		? `${name} is a secret file by its name`
		: undefined
}

// run's sandbox hides these too, plus .dev.vars (wrangler's local secrets).
export const secretName = (name: string) =>
	name == '.dev.vars' || secretNames.some(p => p.test(name))

const maxLines = 100_000

// The program a skill needs on the machine; a machine without it isn't picked.
export const needs = (request: JobRequest) =>
	request.skill == 'git'
		? 'git'
		: request.skill == 'browser'
			? 'browser'
			: request.skill == 'run'
				? 'sandbox'
				: undefined

const fraction = (name: string, value: unknown) => {
	if (typeof value != 'number' || !Number.isFinite(value) || value < 0 || value > 1)
		throw new SkillError(`${name} must be a fraction of the view from 0 to 1: ${value}`)
	return value
}

// The shape of a browser request. The rules (which sites, which keys) are checked separately, with the rules in hand.
export function checkBrowserArgs(args: BrowserArgs): BrowserArgs {
	const screenshot = args.screenshot == false ? false : undefined
	if (args.action == 'goto') {
		if (typeof args.url != 'string' || args.url == '')
			throw new SkillError('goto needs a url.')
		return { action: 'goto', url: parseWebUrl(args.url).toString(), screenshot }
	}
	if (args.action == 'screenshot' || args.action == 'read')
		return { action: args.action }
	if (args.action == 'click')
		return { action: 'click', x: fraction('x', args.x), y: fraction('y', args.y), screenshot }
	if (args.action == 'scroll') {
		const screens = args.screens ?? 1
		if (typeof screens != 'number' || !Number.isFinite(screens) || screens == 0 || Math.abs(screens) > 20)
			throw new SkillError(`screens must be a number from -20 to 20, not 0: ${args.screens}`)
		return { action: 'scroll', screens, screenshot }
	}
	if (args.action == 'key')
		return { action: 'key', key: checkKey(String(args.key ?? '')), screenshot }
	throw new SkillError(`Unknown browser action: ${(args as { action: string }).action}. Use one of ${browserActions.join(', ')}.`)
}

// pull only fast-forwards: if the repo has local commits or has split from its remote, it stops and says so, and nothing is merged.
export function gitArgv(args: GitArgs) {
	const count = args.count ?? 20
	if (!Number.isInteger(count) || count < 1 || count > 200)
		throw new SkillError(`count must be a whole number from 1 to 200: ${args.count}`)
	const tail = args.command == 'status'
		? ['status', '--short', '--branch']
		: args.command == 'log'
			? ['log', '--oneline', '--decorate', '-n', String(count)]
			: args.command == 'diff'
				? ['diff', ...(args.staged ? ['--cached'] : []), ...(args.stat ? ['--stat'] : [])]
				: args.command == 'pull'
					? ['pull', '--ff-only']
					: undefined
	if (tail == null)
		throw new SkillError(`Unknown git command: ${args.command}. Use one of ${gitCommands.join(', ')}.`)
	return tail
}

export function checkRequest(request: JobRequest): JobRequest {
	if (request.skill == 'about')
		return { skill: 'about', args: {} }
	if (request.skill == 'git') {
		const { path } = checkPath(request.args.repo)
		const args: GitArgs = { ...request.args, repo: path }
		gitArgv(args)
		return { skill: 'git', args }
	}
	if (request.skill == 'list')
		return { skill: 'list', args: { path: checkPath(request.args.path).path } }
	if (request.skill == 'read') {
		const { path } = checkPath(request.args.path)
		const reason = secretReason(path.split('/'))
		if (reason != null)
			throw new SkillError(`read refuses ${path}: ${reason}.`)
		const { offset, limit } = request.args
		for (const [name, value] of [['offset', offset], ['limit', limit]] as const)
			if (value != null && (!Number.isInteger(value) || value < 1 || value > maxLines))
				throw new SkillError(`${name} must be a whole number from 1 to ${maxLines}: ${value}`)
		return { skill: 'read', args: { path, offset, limit } }
	}
	if (request.skill == 'run') {
		const { command, timeout_seconds } = request.args
		if (typeof command != 'string' || command.trim() == '')
			throw new SkillError('run needs a command.')
		if (command.length > maxCommandChars)
			throw new SkillError(`The command is ${command.length} characters; run takes up to ${maxCommandChars}.`)
		const timeout = timeout_seconds ?? defaultRunTimeout
		if (!Number.isInteger(timeout) || timeout < 1 || timeout > maxRunTimeout)
			throw new SkillError(`timeout_seconds must be a whole number from 1 to ${maxRunTimeout}: ${timeout_seconds}`)
		return { skill: 'run', args: { command, cwd: checkPath(request.args.cwd ?? '~/source').path, timeout_seconds: timeout } }
	}
	if (request.skill == 'browser')
		try {
			return { skill: 'browser', args: checkBrowserArgs(request.args) }
		}
		catch (error) {
			throw error instanceof BrowserRefusal ? new SkillError(error.message) : error
		}
	throw new SkillError(`Unknown skill: ${(request as { skill: string }).skill}`)
}
