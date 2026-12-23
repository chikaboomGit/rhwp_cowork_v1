// Windows Firewall check and fix (packages/desktop/src/firewall.ts): the verdict always; the PowerShell scripts
// against fake NetSecurity cmdlets when PowerShell 7 is available (`pwsh` on PATH, or the Docker image
// mcr.microsoft.com/powershell), as in hangul-import.test.ts. Windows itself is not checked here.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  CHECK_SCRIPT,
  ELEVATE_SCRIPT,
  encodePs,
  firewallGuide,
  firewallInfo,
  firewallVerdict,
  fixMessage,
  fixScript,
  parseFirewallReport,
  psQuote,
} from '../../packages/desktop/src/firewall.ts';

const PORT = 7700;
const report = (lines: string[]) => parseFirewallReport([...lines, 'end=1'].join('\r\n'));
const PROFILES = ['profile=Domain|True|Block', 'profile=Private|True|Block', 'profile=Public|True|Block'];

test('verdict: no rule on a private network is missing, on a public one public', () => {
  assert.equal(firewallVerdict(report(['category=Private', ...PROFILES]), PORT), 'missing');
  assert.equal(firewallVerdict(report(['category=Public', ...PROFILES]), PORT), 'public');
  // DomainAuthenticated is the domain profile
  assert.equal(firewallVerdict(report(['category=DomainAuthenticated', ...PROFILES, 'rule=Allow|Domain|Any|Any|exe']), PORT), 'ok');
});

test('verdict: an allow rule for the exe on that profile', () => {
  const ok = report(['category=Private', ...PROFILES, 'rule=Allow|Domain, Private|Any|Any|exe']);
  assert.equal(firewallVerdict(ok, PORT), 'ok');
  // the rule of 0.9.6 test builds before 2026-12-23 (domain and private only) does not cover a public network
  assert.equal(firewallVerdict(report(['category=Public', ...PROFILES, 'rule=Allow|Domain, Private|Any|Any|exe']), PORT), 'public');
  // what a staff PC showed (2026-12-23): public networks, that rule and Windows' block rules from a cancelled question;
  // after the fix: Windows' rules gone, the allow rule for every profile
  const seen = ['category=Public', 'category=Public', ...PROFILES, 'rule=Allow|Domain, Private|Any|Any|exe', 'rule=Block|Public|TCP|Any|exe', 'rule=Block|Public|UDP|Any|exe'];
  assert.equal(firewallVerdict(report(seen), PORT), 'blocked');
  assert.equal(firewallVerdict(report(['category=Public', 'category=Public', ...PROFILES, 'rule=Allow|Domain, Private, Public|TCP|Any|exe']), PORT), 'ok');
  assert.equal(firewallVerdict(report(['category=Public', ...PROFILES, 'rule=Allow|Any|TCP|Any|exe']), PORT), 'ok');
  // UDP only (Windows makes a TCP and a UDP rule) does not let the link in
  assert.equal(firewallVerdict(report(['category=Private', ...PROFILES, 'rule=Allow|Private|UDP|Any|exe']), PORT), 'missing');
});

test('verdict: a block rule wins over an allow rule', () => {
  const r = report(['category=Private', ...PROFILES, 'rule=Allow|Private|TCP|Any|exe', 'rule=Block|Private|TCP|Any|exe']);
  assert.equal(firewallVerdict(r, PORT), 'blocked');
  // a block rule for another profile does not apply
  assert.equal(firewallVerdict(report(['category=Private', ...PROFILES, 'rule=Allow|Private|TCP|Any|exe', 'rule=Block|Public|TCP|Any|exe']), PORT), 'ok');
});

