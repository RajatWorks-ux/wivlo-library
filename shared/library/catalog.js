export const GRAB3D = "https://grab3d.com";
export const PER_RELEASE = 900;

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const str = (v) => (typeof v === "string" ? v.trim() : "");

function localized(v) {
  if (typeof v === "string") return v.trim();
  if (isObj(v)) return str(v.en) || str(Object.values(v).find((x) => typeof x === "string"));
  return "";
}

function deepNumber(obj, pattern, depth = 0) {
  if (!isObj(obj) || depth > 3) return null;
  for (const [key, value] of Object.entries(obj)) {
    if (pattern.test(key) && typeof value === "number" && Number.isFinite(value)) return value;
    if (pattern.test(key) && isObj(value)) {
      const light = value.light ?? value.lightweight;
      if (typeof light === "number" && Number.isFinite(light)) return light;
      const nums = Object.values(value).filter((n) => typeof n === "number" && Number.isFinite(n));
      if (nums.length) return Math.min(...nums);
    }
  }
  for (const value of Object.values(obj)) {
    if (isObj(value)) {
      const found = deepNumber(value, pattern, depth + 1);
      if (found !== null) return found;
    }
  }
  return null;
}

function dimensionsOf(specs) {
  const read = (v) => {
    if (Array.isArray(v) && v.length >= 3 && v.slice(0, 3).every((n) => typeof n === "number")) return v.slice(0, 3);
    if (isObj(v)) {
      const x = v.x ?? v.width ?? v.w ?? v.length;
      const y = v.y ?? v.height ?? v.h;
      const z = v.z ?? v.depth ?? v.d ?? v.length;
      if ([x, y, z].every((n) => typeof n === "number")) return [x, y, z];
    }
    if (typeof v === "string") {
      const nums = v.match(/\d+(?:\.\d+)?/g);
      if (nums && nums.length >= 3) return nums.slice(0, 3).map(Number);
    }
    return null;
  };
  if (!isObj(specs)) return null;
  for (const [key, value] of Object.entries(specs)) if (/dimension|size|bbox|bounds/i.test(key)) {
    const got = read(value);
    if (got) return got.map((n) => Math.round(n * 1000) / 1000);
  }
  return null;
}

function originKind(origin) {
  const text = (typeof origin === "string" ? origin : isObj(origin) ? JSON.stringify(origin) : "").toLowerCase();
  if (!text) return "unknown";
  if (/ai[-\s]?assist|generated|ai-|machine/.test(text)) return "ai-assisted";
  if (/procedur|kit|script|parametric/.test(text)) return "procedural";
  if (/hand|human|modell?ed by|manual|original/.test(text)) return "hand-made";
  return "unknown";
}

function originText(origin) {
  if (typeof origin === "string") return origin.trim().slice(0, 240);
  if (isObj(origin)) return str(origin.summary) || str(origin.description) || str(origin.text) || str(origin.kind) || str(origin.method) || "";
  return "";
}

