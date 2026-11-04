# claude-voice design

Agreed on 2026-11-04 in a grill between Sam and Claude Code, from the gh4cv spec CV relayed on 2026-11-03. Nothing here is built yet except the git probe (`probe/`).

## Goal

From voice alone, anywhere, Claude can read, edit, branch, commit, push, open and merge PRs, and run CI on Sam's GitHub repos, with the same results Claude Code gets. Claude voice (CV) can only reach remote connectors, so everything runs in the cloud.

Two servers make that possible:

- **db4cv** is CV's hands on files: the Dropbox MCP, scoped to `/Claude`. It already exists and moves into this repo from claude-home.
- **gh4cv** is CV's git and GitHub: a remote MCP that replaces the official GitHub connector everywhere.

## Repo layout

```
claude-voice/
├── shared/   plain .ts shared by both servers: Dropbox client, token refresh, scope
├── db4cv/    Cloudflare Worker
├── gh4cv/    Vercel project
├── probe/    throwaway: does a real git binary run on Vercel?
└── docs/
```

`shared/` is plain TypeScript, imported by relative path. It is not a package, and it must not import anything platform-specific: no Node `fs`, nothing Cloudflare-only.

The repo is public. No secret, token or account ID is ever committed. They live in Vercel and Cloudflare settings, and live-test credentials go in a gitignored `.env.local`.

## Hosting and deploys

| | db4cv | gh4cv |
|---|---|---|
| Platform | Cloudflare Workers, Free plan | Vercel Hobby |
| Why | Each call makes one or two Dropbox requests | Free Cloudflare caps a request at 50 subrequests and 10 ms CPU; Vercel has no subrequest cap and long function durations |
| Deploys | Workers Builds, on merge to `main` | Vercel Git integration, on merge to `main` |
| Watches | `db4cv/`, `shared/` | `gh4cv/`, `shared/` |

- Work happens on `dev`. A merge to `main` is the deploy button.
- A change to `shared/` deploys both servers in the same merge, so they never run different versions of it.
- Preview deployments are off, or no secret is exposed to them. A push to `dev` must never produce a live server that can reach Sam's repos or Dropbox.

## Auth

**claude.ai → gh4cv.** A GitHub OAuth App, following db4cv's OAuth chain, with GitHub as the upstream. That single sign-in also supplies gh4cv's GitHub API token. OAuth App tokens don't expire.

- Exactly one admitted account: samfreeman, matched by numeric GitHub user id, not login. No account configured means nobody gets in.
- Redirect URIs must be https on `claude.ai` or `claude.com`.
- Scopes: `repo`, `workflow` (needed to push changes under `.github/workflows/`), `read:org`, `read:user`. No `delete_repo`.
- Grant storage: a free Redis from the Vercel Marketplace. It replaces db4cv's KV.
- Refresh-token and client-registration lifetimes are unlimited, so the connector never silently dies.

**gh4cv → Dropbox.** The same Dropbox app as db4cv (`DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET`), plus gh4cv's own refresh token. That token is obtained once by hand and stored as a Vercel secret. Dropbox refresh tokens don't expire unless revoked.

## Working copies

- Every working copy lives at `/Claude/repos/<repo-name>`. That's a real git repo in Dropbox, `.git` and all. claude-home goes there too.
- CC makes the first clone on Sam's laptop, straight into `~/Dropbox/Claude/repos/<repo-name>`. After that, only gh4cv runs git there. Local work stays in local clones, such as `~/.claude`.
- gh4cv is scoped to `/Claude/repos`. Repo discovery walks up from any path the way git does, stops at `/Claude/repos`, and fails if it finds no `.git`.
- db4cv refuses any write to a path named `.git` or inside one, whether it's a folder or the file form used by worktrees and submodules. That covers `create_file`, `overwrite`, the edit tools, and `move`, `copy` and `delete` when either end is inside `.git`. Reads are allowed. `.gitignore`, `.gitattributes` and `.github/` are ordinary working-tree files.
- CV edits working-tree files through db4cv. gh4cv owns `.git`.

### One operation, end to end

There's no cache. Dropbox is the store, and every operation starts fresh from it:

1. Take the repo's lock in Redis, so only one gh4cv operation runs per repo at a time.
2. Download the repo folder as one zip (Dropbox `download_zip`) and unpack it into `/tmp`.
3. Run git.
4. Before writing anything, check the rev of every file to be written. A known conflict fails with nothing written.
5. Upload only what changed, in this order: objects, then the working tree, then `index`, `HEAD` and refs last. Until the last step, git still sees the old state.
6. If a write fails partway, put back the files already written and report the failure. If even that fails, report exactly which files are in which state.

Dropbox has no multi-file transactions, so this is the agreed meaning of "no half-written working copies."

### Git engine

The real `git` binary, either the system one or the build bundled by `dugite`, provided `probe/` shows it runs on Vercel with working HTTPS fetch and push. Only if neither works do we fall back to isomorphic-git. With isomorphic-git there's no rebase, merge is limited, and we'd write `diff` ourselves.

