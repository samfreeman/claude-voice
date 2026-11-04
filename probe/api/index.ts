import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exec } from 'dugite'

type Result = { code: number | null, out: string }
type Runner = (args: string[], cwd: string) => Promise<Result>
type Step = { step: string, ok: boolean, detail: string }

const remote = 'https://github.com/samfreeman/claude-home.git'
const identity = ['-c', 'user.name=probe', '-c', 'user.email=probe@example.com']

const env = () =>
	({ ...process.env, HOME: tmpdir(), GIT_TERMINAL_PROMPT: '0' })

const systemGit: Runner = async (args, cwd) => {
	const result = spawnSync('git', args, { cwd, env: env(), encoding: 'utf8', timeout: 60000 })
	return result.error
		? { code: null, out: String(result.error) }
		: { code: result.status, out: result.stdout + result.stderr }
}

const dugiteGit: Runner = async (args, cwd) => {
	try {
		const result = await exec(args, cwd, { env: env() })
		return { code: result.exitCode, out: String(result.stdout) + String(result.stderr) }
	}
	catch (error) {
		return { code: null, out: String(error) }
	}
}

async function suite(run: Runner) {
	const steps: Step[] = []
	const dir = mkdtempSync(join(tmpdir(), 'probe-'))
	const step = async (name: string, args: string[], cwd = dir) => {
		const result = await run(args, cwd)
		const ok = result.code == 0
		steps.push({ step: name, ok, detail: result.out.trim().slice(0, 2000) })
		return ok
	}

	if (!await step('version', ['--version']))
		return steps
	await step('exec-path', ['--exec-path'])

	const repo = join(dir, 'repo')
	if (await step('init', ['init', '-q', '-b', 'main', repo])) {
		writeFileSync(join(repo, 'index.html'), '<p>probe</p>\n')
		await step('add', ['add', '.'], repo)
		await step('commit', [...identity, 'commit', '-q', '-m', 'probe'], repo)
		await step('log', ['log', '--oneline'], repo)
	}

	await step('ls-remote', ['ls-remote', '--heads', remote])
	const clone = join(dir, 'clone')
	if (await step('clone', ['clone', '-q', '--depth', '1', remote, clone]))
		steps.push({ step: 'clone has .git', ok: existsSync(join(clone, '.git')), detail: clone })

	return steps
}

export default {
	async fetch() {
		const started = Date.now()
		const system = await suite(systemGit)
		const dugite = await suite(dugiteGit)
		return Response.json(
			{
				node: process.version,
				platform: `${process.platform}-${process.arch}`,
				tmpdir: tmpdir(),
				ms: Date.now() - started,
				system: { ok: system.every(s => s.ok), steps: system },
				dugite: { ok: dugite.every(s => s.ok), steps: dugite }
			},
			{ headers: { 'Cache-Control': 'no-store' } })
	}
}