test('verdict: rules for any program count by port', () => {
  const at = (ports: string, proto = 'TCP') => firewallVerdict(report(['category=Private', ...PROFILES, `rule=Allow|Any|${proto}|${ports}|any`]), PORT);
  assert.equal(at('7700'), 'ok');
  assert.equal(at('80,7000-7800'), 'ok');
  assert.equal(at('7701'), 'missing');
  assert.equal(at('RPC'), 'missing');
  assert.equal(at('7700', '6'), 'ok');
  assert.equal(at('7700', 'UDP'), 'missing');
});

test('verdict: firewall off or allowing by default for that network', () => {
  assert.equal(firewallVerdict(report(['category=Private', 'profile=Domain|True|Block', 'profile=Private|False|Block', 'profile=Public|True|Block']), PORT), 'ok');
  assert.equal(firewallVerdict(report(['category=Private', 'profile=Domain|True|Block', 'profile=Private|True|Allow', 'profile=Public|True|Block']), PORT), 'ok');
  // the network is not known: every profile that is on counts
  assert.equal(firewallVerdict(report([...PROFILES, 'rule=Allow|Domain, Private|Any|Any|exe']), PORT), 'public');
  assert.equal(firewallVerdict(report([...PROFILES, 'rule=Allow|Any|Any|Any|exe']), PORT), 'ok');
});

test('verdict: unreadable rules are unknown', () => {
  assert.equal(firewallVerdict(null, PORT), 'unknown');
  assert.equal(firewallVerdict(parseFirewallReport('category=Private\nerror=Access is denied.'), PORT), 'unknown');
  // killed before the end
  assert.equal(firewallVerdict(parseFirewallReport(['category=Private', ...PROFILES].join('\n')), PORT), 'unknown');
});

test('texts: [허용 설정] is offered whenever the link is in the way, public networks too; messages after the fix', () => {
  assert.deepEqual(
    (['blocked', 'missing', 'public', 'unknown'] as const).map((s) => firewallInfo(s).canFix),
    [true, true, true, true],
  );
  assert.equal(firewallInfo('ok').canFix, false);
  assert.equal(fixMessage('ok', 'ok').ok, true);
  assert.equal(fixMessage('ok', 'blocked').ok, false);
  // the rule covers public networks now: still public after it means a policy in the way
  assert.match(fixMessage('ok', 'public').text, /기관 보안 정책/);
  assert.equal(fixMessage('cancelled', null).ok, false);
  assert.match(fixMessage('failed', null).text, /전산 담당자/);
});

test('guide: the exe path quoted for PowerShell, the port', () => {
  const exe = "C:\\Users\\o'neil\\AppData\\Local\\rhwp-cowork\\app-0.9.6-0123456789abcdef\\rhwp-cowork.exe";
  const g = firewallGuide(exe, PORT, 'blocked');
  assert.ok(g.includes(`-Program 'C:\\Users\\o''neil\\AppData`), g);
  assert.ok(g.includes('TCP 7700'));
  assert.ok(g.includes(exe));
  assert.ok(g.includes('-Protocol TCP -Profile Domain,Private,Public'), g);
  assert.equal(psQuote('a\u2019b'), "'a\u2019\u2019b'");
});

test('scripts are ASCII; the fix carries the exe path in its encoded command', () => {
  for (const s of [CHECK_SCRIPT, ELEVATE_SCRIPT, fixScript('C:\\x.exe')]) assert.match(s, /^[\x09\x0a\x0d\x20-\x7e]*$/);
  const exe = 'C:\\Users\\홍길동\\AppData\\Local\\rhwp-cowork\\app-1\\rhwp-cowork.exe';
  const text = Buffer.from(encodePs(fixScript(exe)), 'base64').toString('utf16le');
  assert.ok(text.includes(`$exe = '${exe}'`));
  // the encoded commands fit a Windows command line (32767) with room to spare
  assert.ok(encodePs(fixScript(exe)).length < 8000);
  assert.ok(encodePs(CHECK_SCRIPT).length < 12000);
});

// ------------------------------------------------------- PowerShell runs

type Runner = (scriptPath: string, dir: string, env: Record<string, string>) => { stdout: string; status: number | null };