function fileEntries(raw) {
  const out = {};
  const list = Array.isArray(raw.files) ? raw.files : [];
  for (const f of list) {
    if (!isObj(f)) continue;
    const format = str(f.format).toLowerCase();
    const fileName = str(f.file) || str(f.name);
    if (format !== "glb" && !/\.glb$/i.test(fileName)) continue;
    const variant = /rigged/i.test(`${f.variant} ${fileName}`) ? "rigged" : /light/i.test(`${f.variant} ${fileName}`) ? "light" : "full";
    out[variant] = { file: fileName, bytes: Number(f.bytes) || null, url: str(f.url) || null };
  }
  const rigged = raw.rigged;
  if (isObj(rigged)) {
    const candidates = [];
    const walk = (v, depth) => {
      if (depth > 3) return;
      if (typeof v === "string" && /\.glb($|\?)/i.test(v)) candidates.push({ file: v.split("/").pop(), url: /^https?:/.test(v) ? v : null, bytes: null });
      else if (Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
      else if (isObj(v)) {
        if (typeof v.file === "string" && /\.glb$/i.test(v.file)) candidates.push({ file: v.file, url: str(v.url) || null, bytes: Number(v.bytes) || null });
        else Object.values(v).forEach((x) => walk(x, depth + 1));
      }
    };
    walk(rigged, 0);
    if (candidates[0] && !out.rigged) out.rigged = candidates[0];
  }
  return out;
}

function riggedClips(raw) {
  const r = raw.rigged;
  if (!r) return null;
  const names = new Set();
  const walk = (v, key, depth) => {
    if (depth > 3) return;
    if (Array.isArray(v) && /anim|clip/i.test(key)) for (const item of v) {
      if (typeof item === "string") names.add(item);
      else if (isObj(item) && (item.name || item.id)) names.add(String(item.name ?? item.id));
    } else if (isObj(v)) for (const [k, x] of Object.entries(v)) walk(x, k, depth + 1);
  };
  walk(r, "", 0);
  return { clips: [...names].slice(0, 12) };
}

export function normalizeEntry(raw) {
  if (!isObj(raw)) return null;
  if (raw.s && !raw.slug) return fromSlim(raw);
  const slug = str(raw.slug);
  if (!slug) return null;
  const specs = isObj(raw.specs) ? raw.specs : {};
  const media = isObj(raw.media) ? raw.media : {};
  const thumb = str(media.thumbnail) || str(media.thumb) || str(media.image) || str(media.preview) || (isObj(media.thumbnail) ? str(media.thumbnail.url) : "");
  const files = fileEntries(raw);
  const rigged = riggedClips(raw);
  return {
    slug,
    name: localized(raw.name) || slug.replace(/-/g, " "),
    summary: localized(raw.summary).slice(0, 200),
    category: str(raw.category),
    categoryName: localized(raw.categoryName) || str(raw.category),
    tier: str(raw.tier) === "high-detail" ? "high-detail" : "lightweight",
    style: str(raw.style),
    kit: isObj(raw.kit) ? str(raw.kit.slug) || str(raw.kit.name) : str(raw.kit),
    tags: (Array.isArray(raw.tags) ? raw.tags : []).map((t) => (typeof t === "string" ? t : localized(t))).filter(Boolean).slice(0, 16),
    triangles: deepNumber(specs, /tri|poly|face/i),
    dimensions: dimensionsOf(specs),
    movingParts: deepNumber(specs, /moving/i),
    thumb: thumb || null,
    originKind: originKind(raw.origin),
    originText: originText(raw.origin),
    rigged: rigged ?? (files.rigged ? { clips: [] } : null),
    files,
    related: isObj(raw.relatedVariant) ? str(raw.relatedVariant.slug) || null : str(raw.relatedVariant) || null,
    release: null
  };
}

function fromSlim(s) {
  return {
    slug: s.s, name: s.n, summary: s.d ?? "", category: s.c ?? "", categoryName: s.cn ?? s.c ?? "", tier: s.t === "h" ? "high-detail" : "lightweight",
    style: s.st ?? "", kit: s.k ?? "", tags: s.g ?? [], triangles: s.tr ?? null, dimensions: s.dim ?? null, movingParts: s.mp ?? null, thumb: s.th ?? null,
    originKind: s.o ?? "unknown", originText: s.ot ?? "", rigged: s.rg ? { clips: s.rg } : null,
    files: Object.fromEntries(Object.entries(s.fb ?? {}).map(([k, v]) => [k, { file: v.f ?? null, bytes: v.b ?? null, url: v.u ?? null }])),
    related: s.rv ?? null, release: s.rel ?? null
  };
}

export function toSlim(e) {
  const out = { s: e.slug, n: e.name };
  if (e.summary) out.d = e.summary.slice(0, 160);
  if (e.category) out.c = e.category;
  if (e.categoryName && e.categoryName !== e.category) out.cn = e.categoryName;
  if (e.tier === "high-detail") out.t = "h";
  if (e.style) out.st = e.style;
  if (e.kit) out.k = e.kit;
  if (e.tags.length) out.g = e.tags;
  if (e.triangles) out.tr = e.triangles;
  if (e.dimensions) out.dim = e.dimensions;
  if (e.movingParts) out.mp = e.movingParts;
  if (e.thumb) out.th = e.thumb;
  if (e.originKind !== "unknown") out.o = e.originKind;
  if (e.originText) out.ot = e.originText;
  if (e.rigged) out.rg = e.rigged.clips ?? [];
  const fb = {};
  for (const [k, v] of Object.entries(e.files)) fb[k] = { f: v.file, b: v.bytes, ...(v.url ? { u: v.url } : {}) };
  if (Object.keys(fb).length) out.fb = fb;
  if (e.related) out.rv = e.related;
  if (e.release) out.rel = e.release;
  return out;
}

export function normalizeCatalog(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : Array.isArray(raw?.items) ? raw.items : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const entry = normalizeEntry(item);
    if (!entry || seen.has(entry.slug)) continue;
    seen.add(entry.slug);
    out.push(entry);
  }
  return out;
}

