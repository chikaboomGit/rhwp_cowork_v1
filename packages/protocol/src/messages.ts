// WebSocket messages between editor clients and the host server.
// Text frames carry JSON (these types); binary frames carry documents and blobs
// (see encodeFrame / decodeFrame).

import type { Run } from './ops.ts';
import type { Batch } from './ops.ts';
import type { LockEntry, LockTarget } from './locks.ts';
import type { ParaAddr } from './para-addr.ts';
import type { SequencedBatch } from './sequencer.ts';
import type { CompletionFeedback } from './complete.ts';

export type Role = 'host' | 'admin' | 'editor';

export interface UserInfo {
  id: string;
  name: string;
  color: string;
  role: Role;
  connected: boolean;
  /** Paragraph the caret is in (server state), for presence display. */
  caret?: ParaAddr;
}

export interface CheckpointInfo {
  n: number;
  seq: number;
  ts: number;
  by: string;
  byName: string;
  memo?: string;
  /** File name of the confirmed copy written on the host, when saved. */
  file?: string;
}

export interface DocInfo {
  name: string;
  format: 'hwp' | 'hwpx';
}

export type AttributionJSON = Array<{ addr: ParaAddr; runs: Run[] }>;

export type ClientMsg =
  | { t: 'op'; baseSeq: number; batch: Batch }
  /**
   * `seq`: server sequence the target's coordinates refer to (sent via ClientSync.control). `id`: comes
   * back in the lockResult. A refused paragraph stays asked for: its turn comes when it is free or was
   * held for `settings.maxHoldMs`, unless the asker takes or gives up another paragraph meanwhile.
   */
  | { t: 'lock'; target: LockTarget; seq: number; id?: number }
  | { t: 'unlock'; kind?: LockTarget['t'] }
  | { t: 'frozen' }
  /** Answer to {t:'flush'}: every edit made before it is acknowledged. */
  | { t: 'flushed' }
  | { t: 'digest'; seq: number; hash: string }
  | { t: 'resync' }
  | { t: 'checkpoint'; memo?: string }
  | { t: 'save' }
  /** The client cannot answer a snapshotRequest (export failed). */
  | { t: 'snapshotError'; reqId: string; error: string }
  /** Change my display name and / or author colour (#rrggbb: a palette colour or one mixed in the picker). */
  | { t: 'profile'; name?: string; color?: string }
  /**
   * Autocomplete at my caret (docs/autocomplete.md): one at a time, a new one replaces the last.
   * `model`: the user turned LLM suggestions on in this session (after the warning, docs/autocomplete.md 14);
   * without it the hub answers from the host PC's word dictionary only (or ends with 'model-off').
   */
  | { t: 'complete'; id: string; prefix: string; suffix: string; explicit?: boolean; model?: boolean }
  | { t: 'completeCancel'; id: string }
  /**
   * The host's own editor: paragraph texts of the opened document for the host PC's word dictionary
   * (sent only when {t:'llm', learn: true}; docs/autocomplete.md 9).
   */
  | { t: 'lexiconSeed'; texts: string[] }
  /**
   * What became of shown suggestion `id` (docs/autocomplete.md 10); sent only while the session
   * records ({t:'train', on: true}).
   */
  | ({ t: 'completeFeedback'; id: string } & CompletionFeedback)
  /** The host allows / stops recording suggestion choices for training in this session. */
  | { t: 'trainConsent'; on: boolean }
  /** Host only: participants may (not) save copies of the document on their own PCs in this session. */
  | { t: 'guestSave'; on: boolean }
  /** Presenter mode (0.9.5): `on` takes the presenter role (from whoever has it), `on: false` ends my own. */
  | { t: 'present'; on: boolean }
  /** The presenter's view moved: what is at the centre of the presenter's screen. */
  | ({ t: 'view' } & ViewSpot)
  | { t: 'ping' };

/**
 * A spot of the document, the same on every PC whatever its zoom and window: page index and the
 * position in that page in document pixels (zoom 1). Presenter mode keeps it at the screen centre.
 */
