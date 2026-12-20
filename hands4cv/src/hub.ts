import { BrowserRefusal, checkGoto, defaultRules, type Ask, type BrowserRules } from './browser-rules.ts'
import { checkRequest, needs, type JobRequest } from './skills.ts'

// The hub: which machines are enrolled and connected, the jobs sent to them, and every step of each job.
// Kept free of Cloudflare so it can be tested; src/hub-object.ts wraps it in a Durable Object.

export interface MachineInfo {
	agent_version: string
	hostname: string
	os: string
	platform: string
	node: string
	programs: Record<string, boolean>
	roots: Record<string, string>
}

export interface Machine {
	name: string
	secretHash: string
	enrolledAt: number
	connectedAt?: number
	disconnectedAt?: number
	info?: MachineInfo
}

export interface Step {
	at: number
	source: 'hub' | 'agent'
	event: string
	detail?: unknown
}

export type JobStatus = 'refused' | 'sent' | 'running' | 'done' | 'failed' | 'lost'

export interface JobResult {
	exit_code?: number
	stdout?: string
	stderr?: string
	error?: string
	data?: unknown
	// A browser screenshot. Kept under its own key, not in the job, so listing jobs stays small.
	image?: Image
	has_image?: boolean
	// What a browser refusal needs Sam to decide, and the link to his settings page for it.
	ask?: Ask
	ask_sam?: string
}

export interface Image {
	data: string
	mimeType: string
}

export interface Job {
	id: string
	machine?: string
	skill: string
	args: unknown
	status: JobStatus
	requestedAt: number
	finishedAt?: number
	result?: JobResult
	steps: Step[]
}

export interface HubStorage {
	get<T>(key: string): Promise<T | undefined>
	put<T>(key: string, value: T): Promise<void>
	list<T>(options: { prefix: string, reverse?: boolean, limit?: number }): Promise<Map<string, T>>
}

// One connected agent.
export interface Link {
	name: string
	lastSeen: number
	send(message: HubMessage): void
}

export interface Wire {
	links(): Link[]
}

// A browser job carries the rules, so the machine checks the page it really sees against the same rules the hub holds.
export type HubMessage = { type: 'job', job: { id: string } & JobRequest, rules?: BrowserRules }

export type AgentMessage =
	| { type: 'hello', info: MachineInfo }
	| { type: 'step', job: string, event: string, detail?: unknown }
	// A running command's output so far, so job shows it before the command ends. Not kept as a step.
	| { type: 'progress', job: string, result: Pick<JobResult, 'stdout' | 'stderr'> }
	| { type: 'result', job: string, ok: boolean, result: JobResult }

export class HubError extends Error {}

export interface HubOptions {
	priority?: string[]
	now?: () => number
	newId?: () => string
	// Where Sam's browser settings page is, for the links in refusals.
	publicUrl?: string
}

// The link that opens Sam's settings page on the question a refusal raised.
export function askUrl(publicUrl: string, ask: Ask) {
	const url = new URL('/browser', publicUrl)
	url.searchParams.set('ask', ask.domain)
	url.searchParams.set('want', ask.want)
	if (ask.keys != null && ask.keys.length > 0)
		url.searchParams.set('keys', ask.keys.join(','))
	if (ask.page != null)
		url.searchParams.set('page', ask.page)
	if (ask.frame != null)
		url.searchParams.set('frame', ask.frame)
	return url.toString()
}

// A connected agent pings every 20 seconds; one not heard from in 75 isn't counted as live.
export const liveWindowMs = 75_000
const maxSteps = 500
// Durable Object storage takes values up to 2 MB; a screenshot's base64 must fit with room to spare.
const maxImageChars = 1_800_000
const finished: JobStatus[] = ['refused', 'done', 'failed', 'lost']

export async function sha256(text: string) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
	return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

export function sameText(a: string, b: string) {
	if (a.length != b.length)
		return false
	let diff = 0
	for (let i = 0; i < a.length; i++)
		diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
	return diff == 0
}

export const machineName = (name: string) =>
	/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)

const randomId = () =>
	`${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`

const message = (error: unknown) =>
	error instanceof Error ? error.message : String(error)

export class Hub {
	private waiters = new Map<string, (job: Job) => void>()
	private priority: string[]
	private now: () => number
	private newId: () => string
	private publicUrl: string

	constructor(private storage: HubStorage, private wire: Wire, options: HubOptions = {}) {
		this.priority = (options.priority ?? []).map(p => p.trim().toLowerCase()).filter(p => p != '')
		this.now = options.now ?? Date.now
		this.newId = options.newId ?? randomId
		this.publicUrl = options.publicUrl ?? 'https://hands-mcp.samfreeman55.workers.dev'
	}

