import { fromBase64, toBase64 } from '../../shared/text'

type Json = Record<string, any>

interface FileEntry {
	mode: string
	sha: string
}

type Flat = Map<string, FileEntry>

interface Commit {
	tree: string
	parents: string[]
	message: string
}

export type FileValue = string | Uint8Array | null | { content: string | Uint8Array, mode: string }

class Repo {
	readonly blobs = new Map<string, Uint8Array>()
	readonly trees = new Map<string, Flat>()
	readonly commits = new Map<string, Commit>()
	readonly refs = new Map<string, string>()

	constructor(readonly owner: string, readonly name: string, readonly defaultBranch: string) {}
}

class Reply {
	constructor(readonly status: number, readonly body: unknown, readonly text?: string) {}
}

const ok = (body: unknown, status = 200) =>
	new Reply(status, body)

const fail = (status: number, message: string) =>
	new Reply(status, { message })

const encoder = new TextEncoder()

async function sha1(bytes: Uint8Array) {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', bytes as Uint8Array<ArrayBuffer>))
	return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('')
}

export async function gitBlobSha(bytes: Uint8Array) {
	const header = encoder.encode(`blob ${bytes.length}\0`)
	const joined = new Uint8Array(header.length + bytes.length)
	joined.set(header)
	joined.set(bytes, header.length)
	return await sha1(joined)
}

const wrap64 = (value: string) =>
	value.replace(/.{1,60}/g, line => line + '\n')

const toBytes = (content: string | Uint8Array) =>
	typeof content == 'string' ? encoder.encode(content) : content

export class FakeGitHub {
	readonly repos = new Map<string, Repo>()
	readonly calls: string[] = []
	contentsLimit = 1024 * 1024
	beforeRefUpdate?: () => Promise<void>
	beforeContentsWrite?: () => Promise<void>
	private counter = 0

	private key = (owner: string, name: string) =>
		`${owner}/${name}`.toLowerCase()

	private repo(owner: string, name: string) {
		const repo = this.repos.get(this.key(owner, name))
		if (repo == null)
			throw new Error(`fake has no repo ${owner}/${name}`)
		return repo
	}

	private async putBlob(repo: Repo, bytes: Uint8Array) {
		const sha = await gitBlobSha(bytes)
		repo.blobs.set(sha, bytes)
		return sha
	}

	private async putTree(repo: Repo, flat: Flat) {
		const listing = [...flat.entries()]
			.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
			.map(([path, entry]) => `${entry.mode} ${path} ${entry.sha}`)
			.join('\n')
		const sha = await sha1(encoder.encode('tree\n' + listing))
		repo.trees.set(sha, new Map(flat))
		return sha
	}

	private async putCommit(repo: Repo, tree: string, parents: string[], message: string) {
		this.counter++
		const sha = await sha1(encoder.encode(`commit ${tree} ${parents.join(',')} ${this.counter}\n${message}`))
		repo.commits.set(sha, { tree, parents, message })
		return sha
	}

	private resolve(repo: Repo, ref: string) {
		return repo.refs.get(`heads/${ref}`)
			?? repo.refs.get(`tags/${ref}`)
			?? (repo.commits.has(ref) ? ref : undefined)
	}

	private flatAt(repo: Repo, commitSha: string) {
		return repo.trees.get(repo.commits.get(commitSha)!.tree)!
	}

	private ancestors(repo: Repo, sha: string) {
		const seen = new Set<string>()
		const queue = [sha]
		while (queue.length > 0) {
			const next = queue.shift()!
			if (seen.has(next))
				continue
			seen.add(next)
			queue.push(...repo.commits.get(next)!.parents)
		}
		return seen
	}

	async createRepo(owner: string, name: string, files: Record<string, FileValue>, branch = 'main') {
		this.repos.set(this.key(owner, name), new Repo(owner, name, branch))
		return await this.commitOn(owner, name, branch, files, 'Initial commit')
	}

	async commitOn(owner: string, name: string, branch: string, files: Record<string, FileValue>, message = 'change') {
		const repo = this.repo(owner, name)
		const head = repo.refs.get(`heads/${branch}`)
		const flat: Flat = head == null
			? new Map()
			: new Map(this.flatAt(repo, head))
		for (const [path, value] of Object.entries(files)) {
			if (value == null)
				flat.delete(path)
			else {
				const { content, mode } = typeof value == 'string' || value instanceof Uint8Array
					? { content: value, mode: '100644' }
					: value
				flat.set(path, { mode, sha: await this.putBlob(repo, toBytes(content)) })
			}
		}
		const tree = await this.putTree(repo, flat)
		const sha = await this.putCommit(repo, tree, head == null ? [] : [head], message)
		repo.refs.set(`heads/${branch}`, sha)
		return sha
	}

