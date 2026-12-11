import { execute, report, ToolError, type ToolContext } from './tools'

// Deploys a POC straight from Dropbox, the way CC deploys one: VÖRHAND downloads the folder and runs Vercel's CLI on it.
// The Worker moves no files (Sam). It hands VÖRHAND two short-lived secrets in that one command's environment only:
// a Dropbox access token to download the folder, and the target project's own deploy token.
// POCs only: Sam, 2026-12-11, "If we're running a POC, we're going straight to publish." Anything else goes through GitHub.

const pocSuffix = '/.wag/poc'
const cliVersion = '69'

// Dropbox-API-Arg is an HTTP header, so anything past ASCII (the Ö in VÖRSANN) must be JSON-escaped.
export const dropboxArg = (path: string) =>
	JSON.stringify({ path }).replace(/[\u007f-￿]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))

export function pocFolder(folder: string) {
	const path = folder.normalize('NFC').replace(/\/+$/, '')
	if (path.includes('\\') || path.split('/').some(s => s == '.' || s == '..'))
		throw new ToolError(`Not a plain Dropbox path: ${folder}`)
	if (!path.toLowerCase().startsWith('/claude/'))
		throw new ToolError(`deploy only reaches folders under /Claude: ${folder}`)
	if (!path.toLowerCase().endsWith(pocSuffix))
		throw new ToolError(`deploy only publishes a POC, a folder ending in ${pocSuffix}: ${folder}. Anything else goes live through GitHub.`)
	return path
}

// Runs in VÖRHAND with bash -lc. set -e stops at the first failure; the trap always removes the copy.
const script = 'set -euo pipefail\n'
	+ 'work=$(mktemp -d /tmp/vercel4cv-deploy-XXXXXX)\n'
	+ 'trap \'rm -rf "$work"\' EXIT\n'
	+ 'curl -sS --fail-with-body -X POST https://content.dropboxapi.com/2/files/download_zip '
	+ '-H "Authorization: Bearer $DROPBOX_TOKEN" -H "Dropbox-API-Arg: $DROPBOX_ARG" -o "$work/folder.zip"\n'
	+ 'unset DROPBOX_TOKEN\n'
	+ 'unzip -q "$work/folder.zip" -d "$work/unzipped"\n'
	+ 'site="$work/unzipped/$(ls "$work/unzipped")"\n'
	+ 'rm -rf "$site/tests" "$site/.vercel"\n'
	+ 'echo "Deploying $(find "$site" -type f | wc -l) files from $FOLDER to $PROJECT_NAME" >&2\n'
	+ 'cd "$site"\n'
	+ `npx --yes vercel@${cliVersion} deploy --prod --yes --token "$DEPLOY_TOKEN"\n`

export async function deploy(ctx: ToolContext, args: { folder: string, project: string, wait_seconds?: number }) {
	const setup = ctx.deploy
	if (setup == undefined)
		throw new ToolError('NO_DEPLOY: this server has no deploy setup.')
	const target = setup.projects[args.project]
	if (target == undefined)
		throw new ToolError(`NOT_ALLOWED: deploy only reaches ${Object.keys(setup.projects).join(', ') || 'no projects'}; ${args.project} isn't one of them.`)
	if (!target.token)
		throw new ToolError(`NO_TOKEN: ${args.project} has no deploy token. Its token goes in the Worker's secret DEPLOY_TOKEN_${args.project.toUpperCase().replace(/-/g, '_')}.`)
	const folder = pocFolder(args.folder)
	const found = await ctx.api.getSandbox(ctx.sandboxName, true)
	const env: Record<string, string> = {
		DROPBOX_TOKEN: await setup.dropboxToken(),
		DROPBOX_ARG: dropboxArg(folder),
		FOLDER: folder,
		PROJECT_NAME: args.project,
		DEPLOY_TOKEN: target.token,
		VERCEL_PROJECT_ID: target.projectId,
		VERCEL_TELEMETRY_DISABLED: '1'
	}
	if (setup.teamId)
		env.VERCEL_ORG_ID = setup.teamId
	const waitSeconds = args.wait_seconds ?? 240
	const execution = await execute(ctx, found.session.id, { command: 'bash', args: ['-lc', script], env }, waitSeconds * 1000, 20000)
	return report(found.session.id, execution, waitSeconds)
}
