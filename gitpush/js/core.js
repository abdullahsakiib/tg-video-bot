/* GITPUSH core — pure logic (no DOM). Works in browser (window.GPCore) and Node (tests). */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.GPCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const enc = new TextEncoder();
  const textDec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }); // ignoreBOM:true = KEEP the BOM bytes

  const LIMITS = {
    BLOB_MAX: 100 * 1024 * 1024,      // GitHub hard limit per blob
    WARN_BIG: 50 * 1024 * 1024,
    INLINE_MAX: 1024 * 1024,          // text files up to 1MB go inline in the tree call (no blob request)
    TREE_BODY_MAX: 3.5 * 1024 * 1024, // max inline bytes per create-tree request
    TREE_ENTRIES_MAX: 1000,
  };

  /* ---------- hashing (identical to `git hash-object`) ---------- */
  const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

  async function gitBlobSha(bytes) {
    const subtle = (globalThis.crypto || {}).subtle;
    if (!subtle) throw new Error("This page must be opened over https:// or localhost (needed for hashing).");
    const head = enc.encode("blob " + bytes.byteLength + "\0");
    const all = new Uint8Array(head.length + bytes.byteLength);
    all.set(head, 0);
    all.set(bytes, head.length);
    return hex(await subtle.digest("SHA-1", all));
  }

  function tryText(bytes) {
    try {
      const s = textDec.decode(bytes);
      return s.indexOf("\u0000") >= 0 ? null : s;
    } catch (_) {
      return null;
    }
  }

  function toB64(bytes) {
    let s = "";
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    return btoa(s);
  }

  /* ---------- paths ---------- */
  function normalizePath(p) {
    return String(p || "").replace(/\\/g, "/").split("/").filter((s) => s && s !== ".").join("/");
  }
  function normalizePrefix(p) {
    const n = normalizePath(p);
    if (n.split("/").includes("..")) throw new Error("Folder path cannot contain '..'");
    return n;
  }
  function joinPath(prefix, rel) {
    return prefix ? prefix + "/" + rel : rel;
  }
  function isBadRepoPath(p) {
    if (!p || p.length > 800) return "path too long or empty";
    const segs = p.split("/");
    if (segs.includes("..")) return "contains '..'";
    if (segs.some((s) => s.toLowerCase() === ".git")) return "contains a .git folder";
    return null;
  }

  /* If every file shares the same first folder (user dropped one folder), strip it. */
  function stripCommonRoot(paths) {
    if (!paths.length) return paths;
    const first = paths[0].split("/")[0];
    const ok = paths.every((p) => p.includes("/") && p.split("/")[0] === first);
    return ok ? paths.map((p) => p.slice(first.length + 1)) : paths;
  }

  /* ---------- ignore rules ---------- */
  const ALWAYS_IGNORE = [".git/", ".DS_Store", "Thumbs.db", "desktop.ini", "__MACOSX/", "._*"].join("\n");
  const SMART_IGNORE = [
    "node_modules/", "__pycache__/", "*.pyc", ".venv/", "venv/", ".idea/", ".gradle/",
    ".pytest_cache/", ".mypy_cache/", ".next/cache/", "*.log", "*.tmp", ".cache/", "coverage/",
  ].join("\n");

  function globToRegex(glob) {
    let out = "";
    for (let i = 0; i < glob.length; i++) {
      const c = glob[i];
      if (c === "*") {
        if (glob[i + 1] === "*") {
          if (glob[i + 2] === "/") { out += "(?:.*/)?"; i += 2; }
          else { out += ".*"; i += 1; }
        } else out += "[^/]*";
      } else if (c === "?") out += "[^/]";
      else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    return out;
  }

  function compileIgnore(...texts) {
    const rules = [];
    for (const text of texts) {
      for (let line of String(text || "").split(/\r?\n/)) {
        line = line.replace(/\s+$/, "");
        if (!line || line.startsWith("#")) continue;
        let neg = false;
        if (line.startsWith("!")) { neg = true; line = line.slice(1); }
        let dirOnly = false;
        if (line.endsWith("/")) { dirOnly = true; line = line.slice(0, -1); }
        const anchored = line.includes("/");
        if (line.startsWith("/")) line = line.slice(1);
        if (!line) continue;
        const src = globToRegex(line);
        rules.push({ neg, dirOnly, re: new RegExp(anchored ? "^" + src + "$" : "^(?:.*/)?" + src + "$") });
      }
    }
    return function isIgnored(path) {
      const segs = path.split("/");
      for (let i = 1; i <= segs.length; i++) {
        const cand = segs.slice(0, i).join("/");
        const isDir = i < segs.length;
        let ignored = false;
        for (const r of rules) {
          if (r.dirOnly && !isDir) continue;
          if (r.re.test(cand)) ignored = !r.neg;
        }
        if (ignored) return true; // parent excluded => children excluded
      }
      return false;
    };
  }

  /* ---------- secret guard ---------- */
  const SECRET_NAME = /(^|\/)(\.env(\.[^/]+)?|id_rsa|id_ed25519|id_ecdsa|[^/]+\.pem|[^/]+\.p12|[^/]+\.pfx|credentials\.json|service-?account[^/]*\.json)$/i;
  const SAFE_ENV = /\.(example|sample|template|dist)$/i;
  const SECRET_PATTERNS = [
    [/ghp_[A-Za-z0-9]{36}/, "GitHub token"],
    [/github_pat_[A-Za-z0-9_]{40,}/, "GitHub fine-grained token"],
    [/AKIA[0-9A-Z]{16}/, "AWS access key"],
    [/-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY(?: BLOCK)?-----/, "Private key"],
    [/sk-ant-[A-Za-z0-9_-]{20,}/, "Anthropic API key"],
    [/sk-[A-Za-z0-9]{32,}/, "API secret key"],
    [/xox[baprs]-[A-Za-z0-9-]{10,}/, "Slack token"],
    [/AIza[0-9A-Za-z_-]{35}/, "Google API key"],
  ];

  function scanSecrets(path, text) {
    const found = [];
    if (SECRET_NAME.test(path) && !SAFE_ENV.test(path)) found.push("Secret-looking file name");
    if (text && text.length < 2 * 1024 * 1024) {
      for (const [re, label] of SECRET_PATTERNS) if (re.test(text)) found.push(label);
    }
    return found;
  }

  /* ---------- diff (like `git status`) ---------- */
  // local:  [{ path, sha }]   remote: Map(path -> { sha, mode })
  function computeDiff(local, remote, { prefix = "", mirror = false, remoteTruncated = false } = {}) {
    const out = { added: [], modified: [], unchanged: [], deleted: [] };
    const seen = new Set();
    for (const f of local) {
      const full = joinPath(prefix, f.path);
      seen.add(full);
      const r = remote.get(full);
      if (!r) out.added.push(f);
      else if (r.sha !== f.sha) out.modified.push(f);
      else out.unchanged.push(f);
    }
    if (mirror && !remoteTruncated) {
      const pre = prefix ? prefix + "/" : "";
      for (const [p, r] of remote) {
        if (r.type && r.type !== "blob") continue;
        if (pre && !p.startsWith(pre)) continue;
        if (!seen.has(p)) out.deleted.push({ path: p.slice(pre.length), full: p, sha: r.sha });
      }
    }
    return out;
  }

  /* ---------- tree entry building ---------- */
  function modeFor(fullPath, existing) {
    if (existing && (existing.mode === "100755" || existing.mode === "100644")) return existing.mode;
    return /(^|\/)(gradlew|[^/]+\.(sh|bash))$/.test(fullPath) ? "100755" : "100644";
  }

  // entries: [{path, mode, type, sha?|content?|sha:null}] -> chunks respecting size limits
  function chunkEntries(entries) {
    const chunks = [];
    let cur = [], size = 0;
    for (const e of entries) {
      const sz = e.content ? e.content.length : 0;
      if (cur.length && (cur.length >= LIMITS.TREE_ENTRIES_MAX || size + sz > LIMITS.TREE_BODY_MAX)) {
        chunks.push(cur); cur = []; size = 0;
      }
      cur.push(e); size += sz;
    }
    if (cur.length) chunks.push(cur);
    return chunks;
  }

  /* ---------- helpers ---------- */
  function formatBytes(b) {
    if (b == null) return "—";
    if (b < 1024) return b + " B";
    if (b < 1048576) return (b / 1024).toFixed(1) + " KB";
    if (b < 1073741824) return (b / 1048576).toFixed(1) + " MB";
    return (b / 1073741824).toFixed(2) + " GB";
  }

  function abortError() {
    const e = new Error("Cancelled");
    e.name = "AbortError";
    return e;
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) return reject(abortError());
      const t = setTimeout(resolve, ms);
      if (signal) signal.addEventListener("abort", () => { clearTimeout(t); reject(abortError()); }, { once: true });
    });
  }

  async function runPool(items, limit, worker, signal) {
    let next = 0, firstErr = null;
    const results = new Array(items.length);
    async function lane() {
      for (;;) {
        if (signal && signal.aborted) throw abortError();
        if (firstErr) return;
        const idx = next++;
        if (idx >= items.length) return;
        try { results[idx] = await worker(items[idx], idx); }
        catch (e) { if (!firstErr) firstErr = e; return; }
      }
    }
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
    if (firstErr) throw firstErr;
    return results;
  }

  return {
    LIMITS, ALWAYS_IGNORE, SMART_IGNORE,
    gitBlobSha, tryText, toB64,
    normalizePath, normalizePrefix, joinPath, isBadRepoPath, stripCommonRoot,
    compileIgnore, scanSecrets, computeDiff, modeFor, chunkEntries,
    formatBytes, abortError, sleep, runPool,
  };
});
