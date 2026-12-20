import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'
import {
	BrowserRefusal,
	checkClick,
	checkClickNavigation,
	checkGoto,
	checkKey,
	parseWebUrl,
	ruleFor,
	type Ask,
	type BrowserRules,
	type PressableKey
} from '../src/browser-rules.ts'
import { checkBrowserArgs, type BrowserArgs } from '../src/skills.ts'
import { Cdp } from './cdp.ts'

// The browser on this machine: a Chromium profile kept for Claude only (Sam, 2026-12-19), driven over the DevTools Protocol.
// Sam signs in there once to the sites he wants Claude to see signed in. Passwords and autofill are off in it, so a click can never fill anything in.
// The rules are checked here again, against the page the browser really shows: a click by the frame under the point,
// and every page a click leads to, in the page or a new tab, by its address.

export const viewport = { width: 1280, height: 800 }
const navigationMs = 15_000
const settleMs = 1_500
// After a click or key, pages that load within this window count as led to by Claude.
const clickWindowMs = 4_000
const maxTextChars = 100_000
const maxImageChars = 1_500_000

export interface BrowserSetup {
	exe: string
	profile: string
	port: number
	headless?: boolean
	// Tests only: more launch arguments (a host map, so test domains reach a local server). The agent never sets it.
	extraArgs?: string[]
}

export interface BrowserOutcome {
	ok: boolean
	result: { error?: string, data?: unknown, image?: { data: string, mimeType: string }, ask?: Ask }
}

type Report = (event: string, detail?: unknown) => void

