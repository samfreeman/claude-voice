# hands-mcp (Hands for CV)

A remote MCP server that lets Claude voice run typed skills on Sam's own machines. It runs on Cloudflare Workers and is added to claude.ai as a custom connector. An agent on each machine keeps a connection open to it and runs the jobs it sends.

Why it exists: voice can already read and write Dropbox (db4cv) and GitHub without prompts. Running a command was the gap. VÖRHAND's Vercel sandbox is out of free allowance until 2027-01-01, and the desktop app's bridge ties a chat to one computer. The design is in `/Claude/VÖRSANN/VÖRHAND/design-machines-2026-12-11.md`; this is its first piece (agreed 2026-12-11).

```
voice ──MCP──▶ Worker ──▶ Durable Object "hub" ◀──WebSocket── agent on each machine
                            (machines, jobs, steps)          (runs the skill, logs every step)
```

## Tools

| Tool | Label | Does |
|---|---|---|
| `machines` | not destructive | Sam's machines: which are live, when each was last seen, its OS, programs and folders |
| `about` | not destructive | Ask a machine who it is and what it can do |
| `list` | not destructive | One level of a folder: name, folder/file/link, size, modified time. Links shown, not followed. Up to 1000 entries |
| `read` | not destructive | One text file, up to about 200,000 characters at a time, with `offset` and `limit` in lines. Refuses secrets (below), binary files and files over 5 MB |
| `git` | not destructive | One git command in a repo: `status`, `log`, `diff`, or `pull` (fast-forward only) |
| `run` | not destructive | Any command through bash, in the sandbox on a Linux machine with bubblewrap (below); output and exit code, or the output so far and a `job_id` |
| `job` | not destructive | A job's status, result and every logged step; without `job_id`, the recent jobs |
| `browser_goto` | not destructive | Open an address in Claude's browser; returns a screenshot |
| `browser_screenshot` | not destructive | The page as it is now |
| `browser_read` | not destructive | The page's title, address and visible text, up to about 100,000 characters |
| `browser_click` | not destructive | Click a point (fractions of the view); returns a screenshot |
| `browser_scroll` | not destructive | Scroll by screens; returns a screenshot |
| `browser_key` | not destructive | Press one key that never types text; returns a screenshot |
| `browser_rules` | not destructive | Sam's browser rules as they stand |

