import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { normalizeCatalog, planReleases, catalogFile, GRAB3D } from "../shared/library/catalog.js";
import { isGlb } from "../shared/library/glb.js";

const run = promisify(execFile);

export async function ghRun(args) {
  const { stdout } = await run("gh", args, { maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function withRetry(fn, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (error) { last = error; await wait(400 * (i + 1)); }
  }
  throw last;
}

async function pool(items, size, worker) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
    while (queue.length) await worker(queue.shift());
  }));
}

export function parseArgs(argv) {
  const out = { variants: ["light"], limit: 0, dir: "library", grab3d: GRAB3D, perRelease: 900, concurrency: 4, pause: 100 };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === "--variants") { out.variants = String(value).split(",").map((v) => v.trim()).filter((v) => ["light", "full"].includes(v)); i++; }
    else if (key === "--limit") { out.limit = Math.max(0, Number(value) || 0); i++; }
    else if (key === "--dir") { out.dir = value; i++; }
    else if (key === "--grab3d") { out.grab3d = value; i++; }
    else if (key === "--per-release") { out.perRelease = Math.max(10, Math.min(1000, Number(value) || 900)); i++; }
    else if (key === "--concurrency") { out.concurrency = Math.max(1, Math.min(8, Number(value) || 4)); i++; }
    else if (key === "--pause") { out.pause = Math.max(0, Number(value) || 0); i++; }
  }
  if (!out.variants.length) out.variants = ["light"];
  return out;
}

export async function sync({ fetchFn = fetch, gh = ghRun, options, log = console.log, repo = process.env.GITHUB_REPOSITORY ?? "" }) {
  const dir = options.dir;
  fs.mkdirSync(dir, { recursive: true });
  const res = await withRetry(async () => {
    const r = await fetchFn(`${options.grab3d}/api/v1/models.json`, { headers: { accept: "application/json" } });
    if (!r.ok) throw new Error(`Grab3D answered ${r.status}`);
    return r.json();
  });
  let entries = normalizeCatalog(res);
  if (!entries.length) throw new Error("The Grab3D catalog came back empty, so nothing was changed.");
  if (options.limit) entries = entries.slice(0, options.limit);
  const previous = path.join(dir, "catalog.json");
  if (fs.existsSync(previous)) {
    const old = new Map(normalizeCatalog(JSON.parse(fs.readFileSync(previous, "utf8"))).map((e) => [e.slug, e]));
    for (const entry of entries) entry.release = old.get(entry.slug)?.release ?? null;
  }
  const plan = planReleases(entries, { perRelease: options.perRelease, variants: options.variants });
  log(`${entries.length} models, ${plan.reduce((n, r) => n + r.assets.length, 0)} files, ${plan.length} releases`);
  const failures = [];
  let uploaded = 0;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wivlo-lib-"));
  const { stdout: headSha } = await run("git", ["rev-parse", "HEAD"]);

  for (let ri = 0; ri < plan.length; ri++) {
    const release = plan[ri];

    // Check if release already exists (1 API call)
    let releaseAssets = null;
    try {
      releaseAssets = JSON.parse(await gh(["release", "view", release.tag, "--json", "assets"]));
    } catch { /* doesn't exist yet */ }

    if (!releaseAssets) {
      // Create git tag + push
      try { await run("git", ["tag", "-f", release.tag, headSha.trim()]); } catch {}
      try { await run("git", ["push", "origin", release.tag, "--force"]); } catch {}

      // Create release
      try {
        await gh(["release", "create", release.tag, "--title", `Model library ${release.tag}`, "--notes", "Ready-made 3D models for Wivlo, copied from the Grab3D library (CC0 1.0). Do not delete."]);
      } catch (e) { log(`${release.tag}: create: ${(e.stderr || e.message).slice(0, 200)}`); }

      // Poll until ready
      let releaseReady = false;
      for (let i = 0; i < 15; i++) {
        try { releaseAssets = JSON.parse(await gh(["release", "view", release.tag, "--json", "assets"])); releaseReady = true; break; }
        catch { await wait(1000); }
      }
      if (!releaseReady) throw new Error(`Could not verify release ${release.tag}.`);
    }

    // Check what's already uploaded
    const have = new Set(releaseAssets.assets.map((a) => a.name));
    const todo = release.assets.filter((a) => !have.has(a.name));
    log(`${release.tag}: ${release.assets.length - todo.length} already there, ${todo.length} to add`);

    // Upload in batches of 20
    let done = 0;
    for (let start = 0; start < todo.length; start += 20) {
      const batch = todo.slice(start, start + 20);
      const files = [];
      await pool(batch, options.concurrency, async (asset) => {
        const url = asset.file.url || `${options.grab3d}/dl/${asset.slug}/${asset.file.file}`;
        try {
          const bytes = await withRetry(async () => {
            const r = await fetchFn(url);
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const b = new Uint8Array(await r.arrayBuffer());
            if (!isGlb(b)) throw new Error("not a GLB");
            return b;
          });
          const target = path.join(tmp, asset.name);
          fs.writeFileSync(target, bytes);
          files.push(target);
        } catch (error) {
          failures.push(`${asset.name}: ${error.message}`);
        }
        if (options.pause) await wait(options.pause);
      });
      if (files.length) {
        await withRetry(() => gh(["release", "upload", release.tag, ...files, "--clobber"]));
        uploaded += files.length;
        done += files.length;
        log(`${release.tag}: ${done}/${todo.length} added`);
        for (const f of files) fs.rmSync(f, { force: true });
      }
    }

    // Pause between releases to avoid rate limiting
    if (ri < plan.length - 1) await wait(2000);
  }

  fs.writeFileSync(previous, JSON.stringify(catalogFile(entries, { source: "wivlo-library" })));
  fs.rmSync(tmp, { recursive: true, force: true });
  log(`Done. Uploaded ${uploaded} files. ${failures.length} failed.`);
  if (failures.length) log(failures.slice(0, 30).join("\n"));
  return { entries: entries.length, uploaded, failures, repo };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const options = parseArgs(process.argv.slice(2));
  sync({ options }).then((r) => { if (r.failures.length > Math.max(20, r.entries * 0.02)) { console.error("Too many files failed to copy."); process.exit(1); } }).catch((e) => { console.error(e.message); process.exit(1); });
}   
