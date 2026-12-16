// Relay server log file (rhwp-cowork.exe --relay, --relay-log-file / --relay-log-level): one line per event with
// an ISO time and the level, appended; when the file passes `maxBytes` it moves to <file>.1 (older
// ones to .2 .. .<keep>). Writing never throws: a log problem must not stop the relay.

import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LogLevel } from './llm-gateway.ts';

const RANK: Record<LogLevel, number> = { error: 0, info: 1, debug: 2 };

export interface LogFileOptions {
  level: LogLevel;
  maxBytes?: number;
  keep?: number;
  /** Also print (console in development). */
  echo?: (line: string) => void;
}

export interface LevelLogger {
  (level: LogLevel, line: string): void;
  readonly path: string;
}

export function createLogFile(path: string, opts: LogFileOptions): LevelLogger {
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  const keep = opts.keep ?? 3;
  let size = -1;
  try {
    mkdirSync(dirname(path), { recursive: true });
    size = existsSync(path) ? statSync(path).size : 0;
  } catch {
    size = 0;
  }
  const rotate = () => {
    try {
      rmSync(`${path}.${keep}`, { force: true });
      for (let i = keep - 1; i >= 1; i--) if (existsSync(`${path}.${i}`)) renameSync(`${path}.${i}`, `${path}.${i + 1}`);
      renameSync(path, `${path}.1`);
    } catch {
      /* keep appending to the current file */
    }
    size = 0;
  };
  const log = ((level: LogLevel, line: string) => {
    if (RANK[level] > RANK[opts.level]) return;
    const text = `[${new Date().toISOString()}] ${level.toUpperCase().padEnd(5)} ${line}`;
    opts.echo?.(text);
    try {
      if (size >= maxBytes) rotate();
      appendFileSync(path, `${text}\n`);
      size += Buffer.byteLength(text) + 1;
    } catch {
      /* not important enough to stop the relay */
    }
  }) as LevelLogger;
  Object.defineProperty(log, 'path', { value: path });
  return log;
}
