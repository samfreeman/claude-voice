import type { CallToolResult } from '@modelcontextprotocol/server'
import { exec, json, runningSession, ToolError, type ToolContext } from './tools'

// VÖRHAND's screen, through screen-relay (https://screen-relay.dev): a virtual display with XFCE,
// streamed to a browser viewer on port 8080, and driven from the shell one command at a time.

export const viewerPort = 8080
const shotPrefix = '/tmp/vercel4cv-shot-'

async function shell(ctx: ToolContext, script: string, env?: Record<string, string>) {
	const found = await ctx.api.getSandbox(ctx.sandboxName, true)
	const result = await exec(ctx, found.session.id, script, env, 120)
	return { found, result }
}

function requireSuccess(what: string, result: Awaited<ReturnType<typeof exec>>) {
	if (result.exitCode == 0)
		return result
	const detail = (result.stderr.trim() || result.stdout.trim()).slice(-2000)
	throw new ToolError(`${what} failed (exit ${result.exitCode ?? 'still running'}): ${detail}`)
}

function parseJson(text: string) {
	try {
		return JSON.parse(text.trim()) as unknown
	}
	catch {
		return text.trim()
	}
}

const asObject = (value: unknown) =>
	typeof value == 'object' && value != null ? value as Record<string, unknown> : { output: value }

export async function screen(ctx: ToolContext) {
	const found = await ctx.api.getSandbox(ctx.sandboxName, true)
	const route = found.routes.find(r => r.port == viewerPort)
	if (route == undefined)
		throw new ToolError(`NO_VIEWER_PORT: ${ctx.sandboxName} doesn't expose port ${viewerPort}. Its ports have to include ${viewerPort} in its Vercel settings.`)
	// After a wake, status still succeeds but reports the snapshot's session as running: false, so check running.
	// status --json names the token file but not the link, so the link is built from it either way.
	const script = 'if ! screen-relay status --json 2>/dev/null | node -e \'const s = JSON.parse(require("fs").readFileSync(0, "utf8")).session; process.exit(s && s.running ? 0 : 1)\'; then\n'
		+ '\tscreen-relay up -d --yes --bind 0.0.0.0 --public "$VIEWER_URL" --json > /dev/null || exit 1\n'
		+ 'fi\n'
		+ 'screen-relay status --json | node -e \'const fs = require("fs"); const s = JSON.parse(fs.readFileSync(0, "utf8")).session; '
		+ 'console.log(JSON.stringify({ viewer: s.url + "/#token=" + fs.readFileSync(s.tokenFile, "utf8").trim(), resolution: s.resolution, state: s.state }))\''
	const result = requireSuccess('Starting the screen', await exec(ctx, found.session.id, script, { VIEWER_URL: route.url }, 280))
	return json({
		...asObject(parseJson(result.stdout)),
		note: 'The viewer link carries a secret token: give it only to Sam. While his viewer holds control, input from these tools fails with busy until he taps Release control.'
	})
}

// screen-relay takes one screenshot at a time and answers any other with busy (HTTP 503), and the side panel polls
// while voice takes its own, so a busy screenshot waits for the one in flight (up to about 3 seconds) instead of failing.
// Each call writes its own file, so two calls never read each other's picture; files older than a minute are removed.
const shotScript = 'find /tmp -maxdepth 1 -name "vercel4cv-shot-*.png" -mmin +1 -delete 2>/dev/null\n'
	+ 'for i in 1 2 3 4 5 6 7 8 9 10; do\n'
	+ '\tif out=$(screen-relay screenshot "$SHOT" --json 2>&1); then exit 0; fi\n'
	+ '\tif ! grep -qi busy <<< "$out"; then echo "$out" >&2; exit 1; fi\n'
	+ '\tsleep 0.3\n'
	+ 'done\n'
	+ 'echo "BUSY: another screenshot was still being taken after 3 seconds. This isn\'t Sam\'s viewer: screenshots work while it holds control. Try again." >&2\n'
	+ 'exit 1'

// wake: false is for the side panel, which polls: it reports NOT_RUNNING instead of waking a stopped sandbox.
export async function screenshot(ctx: ToolContext, args: { wake?: boolean } = {}): Promise<CallToolResult> {
	const found = args.wake == false ? await runningSession(ctx) : await ctx.api.getSandbox(ctx.sandboxName, true)
	const path = `${shotPrefix}${crypto.randomUUID()}.png`
	const result = await exec(ctx, found.session.id, shotScript, { SHOT: path }, 120)
	requireSuccess('Screenshot', result)
	const bytes = await ctx.api.readFile(found.session.id, path)
	if (bytes == null)
		throw new ToolError('Screenshot: screen-relay reported success but the PNG is missing.')
	return { content: [{ type: 'image', data: base64(bytes), mimeType: 'image/png' }] }
}

const fraction = (value: number, name: string) => {
	if (!(value >= 0 && value <= 1))
		throw new ToolError(`${name} must be a fraction of the screen from 0 to 1, got ${value}`)
	return String(value)
}

async function input(ctx: ToolContext, what: string, script: string, env?: Record<string, string>) {
	const { result } = await shell(ctx, script, env)
	requireSuccess(what, result)
	return json({ done: true, note: 'The input was applied; take a screenshot to see whether the app reacted.' })
}

export async function click(ctx: ToolContext, args: { x: number, y: number, button?: 'left' | 'middle' | 'right', count?: number }) {
	const one = `screen-relay click ${fraction(args.x, 'x')} ${fraction(args.y, 'y')} --button ${args.button ?? 'left'}`
	return input(ctx, 'Click', Array.from({ length: args.count ?? 1 }, () => one).join(' && '))
}

export async function typeText(ctx: ToolContext, args: { text: string }) {
	return input(ctx, 'Type', 'screen-relay type "$TEXT"', { TEXT: args.text })
}

export async function key(ctx: ToolContext, args: { keys: string[] }) {
	for (const k of args.keys)
		if (!/^[A-Za-z0-9+_\-]+$/.test(k))
			throw new ToolError(`Not a key name: ${k}. Use names like Enter, Tab, ctrl+l, alt+Tab, F5.`)
	return input(ctx, 'Key', `screen-relay key ${args.keys.join(' ')}`)
}

export async function scroll(ctx: ToolContext, args: { x: number, y: number, dy?: number, dx?: number }) {
	if (!args.dy && !args.dx)
		throw new ToolError('Scroll needs dy or dx (wheel notches; positive dy scrolls down).')
	const dy = Math.trunc(args.dy ?? 0)
	const dx = Math.trunc(args.dx ?? 0)
	return input(ctx, 'Scroll', `screen-relay scroll ${fraction(args.x, 'x')} ${fraction(args.y, 'y')} --dy ${dy} --dx ${dx}`)
}

export async function launch(ctx: ToolContext, args: { command: string }) {
	return input(ctx, 'Launch', 'screen-relay run -- bash -lc "$APP"', { APP: args.command })
}

function base64(bytes: Uint8Array) {
	let binary = ''
	const chunk = 0x8000
	for (let i = 0; i < bytes.length; i += chunk)
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
	return btoa(binary)
}
