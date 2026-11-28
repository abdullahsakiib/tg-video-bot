// Run: npm i -D playwright && node tests/e2e.js    (uses a mock GitHub; touches nothing real)
const { chromium } = require("playwright");
const http = require("http"), fs = require("fs"), path = require("path"), os = require("os"), assert = require("assert");
const { createMock, blobSha } = require("./mockgithub.js");
const JSZip = require("../vendor/jszip.min.js");

const ROOT = path.join(__dirname, "..");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const server = http.createServer((req, res) => {
  let f = path.join(ROOT, req.url.split("?")[0] === "/" ? "index.html" : req.url.split("?")[0]);
  if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": MIME[path.extname(f)] || "application/octet-stream" }); res.end(fs.readFileSync(f));
});

function makeProject(dir, over = {}) {
  const w = (p, c) => { const f = path.join(dir, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, c); };
  w("README.md", "# my project\n"); w("src/a.js", "console.log('a')\n"); w("src/b.js", "console.log('b')\n");
  w("bom.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("bom\r\nline2\r\n")]));
  w("img.bin", Buffer.from(Array.from({ length: 4000 }, (_, i) => (i * 31) % 256)));
  w("big.txt", "line of text\n".repeat(120000)); // ~1.5MB text -> blob path
  w("run.sh", "#!/bin/sh\necho hi\n");
  w(".gitignore", "*.log\n"); w("debug.log", "x"); w("node_modules/dep/i.js", "x");
  w(".env", "GITHUB_TOKEN=ghp_" + "a".repeat(36) + "\n");
  for (const [k, v] of Object.entries(over)) w(k, v);
}

(async () => {
  await new Promise((r) => server.listen(8799, r));
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 1000 } });
  const page = await ctx.newPage();
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && !/fonts|ERR_|Failed to load resource/.test(m.text()) && errors.push(m.text()));

  const mock = createMock({ empty: true });
  await page.route("https://api.github.com/**", mock.handler);
  await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "proj-")); const proj = path.join(dir, "myproj"); fs.mkdirSync(proj);
  makeProject(proj);

  await page.goto("http://localhost:8799/");
  await page.fill("#tokenInput", "ghp_test"); await page.click("#loginBtn");
  await page.waitForSelector("#screenApp:not(.hide)");
  await page.waitForFunction(() => document.getElementById("repoNote").textContent.includes("Empty repository"));
  console.log("✓ login + empty repo detected");

  // ---------- 1) first push into EMPTY repo ----------
  await page.setInputFiles("#inFolder", proj);
  await page.waitForFunction(() => document.querySelectorAll("#stats .stat").length > 2);
  let stats = await page.textContent("#stats");
  console.log("  stats:", stats);
  assert.match(stats, /\+9 new/); // 8 real files + .env (flagged, unchecked)
  assert.match(stats, /ignored/); assert.match(stats, /1 flagged/);
  const envChecked = await page.evaluate(() => [...document.querySelectorAll(".fr")].some((r) => r.textContent.includes(".env") && r.querySelector("input").checked));
  assert.strictEqual(envChecked, false);
  console.log("✓ analysis: ignores node_modules/*.log, flags .env (unchecked by default)");

  await page.fill("#msg", "first push");
  await page.waitForFunction(() => /Push 8 changes/.test(document.getElementById("pushBtn").textContent));
  await page.click("#pushBtn");
  await page.waitForFunction(() => document.getElementById("pgTitle").textContent === "Done ✓");
  let files = mock.files("main");
  const expectKeys = ["README.md", "src/a.js", "src/b.js", "bom.txt", "img.bin", "big.txt", "run.sh", ".gitignore"].sort();
  assert.deepStrictEqual(Object.keys(files).sort(), expectKeys);
  for (const k of expectKeys) {
    const local = fs.readFileSync(path.join(proj, k));
    assert.strictEqual(files[k].sha, blobSha(local), "content mismatch " + k);
  }
  assert.strictEqual(files["run.sh"].mode, "100755");
  console.log("✓ empty-repo first push: all 8 files byte-identical (BOM/CRLF/binary/1.5MB ok), .env NOT pushed, run.sh executable");

  // ---------- 2) DELTA push: edit 1, add 1 -> only those go ----------
  fs.writeFileSync(path.join(proj, "src/a.js"), "console.log('a v2')\n");
  fs.writeFileSync(path.join(proj, "new.md"), "new file\n");
  mock.calls.length = 0;
  await page.setInputFiles("#inFolder", proj);
  await page.waitForFunction(() => /Push 2 changes/.test(document.getElementById("pushBtn").textContent), null, { timeout: 15000 });
  stats = await page.textContent("#stats"); console.log("  stats:", stats);
  assert.match(stats, /\+2 new/); assert.match(stats, /~1 modified/); assert.match(stats, /7 unchanged/); // new = new.md + flagged .env
  await page.fill("#msg", "delta"); await page.click("#pushBtn");
  await page.waitForFunction(() => document.getElementById("pgTitle").textContent === "Done ✓");
  const apiCalls = mock.calls.filter((c) => c.startsWith("POST") || c.startsWith("PATCH"));
  console.log("  write calls:", apiCalls.map((c) => c.replace("/repos/me/demo/git/", "")).join(", "));
  assert.ok(!apiCalls.some((c) => c.endsWith("/git/blobs")), "small text files must not need blob calls");
  assert.strictEqual(apiCalls.length, 3); // tree, commit, ref
  files = mock.files("main");
  assert.strictEqual(files["src/a.js"].buf.toString(), "console.log('a v2')\n");
  console.log("✓ delta push: 2 changed files -> just 3 API write calls (tree, commit, ref); 7 unchanged files skipped");

  // after push the list should show everything unchanged
  await page.waitForFunction(() => /Push\s*$/.test(document.getElementById("pushBtn").textContent) && document.getElementById("pushBtn").disabled);
  console.log("✓ after push: 0 pending changes (diff re-synced)");

  // ---------- 3) Undo ----------
  const headBefore = mock.refs.get("main");
  await page.click("#result button.danger"); await page.click("#dlgOk");
  await page.waitForFunction(() => /Undone/.test(document.getElementById("result").textContent));
  assert.notStrictEqual(mock.refs.get("main"), headBefore);
  assert.strictEqual(mock.files("main")["src/a.js"].buf.toString(), "console.log('a')\n");
  assert.ok(!mock.files("main")["new.md"]);
  console.log("✓ undo restores previous commit");

  // ---------- 4) Mirror delete ----------
  fs.rmSync(path.join(proj, "src/b.js")); fs.rmSync(path.join(proj, "new.md"));
  await page.setInputFiles("#inFolder", proj);
  await page.waitForFunction(() => document.getElementById("pushBtn") && !document.getElementById("review").classList.contains("hide"));
  await page.check("#optMirror");
  await page.waitForFunction(() => /−1 deleted/.test(document.getElementById("stats").textContent));
  await page.waitForFunction(() => /Push 2 changes/.test(document.getElementById("pushBtn").textContent));
  await page.evaluate(() => (document.getElementById("pgTitle").textContent = ""));
  await page.click("#pushBtn"); await page.click("#dlgOk");
  await page.waitForFunction(() => document.getElementById("pgTitle").textContent === "Done ✓");
  assert.ok(!mock.files("main")["src/b.js"]);
  console.log("✓ mirror mode deletes src/b.js in the same single commit");
  await page.uncheck("#optMirror");

  // ---------- 5) New branch + PR, ZIP input, subfolder ----------
  const zip = new JSZip(); zip.file("site/index.html", "<h1>hi</h1>\n"); zip.file("site/css/s.css", "b{}\n");
  const zipPath = path.join(dir, "site.zip"); fs.writeFileSync(zipPath, await zip.generateAsync({ type: "nodebuffer" }));
  await page.fill("#prefixInput", "web");
  await page.check("input[name=mode][value=pr]");
  await page.setInputFiles("#inZip", zipPath);
  await page.waitForFunction(() => /Push 2 changes/.test(document.getElementById("pushBtn").textContent));
  await page.evaluate(() => (document.getElementById("pgTitle").textContent = ""));
  await page.click("#pushBtn");
  await page.waitForFunction(() => document.getElementById("pgTitle").textContent === "Done ✓" && /Pull Request/.test(document.getElementById("result").textContent), null, { timeout: 15000 });
  const br = [...mock.refs.keys()].find((k) => k.startsWith("gitpush/"));
  assert.ok(br, "new branch created");
  assert.ok(mock.files(br)["web/index.html"] && mock.files(br)["web/css/s.css"]);
  assert.ok(!mock.files("main")["web/index.html"], "main untouched");
  assert.strictEqual(mock.prs.length, 1);
  console.log("✓ ZIP extract → subfolder 'web/' → new branch + PR; main untouched");

  await page.screenshot({ path: path.join(os.tmpdir(), "gp-shot.png") });
  assert.deepStrictEqual(errors, [], "console errors: " + errors.join(" | "));
  console.log("✓ no JS errors\n\nALL E2E TESTS PASSED");
  await browser.close(); server.close();
})().catch(async (e) => { console.error("✕", e); process.exit(1); });
