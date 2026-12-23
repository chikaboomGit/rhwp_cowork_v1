// Windows Firewall and the direct link (user request 2026-12-23): LAN participants connect to the host PC, so
// the exe that listens (process.execPath, the unpacked app; not the portable launcher) needs an inbound allow
// rule. A standard user cannot approve Windows' own question, so a missing or blocked rule is easy to miss: the
// relay link (outgoing) works while the direct link does not. Rules name a program by its path; every version is
// unpacked to the same %LOCALAPPDATA%\rhwp-cowork\app (nsis/portable.nsi, since 0.9.6), so one allow rule holds for
// later versions too. Builds before that (and a version started while another still runs from app) used
// app-<version>-<hash> folders of their own: the fix removes the rules of exes gone from there.
//
// The check runs PowerShell's NetSecurity cmdlets on the active store (no network, no files) and reports only
// enum values; the verdict is made here. [허용 설정] runs the fix elevated (UAC): it removes the inbound block
// rules Windows made for this exe when its question was cancelled, old rhwp-cowork rules of this exe or of exes
// that are gone, and any rule of an exe gone from the unpack folder (or from the temp folder of 0.9.2 and before),
// then adds a TCP allow rule for every profile. Public too (user decision 2026-12-23): the institution's LAN shows as
// a public network on staff PCs, and a rule without it left Windows asking again at every listen, its cancelled
// question becoming a block rule that the check reported at every hosting start. The scripts stay ASCII; the
// exe path reaches the check through an environment variable and the elevated fix inside its encoded command
// (environment variables do not cross UAC). No electron import: tests/unit/firewall.test.ts runs this module.

import { spawn } from 'node:child_process';
import { powershellPath } from './hangul-import.ts';

/**
 * ok: LAN participants can connect (allowed, or the firewall is off for this network); blocked: a block rule
 * applies; missing: no allow rule for a domain/private network; public: no allow rule on a public network (as
 * after the fix of 0.9.6 test builds before 2026-12-23, which left public out); unknown: the rules could not be read.
 */
export type FirewallState = 'ok' | 'blocked' | 'missing' | 'public' | 'unknown';

export const FW_RULE_NAME = 'rhwp-cowork';
/** The launcher's folder under %LOCALAPPDATA% (electron-builder.yml portable.unpackDirName). */
export const UNPACK_DIR_NAME = 'rhwp-cowork';

/** What the check prints: `profile=<name>|<enabled>|<default inbound>`, `category=<network category>` (of the
 *  link address's interface, else of every connected network), `rule=<action>|<profiles>|<protocol>|<local ports>|<exe|any>`
 *  per enabled inbound rule for this exe or for any program and service, then `end=1` (or `error=<message>`). */
