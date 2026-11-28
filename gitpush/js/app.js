/* GITPUSH v3 — browser-direct GitHub pusher (no backend) */
(function () {
  "use strict";
  const C = window.GPCore;
  const { GitHub } = window.GPGitHub;
  const $ = (id) => document.getElementById(id);
  const L = C.LIMITS;

  const state = {
    gh: null, user: null,
    repos: [], repo: null, branches: [], branch: "", remote: null, remoteReady: false,
    raw: [], items: [], deleted: [], userSelDel: new Map(),
    tab: "changes", search: "", buildId: 0,
    busy: false, abort: null, uploaded: new Set(),
  };

  /* ---------- small utils ---------- */
  const store = {
    get(k) { try { return sessionStorage.getItem(k) || localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v, persist) { try { (persist ? localStorage : sessionStorage).setItem(k, v); } catch (_) {} },
    del(k) { try { sessionStorage.removeItem(k); localStorage.removeItem(k); } catch (_) {} },
  };
  function el(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === "class") n.className = v;
      else if (k === "text") n.textContent = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v);
    }
    for (const kid of kids) if (kid != null) n.append(kid.nodeType ? kid : document.createTextNode(kid));
    return n;
  }
  let toastT;
  function toast(msg) {
    const t = $("toast"); t.textContent = msg; t.classList.remove("hide");
    clearTimeout(toastT); toastT = setTimeout(() => t.classList.add("hide"), 3500);
  }
  function dialog(title, build, okLabel = "OK") {
    return new Promise((res) => {
      $("dlgTitle").textContent = title; $("dlgBody").replaceChildren(); build($("dlgBody"));
      $("dlgOk").textContent = okLabel; $("dlg").returnValue = ""; $("dlg").showModal();
      $("dlg").addEventListener("close", () => res($("dlg").returnValue === "ok"), { once: true });
    });
  }
  const confirmBox = (title, lines, ok) => dialog(title, (b) => lines.forEach((l) => b.append(el("p", { text: l }))), ok);

  /* ---------- theme ---------- */
  (function () {
    const saved = store.get("gp:theme");
    const t = saved || (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
    document.documentElement.dataset.theme = t;
    $("themeBtn").onclick = () => {
      const n = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = n; store.set("gp:theme", n, true);
    };
  })();

  /* ---------- login ---------- */
  function mkGH(token) {
    return new GitHub(token, {
      onRate: (r) => { const b = $("rateBadge"); b.textContent = `API ${r.remaining}/${r.limit || "?"}`; b.classList.remove("hide"); },
      onWait: (ms, msg) => log(`⏳ GitHub asked us to slow down (${Math.round(ms / 1000)}s): ${msg}`, "w"),
    });
  }
  async function login(token, persist) {
    $("loginErr").classList.add("hide");
    $("loginBtn").disabled = true; $("loginBtn").textContent = "Connecting…";
    try {
      const gh = mkGH(token);
      const user = await gh.user();
      state.gh = gh; state.user = user;
      store.set("gp:token", token, persist);
      $("userImg").src = user.avatar_url; $("userName").textContent = user.login;
      $("userBox").classList.remove("hide");
      $("screenLogin").classList.add("hide"); $("screenApp").classList.remove("hide");
      $("repoNote").textContent = "Loading your repositories…";
      state.repos = await gh.repos();
      renderRepoSelect();
      const last = store.get("gp:lastRepo");
      const pick = state.repos.find((r) => r.full_name === last) || state.repos[0];
      if (pick) { $("repoSel").value = pick.full_name; await selectRepo(pick.full_name); }
      else $("repoNote").textContent = "No repositories found. Create one with ＋ below.";
    } catch (e) {
      state.gh = null;
      $("screenLogin").classList.remove("hide"); $("screenApp").classList.add("hide");
      const m = $("loginErr"); m.textContent = e.message || String(e); m.classList.remove("hide");
      store.del("gp:token");
    } finally { $("loginBtn").disabled = false; $("loginBtn").textContent = "Connect"; }
  }
  $("loginBtn").onclick = () => { const t = $("tokenInput").value.trim(); if (t) login(t, $("rememberTok").checked); };
  $("tokenInput").addEventListener("keydown", (e) => { if (e.key === "Enter") $("loginBtn").click(); });
  $("logoutBtn").onclick = () => { store.del("gp:token"); location.reload(); };

  /* ---------- repos / branches / remote ---------- */
  function renderRepoSelect() {
    const f = $("repoFilter").value.trim().toLowerCase();
    const cur = state.repo ? state.repo.full_name : $("repoSel").value;
    const sel = $("repoSel"); sel.replaceChildren();
    const list = state.repos.filter((r) => !f || r.full_name.toLowerCase().includes(f));
    for (const r of list) sel.append(el("option", { value: r.full_name, text: (r.private ? "🔒 " : "") + r.full_name }));
    if (list.some((r) => r.full_name === cur)) sel.value = cur;
  }
  $("repoFilter").oninput = renderRepoSelect;
  $("repoSel").onchange = () => selectRepo($("repoSel").value);

  async function selectRepo(full) {
    if (state.busy) return;
    const repo = state.repos.find((r) => r.full_name === full);
    if (!repo) return;
    state.repo = repo; store.set("gp:lastRepo", full, true);
    $("repoNote").textContent = "Reading branches…";
    state.remoteReady = false; updatePushBtn();
    try {
      state.branches = await state.gh.branches(full);
    } catch (e) { $("repoNote").textContent = e.message; return; }
    renderBranches(repo.default_branch);
    await loadRemote();
    renderLast();
  }
  function renderBranches(prefer) {
    const bs = $("branchSel"); bs.replaceChildren();
    const empty = state.branches.length === 0;
    if (empty) bs.append(el("option", { value: state.repo.default_branch, text: state.repo.default_branch + " (will be created)" }));
    for (const b of state.branches) bs.append(el("option", { value: b.name, text: b.name }));
    const want = prefer || state.branch;
    bs.value = [...bs.options].some((o) => o.value === want) ? want : bs.options[0].value;
    state.branch = bs.value;
    if (empty) setMode("direct");
    document.querySelectorAll("input[name=mode]").forEach((r) => { if (r.value !== "direct") r.disabled = empty; });
  }
  $("branchSel").onchange = async () => { state.branch = $("branchSel").value; await loadRemote(); };

  async function loadRemote() {
    state.remoteReady = false; updatePushBtn();
    const full = state.repo.full_name;
    if (!state.branches.length) {
      state.remote = { empty: true, headSha: null, treeSha: null, map: new Map(), truncated: false };
      $("repoNote").textContent = "Empty repository — your first push will create the branch.";
      state.remoteReady = true; recompute(); return;
    }
    $("repoNote").textContent = "Reading repo tree…";
    try {
      const ref = await state.gh.getRef(full, state.branch);
      const commit = await state.gh.getCommit(full, ref.object.sha);
      const tree = await state.gh.getTree(full, commit.tree.sha);
      const map = new Map();
      for (const t of tree.tree) map.set(t.path, { sha: t.sha, mode: t.mode, type: t.type });
      state.remote = { empty: false, headSha: ref.object.sha, treeSha: commit.tree.sha, map, truncated: !!tree.truncated };
      const files = tree.tree.filter((t) => t.type === "blob").length;
      $("repoNote").textContent = `${full} @ ${state.branch} · ${files} files · head ${ref.object.sha.slice(0, 7)}` +
        (tree.truncated ? " · ⚠ huge repo: tree truncated, mirror/delete disabled" : "");
      state.remoteReady = true; recompute();
    } catch (e) { $("repoNote").textContent = "⚠ " + e.message; }
  }

  $("newRepoBtn").onclick = async () => {
    let nameI, privI;
    const ok = await dialog("Create new repository", (b) => {
      nameI = el("input", { placeholder: "my-new-repo", spellcheck: "false" });
      privI = el("input", { type: "checkbox", checked: "" });
      b.append(nameI, el("label", { class: "check" }, privI, "Private"));
      setTimeout(() => nameI.focus(), 50);
    }, "Create");
    if (!ok) return;
    const name = nameI.value.trim();
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(name)) return toast("Invalid repo name");
    try {
      const r = await state.gh.createRepo(name, privI.checked);
      state.repos.unshift(r); $("repoFilter").value = ""; renderRepoSelect(); $("repoSel").value = r.full_name;
      await selectRepo(r.full_name); toast("Repo created ✓");
    } catch (e) { toast(e.message); }
  };

  function getMode() { return document.querySelector("input[name=mode]:checked").value; }
  function setMode(v) { document.querySelector(`input[name=mode][value=${v}]`).checked = true; syncMode(); }
  function syncMode() {
    const m = getMode(); const nb = $("newBranchName");
    nb.classList.toggle("hide", m === "direct");
    if (m !== "direct" && !nb.value) { const d = new Date(); const p = (n) => String(n).padStart(2, "0"); nb.value = `gitpush/${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`; }
  }
  document.querySelectorAll("input[name=mode]").forEach((r) => (r.onchange = syncMode));
  $("prefixInput").oninput = () => recompute();

  /* ---------- collecting files ---------- */
  function drain(reader) {
    return new Promise((ok, bad) => {
      const all = [];
      (function next() { reader.readEntries((b) => (b.length ? (all.push(...b), next()) : ok(all)), bad); })();
    });
  }
  async function walk(entry, base, out) {
    if (entry.isFile) {
      const file = await new Promise((ok, bad) => entry.file(ok, bad));
      out.push({ path: base + entry.name, file });
    } else if (entry.isDirectory) {
      for (const e of await drain(entry.createReader())) await walk(e, base + entry.name + "/", out);
    }
  }
  const drop = $("drop");
  ["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());
  drop.addEventListener("drop", async (e) => {
    if (state.busy) return;
    const entries = [];
    for (const it of e.dataTransfer.items) {
      if (it.kind !== "file") continue;
      const en = it.webkitGetAsEntry ? it.webkitGetAsEntry() : null;
      entries.push(en ? { entry: en } : { file: it.getAsFile() }); // must be collected synchronously
    }
    const raw = [];
    try {
      for (const x of entries) { if (x.entry) await walk(x.entry, "", raw); else if (x.file) raw.push({ path: x.file.name, file: x.file }); }
    } catch (err) { return toast("Could not read the dropped items: " + err.message); }
    ingest(raw);
  });
  $("pickFolder").onclick = () => $("inFolder").click();
  $("pickFiles").onclick = () => $("inFiles").click();
  $("pickZip").onclick = () => $("inZip").click();
  for (const id of ["inFolder", "inFiles", "inZip"]) {
    $(id).onchange = (e) => {
      const raw = Array.from(e.target.files).map((f) => ({ path: f.webkitRelativePath || f.name, file: f }));
      e.target.value = ""; ingest(raw);
    };
  }

  async function ingest(rawIn) {
    if (!rawIn.length) return toast("Nothing to add");
    const out = [];
    for (const r of rawIn) {
      if ($("optZip").checked && /\.zip$/i.test(r.path) && !r.path.includes("/")) {
        try {
          const zip = await JSZip.loadAsync(r.file);
          zip.forEach((p, entry) => {
            if (entry.dir || p.startsWith("__MACOSX/")) return;
            out.push({ rawPath: p, read: () => entry.async("uint8array"), size: (entry._data && entry._data.uncompressedSize) || 0 });
          });
          continue;
        } catch (err) { toast(`Could not open ${r.path}: ${err.message}`); }
      }
      out.push({ rawPath: r.path, read: () => r.file.arrayBuffer().then((b) => new Uint8Array(b)), size: r.file.size });
    }
    state.raw = out; state.userSelDel = new Map(); state.tab = "changes"; state.search = ""; $("fileSearch").value = "";
    $("result").classList.add("hide");
    rebuild();
  }

  for (const id of ["optGitignore", "optSmart", "optKeepRoot"]) $(id).onchange = () => state.raw.length && rebuild();
  $("optMirror").onchange = () => recompute();
  $("optZip").onchange = () => {};

  /* ---------- analysis (hash everything locally) ---------- */
  const TEXT_SCAN_MAX = 2 * 1024 * 1024;
  async function rebuild() {
    const my = ++state.buildId;
    $("opts").classList.remove("hide"); $("review").classList.remove("hide"); $("pushbar").classList.remove("hide");
    drop.classList.add("compact");
    $("stats").textContent = "Analyzing…";
    let paths = state.raw.map((r) => C.normalizePath(r.rawPath));
    if (!$("optKeepRoot").checked) paths = C.stripCommonRoot(paths);

    let giText = "";
    if ($("optGitignore").checked) {
      const gi = paths.indexOf(".gitignore");
      if (gi >= 0) { try { giText = new TextDecoder().decode(await state.raw[gi].read()); } catch (_) {} }
    }
    const isIgn = C.compileIgnore(C.ALWAYS_IGNORE, $("optSmart").checked ? C.SMART_IGNORE : "", giText);

    const items = state.raw.map((r, i) => {
      const path = paths[i];
      const bad = C.isBadRepoPath(path);
      const it = { raw: r, path, status: "pending", flags: [], note: "", userSel: undefined };
      if (bad) { it.status = "ignored"; it.note = "skipped: " + bad; }
      else if (isIgn(path)) { it.status = "ignored"; it.note = "ignored by rules"; }
      return it;
    });
    state.items = items;

    const todo = items.filter((i) => i.status === "pending" && i.raw.sha === undefined && !i.raw.tooLarge);
    let done = 0;
    try {
      await C.runPool(todo, 4, async (it) => {
        if (my !== state.buildId) throw C.abortError();
        const r = it.raw;
        if (r.size > L.BLOB_MAX) { r.tooLarge = true; }
        else {
          const bytes = await r.read();
          r.size = bytes.length;
          if (bytes.length > L.BLOB_MAX) r.tooLarge = true;
          else {
            r.sha = await C.gitBlobSha(bytes);
            const txt = bytes.length <= TEXT_SCAN_MAX ? C.tryText(bytes) : null;
            r.isText = txt !== null && bytes.length <= L.INLINE_MAX;
            r.contentFlags = C.scanSecrets("", txt);
          }
        }
        if (++done % 15 === 0 || done === todo.length) $("stats").textContent = `Analyzing ${done}/${todo.length}…`;
      });
    } catch (e) { if (e.name === "AbortError") return; toast(e.message); return; }
    if (my !== state.buildId) return;

    for (const it of items) {
      if (it.status !== "pending") continue;
      if (it.raw.tooLarge) { it.status = "toolarge"; it.note = "over GitHub's 100 MB limit (use Git LFS)"; continue; }
      it.flags = [...new Set([...C.scanSecrets(it.path, null), ...(it.raw.contentFlags || [])])];
    }
    recompute();
  }

  /* ---------- diff + review UI ---------- */
  function curPrefix() { try { return C.normalizePrefix($("prefixInput").value); } catch (_) { return ""; } }
  const isSel = (it) => (it.userSel !== undefined ? it.userSel : ["new", "modified"].includes(it.status) && !it.flags.length);
  const isSelDel = (d) => (state.userSelDel.has(d.full) ? state.userSelDel.get(d.full) : true);

  function recompute() {
    if (!state.raw.length) return updatePushBtn();
    if (!state.items.length || state.items.some((i) => i.status === "pending" && i.raw.sha === undefined && !i.raw.tooLarge)) return;
    const ready = state.items.filter((i) => i.status !== "ignored" && i.status !== "toolarge");
    let d = { added: [], modified: [], unchanged: [], deleted: [] };
    if (state.remote) {
      const local = ready.map((i) => ({ path: i.path, sha: i.raw.sha, it: i }));
      d = C.computeDiff(local, state.remote.map, { prefix: curPrefix(), mirror: $("optMirror").checked, remoteTruncated: state.remote.truncated });
    } else d.added = ready.map((i) => ({ it: i }));
    d.added.forEach((x) => (x.it.status = "new"));
    d.modified.forEach((x) => (x.it.status = "modified"));
    d.unchanged.forEach((x) => (x.it.status = "unchanged"));
    state.deleted = d.deleted.map((x) => ({ ...x, status: "deleted" }));
    renderReview();
  }

  const TABS = [
    ["changes", "Changes"], ["new", "New"], ["modified", "Modified"], ["deleted", "Deleted"],
    ["unchanged", "Unchanged"], ["ignored", "Ignored"], ["flagged", "⚠ Flagged"],
  ];
  function rowsFor(tab) {
    const all = [...state.items, ...state.deleted];
    const q = state.search.toLowerCase();
    return all.filter((x) => {
      if (q && !x.path.toLowerCase().includes(q)) return false;
      if (tab === "changes") return ["new", "modified", "deleted"].includes(x.status);
      if (tab === "flagged") return x.flags && x.flags.length;
      if (tab === "ignored") return x.status === "ignored" || x.status === "toolarge";
      return x.status === tab;
    });
  }
  function counts() {
    const c = { new: 0, modified: 0, deleted: 0, unchanged: 0, ignored: 0, flagged: 0, selected: 0 };
    for (const i of state.items) {
      if (i.status === "ignored" || i.status === "toolarge") c.ignored++;
      else if (c[i.status] !== undefined) c[i.status]++;
      if (i.flags.length) c.flagged++;
      if (["new", "modified"].includes(i.status) && isSel(i)) c.selected++;
    }
    c.deleted = state.deleted.length;
    c.selected += state.deleted.filter(isSelDel).length;
    return c;
  }

  function renderReview() {
    const c = counts();
    const st = $("stats"); st.replaceChildren();
    const chip = (cls, t) => st.append(el("span", { class: "stat " + cls, text: t }));
    chip("new", `+${c.new} new`); chip("mod", `~${c.modified} modified`);
    if ($("optMirror").checked) chip("del", `−${c.deleted} deleted`);
    chip("same", `${c.unchanged} unchanged`); if (c.ignored) chip("ign", `${c.ignored} ignored`);
    if (c.flagged) chip("flag", `⚠ ${c.flagged} flagged`);

    const tabs = $("tabs"); tabs.replaceChildren();
    for (const [k, label] of TABS) {
      if (k === "flagged" && !c.flagged) continue;
      if (k === "deleted" && !c.deleted) continue;
      const n = rowsFor(k).length;
      tabs.append(el("button", { class: "tab" + (state.tab === k ? " on" : ""), onclick: () => { state.tab = k; renderReview(); } }, `${label} ${n}`));
    }
    const rows = rowsFor(state.tab);
    const list = $("list"); list.replaceChildren();
    const frag = document.createDocumentFragment();
    for (const x of rows.slice(0, 400)) {
      const isDel = x.status === "deleted";
      const sel = isDel ? isSelDel(x) : isSel(x);
      const selectable = !["unchanged", "ignored", "toolarge"].includes(x.status);
      const cb = el("input", { type: "checkbox" }); cb.checked = selectable && sel; cb.disabled = !selectable;
      const size = isDel ? "" : x.raw && x.raw.size ? C.formatBytes(x.raw.size) : "";
      const row = el("div", { class: "fr", title: x.path },
        cb, el("span", { class: "b " + (x.flags && x.flags.length && x.status !== "deleted" ? "blocked" : x.status), text: x.status === "toolarge" ? "too big" : x.status }),
        el("span", { class: "p" }, el("bdi", { text: x.path })), el("span", { class: "s", text: size }));
      if ((x.flags && x.flags.length) || x.note) row.append(el("span", { class: "note", text: x.flags && x.flags.length ? "⚠ " + x.flags.join(", ") + " — unchecked by default" : x.note }));
      if (selectable) row.onclick = (e) => {
        const v = e.target === cb ? cb.checked : !cb.checked;
        if (isDel) state.userSelDel.set(x.full, v); else x.userSel = v;
        renderReview();
      };
      frag.append(row);
    }
    list.append(frag);
    $("listMore").classList.toggle("hide", rows.length <= 400);
    $("listMore").textContent = `Showing first 400 of ${rows.length}. Use search to narrow down.`;
    if (!rows.length) list.append(el("div", { class: "muted small center", style: "padding:18px", text: state.tab === "changes" ? "No changes — everything is already in the repo ✓" : "Nothing here" }));
    updatePushBtn();
  }

  $("fileSearch").oninput = (e) => { state.search = e.target.value; renderReview(); };
  $("selAll").onclick = () => bulkSel(true);
  $("selNone").onclick = () => bulkSel(false);
  function bulkSel(v) {
    for (const x of rowsFor(state.tab)) {
      if (["unchanged", "ignored", "toolarge"].includes(x.status)) continue;
      if (x.status === "deleted") state.userSelDel.set(x.full, v); else x.userSel = v;
    }
    renderReview();
  }

  function updatePushBtn() {
    const b = $("pushBtn");
    const n = state.items.length || state.deleted.length ? counts().selected : 0;
    b.disabled = state.busy || !state.remoteReady || n === 0;
    b.textContent = n ? `Push ${n} change${n > 1 ? "s" : ""}` : "Push";
    $("msg").placeholder = n ? `Update ${n} file${n > 1 ? "s" : ""} via GITPUSH` : "Update via GITPUSH";
  }

  /* ---------- progress UI ---------- */
  const PHASES = ["Prepare", "Upload", "Build tree", "Commit", "Update branch"];
  function showProgress() {
    $("progress").classList.remove("hide"); $("result").classList.add("hide");
    $("pgLog").replaceChildren(); $("pgMeta").textContent = ""; $("barFill").style.width = "0";
    $("pgTitle").textContent = "Pushing…"; $("cancelBtn").classList.remove("hide");
    $("phases").replaceChildren(...PHASES.map((p) => el("li", { text: p })));
    $("progress").scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  function phase(i) {
    [...$("phases").children].forEach((li, k) => (li.className = k < i ? "done" : k === i ? "on" : ""));
  }
  function bar(f) { $("barFill").style.width = Math.max(0, Math.min(100, f * 100)).toFixed(1) + "%"; }
  function log(msg, cls) {
    const d = el("div", { class: cls || "", text: msg }); const lg = $("pgLog");
    lg.append(d); lg.scrollTop = lg.scrollHeight;
  }

  /* ---------- PUSH ---------- */
  $("cancelBtn").onclick = () => state.abort && state.abort.abort();
  window.addEventListener("beforeunload", (e) => { if (state.busy) { e.preventDefault(); e.returnValue = ""; } });

  $("pushBtn").onclick = push;
  async function push() {
    const gh = state.gh, repo = state.repo.full_name, prefix = curPrefix();
    let sel = state.items.filter((i) => ["new", "modified"].includes(i.status) && isSel(i));
    const dels = state.deleted.filter(isSelDel);
    if (!sel.length && !dels.length) return;
    const mode = getMode();
    let baseBranch = state.branch, newBranch = null;
    if (mode !== "direct") {
      newBranch = $("newBranchName").value.trim();
      if (!/^[A-Za-z0-9._\/-]{1,200}$/.test(newBranch) || newBranch.startsWith("/") || newBranch.endsWith("/") || newBranch.includes("..") || newBranch.endsWith(".lock"))
        return toast("Invalid new branch name");
    }
    const flagged = sel.filter((i) => i.flags.length);
    if (flagged.length && !(await confirmBox("Possible secrets selected", [
      `${flagged.length} selected file(s) look like they contain secrets (keys, tokens, .env).`,
      "Pushing secrets to GitHub can leak them — even in a private repo. Push anyway?"], "Push anyway"))) return;
    if (dels.length && !(await confirmBox("Delete files from repo?", [
      `${dels.length} file(s) in the repo are not in your drop and will be DELETED in this commit.`,
      "You can undo right after the push."], `Delete ${dels.length} & push`))) return;

    const message = $("msg").value.trim() || $("msg").placeholder;
    const speed = +$("speed").value || 6;
    state.busy = true; state.abort = new AbortController(); updatePushBtn();
    const signal = state.abort.signal, opts = { signal };
    showProgress();
    const t0 = performance.now();

    try {
      phase(0);
      let remote = state.remote;
      const prevHead = remote.headSha;

      if (remote.empty) { // GitHub can't create blobs in an empty repo: seed it with one file via Contents API
        // seed with the smallest normal-mode file (Contents API can't set the executable bit)
        const first = sel.filter((i) => C.modeFor(C.joinPath(prefix, i.path), null) === "100644").sort((a, b) => a.raw.size - b.raw.size)[0] || sel[0];
        if (!first) throw new Error("Empty repository: nothing to push.");
        log(`Empty repo — creating first commit with ${first.path}`);
        await gh.putContents(repo, C.joinPath(prefix, first.path), C.toB64(await first.raw.read()), message, opts);
        state.branches = await gh.branches(repo);
        renderBranches(state.repo.default_branch);
        await loadRemote(); remote = state.remote; baseBranch = state.branch;
        sel = state.items.filter((i) => ["new", "modified"].includes(i.status) && isSel(i));
      }

      /* upload */
      phase(1);
      const entries = [];
      const total = sel.reduce((s, i) => s + (i.raw.size || 0), 0) || 1;
      let doneBytes = 0, doneFiles = 0, blobCount = 0, inlineCount = 0;
      const tick = () => {
        const sec = Math.max(0.1, (performance.now() - t0) / 1000);
        const rate = doneBytes / sec;
        bar((doneBytes / total) * 0.7);
        $("pgMeta").textContent = `${doneFiles}/${sel.length} files · ${C.formatBytes(doneBytes)} / ${C.formatBytes(total)} · ${C.formatBytes(rate)}/s` +
          (rate > 0 && doneBytes < total ? ` · ~${Math.ceil((total - doneBytes) / rate)}s left` : "");
      };
      await C.runPool(sel, speed, async (it) => {
        const bytes = await it.raw.read();
        const full = C.joinPath(prefix, it.path);
        const m = C.modeFor(full, remote.map.get(full));
        const txt = it.raw.isText && bytes.length <= L.INLINE_MAX ? C.tryText(bytes) : null;
        if (txt !== null) { entries.push({ path: full, mode: m, type: "blob", content: txt }); inlineCount++; }
        else {
          let sha = it.raw.sha;
          if (!state.uploaded.has(sha)) {
            const r = await gh.createBlob(repo, C.toB64(bytes), opts);
            if (r.sha !== sha) log(`⚠ hash mismatch for ${it.path}`, "w");
            sha = r.sha; state.uploaded.add(sha);
          }
          entries.push({ path: full, mode: m, type: "blob", sha }); blobCount++;
        }
        doneBytes += bytes.length; doneFiles++; tick();
      }, signal);
      for (const d of dels) entries.push({ path: d.full, mode: "100644", type: "blob", sha: null });
      entries.sort((a, b) => (a.path < b.path ? -1 : 1));
      log(`Uploaded: ${inlineCount} text file(s) inline (no extra requests) + ${blobCount} blob(s) in parallel`, "g");

      /* tree + commit + ref */
      const chunks = C.chunkEntries(entries);
      async function buildCommit(headSha) {
        phase(2); bar(0.72);
        const hc = await gh.getCommit(repo, headSha, opts);
        let tree = hc.tree.sha, k = 0;
        for (const ch of chunks) {
          tree = (await gh.createTree(repo, tree, ch, opts)).sha; k++;
          bar(0.72 + 0.18 * (k / chunks.length));
        }
        phase(3);
        const c = await gh.createCommit(repo, message, tree, [headSha], opts);
        bar(0.95); return c;
      }
      const head = (await gh.getRef(repo, baseBranch, opts)).object.sha;
      let commit = await buildCommit(head);
      phase(4);
      const target = newBranch || baseBranch;
      if (newBranch) await gh.createRef(repo, newBranch, commit.sha, opts);
      else {
        try { await gh.updateRef(repo, baseBranch, commit.sha, false, opts); }
        catch (e) {
          if (e.status !== 422) throw e;
          log("Branch moved while pushing — rebuilding on the latest commit…", "w");
          const h2 = (await gh.getRef(repo, baseBranch, opts)).object.sha;
          commit = await buildCommit(h2); phase(4);
          await gh.updateRef(repo, baseBranch, commit.sha, false, opts);
        }
      }
      bar(1); phase(5);

      let pr = null, prErr = null;
      if (mode === "pr") {
        try {
          pr = await gh.createPR(repo, newBranch, baseBranch, message.split("\n")[0], `Pushed with GITPUSH — ${sel.length} changed, ${dels.length} deleted.`, opts);
        } catch (e) { prErr = e.message; }
      }
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      const rec = { repo, branch: target, commit: commit.sha, parent: prevHead && !remote.empty ? head : null, created: !!newBranch, ts: Date.now() };
      if (!remote.empty || prevHead === null) store.set("gp:last", JSON.stringify(rec), true);
      finish(true, { rec, sel: sel.length, dels: dels.length, secs, pr, prErr, mode });

      if (mode === "direct") { await loadRemote(); }
      else { state.raw = []; state.items = []; state.deleted = []; $("review").classList.add("hide"); $("pushbar").classList.add("hide"); $("opts").classList.add("hide"); drop.classList.remove("compact"); }
    } catch (e) {
      if (e.name === "AbortError") finish(false, { cancelled: true });
      else {
        let m = e.message || String(e);
        if (/protected|required status|review/i.test(m)) m += " — this branch is protected. Use “New branch + Pull Request”.";
        log("✕ " + m, "e"); finish(false, { error: m });
      }
    } finally {
      state.busy = false; state.abort = null; updatePushBtn();
    }
  }

  function finish(ok, info) {
    $("cancelBtn").classList.add("hide");
    const res = $("result"); res.className = "card result"; res.replaceChildren();
    if (ok) {
      $("pgTitle").textContent = "Done ✓"; phase(5); bar(1);
      const { rec, sel, dels, secs, pr, prErr, mode } = info;
      res.append(el("h3", { text: `✓ Pushed in ${secs}s — ${sel} file${sel === 1 ? "" : "s"} changed${dels ? `, ${dels} deleted` : ""}, 1 commit` }));
      const row = el("div", { class: "row" });
      row.append(el("a", { class: "btn", href: `https://github.com/${rec.repo}/commit/${rec.commit}`, target: "_blank", rel: "noopener", text: "View commit " + rec.commit.slice(0, 7) }));
      row.append(el("a", { class: "btn", href: `https://github.com/${rec.repo}/tree/${encodeURI(rec.branch)}`, target: "_blank", rel: "noopener", text: "Open " + rec.branch }));
      if (pr) row.append(el("a", { class: "btn primary", href: pr.html_url, target: "_blank", rel: "noopener", text: "Open Pull Request #" + pr.number }));
      row.append(undoButton(rec));
      res.append(row);
      if (mode === "pr" && !pr) res.append(el("p", { class: "muted small", text: `Branch created, but the PR could not be opened (${prErr}). Your token may need “Pull requests: Read and write”.` }));
      toast("Pushed ✓");
    } else if (info.cancelled) {
      $("pgTitle").textContent = "Cancelled";
      res.append(el("h3", { text: "Cancelled" }), el("p", { class: "muted", text: "Nothing was committed. Files already uploaded are kept by GitHub and reused next time (no re-upload)." }));
    } else {
      $("pgTitle").textContent = "Failed";
      res.append(el("h3", { text: "✕ Push failed" }), el("p", { class: "err", text: info.error }), el("p", { class: "muted small", text: "Nothing was changed on your branch. Fix the issue and press Push again — uploaded files are reused." }));
    }
    res.classList.remove("hide");
  }

  function undoButton(rec) {
    const b = el("button", { class: "btn danger", text: rec.created ? "Delete this branch" : "Undo this push" });
    b.onclick = async () => {
      if (!(await confirmBox(rec.created ? "Delete branch?" : "Undo push?", [rec.created ? `Branch ${rec.branch} will be deleted.` : `${rec.branch} will be moved back to ${String(rec.parent).slice(0, 7)} (before this push).`], "Yes, undo"))) return;
      b.disabled = true;
      try {
        const cur = await state.gh.getRef(rec.repo, rec.branch);
        if (cur.object.sha !== rec.commit) throw new Error("Branch has new commits since this push — refusing to undo automatically.");
        if (rec.created) await state.gh.deleteRef(rec.repo, rec.branch);
        else await state.gh.updateRef(rec.repo, rec.branch, rec.parent, true);
        store.del("gp:last"); toast("Undone ✓"); b.textContent = "Undone ✓";
        if (state.repo && rec.repo === state.repo.full_name) { if (rec.created) await selectRepo(rec.repo); else await loadRemote(); }
      } catch (e) { toast(e.message); b.disabled = false; }
    };
    return b;
  }

  function renderLast() {
    let rec = null;
    try { rec = JSON.parse(store.get("gp:last") || "null"); } catch (_) {}
    const res = $("result");
    if (!rec || !state.repo || rec.repo !== state.repo.full_name || state.busy || !rec.parent && !rec.created) return;
    res.className = "card result"; res.replaceChildren(
      el("h3", { text: `Last GITPUSH commit here: ${rec.commit.slice(0, 7)} on ${rec.branch}` }),
      el("div", { class: "row" }, undoButton(rec)));
    res.classList.remove("hide");
  }

  /* ---------- boot ---------- */
  syncMode();
  const saved = store.get("gp:token");
  if (saved) { $("tokenInput").value = saved; login(saved, !!localStorage.getItem("gp:token")); }
  window.__gp = { state }; // handy for debugging in DevTools
})();