function findRunner(): Runner | null {
  if (spawnSync('pwsh', ['-NoProfile', '-Command', '1'], { encoding: 'utf8' }).status === 0) {
    return (script, _dir, env) => {
      const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 120_000 });
      return { stdout: r.stdout, status: r.status };
    };
  }
  const image = 'mcr.microsoft.com/powershell:latest';
  if (spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0) {
    return (script, dir, env) => {
      const e = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
      const inside = `/w/${script.slice(dir.length + 1)}`;
      const r = spawnSync('docker', ['run', '--rm', '-v', `${dir}:/w`, ...e, image, 'pwsh', '-NoProfile', '-NonInteractive', '-File', inside], {
        encoding: 'utf8',
        timeout: 180_000,
      });
      return { stdout: r.stdout, status: r.status };
    };
  }
  return null;
}

const runner = findRunner();
const skip = runner ? false : 'PowerShell 7 not available (pwsh or Docker image mcr.microsoft.com/powershell)';

/** Fake NetSecurity / NetTCPIP cmdlets over $global:spec (rules with id, program, service, protocol, ports, ...). */
const FAKE = String.raw`
$ErrorActionPreference = 'Stop'
function Get-NetIPAddress { param($IPAddress, $ErrorAction) @($global:spec.ips) | Where-Object { $_.ip -eq $IPAddress } | ForEach-Object { [pscustomobject]@{ InterfaceIndex = $_.idx } } }
function Get-NetConnectionProfile { param($InterfaceIndex, $ErrorAction) @($global:spec.nets) | Where-Object { $null -eq $InterfaceIndex -or $_.idx -eq $InterfaceIndex } | ForEach-Object { [pscustomobject]@{ NetworkCategory = $_.cat } } }
function Get-NetFirewallProfile { param($PolicyStore) if ($global:spec.denied) { throw 'Access is denied.' }; @($global:spec.profiles) | ForEach-Object { [pscustomobject]@{ Name = $_.name; Enabled = $_.enabled; DefaultInboundAction = $_.inbound } } }
function Get-NetFirewallApplicationFilter { param($PolicyStore) @($global:spec.rules) | ForEach-Object { [pscustomobject]@{ InstanceID = $_.id; Program = $_.program } } }
function Get-NetFirewallServiceFilter { param($PolicyStore) @($global:spec.rules) | ForEach-Object { [pscustomobject]@{ InstanceID = $_.id; Service = $_.service } } }
function Get-NetFirewallPortFilter { param($PolicyStore) @($global:spec.rules) | ForEach-Object { [pscustomobject]@{ InstanceID = $_.id; Protocol = $_.protocol; LocalPort = $_.ports } } }
function Get-NetFirewallRule { param($PolicyStore, $Direction, $Enabled)
  @($global:spec.rules) | Where-Object { $_.dir -eq $Direction -and ($null -eq $Enabled -or $_.enabled -eq $Enabled) } | ForEach-Object { [pscustomobject]@{ InstanceID = $_.id; Name = $_.id; DisplayName = $_.display; Action = $_.action; Profile = $_.profile } } }
function Remove-NetFirewallRule { param($Name, $PolicyStore) [Console]::Out.WriteLine('@@FAKE remove ' + $Name + ' ' + $PolicyStore) }
function New-NetFirewallRule { param($DisplayName, $Direction, $Action, $Program, $Protocol, [Alias('Profile')]$Prof, $Enabled, $PolicyStore)
  [Console]::Out.WriteLine('@@FAKE new ' + (ConvertTo-Json -Compress -InputObject ([ordered]@{ name = $DisplayName; dir = $Direction; action = $Action; program = $Program; protocol = $Protocol; profile = @($Prof); enabled = $Enabled; store = $PolicyStore })))
}
`;

