// Minimal in-memory GitHub Git-Data API used by e2e.js (no network needed).
const crypto = require("crypto");
const sha1 = (b) => crypto.createHash("sha1").update(b).digest("hex");
const blobSha = (buf) => sha1(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf]));

function createMock({ repoName = "me/demo", empty = false } = {}) {
  const S = {
    blobs: new Map(), trees: new Map(), commits: new Map(), refs: new Map(), prs: [],
    calls: [], defaultBranch: "main", repoName,
  };
  const putBlob = (buf) => { const s = blobSha(buf); S.blobs.set(s, buf); return s; };
  const putTree = (flat) => {
    const obj = {}; for (const k of [...flat.keys()].sort()) obj[k] = flat.get(k);
    const s = sha1(JSON.stringify(obj)); S.trees.set(s, new Map(flat)); return s;
  };
  let n = 0;
  const putCommit = (tree, parents, message) => { const s = sha1(`c${n++}${tree}${parents}${message}`); S.commits.set(s, { sha: s, tree: { sha: tree }, parents: parents.map((p) => ({ sha: p })), message }); return s; };
  S.files = (branch = "main") => { // path -> Buffer
    const ref = S.refs.get(branch); if (!ref) return null;
    const flat = S.trees.get(S.commits.get(ref).tree.sha); const out = {};
    for (const [p, v] of flat) out[p] = { buf: S.blobs.get(v.sha), mode: v.mode, sha: v.sha };
    return out;
  };

  if (!empty) {
    const t = putTree(new Map([["README.md", { mode: "100644", sha: putBlob(Buffer.from("# demo\n")) }]]));
    S.refs.set("main", putCommit(t, [], "init"));
  }

  const json = (status, body, extra = {}) => ({
    status, contentType: "application/json",
    headers: { "access-control-allow-origin": "*", "access-control-expose-headers": "*", "x-ratelimit-remaining": "4990", "x-ratelimit-limit": "5000", ...extra },
    body: JSON.stringify(body),
  });

  S.handler = async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS")
      return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" } });
    const u = new URL(req.url()); const p = u.pathname; const m = req.method();
    const body = req.postData() ? JSON.parse(req.postData()) : null;
    S.calls.push(`${m} ${p}`);
    const R = `/repos/${S.repoName}`;
    let x;
    if (p === "/user") return route.fulfill(json(200, { login: "me", avatar_url: "data:image/gif;base64,R0lGODlhAQABAAAAACw=" }));
    if (p === "/user/repos" && m === "GET") return route.fulfill(json(200, [{ full_name: S.repoName, private: true, default_branch: S.defaultBranch }]));
    if (p === `${R}/branches`) return route.fulfill(json(200, [...S.refs.keys()].map((name) => ({ name }))));
    if ((x = p.match(new RegExp(`^${R}/git/ref/heads/(.+)$`)))) {
      const r = S.refs.get(decodeURIComponent(x[1])); return route.fulfill(r ? json(200, { object: { sha: r } }) : json(404, { message: "Not Found" }));
    }
    if ((x = p.match(new RegExp(`^${R}/git/commits/(\\w+)$`)))) return route.fulfill(json(200, S.commits.get(x[1])));
    if ((x = p.match(new RegExp(`^${R}/git/trees/(\\w+)$`)))) {
      const flat = S.trees.get(x[1]);
      return route.fulfill(json(200, { sha: x[1], truncated: false, tree: [...flat].map(([path, v]) => ({ path, mode: v.mode, type: "blob", sha: v.sha })) }));
    }
    if (p === `${R}/git/blobs` && m === "POST") {
      if (S.refs.size === 0) return route.fulfill(json(409, { message: "Git Repository is empty." }));
      return route.fulfill(json(201, { sha: putBlob(Buffer.from(body.content, "base64")) }));
    }
    if (p === `${R}/git/trees` && m === "POST") {
      const flat = new Map(S.trees.get(body.base_tree));
      for (const e of body.tree) {
        if (e.sha === null) flat.delete(e.path);
        else if (e.content !== undefined) flat.set(e.path, { mode: e.mode, sha: putBlob(Buffer.from(e.content, "utf8")) });
        else flat.set(e.path, { mode: e.mode, sha: e.sha });
      }
      return route.fulfill(json(201, { sha: putTree(flat) }));
    }
    if (p === `${R}/git/commits` && m === "POST") return route.fulfill(json(201, { sha: putCommit(body.tree, body.parents, body.message) }));
    if (p === `${R}/git/refs` && m === "POST") { S.refs.set(body.ref.replace("refs/heads/", ""), body.sha); return route.fulfill(json(201, {})); }
    if ((x = p.match(new RegExp(`^${R}/git/refs/heads/(.+)$`)))) {
      const b = decodeURIComponent(x[1]);
      if (m === "PATCH") {
        const cur = S.refs.get(b);
        if (!body.force) { // fast-forward check
          let c = body.sha, ok = false; while (c) { if (c === cur) { ok = true; break; } const cm = S.commits.get(c); c = cm.parents[0] && cm.parents[0].sha; }
          if (!ok) return route.fulfill(json(422, { message: "Update is not a fast forward" }));
        }
        S.refs.set(b, body.sha); return route.fulfill(json(200, {}));
      }
      if (m === "DELETE") { S.refs.delete(b); return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } }); }
    }
    if ((x = p.match(new RegExp(`^${R}/contents/(.+)$`))) && m === "PUT") {
      const path = decodeURIComponent(x[1]);
      const flat = S.refs.size ? new Map(S.trees.get(S.commits.get(S.refs.get(S.defaultBranch)).tree.sha)) : new Map();
      flat.set(path, { mode: "100644", sha: putBlob(Buffer.from(body.content, "base64")) });
      const parents = S.refs.size ? [S.refs.get(S.defaultBranch)] : [];
      S.refs.set(S.defaultBranch, putCommit(putTree(flat), parents, body.message));
      return route.fulfill(json(201, {}));
    }
    if (p === `${R}/pulls` && m === "POST") { S.prs.push(body); return route.fulfill(json(201, { number: S.prs.length, html_url: "https://github.com/x/pull/1" })); }
    return route.fulfill(json(404, { message: "mock: no route " + m + " " + p }));
  };
  return S;
}
module.exports = { createMock, blobSha };
