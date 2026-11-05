# gh4cv

Claude voice's git and GitHub: a remote MCP that replaces the official GitHub connector. The design is in [../docs/design.md](../docs/design.md).

Status: the first API tools, tested against an in-memory fake GitHub. There's no hosting, OAuth or working-copy support yet.

## Tools so far

| Tool | What it does |
|---|---|
| `read_files` | Reads files verbatim from one commit, with each file's blob SHA. Binary files come back base64. |
| `get_tree` | Lists a repo or one directory at a ref. |
| `compare` | Compares two refs: status, commits and changed files. |
| `edit_file` | Replaces a string that must match exactly once, inserts at a line, or appends, then commits. Fails on a stale blob SHA. |
| `commit_changes` | Applies adds, modifies, deletes and renames in one atomic commit. Fails if the branch head moved. |

Every commit gets the Claude voice trailer, and nothing is ever committed to a protected branch (`main`).

## Develop

From `gh4cv/`:

```
npm install
npm test
npm run typecheck
```