export function pickFile(entry, { variant = "auto", rigged = false } = {}) {
  const files = entry.files ?? {};
  if (rigged && files.rigged) return { variant: "rigged", ...files.rigged };
  if (variant === "full" && files.full) return { variant: "full", ...files.full };
  if (variant === "light" && files.light) return { variant: "light", ...files.light };
  if (files.light) return { variant: "light", ...files.light };
  if (files.full) return { variant: "full", ...files.full };
  if (files.rigged) return { variant: "rigged", ...files.rigged };
  return null;
}

export function releaseAssetName(entry, variant) {
  return `${entry.slug}.${variant}.glb`;
}

export function downloadUrls(entry, file, { repo = "", grab3d = GRAB3D } = {}) {
  const urls = [];
  if (repo && entry.release && file?.variant) {
    urls.push(`https://github.com/${repo}/releases/download/${entry.release}/${releaseAssetName(entry, file.variant)}`);
  }
  if (file?.url) urls.push(file.url);
  if (file?.file) urls.push(`${grab3d}/dl/${entry.slug}/${file.file}`);
  return [...new Set(urls)];
}

export function planReleases(entries, { perRelease = PER_RELEASE, prefix = "lib", variants = ["light"], includeRigged = true } = {}) {
  const releases = new Map();
  const count = new Map();
  const names = (entry) => {
    const list = [];
    for (const v of variants) if (entry.files[v]) list.push({ slug: entry.slug, variant: v, name: releaseAssetName(entry, v), file: entry.files[v] });
    if (includeRigged && entry.files.rigged) list.push({ slug: entry.slug, variant: "rigged", name: releaseAssetName(entry, "rigged"), file: entry.files.rigged });
    if (!list.length && entry.files.full) list.push({ slug: entry.slug, variant: "full", name: releaseAssetName(entry, "full"), file: entry.files.full });
    return list;
  };
  const tagOf = (n) => `${prefix}-${String(n).padStart(3, "0")}`;
  for (const entry of entries) if (entry.release) {
    const assets = names(entry);
    count.set(entry.release, (count.get(entry.release) ?? 0) + assets.length);
  }
  let current = 1;
  const slot = (need) => {
    while ((count.get(tagOf(current)) ?? 0) + need > perRelease) current++;
    return tagOf(current);
  };
  for (const entry of entries) {
    const assets = names(entry);
    if (!assets.length) continue;
    if (!entry.release) {
      entry.release = slot(assets.length);
      count.set(entry.release, (count.get(entry.release) ?? 0) + assets.length);
    }
    if (!releases.has(entry.release)) releases.set(entry.release, []);
    releases.get(entry.release).push(...assets);
  }
  return [...releases.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([tag, assets]) => ({ tag, assets }));
}

const SYNONYMS = {
  car: ["vehicle", "automobile", "sedan", "coupe"], gaadi: ["car", "vehicle"], bike: ["bicycle", "motorcycle"], truck: ["lorry", "vehicle"],
  plane: ["aircraft", "airplane", "jet"], jahaz: ["ship", "boat"], nauka: ["boat"], ped: ["tree"], tree: ["plant", "forest"], phool: ["flower"],
  ghar: ["house", "home", "building"], house: ["home", "building", "cottage"], kursi: ["chair", "seat"], mez: ["table", "desk"], sofa: ["couch"],
  billi: ["cat"], kutta: ["dog"], ghoda: ["horse"], pakshi: ["bird"], chidiya: ["bird"], machhli: ["fish"], sher: ["lion"], haathi: ["elephant"],
  lamp: ["light", "lantern"], torch: ["flashlight", "light"], sword: ["blade", "weapon"], gun: ["weapon", "rifle"], robot: ["android", "mech"],
  person: ["human", "character", "man", "woman"], human: ["person", "character"], monster: ["creature", "beast"], rock: ["stone", "boulder"],
  mountain: ["terrain", "hill", "rock"], town: ["village", "city", "buildings"], food: ["meal", "fruit", "dish"], phone: ["mobile", "smartphone"],
  laptop: ["computer", "notebook"], castle: ["fort", "medieval"], tent: ["camp"], bridge: ["structure"], train: ["locomotive", "railway"], engine: ["motor"]
};

