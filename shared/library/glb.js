const MAGIC = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;
const enc = new TextEncoder();
const dec = new TextDecoder();

export class GlbError extends Error {
  constructor(message) { super(message); this.name = "GlbError"; }
}

const pad4 = (n) => (n + 3) & ~3;

export function isGlb(bytes) {
  return bytes instanceof Uint8Array && bytes.length >= 20 && new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true) === MAGIC;
}

export function parseGlb(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new GlbError("The model data is not a byte array.");
  if (bytes.length < 20) throw new GlbError("The file is too small to be a GLB model.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== MAGIC) throw new GlbError("The file is not a GLB model.");
  const version = view.getUint32(4, true);
  if (version !== 2) throw new GlbError(`GLB version ${version} is not supported.`);
  const total = view.getUint32(8, true);
  if (total > bytes.length) throw new GlbError("The GLB file is cut off. The download may be incomplete.");
  let offset = 12;
  let json = null;
  let bin = null;
  while (offset + 8 <= total) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + length > total) throw new GlbError("A GLB chunk runs past the end of the file.");
    if (type === JSON_CHUNK && !json) {
      try { json = JSON.parse(dec.decode(bytes.subarray(start, start + length))); }
      catch { throw new GlbError("The GLB description is damaged."); }
    } else if (type === BIN_CHUNK && !bin) bin = bytes.subarray(start, start + length);
    offset = start + pad4(length);
  }
  if (!json) throw new GlbError("The GLB has no description chunk.");
  if (!json.asset || !String(json.asset.version).startsWith("2")) throw new GlbError("The GLB is not glTF 2.0.");
  return { json, bin };
}

export function writeGlb(json, bin) {
  const jsonBytes = enc.encode(JSON.stringify(json));
  const jsonLength = pad4(jsonBytes.length);
  const binLength = bin ? pad4(bin.length) : 0;
  const total = 12 + 8 + jsonLength + (bin ? 8 + binLength : 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, MAGIC, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, JSON_CHUNK, true);
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.length, 20 + jsonLength);
  if (bin) {
    const at = 20 + jsonLength;
    view.setUint32(at, binLength, true);
    view.setUint32(at + 4, BIN_CHUNK, true);
    out.set(bin, at + 8);
  }
  return out;
}

const MIME_BY_EXT = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };

export function sniffImageMime(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) return "image/webp";
  return null;
}

function dataUri(uri) {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(uri);
  if (!m) return null;
  if (m[2]) {
    const raw = atob(m[3]);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return { bytes: out, mime: m[1] || null };
  }
  return { bytes: enc.encode(decodeURIComponent(m[3])), mime: m[1] || null };
}

export function imageBytes(doc, imageIndex) {
  const image = doc.json.images?.[imageIndex];
  if (!image) return null;
  if (image.bufferView !== undefined) {
    const view = doc.json.bufferViews?.[image.bufferView];
    if (!view || !doc.bin) return null;
    const start = view.byteOffset ?? 0;
    const bytes = doc.bin.slice(start, start + view.byteLength);
    return { bytes, mime: image.mimeType || sniffImageMime(bytes) };
  }
  if (typeof image.uri === "string" && image.uri.startsWith("data:")) {
    const parsed = dataUri(image.uri);
    return parsed ? { bytes: parsed.bytes, mime: parsed.mime || sniffImageMime(parsed.bytes) } : null;
  }
  if (typeof image.uri === "string") {
    const ext = image.uri.split("?")[0].split(".").pop().toLowerCase();
    return { external: image.uri, mime: MIME_BY_EXT[ext] ?? null };
  }
  return null;
}

export function appendImage(doc, bytes, mime) {
  const json = doc.json;
  const base = doc.bin ? pad4(doc.bin.length) : 0;
  const bin = new Uint8Array(pad4(base + bytes.length));
  if (doc.bin) bin.set(doc.bin, 0);
  bin.set(bytes, base);
  json.buffers = json.buffers?.length ? json.buffers : [{ byteLength: 0 }];
  json.buffers[0].byteLength = bin.length;
  delete json.buffers[0].uri;
  json.bufferViews = json.bufferViews ?? [];
  json.bufferViews.push({ buffer: 0, byteOffset: base, byteLength: bytes.length });
  json.images = json.images ?? [];
  json.images.push({ bufferView: json.bufferViews.length - 1, mimeType: mime });
  doc.bin = bin;
  return json.images.length - 1;
}

export function cloneTextureWithImage(doc, textureIndex, imageIndex) {
  const json = doc.json;
  const source = json.textures[textureIndex];
  const next = { ...source };
  delete next.extensions;
  next.source = imageIndex;
  json.textures.push(next);
  return json.textures.length - 1;
}

function cleanName(name, index) {
  const base = String(name ?? "").replace(/\.\d{3}$/, "").replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim();
  return base || `Part ${index + 1}`;
}