export const CHECK_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
function Out-Line([string]$k, [string]$v) { [Console]::Out.WriteLine($k + '=' + ($v -replace '[\r\n]', ' ')) }
$cats = @()
try {
  if ($env:RHWP_FW_ADDR) {
    $ip = @(Get-NetIPAddress -IPAddress $env:RHWP_FW_ADDR -ErrorAction SilentlyContinue)
    if ($ip.Count -gt 0) { $cats = @(Get-NetConnectionProfile -InterfaceIndex $ip[0].InterfaceIndex -ErrorAction SilentlyContinue | ForEach-Object { [string]$_.NetworkCategory }) }
  }
  if ($cats.Count -eq 0) { $cats = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | ForEach-Object { [string]$_.NetworkCategory }) }
} catch { $cats = @() }
foreach ($c in $cats) { Out-Line 'category' $c }
try {
  $exe = [string]$env:RHWP_FW_EXE
  foreach ($p in @(Get-NetFirewallProfile -PolicyStore ActiveStore)) { Out-Line 'profile' ('{0}|{1}|{2}' -f $p.Name, $p.Enabled, $p.DefaultInboundAction) }
  $prog = @{}
  foreach ($f in @(Get-NetFirewallApplicationFilter -PolicyStore ActiveStore)) { $prog[[string]$f.InstanceID] = [string]$f.Program }
  $svc = @{}
  foreach ($f in @(Get-NetFirewallServiceFilter -PolicyStore ActiveStore)) { $svc[[string]$f.InstanceID] = [string]$f.Service }
  $ports = @{}
  foreach ($f in @(Get-NetFirewallPortFilter -PolicyStore ActiveStore)) { $ports[[string]$f.InstanceID] = $f }
  foreach ($r in @(Get-NetFirewallRule -PolicyStore ActiveStore -Direction Inbound -Enabled True)) {
    $id = [string]$r.InstanceID
    $p = [string]$prog[$id]
    if (-not $p -or $p -eq 'Any') {
      $s = [string]$svc[$id]
      if ($s -and $s -ne 'Any') { continue }
      $kind = 'any'
    } elseif ([Environment]::ExpandEnvironmentVariables($p) -ieq $exe) {
      $kind = 'exe'
    } else { continue }
    $proto = 'Any'
    $lp = 'Any'
    $pf = $ports[$id]
    if ($pf) { $proto = [string]$pf.Protocol; $lp = @($pf.LocalPort) -join ',' }
    Out-Line 'rule' ('{0}|{1}|{2}|{3}|{4}' -f $r.Action, $r.Profile, $proto, $lp, $kind)
  }
  Out-Line 'end' '1'
} catch {
  Out-Line 'error' ([string]$_.Exception.Message)
}
`;

/** The elevated fix; @@EXE@@ becomes the exe path as a PowerShell string. Exit 0: done, 2: failed. */
const FIX_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$exe = @@EXE@@
$name = '${FW_RULE_NAME}'
try {
  # the unpack folder, this exe's grandparent (...\rhwp-cowork\app or app-<version>-<id>), and the temp folder 0.9.2 and
  # before unpacked to (...\Local\Temp\rhwp-cowork): rules of exes gone from them were left by earlier builds, Windows'
  # own rules too. String splitting, not Split-Path: the same on every PowerShell
  $roots = @()
  $parts = $exe -split '\\'
  if ($parts.Count -ge 4 -and $parts[-2] -match '^app(-|$)' -and $parts[-3] -ieq '${UNPACK_DIR_NAME}') {
    $base = ($parts[0..($parts.Count - 4)] -join '\') + '\'
    $roots = @(($base + '${UNPACK_DIR_NAME}\'), ($base + 'Temp\' + '${UNPACK_DIR_NAME}\'))
  }
  $prog = @{}
  foreach ($f in @(Get-NetFirewallApplicationFilter -PolicyStore PersistentStore)) { $prog[[string]$f.InstanceID] = [Environment]::ExpandEnvironmentVariables([string]$f.Program) }
  foreach ($r in @(Get-NetFirewallRule -PolicyStore PersistentStore -Direction Inbound)) {
    $p = [string]$prog[[string]$r.InstanceID]
    $mine = $p -ieq $exe
    $ours = [string]$r.DisplayName -eq $name
    $kept = $false
    foreach ($x in $roots) { if ($p.StartsWith($x, [StringComparison]::OrdinalIgnoreCase)) { $kept = $true } }
    $gone = $false
    if (($ours -or $kept) -and $p -and $p -ne 'Any' -and -not $mine) { try { $gone = -not (Test-Path -LiteralPath $p) } catch { $gone = $false } }
    if (($mine -and ($ours -or [string]$r.Action -eq 'Block')) -or $gone) { Remove-NetFirewallRule -Name $r.Name -PolicyStore PersistentStore }
  }
  New-NetFirewallRule -DisplayName $name -Direction Inbound -Action Allow -Program $exe -Protocol TCP -Profile Domain,Private,Public -Enabled True -PolicyStore PersistentStore | Out-Null
  exit 0
} catch {
  exit 2
}
`;

/** Starts the fix (RHWP_FW_FIX: its encoded command) elevated and waits. Exit 1223: UAC cancelled, 3: not started. */
export const ELEVATE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$psi.Arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + $env:RHWP_FW_FIX
$psi.Verb = 'runas'
$psi.UseShellExecute = $true
$psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
try { $p = [System.Diagnostics.Process]::Start($psi) } catch {
  $e = $_.Exception
  while ($e -and -not ($e -is [System.ComponentModel.Win32Exception])) { $e = $e.InnerException }
  if ($e -and $e.NativeErrorCode -eq 1223) { exit 1223 }
  exit 3
}
$p.WaitForExit()
exit $p.ExitCode
`;

/** A PowerShell single-quoted string (PowerShell also ends such strings at the curly single quotes). */
export function psQuote(s: string): string {
  return `'${s.replace(/['\u2018\u2019\u201a\u201b]/g, (q) => q + q)}'`;
}

export function fixScript(exe: string): string {
  return FIX_SCRIPT.replace('@@EXE@@', () => psQuote(exe));
}

/** -EncodedCommand text: UTF-16LE, base64. */
export function encodePs(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function psArgs(script: string): string[] {
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePs(script)];
}

// ------------------------------------------------------------------ verdict

export interface FirewallRule {
  action: string;
  /** 'Any' or profile names. */
  profiles: string[];
  protocol: string;
  /** Local ports as printed: 'Any', '7700', '7000-7800', comma separated. */
  ports: string;
  /** exe: this program; any: every program and service. */
  kind: string;
}