No tool is labelled destructive or read-only, the Vercel for CV way (Sam, 2026-12-11): claude.ai stops destructive tools even under Always allow, and stops read-only tools on custom connectors too ([anthropics/claude-ai-mcp#1223](https://github.com/anthropics/claude-ai-mcp/issues/1223)).

Every tool but `machines` and `job` takes an optional `machine`. Without one, the first live machine that has what the job needs does it, in the order set by `PRIORITY`. A tool waits up to `wait_seconds` (default 20, max 28) and then returns the `job_id` of a job still running.

## The gate

- **No shell, except run in its sandbox.** Every other skill takes typed parameters and the agent runs a fixed program with a fixed argument list (`spawn`, `shell: false`). `pull` is `git pull --ff-only`: a repo with local commits or a split history stops and says so, and nothing is merged.
- **Three roots.** Paths start with a tilde and sit inside `~/Dropbox/Claude`, `~/source` or `~/.claude` ([src/paths.ts](src/paths.ts)). The Worker checks a request before sending it, and the agent checks it again before running it, resolving links, so a symlink out of a root is refused too.
- **read never opens a secret** (Sam, 2026-12-11). It refuses any file git ignores (`git check-ignore` on the machine, so `.env` files in every repo are covered), anything inside `.git`, and secret names wherever they are: `.credentials.json`, `.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa`/`id_ed25519`/`id_ecdsa`/`id_dsa`, `.netrc`, `.git-credentials`, `.npmrc`, `.pypirc`. Names are checked by the Worker on the path asked for, and by the agent on the real path after links are followed. `list` still shows the names. If git can't run, read refuses rather than skip the check.
- **Every step logged, by two writers, neither of them voice.** The hub records each request, the check, the machine it went to, and each step the agent reports. The agent writes each step to `vorhand-log-<machine>.jsonl` in the root of Sam's Dropbox. That's one file per machine, because two machines appending to one Dropbox file make conflicted copies. Voice reads the steps through `job`; db4cv can't reach the root, so voice can't change the log.
- **Who can call it.** Sign-in goes through Dropbox with the same app as db4cv, and only `ALLOWED_ACCOUNT_ID` gets in. Nothing from Dropbox is kept.
- **Who can connect as a machine.** A machine enrolls once with `ENROLL_KEY` and gets its own secret. The hub keeps only the secret's SHA-256. Re-enrolling a name replaces its secret.

## run and its sandbox

`run` takes any command, as typed in a terminal (Sam, 2026-12-20: parity with Vercel for CV's run, in a locked-down sandbox). It goes only to a Linux machine whose agent finds `bwrap` (bubblewrap): `programs.sandbox` in `machines`. Windows never has it. Each command runs in a fresh bubblewrap sandbox ([agent/sandbox.ts](agent/sandbox.ts)) that sees:

- the system read-only (`/usr`, `/etc`, the links into `/usr`), its own `/proc`, `/dev` and an empty `/tmp`, and the network
- an empty home, gone when the command ends, plus `~/.gitconfig` and Playwright's browsers read-only, and an npm cache of its own (`~/.cache/vorhand-npm`)
- `~/source`, `~/.claude` and `~/Dropbox/Claude`, writable, at their `~` paths and their real ones

Nothing else: not the rest of home (`~/.ssh`, `~/.config`, the agent's own secret), not the rest of Dropbox (the enroll key), not Windows (`/mnt/c` holds only the empty path to `Dropbox/Claude`). Inside the three folders:

- **Hidden:** `~/.claude/.credentials.json`, `~/.claude/backups`, and every file with a secret name (as for `read`, plus `.dev.vars`): they can't be opened or changed. The agent finds them by scanning each folder in the background, at most a minute old; only its first run waits for a scan.
- **Read-only**, because they make code run later as Sam outside the sandbox: `~/.claude` `settings.json`, `settings.local.json`, `hooks/`, `.mcp.json`, `plugins/` and `mcp-servers/`; every repo's `.git/hooks` and `.git/config`; and the agent's own folder. `CLAUDE.md`, `commands/`, `skills/` and `agents/` stay writable (Sam, 2026-12-20).
- **Not locked:** `package.json` scripts. Locking them would stop normal work (Sam knows, 2026-12-20).

No sudo: bubblewrap stops any gain in privileges. `git push` has no credentials. `timeout_seconds` (default 600, at most 3600) stops the whole sandbox. Output keeps the last 60,000 characters of each stream, and while a command runs the agent sends its output so far every 5 seconds, so `job` shows it.

The machine needs bubblewrap once: `sudo apt install bubblewrap`.

## The browser

Claude's browser is a Chromium profile kept for Claude only (Sam, 2026-12-19; the record is `/Claude/VÖRHAND/browser-permissions.md`). Sam signs in there once to the sites he wants Claude to see signed in. It runs on Windows, next to Sam's desktop, driven by the agent over the DevTools Protocol ([agent/browser.ts](agent/browser.ts), [agent/cdp.ts](agent/cdp.ts)), with no dependencies. It is never the desktop app's built-in browser, so that app's "Claude wants to use the browser" card never comes up.

The rules ([src/browser-rules.ts](src/browser-rules.ts)):

- **Reading is open** on every site. Never Sam's own network or machines (localhost, 192.168.x, his router), and only http and https.
- **Typing is never allowed.** There is no typing tool. `browser_key` presses only Escape, Tab, Space, the arrows, PageUp/PageDown and Home/End, never Enter (it submits forms), and refuses anything but Tab and Escape while a text box has the keyboard. Password saving and autofill are off in the profile, so no click fills anything in.
- **Clicking**, and keys, only on domains Sam allowed. A click is judged by the frame under the point, followed into frames from other sites, not by the page around it: a payment frame on an allowed site still gets the payment site's rule.
- **Query string keys**: each domain allows only the keys Sam set (youtube.com: `v`, `t`); a new domain allows none. `browser_goto` refuses an address with other keys. A page a click leads to, in the page, the clicked frame or a new tab, is checked before it loads; one with keys its domain doesn't allow is blocked, and so is a form sent to a domain Claude can't click.
- **Asking Sam.** A refusal about a site Sam hasn't decided on carries `ask_sam`, a link to his settings page at `/browser`, opened on the question in his terms: the page, the frame on it, and the domain. His answer is saved, so he's never asked the same thing twice.
- **Only Sam changes the rules**, on that page, behind the same Dropbox sign-in (`ALLOWED_ACCOUNT_ID`), with a 30-day session cookie. No MCP tool changes them, so a page can't talk Claude into allowing itself. The page's sign-in reuses the `/callback` redirect already registered for the connector.

The hub checks every browser request with the rules first (`goto`'s address), then sends the rules with the job, and the agent checks again against the page it really sees. Screenshots are JPEGs kept under their own key in the hub, not in the job.

Known limits: scripts on a page Claude may click can still send requests of their own after a click; only page loads are checked. A public name that resolves to an address on Sam's network isn't caught.

## The agent

[agent/agent.ts](agent/agent.ts), plain Node 24 with no dependencies, run straight from this repo (Node strips the types). It connects to `/agent/connect` with `Authorization: Bearer <name>:<secret>`, sends `hello` with what the machine has, pings every 20 seconds and reconnects with backoff. Between messages the Durable Object hibernates; Cloudflare answers the pings without waking it.

- Name: the machine's hostname, lowercased (`Sams-Yoga` is `sams-yoga`). `VORHAND_NAME` overrides it.
- Dropbox: `VORHAND_DROPBOX`, else `~/Dropbox`, else under WSL `/mnt/c/Users/$USER/Dropbox`. `~/source` and `~/.claude` are in the home folder the agent runs in.
- Config: `~/.config/vorhand/agent.json` (`url`, `name`, `secret`), mode 600. `VORHAND_CONFIG` overrides the path.

Set up a machine:

```
cd ~/source/claude-voice/hands4cv
node agent/agent.ts enroll    # reads the key from ~/Dropbox/.vorhand-enroll-key
node agent/agent.ts           # stays running
```

On Windows it runs in WSL, started at login by Task Scheduler.

The browser needs a second agent on Windows itself, because WSL can't reach a Windows browser. It needs Node 24 for Windows. From a Windows terminal, in a checkout of this repo:

```
cd hands4cv
node agent\agent.ts enroll    # enrolls as <hostname>-win, e.g. samsyogabook-win
node agent\agent.ts
```

It finds Brave, then Chrome, then Edge (`VORHAND_BROWSER` overrides), keeps the profile in `%LOCALAPPDATA%\VORHAND\browser-profile` (`VORHAND_BROWSER_PROFILE`), and talks to it on 127.0.0.1 port 9333 (`VORHAND_BROWSER_PORT`). The browser starts on the first browser job. Browser jobs go to the first live machine that reports `browser`.

## Develop

From `hands4cv/`:

```
npm install
npm test            # vitest: paths, skills, hub, MCP endpoint, settings, the agent against a real git repo, and the browser driver against a real headless Chromium (CHROMIUM=<binary>; skipped without one)
npm run typecheck   # the Worker, then the agent
```

End to end on one machine, with a real agent and no sign-in: `npx wrangler dev -c tests/e2e/wrangler.jsonc --port 8799` serves the Worker plus `/test/machines`, `/test/dispatch` and `/test/job`. Enroll an agent against `http://localhost:8799` with `VORHAND_URL`, `VORHAND_CONFIG` and `VORHAND_DROPBOX` pointing at scratch files. That config is for local runs only and is never deployed.

## Deploy

**Nothing goes live until it's pushed to GitHub**, and only on Sam's say-so. Deploy from a clean tree level with `origin`.

1. The KV namespace exists: `HANDS_MCP_OAUTH_KV`, its id in `wrangler.jsonc` (made 2026-12-11).
2. In the Dropbox app db4cv uses (https://www.dropbox.com/developers/apps), add the redirect URI `https://hands-mcp.samfreeman55.workers.dev/callback`.
3. Set the secrets with `npx wrangler secret put`: `DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET`, `ALLOWED_ACCOUNT_ID` (the same `dbid:` as db4cv), and `ENROLL_KEY`. Put the same `ENROLL_KEY` in `~/Dropbox/.vorhand-enroll-key`.
4. Deploy: `npx wrangler deploy`.
5. Enroll and start the agent on each machine.
6. In claude.ai: **Customize > Connectors > Add custom connector**, URL `https://hands-mcp.samfreeman55.workers.dev/mcp`. Set its tools to Always allow.
