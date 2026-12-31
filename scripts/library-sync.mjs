import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { normalizeCatalog, planReleases, catalogFile, GRAB3D } from "../shared/library/catalog.js";
import { isGlb } from "../shared/library/glb.js";

const run = promisify(execFile);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function ghRun(args) {
  const { stdout } = await run("gh", args, { maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

async function withRetry(fn, tries = 3) {
  let last;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      last = error;
      if (attempt + 1 < tries) await wait(400 * (attempt + 1));
    }
  }
  throw last;
}

async function pool(items, size, worker) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
    while (queue.length) await worker(queue.shift());
  }));
}

async function releaseAssets(gh, release, log) {
  try {
    const data = JSON.parse(await gh(["release", "view", release.tag, "--json", "assets"]));
    if (!Array.isArray(data.assets)) throw new Error(`Release ${release.tag} returned an invalid asset list.`);
    return data.assets;
  } catch (viewError) {
    await withRetry(() => gh(["release", "create", release.tag, "--title", `Model library ${release.tag}`, "--notes", "Ready-made 3D models for Wivlo, copied from the Grab3D library (CC0 1.0)."]));
    for (let attempt = 0; attempt < 15; attempt++) {
      try {
        const data = JSON.parse(await gh(["release", "view", release.tag, "--json", "assets"]));
        if (!Array.isArray(data.assets)) throw new Error(`Release ${release.tag} returned an invalid asset list.`);
        return data.assets;
      } catch {
        if (attempt === 14) throw new Error(`Could not verify release ${release.tag}: ${viewError.message}`);
        await wait(1000);
      }
    }
  }
  throw new Error(`Could not verify release ${release.tag}.`);
}

export function parseArgs(argv) {
  const out = { variants: ["light"], limit: 0, dir: "library", grab3d: GRAB3D, perRelease: 900, concurrency: 4, pause: 100 };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === "--variants") {
      out.variants = String(value ?? "").split(",").map((variant) => variant.trim()).filter((variant) => ["light", "full"].includes(variant));
      i++;
    } else if (key === "--limit") {
      out.limit = Math.max(0, Number(value) || 0);
      i++;
    } else if (key === "--dir") {
      if (!value || value.startsWith("--")) throw new Error("--dir requires a directory.");
      out.dir = value;
      i++;
    } else if (key === "--grab3d") {
      if (!value || value.startsWith("--")) throw new Error("--grab3d requires a URL.");
      out.grab3d = value.replace(/\/$/, "");
      i++;
    } else if (key === "--per-release") {
      out.perRelease = Math.max(10, Math.min(1000, Number(value) || 900));
      i++;
    } else if (key === "--concurrency") {
      out.concurrency = Math.max(1, Math.min(8, Number(value) || 4));
      i++;
    } else if (key === "--pause") {
      out.pause = Math.max(0, Number(value) || 0);
      i++;
    }
  }
  if (!out.variants.length) out.variants = ["light"];
  if (!/^https:\/\//i.test(out.grab3d)) throw new Error("--grab3d must be an HTTPS URL.");
  return out;
}

export async function sync({ fetchFn = fetch, gh = ghRun, options = parseArgs([]), log = console.log, repo = process.env.GITHUB_REPOSITORY ?? "" } = {}) {
  const dir = path.resolve(options.dir);
  fs.mkdirSync(dir, { recursive: true });
  const response = await withRetry(async () => {
    const result = await fetchFn(`${options.grab3d}/api/v1/models.json`, { headers: { accept: "application/json" } });
    if (!result.ok) throw new Error(`Grab3D answered ${result.status}`);
    return result.json();
  });
  let entries = normalizeCatalog(response);
  if (!entries.length) throw new Error("The Grab3D catalog came back empty, so nothing was changed.");
  if (options.limit) entries = entries.slice(0, options.limit);

  const previous = path.join(dir, "catalog.json");
  if (fs.existsSync(previous)) {
    const old = new Map(normalizeCatalog(JSON.parse(fs.readFileSync(previous, "utf8"))).map((entry) => [entry.slug, entry]));
    for (const entry of entries) entry.release = old.get(entry.slug)?.release ?? null;
  }

  const plan = planReleases(entries, { perRelease: options.perRelease, variants: options.variants });
  log(`${entries.length} models, ${plan.reduce((total, release) => total + release.assets.length, 0)} files, ${plan.length} releases`);
  const failures = [];
  let uploaded = 0;
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "wivlo-lib-"));

  try {
    for (let releaseIndex = 0; releaseIndex < plan.length; releaseIndex++) {
      const release = plan[releaseIndex];
      const assets = await releaseAssets(gh, release, log);
      const have = new Set(assets.map((asset) => asset.name));
      const todo = release.assets.filter((asset) => !have.has(asset.name));
      log(`${release.tag}: ${release.assets.length - todo.length} already there, ${todo.length} to add`);

      for (let start = 0; start < todo.length; start += 20) {
        const batch = todo.slice(start, start + 20);
        const files = [];
        await pool(batch, options.concurrency, async (asset) => {
          const url = asset.file.url || `${options.grab3d}/dl/${asset.slug}/${asset.file.file}`;
          try {
            const bytes = await withRetry(async () => {
              const result = await fetchFn(url);
              if (!result.ok) throw new Error(`HTTP ${result.status}`);
              const data = new Uint8Array(await result.arrayBuffer());
              if (!isGlb(data)) throw new Error("not a GLB");
              return data;
            });
            const target = path.join(temporaryDirectory, path.basename(asset.name));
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
          log(`${release.tag}: ${uploaded} uploaded in this run`);
          for (const file of files) fs.rmSync(file, { force: true });
        }
      }

      if (releaseIndex < plan.length - 1) await wait(2000);
    }

    fs.writeFileSync(previous, JSON.stringify(catalogFile(entries, { source: "wivlo-library" })));
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }

  log(`Uploaded ${uploaded} files. ${failures.length} failed.`);
  if (failures.length) log(failures.slice(0, 30).join("\n"));
  return { entries: entries.length, uploaded, failures, repo };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const result = await sync({ options });
    if (result.failures.length > Math.max(20, result.entries * 0.02)) {
      console.error("Too many files failed to copy.");
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
