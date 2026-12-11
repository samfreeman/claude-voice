# vercel-mcp (Vercel for CV)

A remote MCP server that drives VÖRHAND, the `vorhand` Vercel sandbox, for Claude voice. It runs on Cloudflare Workers and is added to claude.ai as a custom connector. It stands in for Vercel's own connector in voice for one reason: voice stops for approval on any tool its server labels destructive, even under Always allow, and Vercel's labels can't be changed. Here the labels are ours.

## Tools

| Tool | Label | Does |
|---|---|---|
| `status` | not destructive | The sandbox's state without waking it: session status, minutes left, routes |
| `wake` | not destructive | Resume the sandbox if stopped; optionally extend it in the same call |
| `extend` | not destructive | Extend the running session's timeout |
| `run` | not destructive | Run a command with `bash -lc` (waking the sandbox if needed) and return stdout, stderr and exit code in one call |
| `logs` | not destructive | Read a command's output and whether it has finished |
| `commands` | not destructive | List a session's commands with exit codes |
| `stop` | not destructive | Stop the running session; files are kept in the snapshot |
| `screen` | not destructive | Start VÖRHAND's screen if it isn't running, return the viewer link for Sam's browser, and open the live view beside the chat |
| `screenshot` | not destructive | The screen as a PNG image; `wake: false` reports `NOT_RUNNING` instead of waking the sandbox. A screenshot already in flight is waited for (up to about 3 s) instead of failing `busy` |
| `click`, `type`, `key`, `scroll` | not destructive | Drive the screen; coordinates are fractions of the screen, 0 to 1 |
| `launch` | not destructive | Open an app on the screen, such as `google-chrome --no-first-run <url>` |
| `deploy` | not destructive | Publish any POC (a folder under `/Claude` ending in `/.wag/poc`) to production on Vercel, straight from Dropbox |

### deploy

POCs go straight to publish, without GitHub, and deploy reaches every POC under `/Claude` (Sam, 2026-12-11). The Worker moves no files: VÖRHAND downloads the folder as a zip from Dropbox, drops `tests/`, and runs `npx vercel@69 deploy --prod` on it, then deletes the copy. Two secrets go into that one command's environment only, never its command line: a short-lived Dropbox access token, refreshed from the sign-in's refresh token (kept encrypted in the grant), and the deploy token.

Which project: a POC linked to one (its own `.vercel/project.json`, as a CC deploy leaves it: VÖROOM's to voroom-poc, website-poc's to vorsann) deploys there, and the link must be in `VERCEL_TEAM_ID`. An unlinked POC deploys to the project named after its folder (VÖRWAY/.wag/poc to vorway), or to `project` if given, created if missing.

Setup: one Vercel token that can deploy in the team, as the Worker's secret `DEPLOY_TOKEN`. Sign-ins from before deploy keep no Dropbox access: reconnect the connector once.

The screen is [screen-relay](https://screen-relay.dev) on VÖRHAND itself: XFCE on a virtual 1280x720 display, streamed to a browser viewer on port 8080. The sandbox needs port 8080 in its Vercel settings (set 2026-12-11, with 4 vCPUs / 8 GB and a 45-minute timeout). The viewer link carries a secret token. Only one owner holds input at a time: while Sam's viewer has control, input from these tools fails with `busy` until he taps **Release control**. Screenshots still work.

### The live view beside the chat

`screen` carries an [MCP App](https://modelcontextprotocol.io/extensions/apps) view, `ui://vorhand/screen` ([src/screen-view.ts](src/screen-view.ts)), which Claude shows in the side panel. screen-relay's own viewer can't be framed (it sends `X-Frame-Options: DENY`), so the view polls `screenshot` through Claude about once a second and turns a click on the picture into a `click` call. It polls with `wake: false`, so an open panel never wakes a stopped sandbox, and it pauses while hidden. It loads one outside file, the MCP Apps library from unpkg. Claude caches a connector's tools per conversation: the view appears in a new conversation or call, not one already open.

**No tool is labelled destructive, `run` included, and none read-only** (Sam, 2026-12-11). Read-only is left off because claude.ai, since about 2026-10-30, stops every read-only tool on a custom connector with only Decline / Allow once, despite Always allow ([anthropics/claude-ai-mcp#1223](https://github.com/anthropics/claude-ai-mcp/issues/1223)). That means voice runs any command without asking. The limits are the token's scope (one Vercel project) and who can sign in (Sam's Dropbox account only).

`run` waits up to `wait_seconds` (default 50, max 280). A command still going after that returns its output so far plus `command_id`, and `logs` picks it up. Long output keeps the last `max_output_chars` (default 60,000) of each stream and reports how many characters were dropped.

## How auth works

```
claude.ai ──OAuth 2.1──▶ this worker ──OAuth──▶ Dropbox (proves it's Sam)
                          │
                          └──VERCEL_TOKEN (project-scoped)──▶ Vercel Sandbox API
```

- Sign-in goes through Dropbox, with the same Dropbox app as db4cv. The worker admits only the account in `ALLOWED_ACCOUNT_ID` and admits no one when it's unset. It keeps nothing from Dropbox: the access token is revoked as soon as the account id is read.
- The Vercel token is a Cloudflare secret, scoped to the `vorhand` project only. Voice never sees it.

## Layout

- `src/sandbox-api.ts`: a small client for Vercel's Sandbox REST API (shapes from `@vercel/sandbox` 5.3.0).
- `src/tools.ts`, `src/server.ts`: the tools and their labels.
- `src/index.ts`, `src/auth.ts`, `src/auth-policy.ts`, `src/mcp.ts`: the Cloudflare layer. Dropbox OAuth helpers come from `../shared/dropbox/oauth.ts`.

## Develop

From `vercel4cv/`:

```
npm install
npm test          # vitest, against an in-memory fake Vercel API
npm run typecheck
```

## Deploy

**Nothing goes live until it's pushed to GitHub**, and only on Sam's say-so. Deploy from a clean tree level with `origin`.

1. The KV namespace exists: `VERCEL_MCP_OAUTH_KV`, its id in `wrangler.jsonc` (made 2026-12-11).
2. Make a Vercel token scoped to the vorhand project: `vercel tokens create "vercel-mcp" --project prj_2TS81PyLVct9DDp7Oh8SN49NWiLu`. Set it: `npx wrangler secret put VERCEL_TOKEN`.
3. In the Dropbox app db4cv uses (https://www.dropbox.com/developers/apps), add the redirect URI `https://vercel-mcp.samfreeman55.workers.dev/callback`.
4. Set that app's credentials: `npx wrangler secret put DROPBOX_APP_KEY`, then `npx wrangler secret put DROPBOX_APP_SECRET`. Set `ALLOWED_ACCOUNT_ID` the same way, to the same `dbid:` as db4cv.
5. Deploy: `npx wrangler deploy`.
6. In claude.ai: **Customize > Connectors > Add custom connector**, URL `https://vercel-mcp.samfreeman55.workers.dev/mcp`. Set its tools to Always allow.
