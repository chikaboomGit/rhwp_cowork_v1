// Where manifests of other versions come from (docs/relay-server.md): the trust server
// (https://otmgt.fss.or.kr/rhwp/manifests/<version>.json by default, an Apache serving static files),
// a disk cache of what it returned, and a folder an administrator may fill by hand.
// Used by the relay (its own exe hash, other versions under the "verified" policy) and by the
// desktop updater (hash of a new exe). The fetch function is injected: Electron passes net.fetch
// (Chromium network stack: Windows certificate store and proxy), Node and the tests pass fetch.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_VERSION_RE } from '../../protocol/src/index.ts';
import { MAX_MANIFEST_BYTES, parseManifest, type Manifest } from './asset-manifest.ts';

export interface TrustConfig {
  /** Base URL of the manifests, e.g. https://otmgt.fss.or.kr/rhwp/manifests/ ('' = no trust server). */
  manifestUrl: string;
  /** Accept an http:// base URL (off by default: a manifest swapped on the way defeats the hash check). */
  allowHttp: boolean;
  /** Public keys (update-signature.ts) a manifest used for an update must be signed with; none = the certificate decides. */
  updateKeys?: string[];
}

export interface FetchedText {
  status: number;
  text: string;
}

export type FetchText = (url: string) => Promise<FetchedText>;

/** Minimal shape of fetch / Electron's net.fetch used here. */
type FetchLike = (url: string, init: { signal: AbortSignal; redirect: 'error'; cache?: 'no-store' }) => Promise<{
  status: number;
  body: ReadableStream<Uint8Array> | null;
}>;

/** GET a small text resource with a time limit and a size cap (no redirects). */
export function makeFetchText(fetchImpl: FetchLike, timeoutMs = 10_000, maxBytes = MAX_MANIFEST_BYTES): FetchText {
  return async (url) => {
    const signal = AbortSignal.timeout(timeoutMs);
    const res = await fetchImpl(url, { signal, redirect: 'error', cache: 'no-store' });
    if (res.status !== 200 || !res.body) return { status: res.status, text: '' };
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error('too large');
      }
      chunks.push(value);
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.length;
    }
    return { status: 200, text: new TextDecoder('utf-8', { fatal: true }).decode(all) };
  };
}

/** URL of `version`'s manifest, or null when there is no usable trust server or the version is odd. */
export function manifestUrlOf(trust: TrustConfig | null, version: string): string | null {
  if (!trust?.manifestUrl || !APP_VERSION_RE.test(version)) return null;
  let base: URL;
  try {
    base = new URL(trust.manifestUrl.endsWith('/') ? trust.manifestUrl : `${trust.manifestUrl}/`);
  } catch {
    return null;
  }
  if (base.protocol !== 'https:' && !(trust.allowHttp && base.protocol === 'http:')) return null;
  if (base.username || base.password || base.search || base.hash) return null;
  return new URL(`${version}.json`, base).toString();
}

export type ManifestLookup =
  | { ok: true; manifest: Manifest; from: 'cache' | 'trust' | 'folder' }
  | { ok: false; error: 'no-trust' | 'unreachable' | 'not-found' | 'invalid' };

export interface ManifestSourceOptions {
  trust: TrustConfig | null;
  fetchText: FetchText;
  /** Where manifests from the trust server are kept (they never change for a version). */
  cacheDir?: string;
  /** Folder an administrator fills by hand (<version>.json), used when the trust server is not reachable. */
  folder?: string;
  /** Wait before asking the trust server again after a failure. */
  retryMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

export class ManifestSource {
  private opts: ManifestSourceOptions;
  private failedAt = new Map<string, { at: number; error: 'unreachable' | 'not-found' | 'invalid' }>();
  private memory = new Map<string, Manifest>();

  constructor(opts: ManifestSourceOptions) {
    this.opts = opts;
  }

  get trustConfigured(): boolean {
    return manifestUrlOf(this.opts.trust, '0.0.0') !== null;
  }

  /** The trust server is asked over https: its certificate says who answers (not so with allowHttp and an http:// URL). */
  get overHttps(): boolean {
    return manifestUrlOf(this.opts.trust, '0.0.0')?.startsWith('https:') === true;
  }

  private readFile(dir: string | undefined, version: string): Manifest | null {
    if (!dir) return null;
    const p = join(dir, `${version}.json`);
    try {
      return existsSync(p) ? parseManifest(readFileSync(p, 'utf8'), version) : null;
    } catch {
      return null;
    }
  }

  private remember(version: string, m: Manifest): void {
    this.memory.set(version, m);
    if (!this.opts.cacheDir) return;
    try {
      mkdirSync(this.opts.cacheDir, { recursive: true });
      const p = join(this.opts.cacheDir, `${version}.json`);
      writeFileSync(`${p}.tmp`, JSON.stringify(m));
      renameSync(`${p}.tmp`, p);
    } catch (err) {
      this.opts.log?.(`manifest cache not written: ${(err as Error).message}`);
    }
  }

  /** Ask the trust server only (no cache, no folder): used to re-check an exe at start. */
  async fromTrust(version: string): Promise<ManifestLookup> {
    const url = manifestUrlOf(this.opts.trust, version);
    if (!url) return { ok: false, error: APP_VERSION_RE.test(version) ? 'no-trust' : 'invalid' };
    const now = (this.opts.now ?? Date.now)();
    const failed = this.failedAt.get(version);
    if (failed && now - failed.at < (this.opts.retryMs ?? 5 * 60_000)) return { ok: false, error: failed.error };
    let error: 'unreachable' | 'not-found' | 'invalid';
    let why = '';
    try {
      const r = await this.opts.fetchText(url);
      if (r.status === 200) {
        const m = parseManifest(r.text, version);
        if (m) {
          this.failedAt.delete(version);
          this.remember(version, m);
          return { ok: true, manifest: m, from: 'trust' };
        }
        error = 'invalid';
      } else {
        error = r.status === 404 || r.status === 410 ? 'not-found' : 'unreachable';
        why = `status ${r.status}`;
      }
    } catch (err) {
      why = (err as Error).message; // e.g. net::ERR_CERT_DATE_INVALID
      error = (err as Error).message === 'too large' ? 'invalid' : 'unreachable';
    }
    this.failedAt.set(version, { at: now, error });
    this.opts.log?.(`manifest ${version} from the trust server: ${error}${why ? ` (${why})` : ''}`);
    return { ok: false, error };
  }

  /** What was already fetched for `version` (no network): lets a downloaded update be checked again offline. */
  cached(version: string): Manifest | null {
    return APP_VERSION_RE.test(version) ? (this.memory.get(version) ?? this.readFile(this.opts.cacheDir, version)) : null;
  }

  /** Cache, then the trust server, then the administrator's folder. */
  async get(version: string): Promise<ManifestLookup> {
    if (!APP_VERSION_RE.test(version)) return { ok: false, error: 'invalid' };
    const mem = this.memory.get(version);
    if (mem) return { ok: true, manifest: mem, from: 'cache' };
    const cached = this.readFile(this.opts.cacheDir, version);
    if (cached) {
      this.memory.set(version, cached);
      return { ok: true, manifest: cached, from: 'cache' };
    }
    const fromTrust = await this.fromTrust(version);
    if (fromTrust.ok) return fromTrust;
    const folder = this.readFile(this.opts.folder, version);
    if (folder) return { ok: true, manifest: folder, from: 'folder' };
    return fromTrust;
  }
}
