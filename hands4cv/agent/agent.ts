import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, hostname, platform } from 'node:os'
import { dirname, join } from 'node:path'
import type { BrowserRules } from '../src/browser-rules.ts'
import type { JobRequest } from '../src/skills.ts'
import { findDropbox, hasSandbox, machineInfo, machineRoots, runSkill } from './machine.ts'
import { foundFor } from './sandbox.ts'

// The agent on one of Sam's machines. `node agent.ts enroll` once, then `node agent.ts` keeps a connection open to the hub
// and runs the jobs it sends. Every step goes to the hub and to this machine's log in the root of Sam's Dropbox.

interface Config {
	url: string
	name: string
	secret: string
}

const configPath = process.env.VORHAND_CONFIG ?? join(homedir(), '.config', 'vorhand', 'agent.json')
const defaultUrl = 'https://hands-mcp.samfreeman55.workers.dev'
const pingMs = 20_000

// On Windows the agent runs next to the browser, beside the WSL agent on the same computer, so its name says which side it is.
const machineName = () => {
	const base = hostname().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+/, '').slice(0, 59)
	return platform() == 'win32' ? `${base}-win` : base
}

const sha256 = (text: string) =>
	createHash('sha256').update(text).digest('hex')

function say(text: string) {
	console.log(`${new Date().toISOString()} ${text}`)
}

async function enroll() {
	const dropbox = findDropbox()
	const keyPath = join(dropbox, '.vorhand-enroll-key')
	if (!existsSync(keyPath))
		throw new Error(`No enroll key at ${keyPath}.`)
	const key = readFileSync(keyPath, 'utf8').trim()
	const url = process.env.VORHAND_URL ?? defaultUrl
	const name = process.env.VORHAND_NAME ?? machineName()
	const secret = randomBytes(32).toString('base64url')
	const response = await fetch(new URL('/agent/enroll', url), {
		method: 'POST',
		headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ name, secret_hash: sha256(secret) })
	})
	if (!response.ok)
		throw new Error(`Enroll failed: ${response.status} ${await response.text()}`)
	mkdirSync(dirname(configPath), { recursive: true })
	writeFileSync(configPath, JSON.stringify({ url, name, secret } satisfies Config, null, 2) + '\n', { mode: 0o600 })
	chmodSync(configPath, 0o600)
	say(`Enrolled as ${name}. Config written to ${configPath}.`)
}

function readConfig(): Config {
	if (!existsSync(configPath))
		throw new Error(`No config at ${configPath}. Run: node agent.ts enroll`)
	return JSON.parse(readFileSync(configPath, 'utf8'))
}

function run() {
	const config = readConfig()
	const dropbox = findDropbox()
	const roots = machineRoots(dropbox)
	// run's first command would otherwise wait for the secret scan of Dropbox, which is slow through WSL.
	if (hasSandbox())
		for (const real of Object.values(roots))
			if (existsSync(real))
				void foundFor(real)
	const logPath = join(dropbox, `vorhand-log-${config.name}.jsonl`)
	const log = (entry: Record<string, unknown>) => {
		try {
			appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), machine: config.name, ...entry }) + '\n')
		}
		catch (error) {
			say(`Couldn't write the log at ${logPath}: ${error instanceof Error ? error.message : error}`)
		}
	}
	const connectUrl = new URL('/agent/connect', config.url)
	connectUrl.protocol = connectUrl.protocol == 'http:' ? 'ws:' : 'wss:'
	let backoffMs = 2_000

	const connect = () => {
		const socket = new WebSocket(connectUrl, { headers: { Authorization: `Bearer ${config.name}:${config.secret}` } } as never)
		let ping: ReturnType<typeof setInterval> | undefined
		const send = (message: unknown) => {
			if (socket.readyState == WebSocket.OPEN)
				socket.send(JSON.stringify(message))
		}
		socket.addEventListener('open', () => {
			backoffMs = 2_000
			say(`Connected to ${config.url} as ${config.name}.`)
			log({ event: 'connected', url: config.url })
			send({ type: 'hello', info: machineInfo(roots) })
			ping = setInterval(() => socket.readyState == WebSocket.OPEN && socket.send('ping'), pingMs)
		})
		socket.addEventListener('message', async event => {
			if (typeof event.data != 'string' || event.data == 'pong')
				return
			let message: { type: string, job: { id: string } & JobRequest, rules?: BrowserRules }
			try {
				message = JSON.parse(event.data)
			}
			catch {
				return
			}
			if (message.type != 'job')
				return
			const { id, ...request } = message.job
			const report = (event: string, detail?: unknown) => {
				log({ job: id, event, detail })
				send({ type: 'step', job: id, event, detail })
			}
			report('received', { skill: request.skill, args: request.args })
			try {
				const progress = (result: { stdout: string, stderr: string }) =>
					send({ type: 'progress', job: id, result })
				const outcome = await runSkill(request as JobRequest, roots, report, undefined, message.rules, progress)
				log({ job: id, event: outcome.ok ? 'done' : 'failed', exit_code: outcome.result.exit_code, error: outcome.result.error })
				send({ type: 'result', job: id, ...outcome })
			}
			catch (error) {
				const text = error instanceof Error ? error.message : String(error)
				log({ job: id, event: 'failed', error: text })
				send({ type: 'result', job: id, ok: false, result: { error: text } })
			}
		})
		socket.addEventListener('close', event => {
			clearInterval(ping)
			say(`Disconnected (${event.code} ${event.reason}). Reconnecting in ${backoffMs / 1000}s.`)
			log({ event: 'disconnected', code: event.code, reason: event.reason })
			setTimeout(connect, backoffMs)
			backoffMs = Math.min(backoffMs * 2, 60_000)
		})
		socket.addEventListener('error', () => {
			say('Connection error.')
		})
	}
	connect()
}

const command = process.argv[2]
if (command == 'enroll')
	enroll().catch(error => {
		console.error(error instanceof Error ? error.message : error)
		process.exit(1)
	})
else if (command == null || command == 'run')
	try {
		run()
	}
	catch (error) {
		console.error(error instanceof Error ? error.message : error)
		process.exit(1)
	}
else {
	console.error('Usage: node agent.ts [enroll|run]')
	process.exit(2)
}
