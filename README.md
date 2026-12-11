# claude-voice

Remote MCP servers that give Claude voice its hands, on every surface, with no machine behind it.

- **db4cv**: Dropbox, scoped to `/Claude`. Verbatim reads and rev-safe edits. Cloudflare Workers. Moved here from claude-home's `mcp-servers/dropbox/`.
- **shared**: plain TypeScript both servers import: the Dropbox client, token refresh, scope.
- **gh4cv**: git and GitHub. Real working copies in Dropbox under `/Claude/repos`, plus the GitHub API. Vercel. (Not built yet.)
- **vercel4cv** (Vercel for CV): drives VÖRHAND, the `vorhand` Vercel sandbox, with tool labels we set so voice doesn't stop for approval. Cloudflare Workers.
- **hands4cv** (Hands for CV): runs typed skills (`about`, `git`) on Sam's own machines, through an agent on each that keeps a connection open to the Worker. Every step logged. Cloudflare Workers.
- **probe**: a throwaway check of whether a real git binary runs in a Vercel function.

The agreed design is in [docs/design.md](docs/design.md).

Work happens on `dev`. A merge to `main` deploys whichever server it touches.