export interface FirewallReport {
  profiles: Array<{ name: string; enabled: boolean; inboundAllow: boolean }>;
  /** Firewall profiles of the network(s): Domain, Private, Public. */
  categories: string[];
  rules: FirewallRule[];
  error: string | null;
  ended: boolean;
}

export function parseFirewallReport(text: string): FirewallReport {
  const r: FirewallReport = { profiles: [], categories: [], rules: [], error: null, ended: false };
  for (const raw of text.split(/\r?\n/)) {
    const i = raw.indexOf('=');
    if (i < 0) continue;
    const key = raw.slice(0, i).trim();
    const value = raw.slice(i + 1).trim();
    const f = value.split('|');
    if (key === 'profile' && f.length === 3) r.profiles.push({ name: f[0]!, enabled: f[1] !== 'False', inboundAllow: f[2] === 'Allow' });
    else if (key === 'category' && value) r.categories.push(value === 'DomainAuthenticated' ? 'Domain' : value);
    else if (key === 'rule' && f.length === 5) r.rules.push({ action: f[0]!, profiles: f[1]!.split(',').map((s) => s.trim()), protocol: f[2]!, ports: f[3]!, kind: f[4]! });
    else if (key === 'error') r.error = value || 'error';
    else if (key === 'end') r.ended = true;
  }
  return r;
}

function portIn(spec: string, port: number): boolean {
  return spec.split(',').some((s) => {
    const t = s.trim();
    if (/^any$/i.test(t)) return true;
    const m = /^(\d+)(?:-(\d+))?$/.exec(t);
    return m !== null && port >= Number(m[1]) && port <= Number(m[2] ?? m[1]);
  });
}

/** Whether TCP connections to `port` on a network of firewall profile `profile` reach the program. */
export function firewallVerdict(r: FirewallReport | null, port: number): FirewallState {
  if (!r || r.error !== null || !r.ended || !r.profiles.length) return 'unknown';
  const names = r.categories.length ? r.categories : ['Domain', 'Private', 'Public'];
  const active = r.profiles.filter((p) => p.enabled && names.includes(p.name));
  if (!active.length) return 'ok';
  const applies = (x: FirewallRule, profile: string) =>
    (x.profiles.includes('Any') || x.profiles.includes(profile)) && /^(any|tcp|6)$/i.test(x.protocol) && portIn(x.ports, port);
  if (active.some((p) => r.rules.some((x) => x.action === 'Block' && applies(x, p.name)))) return 'blocked';
  const closed = active.filter((p) => !p.inboundAllow && !r.rules.some((x) => x.action === 'Allow' && applies(x, p.name)));
  if (!closed.length) return 'ok';
  return closed.some((p) => p.name === 'Public') ? 'public' : 'missing';
}

// -------------------------------------------------------------------- texts

/** What the host's share panel shows (and the dialog at the start of hosting). */
export interface FirewallInfo {
  state: FirewallState;
  title: string;
  note: string;
  /** [허용 설정] is offered (every state but ok; its rule covers public networks too). */
  canFix: boolean;
}

const ASK_FIX = '[허용 설정]을 누르고 Windows 확인 창에서 [예]를 누르세요. 관리자 암호를 물으면 [안내 복사]로 전산 담당자에게 보낼 안내를 복사하세요.';

const TEXTS: Record<FirewallState, { title: string; note: string }> = {
  ok: { title: '', note: '' },
  blocked: { title: 'Windows 방화벽이 이 프로그램으로 들어오는 연결을 막고 있습니다.', note: `같은 망 참여자가 직접 링크로 들어오지 못합니다. ${ASK_FIX}` },
  missing: { title: 'Windows 방화벽에 이 프로그램의 허용 규칙이 없습니다.', note: `같은 망 참여자가 직접 링크로 들어오지 못할 수 있습니다. ${ASK_FIX}` },
  public: {
    title: '이 PC의 네트워크가 "공용 네트워크"인데 이 프로그램은 공용에서 허용되어 있지 않습니다.',
    note: `같은 망 참여자가 직접 링크로 들어오지 못합니다. [허용 설정]은 공용 네트워크에서도 허용합니다. ${ASK_FIX}`,
  },
  unknown: {
    title: 'Windows 방화벽 허용 여부를 확인하지 못했습니다.',
    note: '같은 망 참여자가 직접 링크로 들어오지 못하면 [허용 설정]을 누르거나, [안내 복사]로 전산 담당자에게 보낼 안내를 복사하세요.',
  },
};

export function firewallInfo(state: FirewallState): FirewallInfo {
  return { state, ...TEXTS[state], canFix: state !== 'ok' };
}

