// Shared by the Worker and the agent on each machine, so both check a path the same way.
// Paths start with a tilde so they mean the same thing on any machine; the agent resolves them.

export const roots = ['~/Dropbox/Claude', '~/source', '~/.claude']

export class PathError extends Error {}

export function checkPath(input: string) {
	if (typeof input != 'string' || input == '')
		throw new PathError('A path is required.')
	if (input.includes('\\') || input.includes('\0'))
		throw new PathError(`Paths use forward slashes and no control characters: ${input}`)
	const path = input.length > 2 && input.endsWith('/')
		? input.slice(0, -1)
		: input
	if (!path.startsWith('~/'))
		throw new PathError(`Paths start with ~/ and sit inside ${roots.join(', ')}: ${input}`)
	if (path.split('/').slice(1).some(s => s == '' || s == '.' || s == '..'))
		throw new PathError(`Path has an empty, "." or ".." segment: ${input}`)
	const root = roots.find(r => path == r || path.startsWith(r + '/'))
	if (root == null)
		throw new PathError(`${input} is outside the folders this reaches: ${roots.join(', ')}.`)
	return { path, root, rest: path.slice(root.length + 1) }
}
