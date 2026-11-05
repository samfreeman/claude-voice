export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>

export class GitHubError extends Error {
	constructor(
		readonly method: string,
		readonly path: string,
		readonly status: number,
		readonly detail: string) {
		super(`GitHub ${method} ${path} failed (HTTP ${status}): ${detail}`)
	}
}

interface RequestOptions {
	body?: unknown
	query?: Record<string, string | number | boolean | undefined>
	accept?: string
}

const apiVersion = '2022-11-28'

export const encodePath = (path: string) =>
	path.split('/').map(encodeURIComponent).join('/')

export const repoPath = (owner: string, repo: string) =>
	`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`

async function toGitHubError(method: string, path: string, response: Response) {
	const text = await response.text()
	let parsed: { message?: string, errors?: unknown } | undefined
	try {
		parsed = JSON.parse(text)
	}
	catch {
		parsed = undefined
	}
	const errors = parsed?.errors == null
		? ''
		: ` ${JSON.stringify(parsed.errors)}`
	return new GitHubError(method, path, response.status, (parsed?.message ?? (text || response.statusText)) + errors)
}

export class GitHubClient {
	constructor(
		private readonly fetchFn: FetchFn,
		private readonly getToken: () => Promise<string>,
		private readonly apiBase = 'https://api.github.com') {}

	private async send(method: string, path: string, options?: RequestOptions) {
		const url = new URL(this.apiBase + path)
		for (const [key, value] of Object.entries(options?.query ?? {}))
			if (value != null)
				url.searchParams.set(key, String(value))
		const headers: Record<string, string> = {
			'Authorization': `Bearer ${await this.getToken()}`,
			'Accept': options?.accept ?? 'application/vnd.github+json',
			'X-GitHub-Api-Version': apiVersion,
			'User-Agent': 'gh4cv'
		}
		if (options?.body != null)
			headers['Content-Type'] = 'application/json'
		const response = await this.fetchFn(
			url.toString(),
			{
				method,
				headers,
				body: options?.body == null ? undefined : JSON.stringify(options.body)
			})
		if (!response.ok)
			throw await toGitHubError(method, path, response)
		return response
	}

	async json<T>(method: string, path: string, options?: RequestOptions): Promise<T> {
		const response = await this.send(method, path, options)
		return await response.json() as T
	}

	async text(method: string, path: string, options?: RequestOptions) {
		const response = await this.send(method, path, options)
		return await response.text()
	}
}
