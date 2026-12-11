// @ts-expect-error The project loads Workers types, not Node's; the tests themselves run in Node.
import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { deploy, dropboxArg, pocFolder, projectNameFor, script } from '../src/deploy'
import { VercelClient } from '../src/sandbox-api'
import type { DeployContext, ToolContext } from '../src/tools'
import { FakeVercel } from './fake-vercel'

function setup(deploySetup?: Partial<DeployContext>) {
	const fake = new FakeVercel()
	const ctx: ToolContext = {
		api: new VercelClient(fake.fetch, { token: 'test-token', projectId: 'prj_x', baseUrl: 'https://api.vercel.test' }),
		sandboxName: 'vorhand',
		deploy: {
			teamId: 'team_x',
			token: 'deploy-secret',
			dropboxToken: async () => 'dropbox-secret',
			...deploySetup
		}
	}
	return { fake, ctx }
}

const sent = (fake: FakeVercel) =>
	fake.requests
		.filter(r => r.method == 'POST' && r.url.pathname.endsWith('/cmd'))
		.map(r => r.body as { args: string[], env: Record<string, string> })

const folder = '/Claude/VÖRSANN/VÖRWAY/.wag/poc'

describe('deploy', () => {
	it('hands VÖRHAND the folder and both tokens in the environment only, never in the command line', async () => {
		const { fake, ctx } = setup()
		fake.nextOutput = { lines: [{ stream: 'stdout', data: 'https://vorway.vercel.app\n' }], exitCode: 0 }
		const result = JSON.parse(((await deploy(ctx, { folder })).content[0] as { text: string }).text)
		expect(result).toMatchObject({ finished: true, exit_code: 0, stdout: 'https://vorway.vercel.app\n' })
		const [command] = sent(fake)
		expect(command.env).toMatchObject({
			DROPBOX_TOKEN: 'dropbox-secret',
			DEPLOY_TOKEN: 'deploy-secret',
			TEAM_ID: 'team_x',
			PROJECT_NAME: 'vorway',
			FOLDER: folder
		})
		const script = command.args.join(' ')
		expect(script).not.toContain('dropbox-secret')
		expect(script).not.toContain('deploy-secret')
		expect(script).toContain('rm -rf "$site/tests"')
		expect(script).toContain('unset DROPBOX_TOKEN')
		expect(script).toContain('trap \'rm -rf "$work"\' EXIT')
		// A linked POC keeps its link and must be in the team; an unlinked one is named and created if missing.
		expect(script).toContain('if [ -f .vercel/project.json ]')
		expect(script).toContain('NOT_IN_TEAM')
		expect(script).toContain('--project "$PROJECT_NAME" --create-if-missing')
	})

	it('takes an explicit project name for a POC with no link', async () => {
		const { fake, ctx } = setup()
		await deploy(ctx, { folder, project: 'vorway-preview' })
		expect(sent(fake)[0].env.PROJECT_NAME).toBe('vorway-preview')
	})

	it('publishes only POC folders under /Claude', () => {
		expect(pocFolder(folder + '/')).toBe(folder)
		expect(() => pocFolder('/Claude/VÖRSANN/VÖRWAY')).toThrow(/only publishes a POC/)
		expect(() => pocFolder('/Claude/.wag/poc')).toThrow(/only publishes a POC/)
		expect(() => pocFolder('/Other/x/.wag/poc')).toThrow(/under \/Claude/)
		expect(() => pocFolder('/Claude/../Other/.wag/poc')).toThrow(/plain Dropbox path/)
	})

	it('names a project after the POC\'s folder', () => {
		expect(projectNameFor(folder)).toBe('vorway')
		expect(projectNameFor('/Claude/VÖRSANN/website-poc/.wag/poc')).toBe('website-poc')
		expect(projectNameFor('/Claude/My App 2/.wag/poc')).toBe('my-app-2')
	})

	it('says so when there\'s no deploy token, before touching the sandbox', async () => {
		const { fake, ctx } = setup({ token: undefined })
		await expect(deploy(ctx, { folder })).rejects.toThrow(/DEPLOY_TOKEN/)
		expect(sent(fake)).toEqual([])
	})

	it('runs a script bash accepts', () => {
		expect(() => execFileSync('bash', ['-n', '-c', script])).not.toThrow()
	})

	it('escapes non-ASCII in the Dropbox header', () => {
		expect(dropboxArg(folder)).toBe('{"path":"/Claude/V\\u00d6RSANN/V\\u00d6RWAY/.wag/poc"}')
		expect(JSON.parse(dropboxArg(folder)).path).toBe(folder)
	})
})