// Where a Chromium browser is: VORHAND_BROWSER, or on Windows Brave, Chrome, then Edge. Only Windows looks on its own,
// because the browser runs next to Sam's desktop; under WSL the agent can't reach a Windows browser.
export function findBrowser(env = process.env, os = platform()) {
	if (env.VORHAND_BROWSER)
		return existsSync(env.VORHAND_BROWSER) ? env.VORHAND_BROWSER : undefined
	if (os != 'win32')
		return undefined
	const local = env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
	const programs = [env.ProgramFiles ?? 'C:\\Program Files', env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)']
	const candidates = [
		join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
		...programs.map(p => join(p, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')),
		join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
		...programs.map(p => join(p, 'Google', 'Chrome', 'Application', 'chrome.exe')),
		...programs.map(p => join(p, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
	]
	return candidates.find(c => existsSync(c))
}

export function browserSetup(env = process.env, os = platform()): BrowserSetup | undefined {
	const exe = findBrowser(env, os)
	if (exe == null)
		return undefined
	const profile = env.VORHAND_BROWSER_PROFILE
		?? (os == 'win32'
			? join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'VORHAND', 'browser-profile')
			: join(homedir(), '.config', 'vorhand', 'browser-profile'))
	return { exe, profile, port: Number(env.VORHAND_BROWSER_PORT ?? 9333) }
}

// A new profile starts with password saving and autofill off, so no click fills in a saved password, address or card.
function prepareProfile(profile: string) {
	const preferences = join(profile, 'Default', 'Preferences')
	if (existsSync(preferences))
		return
	mkdirSync(join(profile, 'Default'), { recursive: true })
	writeFileSync(preferences, JSON.stringify({
		credentials_enable_service: false,
		credentials_enable_autosignin: false,
		profile: { password_manager_enabled: false },
		autofill: { enabled: false, profile_enabled: false, credit_card_enabled: false },
		payments: { can_make_payment_enabled: false },
		download: { prompt_for_download: false }
	}))
}

const sleep = (ms: number) =>
	new Promise(resolve => setTimeout(resolve, ms))

const keyCodes: Record<PressableKey, { key: string, code: string, vk: number }> = {
	Escape: { key: 'Escape', code: 'Escape', vk: 27 },
	Tab: { key: 'Tab', code: 'Tab', vk: 9 },
	Space: { key: ' ', code: 'Space', vk: 32 },
	ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
	ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
	ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
	ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
	PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
	PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
	Home: { key: 'Home', code: 'Home', vk: 36 },
	End: { key: 'End', code: 'End', vk: 35 }
}

interface FrameNode {
	frame: { id: string, url: string, urlFragment?: string }
	childFrames?: FrameNode[]
}

interface Attached {
	sessionId: string
	targetId: string
	type: string
	openerId?: string
}

export class BrowserDriver {
	private cdp?: Cdp
	private sessions = new Map<string, Attached>()
	private page?: Attached
	private rules: BrowserRules = { sites: [] }
	private clickUntil = 0
	private clickFrames = new Set<string>()
	private blocked: BrowserRefusal[] = []
	private queue: Promise<unknown> = Promise.resolve()
	private setup: BrowserSetup

	constructor(setup: BrowserSetup) {
		this.setup = setup
	}

	// One job at a time: the browser has one page Claude works in.
	run(args: BrowserArgs, rules: BrowserRules, report: Report): Promise<BrowserOutcome> {
		const job = this.queue.then(() => this.runNow(args, rules, report))
		this.queue = job.catch(() => undefined)
		return job
	}

	close() {
		this.cdp?.close()
	}

	private async runNow(args: BrowserArgs, rules: BrowserRules, report: Report): Promise<BrowserOutcome> {
		this.rules = rules
		let checked: BrowserArgs
		try {
			checked = checkBrowserArgs(args)
			if (checked.action == 'goto')
				checkGoto(rules, checked.url!)
		}
		catch (error) {
			return this.refused(error, report)
		}
		const page = await this.ensure(report)
		this.blocked = []
		let data: Record<string, unknown> = {}
		try {
			if (checked.action == 'goto')
				data = await this.goto(page, checked.url!, report)
			else if (checked.action == 'click')
				data = await this.click(page, checked.x!, checked.y!, report)
			else if (checked.action == 'key')
				data = await this.key(page, checked.key!, report)
			else if (checked.action == 'scroll')
				data = await this.scroll(page, checked.screens!, report)
			else if (checked.action == 'read')
				return { ok: true, result: { data: await this.read(page, report) } }
		}
		catch (error) {
			if (error instanceof BrowserRefusal)
				return this.refused(error, report)
			throw error
		}
		if (this.blocked.length > 0)
			await this.backFromBlocked(this.page ?? page)
		const where = await this.where(page)
		const blocked = this.blocked.map(b => b.message)
		const ask = this.blocked.find(b => b.ask != null)?.ask
		const image = checked.screenshot == false && checked.action != 'screenshot' ? undefined : await this.screenshot(this.page ?? page, report)
		return {
			ok: true,
			result: {
				data: { ...where, ...data, ...(blocked.length > 0 ? { blocked } : {}) },
				...(image == null ? {} : { image }),
				...(ask == null ? {} : { ask })
			}
		}
	}

	private refused(error: unknown, report: Report): BrowserOutcome {
		const reason = error instanceof Error ? error.message : String(error)
		report('refused', { reason })
		return { ok: false, result: { error: `REFUSED on this machine: ${reason}`, ...(error instanceof BrowserRefusal && error.ask != null ? { ask: error.ask } : {}) } }
	}

	// Connects to Claude's browser, starting it if it isn't running, and makes sure there's a page to work in.
	private async ensure(report: Report): Promise<Attached> {
		if (this.cdp != null && !this.cdp.closed && this.page != null && this.sessions.has(this.page.sessionId))
			return this.page
		const base = `http://127.0.0.1:${this.setup.port}`
		let version = await fetch(`${base}/json/version`).then(r => r.json() as Promise<{ webSocketDebuggerUrl: string }>).catch(() => undefined)
		if (version == null) {
			prepareProfile(this.setup.profile)
			const args = [
				`--remote-debugging-port=${this.setup.port}`,
				'--remote-debugging-address=127.0.0.1',
				`--user-data-dir=${this.setup.profile}`,
				'--no-first-run',
				'--no-default-browser-check',
				`--window-size=${viewport.width + 20},${viewport.height + 120}`,
				...(this.setup.headless ? ['--headless=new'] : []),
				...(this.setup.extraArgs ?? []),
				'about:blank'
			]
			report('starting browser', { exe: this.setup.exe, profile: this.setup.profile })
			const child = spawn(this.setup.exe, args, { detached: true, stdio: 'ignore', shell: false })
			child.unref()
			for (let i = 0; i < 60 && version == null; i++) {
				await sleep(250)
				version = await fetch(`${base}/json/version`).then(r => r.json() as Promise<{ webSocketDebuggerUrl: string }>).catch(() => undefined)
			}
			if (version == null)
				throw new Error(`The browser didn't start (${this.setup.exe}).`)
		}
		this.cdp?.close()
		this.sessions.clear()
		this.page = undefined
		const cdp = await Cdp.connect(version.webSocketDebuggerUrl)
		this.cdp = cdp
		cdp.on((method, params, sessionId) => {
			void this.onEvent(method, params, sessionId)
		})
		await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => undefined)
		await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
		const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string, type: string }[] }>('Target.getTargets')
		let target = targetInfos.find(t => t.type == 'page')?.targetId
		if (target == null)
			target = (await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })).targetId
		for (let i = 0; i < 40 && this.page == null; i++) {
			const found = [...this.sessions.values()].find(s => s.targetId == target)
			if (found != null)
				this.page = found
			else
				await sleep(50)
		}
		if (this.page == null)
			this.page = await this.attachPage(target)
		report('browser ready', { target })
		return this.page
	}

	private async attachPage(targetId: string) {
		const { sessionId } = await this.cdp!.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
		const attached = { sessionId, targetId, type: 'page' }
		this.sessions.set(sessionId, attached)
		await this.prepareSession(attached)
		return attached
	}

	// Every page and frame gets the same watch: page loads are checked before they go out.
	private async prepareSession(s: Attached) {
		const cdp = this.cdp!
		const send = (method: string, params: Record<string, unknown> = {}) =>
			cdp.send(method, params, s.sessionId).catch(() => undefined)
		if (s.type == 'page' || s.type == 'iframe') {
			await send('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] })
			await send('Page.enable')
			await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
		}
		if (s.type == 'page') {
			await send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: false })
			await send('Page.setInterceptFileChooserDialog', { enabled: true })
		}
		await send('Runtime.runIfWaitingForDebugger')
	}

	private async onEvent(method: string, params: Record<string, unknown>, sessionId?: string) {
		const cdp = this.cdp
		if (cdp == null)
			return
		if (method == 'Target.attachedToTarget') {
			const info = params.targetInfo as { targetId: string, type: string, openerId?: string }
			const s: Attached = { sessionId: params.sessionId as string, targetId: info.targetId, type: info.type, openerId: info.openerId }
			this.sessions.set(s.sessionId, s)
			await this.prepareSession(s)
			// A new tab a click opened becomes the page Claude works in.
			if (s.type == 'page' && this.page != null && info.openerId == this.page.targetId && Date.now() < this.clickUntil)
				this.page = s
			return
		}
		if (method == 'Target.detachedFromTarget') {
			const gone = params.sessionId as string
			this.sessions.delete(gone)
			if (this.page?.sessionId == gone) {
				const opener = [...this.sessions.values()].find(x => x.type == 'page')
				this.page = opener
			}
			return
		}
		if (method == 'Page.javascriptDialogOpening' && sessionId != null) {
			// Alerts and confirms would stall the page. They are dismissed, which is the safe answer to a confirm.
			await cdp.send('Page.handleJavaScriptDialog', { accept: false }, sessionId).catch(() => undefined)
			return
		}
		if (method == 'Fetch.requestPaused' && sessionId != null) {
			const request = params.request as { url: string, method: string }
			const frameId = params.frameId as string | undefined
			const verdict = this.checkLoad(request.url, request.method, frameId, sessionId)
			if (verdict == null)
				await cdp.send('Fetch.continueRequest', { requestId: params.requestId }, sessionId).catch(() => undefined)
			else {
				this.blocked.push(verdict)
				await cdp.send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }, sessionId).catch(() => undefined)
			}
		}
	}

	// A page load, checked before it goes out. Never Sam's own network. While a click's window is open,
	// a load in the main page, the frame clicked or a tab the click opened is checked as led to by Claude.
	private checkLoad(url: string, method: string, frameId: string | undefined, sessionId: string): BrowserRefusal | undefined {
		if (/^(about|data|blob):/.test(url))
			return undefined
		let parsed: URL
		try {
			parsed = parseWebUrl(url)
		}
		catch (error) {
			return error instanceof BrowserRefusal ? error : new BrowserRefusal(String(error))
		}
		if (Date.now() >= this.clickUntil)
			return undefined
		const s = this.sessions.get(sessionId)
		const mainFrame = s?.type == 'page' && frameId == s.targetId
		const ledTo = mainFrame || (frameId != null && this.clickFrames.has(frameId))
		if (!ledTo)
			return undefined
		try {
			checkClickNavigation(this.rules, parsed.toString())
		}
		catch (error) {
			return error as BrowserRefusal
		}
		if (method != 'GET' && ruleFor(this.rules, parsed.hostname)?.click != true)
			return new BrowserRefusal(
				`The click would have sent a form to ${parsed.hostname}, where Claude isn't allowed to click, so the browser didn't send it.`,
				{ domain: parsed.hostname.replace(/^www\./, ''), want: 'click', page: parsed.origin + parsed.pathname })
		return undefined
	}

	private async frameTree(sessionId: string) {
		return (await this.cdp!.send<{ frameTree: FrameNode }>('Page.getFrameTree', {}, sessionId)).frameTree
	}

	private findFrame(node: FrameNode, id: string): FrameNode | undefined {
		if (node.frame.id == id)
			return node
		for (const child of node.childFrames ?? []) {
			const found = this.findFrame(child, id)
			if (found != null)
				return found
		}
		return undefined
	}

	private async where(page: Attached) {
		const current = this.page ?? page
		try {
			const tree = await this.frameTree(current.sessionId)
			const title = await this.cdp!.send<{ result: { value?: string } }>('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, current.sessionId)
			return { url: tree.frame.url, title: title.result.value ?? '' }
		}
		catch {
			return {}
		}
	}

	// A blocked page load leaves the browser's error page behind; go back to the page Claude was on.
	private async backFromBlocked(page: Attached) {
		const cdp = this.cdp!
		const history = await cdp.send<{ currentIndex: number, entries: { id: number, url: string }[] }>('Page.getNavigationHistory', {}, page.sessionId).catch(() => undefined)
		if (history == null)
			return
		const showing = (await this.frameTree(page.sessionId).catch(() => undefined))?.frame.url ?? ''
		const previous = history.entries[history.currentIndex - 1]
		if (!showing.startsWith('chrome-error:') || previous == null)
			return
		// A page restored from the back-forward cache fires no load event, so its navigation is the signal.
		const back = cdp.waitFor((m, _p, s) => (m == 'Page.loadEventFired' || m == 'Page.frameNavigated' || m == 'Page.navigatedWithinDocument') && s == page.sessionId, 5_000)
		await cdp.send('Page.navigateToHistoryEntry', { entryId: previous.id }, page.sessionId).catch(() => undefined)
		await back
		await sleep(200)
	}

	private async waitForLoad(page: Attached, started: Promise<Record<string, unknown> | undefined>) {
		const cdp = this.cdp!
		const load = cdp.waitFor((m, _p, s) => m == 'Page.loadEventFired' && s == page.sessionId, navigationMs)
		if (await started == null)
			return
		await load
	}

	private async goto(page: Attached, url: string, report: Report) {
		const cdp = this.cdp!
		const loaded = cdp.waitFor((m, _p, s) => m == 'Page.loadEventFired' && s == page.sessionId, navigationMs)
		const result = await cdp.send<{ errorText?: string }>('Page.navigate', { url }, page.sessionId)
		if (result.errorText != null && result.errorText != '') {
			const blocked = this.blocked[0]
			if (blocked != null)
				throw blocked
			throw new BrowserRefusal(`The browser couldn't open ${url}: ${result.errorText}`)
		}
		const done = await loaded
		report('loaded', { url, load_event: done != null })
		await sleep(300)
		return {}
	}

	// The frame under a point, following frames from other sites (each in its own session) down to the one really there.
	private async frameAt(sessionId: string, x: number, y: number, depth = 0): Promise<{ url: string, frameId: string }> {
		const cdp = this.cdp!
		await cdp.send('DOM.getDocument', { depth: 0 }, sessionId)
		const at = await cdp.send<{ backendNodeId: number, frameId: string }>('DOM.getNodeForLocation', { x: Math.round(x), y: Math.round(y), includeUserAgentShadowDOM: true, ignorePointerEventsNone: false }, sessionId)
		const { node } = await cdp.send<{ node: { nodeName: string, frameId?: string } }>('DOM.describeNode', { backendNodeId: at.backendNodeId }, sessionId)
		const tree = await this.frameTree(sessionId)
		if ((node.nodeName == 'IFRAME' || node.nodeName == 'FRAME') && node.frameId != null && depth < 5) {
			const child = [...this.sessions.values()].find(s => s.targetId == node.frameId && s.type == 'iframe')
			if (child != null) {
				const { model } = await cdp.send<{ model: { content: number[] } }>('DOM.getBoxModel', { backendNodeId: at.backendNodeId }, sessionId)
				return this.frameAt(child.sessionId, x - model.content[0], y - model.content[1], depth + 1)
			}
			const inner = this.findFrame(tree, node.frameId)
			if (inner != null)
				return { url: inner.frame.url, frameId: inner.frame.id }
		}
		const frame = this.findFrame(tree, at.frameId) ?? tree
		return { url: frame.frame.url, frameId: frame.frame.id }
	}

	private openClickWindow(frameId: string) {
		this.clickUntil = Date.now() + clickWindowMs
		this.clickFrames = new Set([frameId])
	}

	private async afterInput(page: Attached) {
		const cdp = this.cdp!
		const started = cdp.waitFor((m, p, s) => m == 'Page.frameStartedLoading' && s == page.sessionId && p.frameId == page.targetId, settleMs)
		await this.waitForLoad(page, started)
		await sleep(400)
	}

	private async click(page: Attached, fx: number, fy: number, report: Report) {
		const x = fx * viewport.width
		const y = fy * viewport.height
		const pageUrl = (await this.frameTree(page.sessionId)).frame.url
		const frame = await this.frameAt(page.sessionId, x, y)
		report('frame under the point', { frame: frame.url, page: pageUrl })
		checkClick(this.rules, frame.url, pageUrl)
		this.openClickWindow(frame.frameId)
		const cdp = this.cdp!
		const mouse = (type: string) =>
			cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type == 'mousePressed' ? 1 : 0, clickCount: 1 }, page.sessionId)
		await mouse('mouseMoved')
		await mouse('mousePressed')
		await mouse('mouseReleased')
		report('clicked', { x: Math.round(x), y: Math.round(y), frame: frame.url })
		await this.afterInput(page)
		return { clicked: { x: fx, y: fy, frame: frame.url } }
	}

	// What has the keyboard: the frame, and whether it's a text box. Followed into frames from other sites.
	private async focus(sessionId: string, depth = 0): Promise<{ url: string, frameId: string, editable: boolean }> {
		const cdp = this.cdp!
		const expression = `(() => {
			let el = document.activeElement
			while (el && (el.tagName == 'IFRAME' || el.tagName == 'FRAME')) {
				let inner
				try { inner = el.contentDocument } catch { inner = null }
				if (!inner) return { frame: el }
				el = inner.activeElement
			}
			if (!el) return { editable: false }
			const tag = el.tagName
			const type = (el.getAttribute('type') || '').toLowerCase()
			const textTypes = ['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number']
			return { editable: el.isContentEditable || tag == 'TEXTAREA' || tag == 'SELECT' || (tag == 'INPUT' && textTypes.includes(type)) }
		})()`
		const evaluated = await cdp.send<{ result: { objectId?: string } }>('Runtime.evaluate', { expression, returnByValue: false }, sessionId)
		const tree = await this.frameTree(sessionId)
		const here = { url: tree.frame.url, frameId: tree.frame.id }
		const objectId = evaluated.result.objectId
		if (objectId == null)
			return { ...here, editable: false }
		const props = await cdp.send<{ result: { name: string, value?: { value?: unknown, objectId?: string } }[] }>('Runtime.getProperties', { objectId, ownProperties: true }, sessionId)
		const frameObject = props.result.find(p => p.name == 'frame')?.value?.objectId
		if (frameObject != null && depth < 5) {
			const { node } = await cdp.send<{ node: { frameId?: string } }>('DOM.describeNode', { objectId: frameObject }, sessionId)
			const child = [...this.sessions.values()].find(s => s.targetId == node.frameId && s.type == 'iframe')
			if (child != null)
				return this.focus(child.sessionId, depth + 1)
			const inner = node.frameId == null ? undefined : this.findFrame(tree, node.frameId)
			return { url: inner?.frame.url ?? here.url, frameId: inner?.frame.id ?? here.frameId, editable: false }
		}
		return { ...here, editable: props.result.find(p => p.name == 'editable')?.value?.value == true }
	}

	private async key(page: Attached, input: string, report: Report) {
		const key = checkKey(input)
		const pageUrl = (await this.frameTree(page.sessionId)).frame.url
		const focus = await this.focus(page.sessionId)
		if (focus.editable && key != 'Tab' && key != 'Escape')
			throw new BrowserRefusal(`A text box has the keyboard, and ${key} there could type. Claude never types text; click somewhere else first.`)
		checkClick(this.rules, focus.url, pageUrl)
		this.openClickWindow(focus.frameId)
		const { key: k, code, vk } = keyCodes[key]
		const cdp = this.cdp!
		await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk }, page.sessionId)
		await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk }, page.sessionId)
		report('pressed', { key, frame: focus.url })
		await this.afterInput(page)
		return { pressed: key }
	}

	private async scroll(page: Attached, screens: number, report: Report) {
		await this.cdp!.send('Input.dispatchMouseEvent', {
			type: 'mouseWheel',
			x: viewport.width / 2,
			y: viewport.height / 2,
			deltaX: 0,
			deltaY: Math.round(screens * viewport.height * 0.9)
		}, page.sessionId)
		report('scrolled', { screens })
		await sleep(600)
		return { scrolled: screens }
	}

	// The page's text, read in a world of its own, so the page's scripts can't change what Claude reads.
	private async read(page: Attached, report: Report) {
		const cdp = this.cdp!
		const current = this.page ?? page
		const tree = await this.frameTree(current.sessionId)
		const { executionContextId } = await cdp.send<{ executionContextId: number }>('Page.createIsolatedWorld', { frameId: tree.frame.id, worldName: 'hands-read' }, current.sessionId)
		const { result } = await cdp.send<{ result: { value?: { title: string, url: string, text: string } } }>('Runtime.evaluate', {
			expression: '({ title: document.title, url: location.href, text: document.body ? document.body.innerText : "" })',
			contextId: executionContextId,
			returnByValue: true
		}, current.sessionId)
		const value = result.value ?? { title: '', url: tree.frame.url, text: '' }
		const truncated = value.text.length > maxTextChars
		report('read', { chars: value.text.length })
		return { ...value, text: truncated ? value.text.slice(0, maxTextChars) : value.text, ...(truncated ? { truncated: true, total_chars: value.text.length } : {}) }
	}

	private async screenshot(page: Attached, report: Report) {
		const cdp = this.cdp!
		for (const quality of [70, 45, 25]) {
			const { data } = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality }, page.sessionId)
			if (data.length <= maxImageChars) {
				report('screenshot', { quality, chars: data.length })
				return { data, mimeType: 'image/jpeg' }
			}
		}
		report('screenshot too large', {})
		return undefined
	}
}
