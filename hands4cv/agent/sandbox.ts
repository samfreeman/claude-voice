import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync, type Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { secretName } from '../src/skills.ts'

// The sandbox run's commands go in (Sam, 2026-12-20). Each command runs in bubblewrap, which shows it only:
// - the system, read-only (/usr, /etc and the links into /usr), with its own /proc, /dev and an empty /tmp
// - an empty home, gone when the command ends
// - ~/source, ~/.claude and ~/Dropbox/Claude, writable
// Nothing else on the machine, and nothing on Windows: /mnt/c isn't there. No sudo: bubblewrap stops any gain in privileges.
// Inside those folders:
// - secrets are hidden: Claude Code's sign-in, .env files and other secret names can't be opened or written
// - what makes code run later as Sam, outside the sandbox, is read-only: Claude Code's settings, hooks, .mcp.json, plugins
//   and MCP servers, every repo's .git/hooks and .git/config, and the Hands agent's own code
// package.json scripts can't be locked without stopping normal work, so they stay writable (Sam knows, 2026-12-20).

export interface SandboxPlan {
	home: string
	// ~ root -> the real folder on this machine
	roots: Record<string, string>
	// The Hands agent's own folder, kept read-only.
	agentDir: string
	cwd: string
}

export interface Found {
	secrets: string[]
	gitDirs: string[]
}

const skipDirs = new Set(['node_modules', '.next', '.wrangler', '.turbo', '.cache', '.venv', 'venv', '__pycache__'])
const maxDepth = 8
const maxEntries = 200_000

// Every secret-named file and every .git folder under a root, without following links.
export function scan(root: string): Found {
	const found: Found = { secrets: [], gitDirs: [] }
	let seen = 0
	// The types come with the listing, so nothing is stat'ed one by one: on WSL, Dropbox sits on the Windows drive, where each stat is slow.
	const walk = (dir: string, depth: number) => {
		let entries: Dirent[]
		try {
			entries = readdirSync(dir, { withFileTypes: true })
		}
		catch {
			return
		}
		for (const info of entries) {
			if (++seen > maxEntries)
				return
			const name = info.name
			const path = join(dir, name)
			if (info.isSymbolicLink())
				continue
			if (info.isDirectory()) {
				if (name == '.git') {
					found.gitDirs.push(path)
					continue
				}
				if (!skipDirs.has(name) && depth < maxDepth)
					walk(path, depth + 1)
				continue
			}
			if (info.isFile() && secretName(name))
				found.secrets.push(path)
		}
	}
	walk(root, 0)
	return found
}

// The same scan, reading many folders at once. Listing Dropbox through WSL is slow (about 15 s for /Claude on the Yoga Book,
// one folder at a time), and it mustn't hold up the agent's connection.
export async function scanAsync(root: string, concurrency = 16): Promise<Found> {
	const found: Found = { secrets: [], gitDirs: [] }
	let seen = 0
	const queue: [string, number][] = [[root, 0]]
	let active = 0
	return new Promise(resolve => {
		const next = () => {
			if (queue.length == 0 && active == 0) {
				resolve(found)
				return
			}
			while (active < concurrency && queue.length > 0) {
				const [dir, depth] = queue.shift()!
				active++
				readdir(dir, { withFileTypes: true })
					.then(entries => {
						for (const info of entries) {
							if (++seen > maxEntries)
								break
							const path = join(dir, info.name)
							if (info.isSymbolicLink())
								continue
							if (info.isDirectory()) {
								if (info.name == '.git')
									found.gitDirs.push(path)
								else if (!skipDirs.has(info.name) && depth < maxDepth)
									queue.push([path, depth + 1])
							}
							else if (info.isFile() && secretName(info.name))
								found.secrets.push(path)
						}
					}, () => {})
					.finally(() => {
						active--
						next()
					})
			}
		}
		next()
	})
}

// Each folder's last scan. A run uses it as it stands and starts a fresh one in the background when it's over a minute old,
// so only the agent's very first run waits for a scan. A secret made since the last scan is caught by the next one.
const scanTtlMs = 60_000
const scans = new Map<string, { at: number, found: Found }>()
const scanning = new Map<string, Promise<Found>>()

function rescan(root: string, now: () => number) {
	let pending = scanning.get(root)
	if (pending == null) {
		pending = scanAsync(root).then(found => {
			scans.set(root, { at: now(), found })
			return found
		}).finally(() => scanning.delete(root))
		scanning.set(root, pending)
	}
	return pending
}

export async function foundFor(root: string, now: () => number = Date.now): Promise<Found> {
	const last = scans.get(root)
	if (last == null)
		return rescan(root, now)
	if (now() - last.at >= scanTtlMs)
		void rescan(root, now)
	return last.found
}

export function clearScans() {
	scans.clear()
}

// Inside ~/.claude: what Claude Code runs by itself as Sam the next time it starts.
const claudeLocked = ['settings.json', 'settings.local.json', 'hooks', '.mcp.json', 'plugins', 'mcp-servers']
// Inside ~/.claude: hidden outright. backups holds copies of ~/.claude.json, which can carry MCP servers' keys.
const claudeHidden = ['.credentials.json', 'backups']