	branch(owner: string, name: string, branch: string, from: string) {
		const repo = this.repo(owner, name)
		repo.refs.set(`heads/${branch}`, this.resolve(repo, from)!)
	}

	tag(owner: string, name: string, tag: string, from: string) {
		const repo = this.repo(owner, name)
		repo.refs.set(`tags/${tag}`, this.resolve(repo, from)!)
	}

	head(owner: string, name: string, branch: string) {
		return this.repo(owner, name).refs.get(`heads/${branch}`)
	}

	commit(owner: string, name: string, sha: string) {
		return this.repo(owner, name).commits.get(sha)
	}

	file(owner: string, name: string, ref: string, path: string) {
		const repo = this.repo(owner, name)
		const entry = this.flatAt(repo, this.resolve(repo, ref)!).get(path)
		return entry == null
			? undefined
			: { mode: entry.mode, sha: entry.sha, bytes: repo.blobs.get(entry.sha)! }
	}

	text(owner: string, name: string, ref: string, path: string) {
		const file = this.file(owner, name, ref, path)
		return file == null
			? undefined
			: new TextDecoder('utf-8', { ignoreBOM: true }).decode(file.bytes)
	}

	paths(owner: string, name: string, ref: string) {
		const repo = this.repo(owner, name)
		return [...this.flatAt(repo, this.resolve(repo, ref)!).keys()].sort()
	}

