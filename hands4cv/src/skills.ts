import { checkPath } from './paths.ts'

// The TSkills a machine can run. Each one is typed: no shell, no command line from voice.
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

export type JobRequest =
	| { skill: 'about', args: Record<string, never> }
	| { skill: 'git', args: GitArgs }
	| { skill: 'list', args: ListArgs }
	| { skill: 'read', args: ReadArgs }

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
	return secretNames.some(p => p.test(name))
		? `${name} is a secret file by its name`
		: undefined
}

const maxLines = 100_000

// The program a skill needs on the machine; a machine without it isn't picked.
export const needs = (request: JobRequest) =>
	request.skill == 'git'
		? 'git'
		: undefined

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
	throw new SkillError(`Unknown skill: ${(request as { skill: string }).skill}`)
}