const systemLinks = ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32']
const systemPaths = ['/usr', '/etc']

export const sandboxPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

export function findBwrap(env = process.env) {
	for (const dir of (env.PATH ?? '').split(delimiter).filter(d => d != ''))
		try {
			const path = join(dir, 'bwrap')
			if (statSync(path).isFile())
				return path
		}
		catch {
		}
	return undefined
}

// The argument list for bwrap, then the command. Pure apart from looking at the disk, so it can be tested.
export function bwrapArgs(plan: SandboxPlan, command: string, found: (root: string) => Found = scan) {
	const args = [
		'--die-with-parent',
		'--new-session',
		'--unshare-pid',
		'--unshare-ipc',
		'--unshare-uts',
		'--unshare-cgroup-try',
		'--hostname', 'vorhand-run'
	]
	for (const path of systemPaths)
		if (existsSync(path))
			args.push('--ro-bind', path, path)
	for (const link of systemLinks) {
		let info
		try {
			info = lstatSync(link)
		}
		catch {
			continue
		}
		if (info.isSymbolicLink())
			args.push('--symlink', readlinkSync(link), link)
		else if (info.isDirectory())
			args.push('--ro-bind', link, link)
	}
	// /etc/resolv.conf is often a link out of /etc (into /mnt/wsl on WSL, /run on systemd): name lookups need its target.
	try {
		if (lstatSync('/etc/resolv.conf').isSymbolicLink()) {
			const target = realpathSync('/etc/resolv.conf')
			args.push('--ro-bind', target, target)
		}
	}
	catch {
	}
	args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', plan.home)

	const optional = (from: string, to: string, mode: '--bind' | '--ro-bind') => {
		if (existsSync(from))
			args.push(mode, from, to)
	}
	// git needs Sam's name for commits; it holds no secrets (~/.git-credentials and ~/.ssh stay out).
	optional(join(plan.home, '.gitconfig'), join(plan.home, '.gitconfig'), '--ro-bind')
	// Playwright's browsers, read-only. npm gets a cache of its own, never Sam's.
	optional(join(plan.home, '.cache', 'ms-playwright'), join(plan.home, '.cache', 'ms-playwright'), '--ro-bind')
	optional(join(plan.home, '.cache', 'vorhand-npm'), join(plan.home, '.npm'), '--bind')

	const locked: string[] = []
	const hidden: string[] = []
	for (const [root, real] of Object.entries(plan.roots)) {
		if (!existsSync(real))
			continue
		const at = join(plan.home, root.slice(2))
		args.push('--bind', real, at)
		// The real path too, so a link or a tool that resolves it still lands inside the sandbox.
		if (real != at)
			args.push('--bind', real, real)
		const { secrets, gitDirs } = found(real)
		const both = (path: string) =>
			real == at ? [path] : [path, at + path.slice(real.length)]
		for (const secret of secrets)
			hidden.push(...both(secret))
		for (const gitDir of gitDirs)
			for (const name of ['hooks', 'config'])
				if (existsSync(join(gitDir, name)))
					locked.push(...both(join(gitDir, name)))
		if (root == '~/.claude') {
			for (const name of claudeLocked)
				if (existsSync(join(real, name)))
					locked.push(...both(join(real, name)))
			for (const name of claudeHidden)
				if (existsSync(join(real, name)))
					hidden.push(...both(join(real, name)))
		}
		if (plan.agentDir == real || plan.agentDir.startsWith(real + '/'))
			locked.push(...both(plan.agentDir))
	}
	// Later mounts sit on top of earlier ones, so these come after the folders they're in.
	for (const path of new Set(locked))
		args.push('--ro-bind', path.startsWith(plan.home) ? realOf(path, plan) : path, path)
	for (const path of new Set(hidden))
		if (isDir(path, plan))
			args.push('--tmpfs', path, '--remount-ro', path)
		else
			args.push('--ro-bind', '/dev/null', path)

	args.push(
		'--clearenv',
		'--setenv', 'HOME', plan.home,
		'--setenv', 'PATH', sandboxPath,
		'--setenv', 'LANG', 'C.UTF-8',
		'--setenv', 'TERM', 'dumb',
		'--setenv', 'GIT_TERMINAL_PROMPT', '0',
		'--chdir', plan.cwd,
		'--', '/bin/bash', '-c', command
	)
	return args
}

// A path under the sandbox's home, mapped back to where it really is on the machine.
function realOf(path: string, plan: SandboxPlan) {
	for (const [root, real] of Object.entries(plan.roots)) {
		const at = join(plan.home, root.slice(2))
		if (path == at || path.startsWith(at + '/'))
			return real + path.slice(at.length)
	}
	return path
}

function isDir(path: string, plan: SandboxPlan) {
	try {
		return statSync(path.startsWith(plan.home) ? realOf(path, plan) : path).isDirectory()
	}
	catch {
		return false
	}
}