export interface ViewSpot {
  page: number;
  x: number;
  y: number;
}

/** Where autocomplete answers come from (docs/autocomplete.md). */
export type CompletionSource = 'model' | 'local' | 'off';

export type ServerMsg =
  /** Followed by one binary frame {kind:'doc'} with the base document. */
  | {
      t: 'welcome';
      you: UserInfo;
      doc: DocInfo;
      baseSeq: number;
      seq: number;
      /** Entries after baseSeq: replay them on the base document. */
      log: SequencedBatch[];
      /** Authorship at `seq` (after the log). */
      attribution: AttributionJSON;
      /** Lock table at `seq`. */
      locks: LockEntry[];
      users: UserInfo[];
      checkpoints: CheckpointInfo[];
      /** `maxHoldMs`: longest hold of a paragraph / table somebody else waits for (0: no limit). */
      settings: { idleLockMs: number; maxHoldMs?: number };
      /** A document lock or checkpoint of someone else is running: no edits until {t:'unfreeze'}. */
      freeze?: { holder: string; holderName: string };
      /** Participants may save copies on their own PCs (the host allowed it; never on tablets). */
      guestSave?: boolean;
    }
  | { t: 'ack'; id: string; seq: number; ts: number }
  | { t: 'op'; entry: SequencedBatch }
  | { t: 'reject'; id: string; reason: string; holder?: string }
  /** Lock table in the coordinates of server sequence `seq`. */
  | { t: 'locks'; seq: number; list: LockEntry[] }
  /** `target` is mapped to the coordinates of `seq`. */
  | { t: 'lockResult'; seq: number; target: LockTarget; ok: boolean; holder?: string; id?: number }
  /**
   * You held these locks for `maxHoldMs` and `toName` waits for one of them: send what you typed, then
   * unlock them (taken from you after a few seconds otherwise).
   */
  | { t: 'yield'; kinds: Array<LockTarget['t']>; toName: string }
  | { t: 'users'; list: UserInfo[] }
  /** Export the document at your current (fully acknowledged) state and send it as a {kind:'doc'} frame. */
  | { t: 'snapshotRequest'; reqId: string; format: 'hwp' | 'hwpx' }
  | { t: 'freeze'; holder: string; holderName: string }
  | { t: 'unfreeze' }
  /** Send typing you hold back (ClientSync) now, then answer {t:'flushed'} (before a save). */
  | { t: 'flush' }
  | { t: 'checkpoints'; list: CheckpointInfo[] }
  | { t: 'notice'; level: 'info' | 'warn' | 'error'; text: string }
  /** Your document digest differs from the reference: send {t:'resync'}. */
  | { t: 'desync'; seq: number }
  | { t: 'pong' }
  /**
   * Whether autocomplete can be asked for, and from where: 'model' (the host reaches a relay with a
   * model), 'local' (the host PC's word dictionary only), 'off'. `learn`: the host's dictionary
   * learns in this session (not for DRM documents), so the host's editor sends lexiconSeed.
   */
  | { t: 'llm'; available: boolean; source?: CompletionSource; learn?: boolean }
  /**
   * New text for suggestion `i` (0 when absent, < COMPLETE_CANDIDATES) of request `id`: append it to
   * that one; src 'local': from the host PC's word dictionary.
   */
  | { t: 'completeChunk'; id: string; text: string; i?: number; src?: 'local' }
  /**
   * The request ended. `final` (0.8.4): the suggestions to show, in order (the relay's pick, filled up
   * from the host's dictionary); `local`: which of them came from the dictionary. Without `final`
   * the editor ranks the streamed texts itself.
   */
  | { t: 'completeEnd'; id: string; ok: boolean; reason?: string; final?: string[]; local?: number[] }
  /**
   * Recording suggestion choices for training (docs/autocomplete.md 10): `offered` when the relay
   * keeps a training record (--train-db) and the document is not a DRM one; `on` unless the host turned it off.
   */
  | { t: 'train'; offered: boolean; on: boolean }
  /** The host allowed / stopped saving by participants (what it is at joining comes with the welcome). */
  | { t: 'guestSave'; on: boolean }
  /** Before the welcome, while approval is on: the host has not let this person in yet. */
  | { t: 'entry'; state: 'waiting' }
  /** To the host only: people waiting for approval, and whether approval is on. */
  | { t: 'entryRequests'; approval: boolean; list: EntryRequest[] }
  /** `denied`: the host refused the entry request; `expired`: nobody answered it in time. */
  | { t: 'bye'; reason: 'kicked' | 'session-ended' | 'replaced' | 'denied' | 'expired' }
  /** Presenter mode: who presents now (null: nobody). Sent to everyone on change and after each welcome. */
  | { t: 'presenter'; id: string | null }
  /** The presenter's view (to everyone else; after the welcome too, when there is one). */
  | ({ t: 'view' } & ViewSpot);

