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

export type JobRequest =
	| { skill: 'about', args: Record<string, never> }
	| { skill: 'git', args: GitArgs }

export class SkillError extends Error {}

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
	throw new SkillError(`Unknown skill: ${(request as { skill: string }).skill}`)
}