## Approval and safety

claude.ai's per-tool approval setting is the gate, and it works in voice. CV has no harness, so anything that must hold is enforced in gh4cv's code or by that setting, never by prompt text.

- **Every tool that creates a commit needs approval.** That includes `commit`, `merge`, `edit_file`, the atomic API `commit`, `revert_commit`, `create_or_update_file`, `delete_file`, `push_files`, `merge_pull_request` and `update_pull_request_branch`.
- **`push` is always allowed,** because every commit it can push was already approved.
- **`pull` is fast-forward only** and always allowed. If the branch has diverged it fails plainly. The separate `merge` tool needs approval.
- **On a rejected push:** report it plainly, then go through `pull` and, if needed, `merge`, with Sam approving the merge commit. gh4cv never retries or routes around a failure on its own.
- **`commit` names every path it commits** in its arguments, and fails if that list doesn't match what's staged. That way the approval prompt shows exactly what's going in. `settings.json` and hooks get no special handling.
- **gh4cv never force-pushes and refuses to push or commit to `main`.** `main` is reached only by `merge_pull_request`, which needs approval.
- **CV and CC both push claude-home's `dev`.** They meet only through GitHub, and whichever pushes second pulls first.

### Commit identity

CV's commits are authored and committed as Sam, and end with:

```
🎙️ Generated with Claude voice via gh4cv

Co-Authored-By: Claude <noreply@anthropic.com>
Co-Authored-By: Sam Freeman <sam.freeman.55@gmail.com>
```

## What each server provides

**db4cv:** its existing tools, unchanged apart from the `.git` write refusal. `fetch`, `str_replace`, `insert`, `append`, `overwrite`, `create_file`, `create_folder`, `move`, `copy` and `delete` cover editing working-tree files.

**gh4cv:**

- **Parity:** every tool the official connector exposes (names as seen on 2026-11-03), except `delete_repository`. That's the one deliberate exception; repo deletion is done by hand or by CC with `gh`. Every read returns file contents inline as plain text, verbatim, with path, ref and blob SHA. Binary files come back as metadata plus base64, flagged as binary. No embedded resources.
- **Working copy:** `pull`, `fetch`, `checkout`/`switch`, `create_branch`, `status`, `diff`, `log`, `commit`, `merge`, `push`. Every operation targets a specific branch, tag or commit.
- **API, no working copy needed:**
  - `read_files`, `get_tree`, `compare`
  - `edit_file`: replace a string that must match exactly once, insert at a line, or append, committed to a branch. Takes the expected blob SHA and fails if it's stale.
  - The atomic `commit`: adds, modifies, deletes and renames in one commit. Takes the expected branch head SHA and fails if the branch moved.
  - `revert_commit`, `create_tag`, `create_release`
- **Actions:** list workflows, trigger `workflow_dispatch` with inputs, list runs, get run status, get job logs as plain text.
- **Dropbox access** goes through `shared/`. It needs three capabilities db4cv doesn't have today: `download_zip`, binary upload with a rev check, and batch delete.

## Tests

- **Unit tests:** fake GitHub and fake Dropbox behind an injected `fetch`, as in db4cv's `tests/fake-dropbox.ts`. Stale SHAs and revs, zero and multiple matches, atomicity, and repo discovery from a deep subfolder.
- **Server tests:** drive the real MCP handler over HTTP.
- **Live tests:** run only against `samfreeman/gh4cv-sandbox`, a private repo with one `workflow_dispatch` workflow and a working copy at `/Claude/repos/gh4cv-sandbox`, plus throwaway repos the `create_repository` test makes. CC deletes those throwaways afterwards. claude-home is never a test target.
- **Must cover:**
  - An HTML round trip with exact byte match.
  - `edit_file` with zero matches, multiple matches and a stale SHA.
  - Multi-change commit atomicity, and rejection of a stale branch head.
  - Switch branch, edit through db4cv, commit, push, then pull a remote change back.
  - Trigger a workflow and read its logs.

## Done

Both servers are deployed and gh4cv is added to claude.ai as a custom connector. From a voice session on Sam's phone, CV can then:

1. Work in `/Claude/repos/claude-home`.
2. Switch to a branch.
3. Edit one line.
4. Commit, then push.
5. Open a PR.
6. See a CI run's result.

After that, `scripts/sync-dropbox.sh` in claude-home is retired, and voice's pointers move from `/Claude/claude-home` to `/Claude/repos/claude-home`.

## Order of work

1. **Probe:** does a real git binary, system or dugite, run on Vercel, write to `/tmp`, and fetch over HTTPS?
2. **Move db4cv** into this repo and split out `shared/`.
3. **Build gh4cv:** API tools first, then working-copy tools.
4. **Set up** the sandbox repo, run the live tests, deploy, add the connector, and do the voice acceptance run.

To verify along the way: `download_zip`'s limits (believed to be 20 GB and 10,000 entries), and whether Workers Builds supports build watch paths.