	fetch = async (input: string, init?: RequestInit): Promise<Response> => {
		const url = new URL(input)
		const method = init?.method ?? 'GET'
		this.calls.push(`${method} ${url.pathname}`)
		const headers = new Headers(init?.headers)
		const reply = headers.get('authorization')?.startsWith('Bearer ')
			? await this.route(method, url, headers, init?.body == null ? undefined : JSON.parse(init.body as string))
			: fail(401, 'Requires authentication')
		return reply.text != null
			? new Response(reply.text, { status: reply.status })
			: new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'Content-Type': 'application/json' } })
	}

	private async listing(repo: Repo, flat: Flat, recursive: boolean) {
		const dirs = new Set<string>()
		for (const path of flat.keys()) {
			const segments = path.split('/')
			for (let depth = 1; depth < segments.length; depth++)
				dirs.add(segments.slice(0, depth).join('/'))
		}
		const entries: Json[] = []
		for (const dir of dirs)
			entries.push({ path: dir, mode: '040000', type: 'tree', sha: await sha1(encoder.encode('dir ' + dir)) })
		for (const [path, entry] of flat)
			entries.push({ path, mode: entry.mode, type: 'blob', sha: entry.sha, size: repo.blobs.get(entry.sha)!.length })
		return entries
			.filter(e => recursive || !e.path.includes('/'))
			.sort((a, b) => a.path < b.path ? -1 : 1)
	}

	private async route(method: string, url: URL, headers: Headers, body: Json | undefined): Promise<Reply> {
		const match = /^\/repos\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(url.pathname)
		if (match == null)
			return fail(404, 'Not Found')
		const repo = this.repos.get(this.key(decodeURIComponent(match[1]), decodeURIComponent(match[2])))
		if (repo == null)
			return fail(404, 'Not Found')
		const rest = (match[3] ?? '').split('/').map(decodeURIComponent).join('/')
		const after = (prefix: string) =>
			rest.startsWith(prefix) ? rest.slice(prefix.length) : undefined

		if (rest == '' && method == 'GET')
			return ok({ full_name: `${repo.owner}/${repo.name}`, default_branch: repo.defaultBranch, private: true })

		const commitRef = after('commits/')
		if (commitRef != null && method == 'GET') {
			const sha = this.resolve(repo, commitRef)
			if (sha == null)
				return fail(422, `No commit found for SHA: ${commitRef}`)
			return headers.get('accept') == 'application/vnd.github.sha'
				? new Reply(200, null, sha)
				: ok({ sha })
		}

		const contentsPath = after('contents/')
		if (contentsPath != null && method == 'GET')
			return this.getContents(repo, contentsPath, url.searchParams.get('ref') ?? repo.defaultBranch)
		if (contentsPath != null && method == 'PUT')
			return await this.putContents(repo, contentsPath, body!)

		const blobSha = after('git/blobs/')
		if (blobSha != null && method == 'GET') {
			const bytes = repo.blobs.get(blobSha)
			return bytes == null
				? fail(404, 'Not Found')
				: ok({ sha: blobSha, size: bytes.length, encoding: 'base64', content: wrap64(toBase64(bytes)) })
		}
		if (rest == 'git/blobs' && method == 'POST') {
			const bytes = body!.encoding == 'base64' ? fromBase64(body!.content) : encoder.encode(body!.content)
			return ok({ sha: await this.putBlob(repo, bytes) }, 201)
		}

		const treeRef = after('git/trees/')
		if (treeRef != null && method == 'GET') {
			const commitSha = repo.trees.has(treeRef) ? undefined : this.resolve(repo, treeRef)
			const treeSha = repo.trees.has(treeRef)
				? treeRef
				: commitSha == null ? undefined : repo.commits.get(commitSha)!.tree
			if (treeSha == null)
				return fail(404, 'Not Found')
			return ok({ sha: treeSha, tree: await this.listing(repo, repo.trees.get(treeSha)!, url.searchParams.has('recursive')), truncated: false })
		}
		if (rest == 'git/trees' && method == 'POST')
			return await this.postTree(repo, body!)

		const commitSha = after('git/commits/')
		if (commitSha != null && method == 'GET') {
			const commit = repo.commits.get(commitSha)
			return commit == null
				? fail(404, 'Not Found')
				: ok({ sha: commitSha, tree: { sha: commit.tree }, parents: commit.parents.map(sha => ({ sha })), message: commit.message })
		}
		if (rest == 'git/commits' && method == 'POST') {
			if (!repo.trees.has(body!.tree) || body!.parents.some((p: string) => !repo.commits.has(p)))
				return fail(422, 'Tree or parent SHA not found')
			const sha = await this.putCommit(repo, body!.tree, body!.parents, body!.message)
			return ok(
				{
					sha,
					tree: { sha: body!.tree },
					parents: body!.parents.map((p: string) => ({ sha: p })),
					message: body!.message,
					html_url: `https://github.com/${repo.owner}/${repo.name}/commit/${sha}`
				},
				201)
		}

		const getRef = after('git/ref/heads/')
		if (getRef != null && method == 'GET') {
			const sha = repo.refs.get(`heads/${getRef}`)
			return sha == null
				? fail(404, 'Not Found')
				: ok({ ref: `refs/heads/${getRef}`, object: { sha, type: 'commit' } })
		}

		const patchRef = after('git/refs/heads/')
		if (patchRef != null && method == 'PATCH') {
			await this.beforeRefUpdate?.()
			const current = repo.refs.get(`heads/${patchRef}`)
			if (current == null)
				return fail(422, 'Reference does not exist')
			if (!repo.commits.has(body!.sha))
				return fail(422, 'Object does not exist')
			if (!body!.force && !this.ancestors(repo, body!.sha).has(current))
				return fail(422, 'Update is not a fast forward')
			repo.refs.set(`heads/${patchRef}`, body!.sha)
			return ok({ ref: `refs/heads/${patchRef}`, object: { sha: body!.sha, type: 'commit' } })
		}

		const spec = after('compare/')
		if (spec != null && method == 'GET')
			return this.compare(repo, spec)

		return fail(404, `fake has no route for ${method} ${url.pathname}`)
	}

	private getContents(repo: Repo, path: string, ref: string) {
		const sha = this.resolve(repo, ref)
		if (sha == null)
			return fail(404, `No commit found for the ref ${ref}`)
		const flat = this.flatAt(repo, sha)
		const entry = flat.get(path)
		if (entry != null) {
			const bytes = repo.blobs.get(entry.sha)!
			const large = bytes.length > this.contentsLimit
			return ok({
				type: 'file',
				path,
				sha: entry.sha,
				size: bytes.length,
				encoding: large ? 'none' : 'base64',
				content: large ? '' : wrap64(toBase64(bytes))
			})
		}
		const children = [...flat.keys()].filter(p => p.startsWith(path + '/'))
		return children.length == 0
			? fail(404, 'Not Found')
			: ok(children.map(p => ({ type: 'file', path: p, sha: flat.get(p)!.sha })))
	}

	private async putContents(repo: Repo, path: string, body: Json) {
		await this.beforeContentsWrite?.()
		const branch = body.branch ?? repo.defaultBranch
		const head = repo.refs.get(`heads/${branch}`)
		if (head == null)
			return fail(404, `Branch ${branch} not found`)
		const flat = new Map(this.flatAt(repo, head))
		const current = flat.get(path)
		if (current != null && body.sha == null)
			return fail(422, 'Invalid request.\n\n"sha" wasn\'t supplied.')
		if (current?.sha != body.sha)
			return fail(409, `${path} does not match ${body.sha}`)
		const bytes = fromBase64(body.content)
		const sha = await this.putBlob(repo, bytes)
		flat.set(path, { mode: current?.mode ?? '100644', sha })
		const tree = await this.putTree(repo, flat)
		const commit = await this.putCommit(repo, tree, [head], body.message)
		repo.refs.set(`heads/${branch}`, commit)
		return ok({
			content: { name: path.slice(path.lastIndexOf('/') + 1), path, sha, size: bytes.length },
			commit: { sha: commit, html_url: `https://github.com/${repo.owner}/${repo.name}/commit/${commit}`, message: body.message }
		})
	}

	private async postTree(repo: Repo, body: Json) {
		const base = body.base_tree == null
			? new Map<string, FileEntry>()
			: repo.trees.get(body.base_tree)
		if (base == null)
			return fail(422, 'base_tree not found')
		const flat: Flat = new Map(base)
		for (const entry of body.tree as Json[]) {
			if (entry.sha == null)
				flat.delete(entry.path)
			else {
				if (!repo.blobs.has(entry.sha))
					return fail(422, `GitHub couldn't find blob ${entry.sha}`)
				const segments = (entry.path as string).split('/')
				for (let depth = 1; depth < segments.length; depth++)
					if (flat.has(segments.slice(0, depth).join('/')))
						return fail(422, `${entry.path} conflicts with a file`)
				flat.set(entry.path, { mode: entry.mode, sha: entry.sha })
			}
		}
		const sha = await this.putTree(repo, flat)
		return ok({ sha, tree: await this.listing(repo, flat, true), truncated: false }, 201)
	}

	private compare(repo: Repo, spec: string) {
		const [baseRef, headRef] = spec.split('...')
		const base = this.resolve(repo, baseRef)
		const head = headRef == null ? undefined : this.resolve(repo, headRef)
		if (base == null || head == null)
			return fail(404, 'Not Found')
		const headAncestors = this.ancestors(repo, head)
		const baseAncestors = this.ancestors(repo, base)
		const mergeBase = [...headAncestors].find(s => baseAncestors.has(s))
		const ahead = [...headAncestors].filter(s => !baseAncestors.has(s)).reverse()
		const behind = [...baseAncestors].filter(s => !headAncestors.has(s))
		const status = ahead.length > 0 && behind.length > 0
			? 'diverged'
			: ahead.length > 0 ? 'ahead' : behind.length > 0 ? 'behind' : 'identical'
		const from = mergeBase == null ? new Map<string, FileEntry>() : this.flatAt(repo, mergeBase)
		const to = this.flatAt(repo, head)
		const files: Json[] = []
		for (const path of new Set([...from.keys(), ...to.keys()])) {
			const before = from.get(path)
			const after = to.get(path)
			const change = before == null ? 'added' : after == null ? 'removed' : before.sha != after.sha ? 'modified' : undefined
			if (change != null)
				files.push({ filename: path, status: change, additions: 0, deletions: 0, changes: 0, sha: after?.sha, patch: `@@ fake patch for ${path} @@` })
		}
		return ok({
			status,
			ahead_by: ahead.length,
			behind_by: behind.length,
			total_commits: ahead.length,
			html_url: `https://github.com/${repo.owner}/${repo.name}/compare/${spec}`,
			merge_base_commit: { sha: mergeBase },
			commits: ahead.map(sha => ({
				sha,
				commit: { message: repo.commits.get(sha)!.message, author: { name: 'Sam Freeman', date: '2026-11-05T00:00:00Z' } }
			})),
			files: files.sort((a, b) => a.filename < b.filename ? -1 : 1)
		})
	}
}
