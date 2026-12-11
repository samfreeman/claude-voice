import { execute, report, ToolError, type ToolContext } from './tools'

// Deploys any POC under /Claude straight from Dropbox, the way CC deploys one: VÖRHAND downloads the folder and runs Vercel's CLI on it.
// The Worker moves no files (Sam). It hands VÖRHAND two secrets in that one command's environment only:
// a short-lived Dropbox access token to download the folder, and the team deploy token.
// POCs only: Sam, 2026-12-11, "If we're running a POC, we're going straight to publish." Anything else goes through GitHub.
//
// Which project: a POC already linked (its own .vercel/project.json, as CC leaves it) deploys to that project, which must be in the team.
// Otherwise the project is named after the POC's folder (VÖRWAY/.wag/poc → vorway) or the project argument, and created if missing.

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
	if (!path.toLowerCase().endsWith(pocSuffix) || path.length == '/claude'.length + pocSuffix.length)
		throw new ToolError(`deploy only publishes a POC, a folder ending in ${pocSuffix}: ${folder}. Anything else goes live through GitHub.`)
	return path
}

// VÖRWAY → vorway: accents dropped, lower case, anything else a hyphen.
export function projectNameFor(path: string) {
	const product = path.slice(0, -pocSuffix.length).split('/').pop() ?? ''
	const name = product.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
	if (name == '')
		throw new ToolError(`Can't make a project name from ${path}; pass project.`)
	return name.slice(0, 100)
}

// Runs in VÖRHAND with bash -lc. set -e stops at the first failure; the trap always removes the copy.
export const script = 'set -euo pipefail\n'
	+ 'work=$(mktemp -d /tmp/vercel4cv-deploy-XXXXXX)\n'
	+ 'trap \'rm -rf "$work"\' EXIT\n'
	+ 'curl -sS --fail-with-body -X POST https://content.dropboxapi.com/2/files/download_zip '
	+ '-H "Authorization: Bearer $DROPBOX_TOKEN" -H "Dropbox-API-Arg: $DROPBOX_ARG" -o "$work/folder.zip"\n'
	+ 'unset DROPBOX_TOKEN\n'
	+ 'unzip -q "$work/folder.zip" -d "$work/unzipped"\n'
	+ 'site="$work/unzipped/$(ls "$work/unzipped")"\n'
	+ 'rm -rf "$site/tests"\n'
	+ 'cd "$site"\n'
	+ 'if [ -f .vercel/project.json ]; then\n'
	+ '\tlinked=$(node -e \'const p = require("./.vercel/project.json"); if (p.orgId != process.env.TEAM_ID) { console.error("NOT_IN_TEAM: this POC is linked to " + p.orgId + ", not the team " + process.env.TEAM_ID); process.exit(1) } console.log(p.projectName || p.projectId)\')\n'
	+ '\techo "Deploying $(find . -type f -not -path "./.vercel/*" | wc -l) files from $FOLDER to $linked, the project it is linked to" >&2\n'
	+ `\tnpx --yes vercel@${cliVersion} deploy --prod --yes --token "$DEPLOY_TOKEN"\n`
	+ 'else\n'
	+ '\techo "Deploying $(find . -type f | wc -l) files from $FOLDER to $PROJECT_NAME (created if missing)" >&2\n'
	+ `\tnpx --yes vercel@${cliVersion} deploy --prod --yes --token "$DEPLOY_TOKEN" --scope "$TEAM_ID" --project "$PROJECT_NAME" --create-if-missing\n`
	+ 'fi\n'

export async function deploy(ctx: ToolContext, args: { folder: string, project?: string, wait_seconds?: number }) {
	const setup = ctx.deploy
	if (setup == undefined)
		throw new ToolError('NO_DEPLOY: this server has no deploy setup.')
	if (!setup.token)
		throw new ToolError('NO_TOKEN: the server has no deploy token yet. It goes in the vercel-mcp Worker\'s secret DEPLOY_TOKEN.')
	if (!setup.teamId)
		throw new ToolError('NO_TEAM: the server has no VERCEL_TEAM_ID to deploy into.')
	const folder = pocFolder(args.folder)
	const found = await ctx.api.getSandbox(ctx.sandboxName, true)
	const env: Record<string, string> = {
		DROPBOX_TOKEN: await setup.dropboxToken(),
		DROPBOX_ARG: dropboxArg(folder),
		FOLDER: folder,
		PROJECT_NAME: args.project ?? projectNameFor(folder),
		TEAM_ID: setup.teamId,
		DEPLOY_TOKEN: setup.token,
		VERCEL_TELEMETRY_DISABLED: '1'
	}
	const waitSeconds = args.wait_seconds ?? 240
	const execution = await execute(ctx, found.session.id, { command: 'bash', args: ['-lc', script], env }, waitSeconds * 1000, 20000)
	return report(found.session.id, execution, waitSeconds)
}