	async browserRules(): Promise<BrowserRules> {
		return await this.storage.get<BrowserRules>('browser:rules') ?? defaultRules
	}

	// Only Sam's settings page calls this. No MCP tool does.
	async saveBrowserRules(rules: BrowserRules) {
		await this.storage.put<BrowserRules>('browser:rules', rules)
		await this.event('browser rules changed', 'hub')
	}

	async image(jobId: string) {
		return this.storage.get<Image>(`image:${jobId}`)
	}

	async enroll(name: string, secretHash: string) {
		if (!machineName(name))
			throw new HubError(`Machine names are lowercase letters, digits and hyphens: ${name}`)
		if (!/^[0-9a-f]{64}$/.test(secretHash))
			throw new HubError('secret_hash must be a SHA-256 hex digest.')
		const before = await this.storage.get<Machine>(`machine:${name}`)
		await this.storage.put<Machine>(`machine:${name}`, { name, secretHash, enrolledAt: this.now(), info: before?.info })
		await this.event(before == null ? 'enrolled' : 're-enrolled', name)
	}

	async authenticate(name: string, secret: string) {
		const machine = machineName(name)
			? await this.storage.get<Machine>(`machine:${name}`)
			: undefined
		const ok = machine != null && sameText(machine.secretHash, await sha256(secret))
		if (!ok)
			await this.event('refused connection', name)
		return ok
	}

	async connected(name: string) {
		const machine = await this.storage.get<Machine>(`machine:${name}`)
		if (machine != null)
			await this.storage.put<Machine>(`machine:${name}`, { ...machine, connectedAt: this.now() })
		await this.event('connected', name)
	}

	async disconnected(name: string) {
		await this.event('disconnected', name)
		if (this.links().some(l => l.name == name))
			return
		const machine = await this.storage.get<Machine>(`machine:${name}`)
		if (machine != null)
			await this.storage.put<Machine>(`machine:${name}`, { ...machine, disconnectedAt: this.now() })
		for (const job of await this.recentJobs(200))
			if (job.machine == name && !finished.includes(job.status))
				await this.finish(job, 'lost', { error: `${name} disconnected before the job finished. It may or may not have run.` }, 'hub')
	}

	async receive(name: string, message: AgentMessage) {
		if (message.type == 'hello') {
			const machine = await this.storage.get<Machine>(`machine:${name}`)
			if (machine != null)
				await this.storage.put<Machine>(`machine:${name}`, { ...machine, info: message.info })
			return
		}
		const job = await this.storage.get<Job>(`job:${message.job}`)
		if (job == null || job.machine != name || finished.includes(job.status))
			return
		if (message.type == 'step') {
			job.status = 'running'
			this.addStep(job, { at: this.now(), source: 'agent', event: message.event, detail: message.detail })
			await this.save(job)
			return
		}
		if (message.type == 'progress') {
			job.status = 'running'
			job.result = { stdout: String(message.result.stdout ?? ''), stderr: String(message.result.stderr ?? '') }
			await this.save(job)
			return
		}
		await this.finish(job, message.ok ? 'done' : 'failed', message.result, 'agent')
	}

	async machines() {
		const links = this.links()
		const enrolled = [...(await this.storage.list<Machine>({ prefix: 'machine:' })).values()]
		return this.ordered(enrolled).map(m => {
			const link = links.find(l => l.name == m.name)
			const seen = link?.lastSeen ?? m.disconnectedAt
			return {
				name: m.name,
				live: link != null,
				last_seen: seen == null ? undefined : new Date(seen).toISOString(),
				connected_at: m.connectedAt == null ? undefined : new Date(m.connectedAt).toISOString(),
				...(m.info == null ? {} : { os: m.info.os, hostname: m.info.hostname, programs: m.info.programs, roots: m.info.roots })
			}
		})
	}

