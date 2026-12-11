// The side-panel view of VÖRHAND's screen: an MCP App (io.modelcontextprotocol/ui) that Claude shows when the screen tool runs.
// screen-relay's own viewer refuses to be framed (X-Frame-Options DENY), so this page polls the screenshot tool
// through Claude instead, and turns a click on the picture into a click tool call. It loads only the MCP Apps library.

export const screenViewUri = 'ui://vorhand/screen'
export const screenViewMime = 'text/html;profile=mcp-app'
const library = 'https://unpkg.com/@modelcontextprotocol/ext-apps@1.7.5/dist/src/app-with-deps.js'

export const screenViewMeta = {
	ui: {
		csp: { resourceDomains: ['https://unpkg.com'] },
		prefersBorder: false,
		preferredDisplayMode: 'fullscreen'
	}
}

export const screenViewHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>VÖRHAND</title>
<style>
	html, body { margin: 0; height: 100%; background: #111; color: #ddd; font: 13px system-ui, sans-serif }
	#wrap { display: flex; flex-direction: column; height: 100%; min-height: 240px }
	#bar { display: flex; gap: 8px; align-items: center; padding: 6px 8px }
	#state { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
	#shot { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center }
	#img { max-width: 100%; max-height: 100%; cursor: crosshair; display: none }
	button { background: #333; color: #ddd; border: 1px solid #555; border-radius: 4px; padding: 3px 10px; font: inherit }
</style>
</head>
<body>
<div id="wrap">
	<div id="bar">
		<span id="state">Connecting…</span>
		<button id="pause">Pause</button>
		<button id="full">Full screen</button>
	</div>
	<div id="shot"><img id="img" alt="VÖRHAND's screen"></div>
</div>
<script type="module">
import { App } from '${library}'

const state = document.getElementById('state')
const img = document.getElementById('img')
const pauseButton = document.getElementById('pause')
const app = new App({ name: 'VÖRHAND screen', version: '0.1.0' })
let paused = false
let timer

const show = text => state.textContent = text
const textOf = result => (result.content ?? []).filter(c => c.type == 'text').map(c => c.text).join(' ')

function later(ms) {
	clearTimeout(timer)
	timer = setTimeout(tick, ms)
}

// wake: false, so an open panel never keeps waking a stopped sandbox.
async function tick() {
	if (paused || document.hidden)
		return later(1000)
	try {
		const result = await app.callServerTool({ name: 'screenshot', arguments: { wake: false } })
		const image = (result.content ?? []).find(c => c.type == 'image')
		if (image && !result.isError) {
			img.src = 'data:' + image.mimeType + ';base64,' + image.data
			img.style.display = 'block'
			show('Live · ' + new Date().toLocaleTimeString())
			return later(700)
		}
		const text = textOf(result)
		show(text.includes('NOT_RUNNING') ? 'VÖRHAND is asleep. Showing it again once it wakes.' : text || 'No picture came back.')
		return later(5000)
	}
	catch (error) {
		show('Couldn\\'t get a picture: ' + (error && error.message || error))
		return later(5000)
	}
}

img.addEventListener('click', async event => {
	const box = img.getBoundingClientRect()
	const x = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width))
	const y = Math.min(1, Math.max(0, (event.clientY - box.top) / box.height))
	show('Clicking…')
	try {
		const result = await app.callServerTool({ name: 'click', arguments: { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) } })
		if (result.isError)
			show(textOf(result))
	}
	catch (error) {
		show('Click failed: ' + (error && error.message || error))
	}
	later(200)
})

pauseButton.addEventListener('click', () => {
	paused = !paused
	pauseButton.textContent = paused ? 'Resume' : 'Pause'
	show(paused ? 'Paused' : 'Resuming…')
	if (!paused)
		later(0)
})

document.getElementById('full').addEventListener('click', () => {
	app.requestDisplayMode({ mode: 'fullscreen' }).catch(error => show('Full screen isn\\'t available here: ' + (error && error.message || error)))
})

document.addEventListener('visibilitychange', () => {
	if (!document.hidden)
		later(0)
})

app.ontoolresult = () => later(0)
await app.connect()
app.requestDisplayMode({ mode: 'fullscreen' }).catch(() => {})
tick()
</script>
</body>
</html>
`
