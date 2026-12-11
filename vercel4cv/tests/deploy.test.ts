import { describe, expect, it } from 'vitest'
import { deploy, dropboxArg, pocFolder } from '../src/deploy'
import { deployProjects, type Env } from '../src/env'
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
			projects: { vorway: { projectId: 'prj_vorway', token: 'deploy-secret' } },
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
		const result = JSON.parse(((await deploy(ctx, { folder, project: 'vorway' })).content[0] as { text: string }).text)
		expect(result).toMatchObject({ finished: true, exit_code: 0, stdout: 'https://vorway.vercel.app\n' })
		const [command] = sent(fake)
		expect(command.env).toMatchObject({
			DROPBOX_TOKEN: 'dropbox-secret',
			DEPLOY_TOKEN: 'deploy-secret',
			VERCEL_PROJECT_ID: 'prj_vorway',
			VERCEL_ORG_ID: 'team_x',
			FOLDER: folder
		})
		const script = command.args.join(' ')
		expect(script).not.toContain('dropbox-secret')
		expect(script).not.toContain('deploy-secret')
		expect(script).toContain('rm -rf "$site/tests"')
		expect(script).toContain('unset DROPBOX_TOKEN')
		expect(script).toContain('trap \'rm -rf "$work"\' EXIT')
	})

	it('publishes only POC folders under /Claude', () => {
		expect(pocFolder(folder + '/')).toBe(folder)
		expect(() => pocFolder('/Claude/VÖRSANN/VÖRWAY')).toThrow(/only publishes a POC/)
		expect(() => pocFolder('/Other/x/.wag/poc')).toThrow(/under \/Claude/)
		expect(() => pocFolder('/Claude/../Other/.wag/poc')).toThrow(/plain Dropbox path/)
	})

	it('refuses a project it doesn\'t list, and one without a token, before touching the sandbox', async () => {
		const { fake, ctx } = setup()
		await expect(deploy(ctx, { folder, project: 'voroom-poc' })).rejects.toThrow(/NOT_ALLOWED/)
		const noToken = setup({ projects: { vorway: { projectId: 'prj_vorway' } } })
		await expect(deploy(noToken.ctx, { folder, project: 'vorway' })).rejects.toThrow(/DEPLOY_TOKEN_VORWAY/)
		expect(sent(fake)).toEqual([])
		expect(sent(noToken.fake)).toEqual([])
	})

	it('escapes non-ASCII in the Dropbox header', () => {
		expect(dropboxArg(folder)).toBe('{"path":"/Claude/V\\u00d6RSANN/V\\u00d6RWAY/.wag/poc"}')
		expect(JSON.parse(dropboxArg(folder)).path).toBe(folder)
	})
})

describe('deploy settings', () => {
	it('reads name=projectId pairs and each project\'s own token secret', () => {
		const env = { DEPLOY_PROJECTS: 'vorway=prj_a, my-poc = prj_b', DEPLOY_TOKEN_VORWAY: 't1' } as unknown as Env
		expect(deployProjects(env)).toEqual({
			vorway: { projectId: 'prj_a', token: 't1' },
			'my-poc': { projectId: 'prj_b', token: undefined }
		})
	})
})