const STOP = new Set(["a", "an", "the", "of", "for", "with", "and", "in", "on", "to", "model", "3d", "glb", "me", "show", "give", "my", "some", "make", "video", "scene"]);

export function tokenize(text) {
  const words = String(text ?? "").toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/[\s-]+/).filter(Boolean);
  const out = [];
  for (const w of words) {
    if (STOP.has(w) || w.length < 2) continue;
    let base = w;
    if (base.length > 4 && base.endsWith("ies")) base = base.slice(0, -3) + "y";
    else if (base.length > 3 && base.endsWith("es") && /(ch|sh|x|s|z)es$/.test(base)) base = base.slice(0, -2);
    else if (base.length > 3 && base.endsWith("s") && !base.endsWith("ss")) base = base.slice(0, -1);
    out.push(base);
  }
  return out;
}

export function buildIndex(entries) {
  return entries.map((entry) => ({
    entry,
    name: new Set(tokenize(entry.name)),
    slug: new Set(tokenize(entry.slug)),
    tags: new Set(entry.tags.flatMap(tokenize)),
    category: new Set(tokenize(`${entry.category} ${entry.categoryName}`)),
    kit: new Set(tokenize(entry.kit)),
    summary: new Set(tokenize(entry.summary)),
    style: new Set(tokenize(entry.style))
  }));
}

export function expandQuery(query) {
  const base = tokenize(query);
  const weighted = new Map();
  for (const t of base) weighted.set(t, 1);
  for (const t of base) for (const s of SYNONYMS[t] ?? []) if (!weighted.has(s)) weighted.set(s, 0.55);
  return { base, weighted };
}

export function search(index, query, { limit = 8, category = "", animated = false, tier = "", extra = [] } = {}) {
  const { base, weighted } = expandQuery(query);
  for (const word of extra.flatMap(tokenize)) if (!weighted.has(word)) weighted.set(word, 0.5);
  if (!weighted.size) return [];
  const cat = tokenize(category);
  const scored = [];
  for (const row of index) {
    if (cat.length && !cat.some((c) => row.category.has(c))) continue;
    if (animated && !row.entry.rigged) continue;
    if (tier && row.entry.tier !== tier) continue;
    let score = 0;
    const matched = new Set();
    for (const [token, w] of weighted) {
      let s = 0;
      if (row.name.has(token)) s = 6;
      else if (row.slug.has(token)) s = 5;
      else if (row.tags.has(token)) s = 4;
      else if (row.category.has(token)) s = 3;
      else if (row.kit.has(token)) s = 2;
      else if (row.summary.has(token)) s = 1.5;
      else if (row.style.has(token)) s = 1;
      else if (token.length >= 4 && [...row.name].some((n) => n.startsWith(token) || token.startsWith(n) && n.length >= 4)) s = 2.5;
      if (s > 0) { score += s * w; if (base.includes(token)) matched.add(token); }
    }
    if (score <= 0) continue;
    const coverage = base.length ? matched.size / base.length : 1;
    score *= 0.45 + 0.55 * coverage;
    if (row.entry.rigged) score += 0.2;
    scored.push({ entry: row.entry, score: Math.round(score * 100) / 100, matched: [...matched] });
  }
  scored.sort((a, b) => b.score - a.score || a.entry.slug.localeCompare(b.entry.slug));
  return scored.slice(0, limit);
}

export function confidence(results) {
  const top = results[0];
  if (!top) return "none";
  if (top.score >= 9) return "strong";
  if (top.score >= 4.5) return "fair";
  return "weak";
}

export function originLabel(entry) {
  const text = entry.originText ? ` ${entry.originText}` : "";
  if (entry.originKind === "ai-assisted") return `Drafted with AI help and finished by hand.${text}`.trim();
  if (entry.originKind === "procedural") return `Built from a procedural kit.${text}`.trim();
  if (entry.originKind === "hand-made") return `Made by hand.${text}`.trim();
  return entry.originText || "Origin not stated in the catalog.";
}

export function catalogFile(entries, { source = "grab3d", now = new Date() } = {}) {
  return { v: 1, source, generated: now.toISOString(), count: entries.length, models: entries.map(toSlim) };
}