/** Someone who opened the invite link and waits for the host (auth.ts, hub.admit). */
export interface EntryRequest {
  id: string;
  name: string;
  /** Address as the host sees it (the relay's for relayed people). */
  ip: string;
  /** When they asked (ms). */
  at: number;
}

export interface FrameHeader {
  kind: 'doc' | 'blob';
  /** doc: snapshot request id (client->server) or 'base' (server->client); blob: blob id. */
  id: string;
  seq?: number;
}

/** Binary frame: [u32 BE header length][header JSON (UTF-8)][payload]. */
export function encodeFrame(header: FrameHeader, payload: Uint8Array): Uint8Array {
  const h = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + h.length + payload.length);
  new DataView(out.buffer).setUint32(0, h.length, false);
  out.set(h, 4);
  out.set(payload, 4 + h.length);
  return out;
}

export function decodeFrame(data: Uint8Array): { header: FrameHeader; payload: Uint8Array } {
  if (data.length < 4) throw new Error('short frame');
  const len = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, false);
  if (4 + len > data.length) throw new Error('bad frame header length');
  const header = JSON.parse(new TextDecoder().decode(data.subarray(4, 4 + len))) as FrameHeader;
  return { header, payload: data.subarray(4 + len) };
}

/** Light highlight colours (readable under black text), picked deterministically per user. */
export const AUTHOR_COLORS = [
  '#ffd6a5', '#caffbf', '#9bf6ff', '#bdb2ff', '#ffc6ff', '#fdffb6',
  '#a0c4ff', '#ffadad', '#d0f4de', '#e4c1f9', '#f1c0e8', '#b9fbc0',
];

/**
 * An author colour as stored and sent: lower-case #rrggbb (from the palette or mixed in the
 * colour picker), null for anything else. Colours go into inline styles, so nothing else passes.
 */
export function authorColor(raw: unknown): string | null {
  return typeof raw === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toLowerCase() : null;
}

/** How many characters 문자표 keeps as 자주 쓰는 문자 (user request 2026-12-22). */
export const MAX_FAVORITE_SYMBOLS = 64;

/**
 * 자주 쓰는 문자 as stored (profile.json, localStorage): one string of single characters in the user's order,
 * without control characters, blanks, unpaired surrogates or repeats, at most MAX_FAVORITE_SYMBOLS. An empty
 * string is a valid (empty) list; null for anything that is not a string.
 */
export function favoriteSymbols(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const seen = new Set<string>();
  for (const ch of raw) {
    if (/[\p{C}\p{Z}\s]/u.test(ch) || seen.has(ch)) continue;
    seen.add(ch);
    if (seen.size === MAX_FAVORITE_SYMBOLS) break;
  }
  return [...seen].join('');
}

export function colorFor(seed: string, taken: ReadonlySet<string> = new Set()): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619) >>> 0;
  for (let k = 0; k < AUTHOR_COLORS.length; k++) {
    const c = AUTHOR_COLORS[(h + k) % AUTHOR_COLORS.length]!;
    if (!taken.has(c)) return c;
  }
  return AUTHOR_COLORS[h % AUTHOR_COLORS.length]!;
}