	// Checks the request, picks a machine, sends the job and waits up to waitMs for it to finish.
	async dispatch(request: JobRequest, options: { machine?: string, waitMs: number }) {
		const job: Job = {
			id: this.newId(),
			skill: request.skill,
			args: request.args,
			status: 'sent',
			requestedAt: this.now(),
			steps: []
		}
		this.addStep(job, { at: this.now(), source: 'hub', event: 'requested', detail: { skill: request.skill, args: request.args, machine: options.machine } })
		let checked: JobRequest
		let link: Link
		let rules: BrowserRules | undefined
		try {
			checked = checkRequest(request)
			job.args = checked.args
			if (checked.skill == 'browser') {
				rules = await this.browserRules()
				if (checked.args.action == 'goto')
					checkGoto(rules, checked.args.url!)
			}
			link = await this.pick(checked, options.machine)
		}
		catch (error) {
			const ask = error instanceof BrowserRefusal ? error.ask : undefined
			const askLink = ask == null ? undefined : askUrl(this.publicUrl, ask)
			job.status = 'refused'
			job.finishedAt = this.now()
			job.result = { error: message(error), ...(ask == null ? {} : { ask, ask_sam: askLink }) }
			this.addStep(job, { at: this.now(), source: 'hub', event: 'refused', detail: message(error) })
			await this.save(job)
			throw new HubError(`REFUSED (job ${job.id}): ${message(error)}${askLink == null ? '' : ` To ask Sam, send him this link: ${askLink}`}`)
		}
		job.machine = link.name
		this.addStep(job, { at: this.now(), source: 'hub', event: 'sent', detail: { machine: link.name } })
		await this.save(job)
		const done = new Promise<Job>(resolve => this.waiters.set(job.id, resolve))
		link.send({ type: 'job', job: { id: job.id, ...checked }, ...(rules == null ? {} : { rules }) })
		let timer: ReturnType<typeof setTimeout> | undefined
		const waited = await Promise.race([
			done,
			new Promise<undefined>(resolve => {
				timer = setTimeout(() => resolve(undefined), options.waitMs)
			})
		])
		if (timer != null)
			clearTimeout(timer)
		this.waiters.delete(job.id)
		return waited ?? await this.storage.get<Job>(`job:${job.id}`) ?? job
	}

	async job(id: string) {
		return this.storage.get<Job>(`job:${id}`)
	}

	async recentJobs(limit: number) {
		return [...(await this.storage.list<Job>({ prefix: 'job:', reverse: true, limit })).values()]
	}

	async events(limit: number) {
		return [...(await this.storage.list<Step & { machine: string }>({ prefix: 'event:', reverse: true, limit })).values()]
	}

	private links() {
		const cutoff = this.now() - liveWindowMs
		return this.wire.links().filter(l => l.lastSeen >= cutoff)
	}

	private ordered<T extends { name: string }>(items: T[]) {
		const rank = (name: string) => {
			const index = this.priority.indexOf(name)
			return index < 0 ? this.priority.length : index
		}
		return [...items].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
	}

	private async pick(request: JobRequest, wanted?: string) {
		const links = this.links()
		const program = needs(request)
		const infos = new Map<string, MachineInfo | undefined>()
		for (const link of links)
			infos.set(link.name, (await this.storage.get<Machine>(`machine:${link.name}`))?.info)
		const able = (link: Link) =>
			program == null || infos.get(link.name)?.programs[program] == true
		if (wanted != null) {
			const link = links.find(l => l.name == wanted.toLowerCase())
			if (link == null)
				throw new HubError(`NOT_LIVE: ${wanted} isn't connected. Call machines to see which are.`)
			if (!able(link))
				throw new HubError(`${wanted} doesn't have ${program}, which ${request.skill} needs.`)
			return link
		}
		const chosen = this.ordered(links.filter(able))[0]
		if (chosen == null)
			throw new HubError(links.length == 0
				? 'NO_MACHINE: none of Sam\'s machines is connected. Call machines to see when each was last seen.'
				: `NO_MACHINE: no connected machine has ${program}, which ${request.skill} needs.`)
		return chosen
	}

	private addStep(job: Job, step: Step) {
		if (job.steps.length < maxSteps)
			job.steps.push(step)
		else if (job.steps.length == maxSteps)
			job.steps.push({ at: step.at, source: 'hub', event: 'steps truncated', detail: `Only the first ${maxSteps} steps are kept.` })
	}

	private async finish(job: Job, status: JobStatus, result: JobResult, source: 'hub' | 'agent') {
		const { image, ...rest } = result
		const kept: JobResult = { ...rest }
		if (image != null && typeof image.data == 'string' && image.data.length <= maxImageChars) {
			await this.storage.put<Image>(`image:${job.id}`, { data: image.data, mimeType: image.mimeType })
			kept.has_image = true
		}
		if (kept.ask != null)
			kept.ask_sam = askUrl(this.publicUrl, kept.ask)
		job.status = status
		job.finishedAt = this.now()
		job.result = kept
		this.addStep(job, { at: this.now(), source, event: status, detail: { exit_code: result.exit_code, error: result.error } })
		await this.save(job)
		this.waiters.get(job.id)?.({ ...job, result: kept.has_image ? { ...kept, image } : kept })
	}

	private async save(job: Job) {
		await this.storage.put<Job>(`job:${job.id}`, job)
	}

	private async event(event: string, machine: string) {
		const at = this.now()
		await this.storage.put(`event:${at.toString(36)}-${crypto.randomUUID().slice(0, 8)}`, { at, source: 'hub', event, machine })
	}
}
