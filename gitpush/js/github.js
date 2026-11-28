/* GITPUSH — tiny GitHub REST client (browser talks to api.github.com directly) */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./core.js"));
  else root.GPGitHub = factory(root.GPCore);
})(typeof self !== "undefined" ? self : this, function (Core) {
  "use strict";

  class GHError extends Error {
    constructor(status, message, data) {
      super(message);
      this.name = "GHError";
      this.status = status;
      this.data = data;
    }
  }

  const enc = (s) => s.split("/").map(encodeURIComponent).join("/");

  class GitHub {
    constructor(token, hooks = {}, base = "https://api.github.com") {
      this.token = token;
      this.hooks = hooks;
      this.base = base;
      this.rate = { remaining: null, limit: null };
    }

    async req(method, path, body, { signal, retries = 4 } = {}) {
      let attempt = 0;
      for (;;) {
        let res;
        try {
          res = await fetch(this.base + path, {
            method, signal,
            headers: Object.assign(
              {
                Authorization: "Bearer " + this.token,
                Accept: "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
              },
              body !== undefined ? { "Content-Type": "application/json" } : {}
            ),
            body: body !== undefined ? JSON.stringify(body) : undefined,
          });
        } catch (e) {
          if (e.name === "AbortError") throw e;
          if (attempt++ < retries) { await Core.sleep(500 * 2 ** attempt, signal); continue; }
          throw new GHError(0, "Network error — check your internet connection.");
        }

        const rem = res.headers.get("x-ratelimit-remaining");
        if (rem !== null) {
          this.rate = { remaining: +rem, limit: +res.headers.get("x-ratelimit-limit") || null };
          if (this.hooks.onRate) this.hooks.onRate(this.rate);
        }
        if (res.ok) return res.status === 204 ? null : await res.json();

        let data = null;
        try { data = await res.json(); } catch (_) {}
        const msg = (data && data.message) || res.statusText || "GitHub error";
        const retryAfter = +res.headers.get("retry-after") || 0;
        const limited =
          (res.status === 403 || res.status === 429) &&
          (retryAfter || /rate limit|abuse|secondary/i.test(msg) || rem === "0");

        if ((limited || res.status >= 500) && attempt < retries + 1) {
          attempt++;
          let wait = Math.min(500 * 2 ** attempt, 8000);
          if (retryAfter) wait = retryAfter * 1000;
          else if (limited && rem === "0") {
            const reset = +res.headers.get("x-ratelimit-reset") || 0;
            wait = Math.max(1000, reset * 1000 - Date.now() + 500);
            if (wait > 90000)
              throw new GHError(res.status, "GitHub rate limit reached. Try again at " + new Date(reset * 1000).toLocaleTimeString() + ".");
          }
          if (wait > 90000) wait = 90000;
          if (this.hooks.onWait) this.hooks.onWait(wait, msg);
          await Core.sleep(wait, signal);
          continue;
        }
        throw new GHError(res.status, friendly(res.status, msg), data);
      }
    }

    /* account */
    user(opts) { return this.req("GET", "/user", undefined, opts); }
    async repos(opts) {
      const all = [];
      for (let page = 1; page <= 30; page++) {
        const r = await this.req("GET", `/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member&page=${page}`, undefined, opts);
        all.push(...r);
        if (r.length < 100) break;
      }
      return all;
    }
    createRepo(name, isPrivate, opts) {
      return this.req("POST", "/user/repos", { name, private: !!isPrivate, auto_init: false }, opts);
    }

    /* repo data */
    branches(repo, opts) { return this.req("GET", `/repos/${repo}/branches?per_page=100`, undefined, opts); }
    getRef(repo, branch, opts) { return this.req("GET", `/repos/${repo}/git/ref/heads/${enc(branch)}`, undefined, opts); }
    getCommit(repo, sha, opts) { return this.req("GET", `/repos/${repo}/git/commits/${sha}`, undefined, opts); }
    getTree(repo, sha, opts) { return this.req("GET", `/repos/${repo}/git/trees/${sha}?recursive=1`, undefined, opts); }

    /* writes */
    createBlob(repo, b64, opts) { return this.req("POST", `/repos/${repo}/git/blobs`, { content: b64, encoding: "base64" }, opts); }
    createTree(repo, baseTree, tree, opts) { return this.req("POST", `/repos/${repo}/git/trees`, { base_tree: baseTree, tree }, opts); }
    createCommit(repo, message, tree, parents, opts) { return this.req("POST", `/repos/${repo}/git/commits`, { message, tree, parents }, opts); }
    updateRef(repo, branch, sha, force, opts) { return this.req("PATCH", `/repos/${repo}/git/refs/heads/${enc(branch)}`, { sha, force: !!force }, opts); }
    createRef(repo, branch, sha, opts) { return this.req("POST", `/repos/${repo}/git/refs`, { ref: "refs/heads/" + branch, sha }, opts); }
    deleteRef(repo, branch, opts) { return this.req("DELETE", `/repos/${repo}/git/refs/heads/${enc(branch)}`, undefined, opts); }
    createPR(repo, head, base, title, body, opts) { return this.req("POST", `/repos/${repo}/pulls`, { head, base, title, body }, opts); }
    putContents(repo, path, b64, message, opts) { return this.req("PUT", `/repos/${repo}/contents/${enc(path)}`, { message, content: b64 }, opts); }
  }

  function friendly(status, msg) {
    if (status === 401) return "Token is invalid or expired. Please sign in again.";
    if (status === 403) return msg + " — your token may lack 'Contents: Read & write' permission for this repo.";
    if (status === 404) return "Not found — the repo/branch doesn't exist or your token has no access to it.";
    if (status === 422) return msg;
    return msg;
  }

  return { GitHub, GHError };
});