function runPs(body: string, env: Record<string, string>, files: Record<string, string> = {}): { stdout: string; status: number | null } {
  const dir = mkdtempSync(join(tmpdir(), 'rhwp-fw-ps-'));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const script = join(dir, 'run.ps1');
    writeFileSync(script, `${FAKE}\n${body}`);
    return runner!(script, dir, env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const EXE = 'C:\\Users\\u\\AppData\\Local\\rhwp-cowork\\app-1\\rhwp-cowork.exe';

test('PowerShell: the three scripts parse', { skip }, () => {
  const { stdout } = runPs(
    String.raw`
foreach ($n in 'check.txt', 'fix.txt', 'elevate.txt') {
  $errs = $null
  $null = [System.Management.Automation.Language.Parser]::ParseInput([IO.File]::ReadAllText((Join-Path $PSScriptRoot $n)), [ref]$null, [ref]$errs)
  [Console]::Out.WriteLine('@@PARSE ' + $n + ' ' + @($errs).Count)
}`,
    {},
    { 'check.txt': CHECK_SCRIPT, 'fix.txt': fixScript("C:\\a'b\\x.exe"), 'elevate.txt': ELEVATE_SCRIPT },
  );
  assert.deepEqual(
    stdout.split(/\r?\n/).filter((l) => l.startsWith('@@PARSE')),
    ['@@PARSE check.txt 0', '@@PARSE fix.txt 0', '@@PARSE elevate.txt 0'],
  );
});

test('PowerShell: the check reports this exe and any-program rules, for the link address network', { skip }, () => {
  const rules = [
    // Windows' own block rule after its question was cancelled: path stored with a variable, other case
    { id: 'r1', dir: 'Inbound', enabled: 'True', program: '%LOCALAPPDATA%\\RHWP-COWORK\\app-1\\rhwp-cowork.exe', service: 'Any', action: 'Block', profile: 'Private', protocol: 'TCP', ports: 'Any' },
    { id: 'r2', dir: 'Inbound', enabled: 'True', program: 'Any', service: 'Any', action: 'Allow', profile: 'Domain, Private', protocol: 'TCP', ports: ['7700', '7800-7810'] },
    { id: 'r3', dir: 'Inbound', enabled: 'True', program: 'Any', service: 'Dnscache', action: 'Allow', profile: 'Any', protocol: 'TCP', ports: 'Any' },
    { id: 'r4', dir: 'Inbound', enabled: 'True', program: 'C:\\other.exe', service: 'Any', action: 'Allow', profile: 'Any', protocol: 'Any', ports: 'Any' },
    { id: 'r5', dir: 'Inbound', enabled: 'False', program: EXE, service: 'Any', action: 'Allow', profile: 'Any', protocol: 'Any', ports: 'Any' },
    { id: 'r6', dir: 'Outbound', enabled: 'True', program: EXE, service: 'Any', action: 'Block', profile: 'Any', protocol: 'Any', ports: 'Any' },
  ];
  const profiles = [
    { name: 'Domain', enabled: 'True', inbound: 'Block' },
    { name: 'Private', enabled: 'True', inbound: 'Block' },
    { name: 'Public', enabled: 'True', inbound: 'NotConfigured' },
  ];
  const base = { profiles, rules, ips: [{ ip: '192.168.0.10', idx: 7 }], nets: [{ idx: 7, cat: 'Private' }, { idx: 9, cat: 'Public' }] };
  const cases = [
    { name: 'address', spec: base, addr: '192.168.0.10' },
    { name: 'other', spec: base, addr: '10.0.0.1' },
    { name: 'denied', spec: { ...base, denied: true }, addr: '192.168.0.10' },
  ];
  const { stdout } = runPs(
    String.raw`
$cases = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'cases.json')) | ConvertFrom-Json
$check = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'check.txt'))
foreach ($c in $cases) {
  $global:spec = $c.spec
  $env:RHWP_FW_ADDR = $c.addr
  [Console]::Out.WriteLine('@@CASE ' + $c.name)
  & ([scriptblock]::Create($check))
}`,
    { RHWP_FW_EXE: EXE, LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
    { 'cases.json': JSON.stringify(cases), 'check.txt': CHECK_SCRIPT },
  );
  const parts = new Map<string, string>();
  let cur = '';
  for (const l of stdout.split(/\r?\n/)) {
    if (l.startsWith('@@CASE ')) cur = l.slice(7);
    else if (cur) parts.set(cur, `${parts.get(cur) ?? ''}${l}\n`);
  }
  const at = parseFirewallReport(parts.get('address') ?? '');
  assert.deepEqual(at.categories, ['Private'], stdout);
  assert.deepEqual(at.profiles.map((p) => `${p.name}:${p.enabled}:${p.inboundAllow}`), ['Domain:true:false', 'Private:true:false', 'Public:true:false']);
  assert.deepEqual(
    at.rules.map((r) => `${r.action}|${r.profiles.join('+')}|${r.protocol}|${r.ports}|${r.kind}`),
    ['Block|Private|TCP|Any|exe', 'Allow|Domain+Private|TCP|7700,7800-7810|any'],
  );
  assert.equal(at.ended, true);
  assert.equal(firewallVerdict(at, PORT), 'blocked');
  // the address is not on this PC: every connected network
  assert.deepEqual(parseFirewallReport(parts.get('other') ?? '').categories, ['Private', 'Public']);
  const denied = parseFirewallReport(parts.get('denied') ?? '');
  assert.equal(denied.error, 'Access is denied.');
  assert.equal(firewallVerdict(denied, PORT), 'unknown');
});

/** Runs the fix over fake rules: the ids it removed and the rules it added. */
function runFix(exe: string, rules: object[]): { removed: string[]; added: unknown[]; status: number | null; stdout: string } {
  const { stdout, status } = runPs(
    String.raw`
$global:spec = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'spec.json')) | ConvertFrom-Json
& ([scriptblock]::Create([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'fix.txt'))))`,
    {},
    { 'spec.json': JSON.stringify({ rules }), 'fix.txt': fixScript(exe) },
  );
  const fake = stdout.split(/\r?\n/).filter((l) => l.startsWith('@@FAKE '));
  return {
    removed: fake.filter((l) => l.startsWith('@@FAKE remove ')).map((l) => l.split(' ').slice(2).join(' ')),
    added: fake.filter((l) => l.startsWith('@@FAKE new ')).map((l) => JSON.parse(l.slice('@@FAKE new '.length))),
    status,
    stdout,
  };
}

// every profile, public too (user decision 2026-12-23), TCP only
const allowRule = (exe: string) => ({ name: 'rhwp-cowork', dir: 'Inbound', action: 'Allow', program: exe, protocol: 'TCP', profile: ['Domain', 'Private', 'Public'], enabled: 'True', store: 'PersistentStore' });

test('PowerShell: the fix removes block rules of this exe, old rhwp-cowork rules and rules of earlier builds, then allows it', { skip }, () => {
  const root = "C:\\Users\\o'neil\\AppData\\Local\\rhwp-cowork";
  const exe = `${root}\\app-2\\rhwp-cowork.exe`;
  const r = runFix(exe, [
    { id: 'b1', dir: 'Inbound', display: 'rhwp 공동편집', program: exe, action: 'Block', profile: 'Private' },
    { id: 'a1', dir: 'Inbound', display: 'rhwp 공동편집', program: exe, action: 'Allow', profile: 'Public' },
    { id: 'o1', dir: 'Inbound', display: 'rhwp-cowork', program: exe, action: 'Allow', profile: 'Domain, Private' },
    { id: 'o2', dir: 'Inbound', display: 'rhwp-cowork', program: 'C:\\gone\\rhwp-cowork.exe', action: 'Allow', profile: 'Domain, Private' },
    // another build's folder that is still there (an existing path inside the test container)
    { id: 'o3', dir: 'Inbound', display: 'rhwp-cowork', program: '/etc/hostname', action: 'Allow', profile: 'Domain, Private' },
    // Windows' own rules for exes of earlier builds, gone from the unpack folder (any case)
    { id: 'w1', dir: 'Inbound', display: 'rhwp 공동편집', program: `${root}\\app-1\\rhwp-cowork.exe`, action: 'Allow', profile: 'Private, Public' },
    { id: 'w2', dir: 'Inbound', display: 'rhwp-cowork.exe', program: "c:\\users\\o'neil\\appdata\\local\\RHWP-COWORK\\app-0.9.5-dev-abc\\rhwp-cowork.exe", action: 'Block', profile: 'Public' },
    { id: 'x1', dir: 'Inbound', display: 'other', program: 'C:\\other.exe', action: 'Block', profile: 'Any' },
    { id: 'x2', dir: 'Outbound', display: 'rhwp 공동편집', program: exe, action: 'Block', profile: 'Any' },
    // gone, but not in the unpack folder: not ours to remove
    { id: 'x3', dir: 'Inbound', display: 'other', program: 'C:\\gone\\other.exe', action: 'Allow', profile: 'Any' },
    { id: 'x4', dir: 'Inbound', display: 'other', program: `${root}-old\\x.exe`, action: 'Allow', profile: 'Any' },
    // Windows' rules for the temp folder 0.9.2 and before unpacked to (gone), and another program in that temp folder
    { id: 't1', dir: 'Inbound', display: 'rhwp-cowork.exe', program: "c:\\users\\o'neil\\appdata\\local\\temp\\rhwp-cowork\\rhwp-cowork.exe", action: 'Allow', profile: 'Private, Public' },
    { id: 'x5', dir: 'Inbound', display: 'other', program: "C:\\Users\\o'neil\\AppData\\Local\\Temp\\other\\x.exe", action: 'Allow', profile: 'Any' },
  ]);
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(r.removed, ['b1 PersistentStore', 'o1 PersistentStore', 'o2 PersistentStore', 'w1 PersistentStore', 'w2 PersistentStore', 't1 PersistentStore']);
  assert.deepEqual(r.added, [allowRule(exe)]);
});

test('PowerShell: the fix for the shared app folder (0.9.6); outside the unpack folder nothing else is removed', { skip }, () => {
  const root = 'C:\\Users\\u\\AppData\\Local\\rhwp-cowork';
  const exe = `${root}\\app\\rhwp-cowork.exe`;
  const old = `${root}\\app-0.9.6-dev-build20261223102816-0123456789abcdef\\rhwp-cowork.exe`;
  const shared = runFix(exe, [
    { id: 'k1', dir: 'Inbound', display: 'rhwp 공동편집', program: exe, action: 'Allow', profile: 'Private' },
    { id: 'k2', dir: 'Inbound', display: 'rhwp 공동편집', program: exe, action: 'Block', profile: 'Public' },
    { id: 'k3', dir: 'Inbound', display: 'rhwp 공동편집', program: old, action: 'Allow', profile: 'Private, Public' },
  ]);
  assert.equal(shared.status, 0, shared.stdout);
  assert.deepEqual(shared.removed, ['k2 PersistentStore', 'k3 PersistentStore']);
  assert.deepEqual(shared.added, [allowRule(exe)]);
  // a development run (electron.exe elsewhere): the unpack folder is unknown, so only its own rules
  const dev = 'C:\\dev\\node_modules\\electron\\dist\\electron.exe';
  const outside = runFix(dev, [{ id: 'k3', dir: 'Inbound', display: 'rhwp 공동편집', program: old, action: 'Allow', profile: 'Private, Public' }]);
  assert.equal(outside.status, 0, outside.stdout);
  assert.deepEqual(outside.removed, []);
  assert.deepEqual(outside.added, [allowRule(dev)]);
});