export function listMaterials(doc) {
  const json = doc.json;
  const uses = new Map();
  for (const mesh of json.meshes ?? []) for (const primitive of mesh.primitives ?? []) {
    if (primitive.material !== undefined) uses.set(primitive.material, (uses.get(primitive.material) ?? 0) + 1);
  }
  const taken = new Map();
  return (json.materials ?? []).map((material, index) => {
    const pbr = material.pbrMetallicRoughness ?? {};
    const factor = pbr.baseColorFactor ?? [1, 1, 1, 1];
    const textureIndex = pbr.baseColorTexture?.index;
    const imageIndex = textureIndex !== undefined ? json.textures?.[textureIndex]?.source : undefined;
    const label = cleanName(material.name, index);
    const seen = taken.get(label.toLowerCase()) ?? 0;
    taken.set(label.toLowerCase(), seen + 1);
    return {
      index,
      name: material.name ?? "",
      label: seen ? `${label} ${seen + 1}` : label,
      factor,
      textureIndex,
      imageIndex,
      hasTexture: imageIndex !== undefined,
      alphaMode: material.alphaMode ?? "OPAQUE",
      primitives: uses.get(index) ?? 0,
      metallic: pbr.metallicFactor ?? 1,
      roughness: pbr.roughnessFactor ?? 1
    };
  }).filter((m) => m.primitives > 0 || (json.materials ?? []).length === 1);
}

export function setBaseColorFactor(doc, materialIndex, factor) {
  const material = doc.json.materials[materialIndex];
  material.pbrMetallicRoughness = material.pbrMetallicRoughness ?? {};
  material.pbrMetallicRoughness.baseColorFactor = factor;
}

export function setBaseTexture(doc, materialIndex, textureIndex) {
  const material = doc.json.materials[materialIndex];
  material.pbrMetallicRoughness = material.pbrMetallicRoughness ?? {};
  const previous = material.pbrMetallicRoughness.baseColorTexture ?? {};
  material.pbrMetallicRoughness.baseColorTexture = { ...previous, index: textureIndex };
}

function multiply(a, b) {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}

function nodeMatrix(node) {
  if (node.matrix) return node.matrix.slice();
  const [x = 0, y = 0, z = 0, w = 1] = node.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  const [tx, ty, tz] = node.translation ?? [0, 0, 0];
  const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z;
  return [
    (1 - 2 * (yy + zz)) * sx, 2 * (xy + wz) * sx, 2 * (xz - wy) * sx, 0,
    2 * (xy - wz) * sy, (1 - 2 * (xx + zz)) * sy, 2 * (yz + wx) * sy, 0,
    2 * (xz + wy) * sz, 2 * (yz - wx) * sz, (1 - 2 * (xx + yy)) * sz, 0,
    tx, ty, tz, 1
  ];
}

export function bounds(doc) {
  const json = doc.json;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const visit = (index, parent, depth) => {
    const node = json.nodes?.[index];
    if (!node || depth > 64) return;
    const world = multiply(parent, nodeMatrix(node));
    if (node.mesh !== undefined) {
      for (const primitive of json.meshes?.[node.mesh]?.primitives ?? []) {
        const accessor = json.accessors?.[primitive.attributes?.POSITION];
        if (!accessor?.min || !accessor?.max) continue;
        for (let corner = 0; corner < 8; corner++) {
          const p = [corner & 1 ? accessor.max[0] : accessor.min[0], corner & 2 ? accessor.max[1] : accessor.min[1], corner & 4 ? accessor.max[2] : accessor.min[2]];
          for (let axis = 0; axis < 3; axis++) {
            const v = world[axis] * p[0] + world[4 + axis] * p[1] + world[8 + axis] * p[2] + world[12 + axis];
            if (v < min[axis]) min[axis] = v;
            if (v > max[axis]) max[axis] = v;
          }
        }
      }
    }
    for (const child of node.children ?? []) visit(child, world, depth + 1);
  };
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const scene = json.scenes?.[json.scene ?? 0];
  for (const root of scene?.nodes ?? (json.nodes ?? []).map((_, i) => i)) visit(root, identity, 0);
  if (!Number.isFinite(min[0])) return null;
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  return { min, max, size, center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2], radius: Math.hypot(...size) / 2 };
}

export function triangleCount(doc) {
  const json = doc.json;
  let total = 0;
  for (const mesh of json.meshes ?? []) for (const primitive of mesh.primitives ?? []) {
    const mode = primitive.mode ?? 4;
    if (mode !== 4) continue;
    const accessor = json.accessors?.[primitive.indices ?? primitive.attributes?.POSITION];
    if (accessor) total += Math.floor(accessor.count / 3);
  }
  return total;
}

export function animationClips(doc) {
  const json = doc.json;
  return (json.animations ?? []).map((animation, index) => {
    let duration = 0;
    for (const sampler of animation.samplers ?? []) {
      const accessor = json.accessors?.[sampler.input];
      if (accessor?.max?.[0] > duration) duration = accessor.max[0];
    }
    return { index, name: animation.name || `clip ${index + 1}`, duration: Math.round(duration * 1000) / 1000 };
  });
}

export function inspectGlb(bytes) {
  const doc = parseGlb(bytes);
  const materials = listMaterials(doc);
  return {
    doc,
    materials,
    bounds: bounds(doc),
    triangles: triangleCount(doc),
    clips: animationClips(doc),
    external: (doc.json.images ?? []).some((image) => typeof image.uri === "string" && !image.uri.startsWith("data:")) || (doc.json.buffers ?? []).some((b, i) => typeof b.uri === "string" && !b.uri.startsWith("data:") && i >= 0)
  };
}