/** The dialog when hosting starts and the firewall is in the way. */
export function firewallDialog(state: FirewallState): { message: string; detail: string } {
  return {
    message: TEXTS[state].title,
    detail: `${TEXTS[state].note}\n\n다른 망(중계 서버) 링크는 방화벽과 관계없이 쓸 수 있습니다.\n허용될 때까지 공유 패널의 "같은 망" 칸에 이 알림이 남습니다.`,
  };
}

export type FixResult = 'ok' | 'cancelled' | 'failed';

/** What to tell after [허용 설정]; `state`: the check right after it (null: not checked). */
export function fixMessage(result: FixResult, state: FirewallState | null): { ok: boolean; text: string } {
  if (result === 'cancelled') return { ok: false, text: '방화벽 허용을 취소했습니다. 공유 패널의 [허용 설정]으로 다시 할 수 있습니다.' };
  if (result === 'failed') return { ok: false, text: '방화벽 허용 규칙을 넣지 못했습니다. [안내 복사]로 전산 담당자에게 보낼 안내를 복사하세요.' };
  if (state === 'ok') return { ok: true, text: '방화벽 허용을 마쳤습니다. 같은 망 참여자가 직접 링크로 들어올 수 있습니다.' };
  if (state === 'blocked' || state === 'missing' || state === 'public') {
    return { ok: false, text: '허용 규칙을 넣었지만 아직 막혀 있습니다(기관 보안 정책일 수 있음). [안내 복사]로 전산 담당자에게 보낼 안내를 복사하세요.' };
  }
  return { ok: true, text: '방화벽 허용 규칙을 넣었습니다.' };
}

/** [안내 복사]: what IT staff need (the exe of this user's unpacked app, the port, the commands). */
export function firewallGuide(exe: string, port: number, state: FirewallState): string {
  const q = psQuote(exe);
  return [
    '[rhwp 공동편집] Windows 방화벽 허용 요청',
    '',
    `같은 망 참여자가 이 PC의 공동편집(받는 연결, TCP ${port})에 들어오지 못합니다.`,
    ...(state === 'ok' ? [] : [`상태: ${TEXTS[state].title}`]),
    '',
    '허용할 프로그램(이 사용자 계정에 풀린 실행 파일):',
    exe,
    '',
    '관리자 권한 PowerShell에서 실행할 명령:',
    `Get-NetFirewallApplicationFilter -Program ${q} -PolicyStore PersistentStore -ErrorAction SilentlyContinue | Get-NetFirewallRule | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' } | Remove-NetFirewallRule`,
    `New-NetFirewallRule -DisplayName '${FW_RULE_NAME}' -Direction Inbound -Action Allow -Program ${q} -Protocol TCP -Profile Domain,Private,Public`,
    '',
    '· 첫 줄은 Windows가 이 프로그램에 만든 차단 규칙을 지웁니다(없으면 아무 일도 하지 않음).',
    '· 회사 망이 "공용 네트워크"로 잡힌 PC가 있어 공용까지 허용합니다(받는 연결 TCP만).',
    '· 새 버전도 같은 폴더에 풀리므로 한 번 허용하면 됩니다(다른 버전이 실행 중일 때 연 버전은 따로 풀려 다시 허용해야 합니다).',
    '· 직원 계정으로 프로그램을 연 채 공유 패널의 [허용 설정]을 누르고, Windows 확인 창에 관리자 계정을 넣어도 됩니다.',
  ].join('\n');
}

// --------------------------------------------------------------------- runs

/** Runs the check (Windows). Resolves to null when PowerShell could not run; never rejects. */
export function checkFirewall(opts: { exe: string; address: string | null; timeoutMs?: number }): Promise<FirewallReport | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(powershellPath(), psArgs(CHECK_SCRIPT), {
        env: { ...process.env, RHWP_FW_EXE: opts.exe, RHWP_FW_ADDR: opts.address ?? '' },
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (c: Buffer) => chunks.push(c));
    const killer = setTimeout(() => child.kill(), opts.timeoutMs ?? 60_000);
    let done = false;
    const finish = (ran: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(killer);
      resolve(ran ? parseFirewallReport(Buffer.concat(chunks).toString('utf8')) : null);
    };
    child.on('error', () => finish(false));
    child.on('close', () => finish(true));
  });
}

/** Runs the fix elevated (UAC; waits for the user up to five minutes). Never rejects. */
export function fixFirewall(exe: string, timeoutMs = 300_000): Promise<FixResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(powershellPath(), psArgs(ELEVATE_SCRIPT), {
        env: { ...process.env, RHWP_FW_FIX: encodePs(fixScript(exe)) },
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      resolve('failed');
      return;
    }
    const killer = setTimeout(() => child.kill(), timeoutMs);
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(killer);
      resolve(code === 0 ? 'ok' : code === 1223 ? 'cancelled' : 'failed');
    };
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}
