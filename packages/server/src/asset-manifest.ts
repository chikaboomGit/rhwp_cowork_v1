// Hash list ("manifest") of the files a relay serves: the editor build and the join page, plus the
// exe's own hash in the copy uploaded to the trust server (docs/relay-server.md).
//
//   { "app": "0.7.2", "files": { "edit/index.html": { "sha256": "…", "size": 123 }, "join/join.js": … },
//     "exe": { "sha256": "…", "size": 147116539 },       <- exe only in release/<version>.json
//     "sig": "…" }                                       <- only with update keys (update-signature.ts)
//
// Built by scripts/build-manifest.mjs; read by the relay (relay-server.ts) and the updater (desktop).

import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { APP_VERSION_RE } from '../../protocol/src/index.ts';

export interface FileHash {
  sha256: string;
  size: number;
}

export interface Manifest {
  app: string;
  files: Record<string, FileHash>;
  exe?: FileHash;
  /** Ed25519 signature over all of the above (update-signature.ts), base64. */
  sig?: string;
}

export interface ManifestRoots {
  /** The editor build (packages/client/dist, or resources/editor in the exe). */
  edit: string;
  /** The join page (packages/join-page, or resources/join-page). */
  join: string;
}

/** Largest manifest accepted from anywhere (the real one is ~15 KB). */
export const MAX_MANIFEST_BYTES = 1024 * 1024;
/** Join page files that are shipped (electron-builder.yml filter). */
const JOIN_FILE = /\.(html|js|css)$/i;
/** Keys are "edit/<path>" or "join/<path>" with plain path segments only. */
const KEY_RE = /^(edit|join)\/(?:[A-Za-z0-9_@()+,=~-][A-Za-z0-9_.@()+,=~-]*\/)*[A-Za-z0-9_@()+,=~-][A-Za-z0-9_.@()+,=~-]*$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const SIG_RE = /^[A-Za-z0-9+/]{86}==$/;

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function fileHash(path: string): Promise<FileHash> {
  return new Promise((resolveHash, reject) => {
    const h = createHash('sha256');
    let size = 0;
    createReadStream(path)
      .on('data', (c) => {
        size += (c as Buffer).length;
        h.update(c as Buffer);
      })
      .on('error', reject)
      .on('end', () => resolveHash({ sha256: h.digest('hex'), size }));
  });
}

function walk(dir: string, filter: (rel: string) => boolean): string[] {
  const out: string[] = [];
  const visit = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) visit(p);
      else if (e.isFile()) {
        const rel = relative(dir, p).split(sep).join('/');
        if (filter(rel)) out.push(rel);
      }
    }
  };
  visit(dir);
  return out.sort();
}

/** Hash every served file under the roots. */
export async function buildManifest(app: string, roots: ManifestRoots): Promise<Manifest> {
  if (!APP_VERSION_RE.test(app)) throw new Error(`not an app version: ${app}`);
  const files: Record<string, FileHash> = {};
  for (const rel of walk(roots.edit, () => true)) {
    const key = `edit/${rel}`;
    if (!KEY_RE.test(key)) throw new Error(`editor file name not allowed in the manifest: ${rel}`);
    files[key] = await fileHash(join(roots.edit, rel));
  }
  for (const rel of walk(roots.join, (r) => !r.includes('/') && JOIN_FILE.test(r))) {
    files[`join/${rel}`] = await fileHash(join(roots.join, rel));
  }
  return { app, files };
}

function isHash(x: unknown): x is FileHash {
  if (typeof x !== 'object' || x === null) return false;
  const h = x as Record<string, unknown>;
  return typeof h.sha256 === 'string' && SHA_RE.test(h.sha256) && Number.isSafeInteger(h.size) && (h.size as number) >= 0;
}

/** Parse and check a manifest; null when malformed or (with `app`) for another version. */
export function parseManifest(text: string, app?: string): Manifest | null {
  if (text.length > MAX_MANIFEST_BYTES) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const m = v as Record<string, unknown>;
  if (typeof m.app !== 'string' || !APP_VERSION_RE.test(m.app) || (app !== undefined && m.app !== app)) return null;
  if (typeof m.files !== 'object' || m.files === null || Array.isArray(m.files)) return null;
  const files: Record<string, FileHash> = {};
  for (const [k, h] of Object.entries(m.files as Record<string, unknown>)) {
    if (!KEY_RE.test(k) || !isHash(h)) return null;
    files[k] = { sha256: h.sha256, size: h.size };
  }
  if (!Object.keys(files).length) return null;
  if (m.exe !== undefined && !isHash(m.exe)) return null;
  return {
    app: m.app,
    files,
    ...(m.exe ? { exe: { sha256: (m.exe as FileHash).sha256, size: (m.exe as FileHash).size } } : {}),
    // anything else under "sig" counts as unsigned
    ...(typeof m.sig === 'string' && SIG_RE.test(m.sig) ? { sig: m.sig } : {}),
  };
}

/** Disk path of a manifest key ("edit/assets/x.js") under the roots. */
export function manifestPath(roots: ManifestRoots, key: string): string | null {
  if (!KEY_RE.test(key)) return null;
  const [root, ...rest] = key.split('/');
  return join(root === 'edit' ? roots.edit : roots.join, ...rest);
}

/** Files under the roots that are missing or differ from the manifest (empty = all good). */
export async function verifyFiles(manifest: Manifest, roots: ManifestRoots): Promise<string[]> {
  const bad: string[] = [];
  for (const [key, want] of Object.entries(manifest.files)) {
    const p = manifestPath(roots, key);
    try {
      if (!p || statSync(p).size !== want.size || (await fileHash(p)).sha256 !== want.sha256) bad.push(key);
    } catch {
      bad.push(key);
    }
  }
  return bad;
}
