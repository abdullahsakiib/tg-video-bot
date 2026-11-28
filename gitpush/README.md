# GITPUSH v3

Drag a folder / files / ZIP → see exactly what changed → push **only that** in **one commit**.
100% in the browser. No backend, no stored token, nothing to keep awake.

## Why it's fast
- Hashes every file locally (same as `git hash-object`) and compares with the repo → unchanged files are never uploaded.
- Text files ≤ 1 MB go **inline in the tree call** (zero blob requests). Binary/large files upload in parallel (3 / 6 / 12 lanes).
- Browser → GitHub directly. No Render middle-hop, no base64 round trip through a server.

## Control
- Diff review (new / modified / deleted / unchanged / ignored) with per-file checkboxes and search
- Commit to branch, new branch, or new branch + Pull Request
- Folder inside repo, `.gitignore` support, junk skipping, Mirror mode (delete what you removed)
- Secret guard: `.env`, private keys, tokens are flagged and unchecked by default
- Cancel anytime, auto-retry + rate-limit waits, rebase if the branch moved, one-click Undo
- Create new repo, works with empty repos, keeps executable bit for `.sh`

## Security model
Each person uses **their own** fine-grained token (Contents: Read and write). It is kept in sessionStorage
(or localStorage if "Remember" is ticked) and a CSP only allows requests to `api.github.com`.

## Deploy
Any static host: Render (`render.yaml`), Vercel, Netlify, GitHub Pages, Cloudflare Pages. Or locally:
`python3 -m http.server 8000` → http://localhost:8000

## Tests
`node tests/core.test.js` · `npm i -D playwright && node tests/e2e.js` (mock GitHub, no network)
