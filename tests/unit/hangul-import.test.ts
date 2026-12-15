// Hangul import (packages/desktop/src/hangul-import.ts): the pure parts always; the PowerShell script
// against a fake Hangul (ROT, documents, GetTextFile) when PowerShell 7 is available
// (`pwsh` on PATH, or the Docker image mcr.microsoft.com/powershell). The fake refuses every call it does
// not know (Save, SaveAs, Open, MovePos ...), so a forbidden call fails the test.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BOOTSTRAP,
  compactScript,
  describeHangulError,
  HANGUL_SCRIPT,
  hangulEnv,
  headKind,
  KNOWN_DRM_POPUP,
  leftOpenReason,
  needsHangulImport,
  parseHangulOutput,
  powershellArgs,
  stepReport,
} from '../../packages/desktop/src/hangul-import.ts';

const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

test('head kinds', () => {
  assert.equal(headKind(new Uint8Array(OLE)), 'hwp');
  assert.equal(headKind(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0])), 'hwpx');
  assert.equal(headKind(new Uint8Array([0x9b, 0x20, 0x44, 0x52, 0x4d, 0x4f, 0x4e, 0x45])), 'other');
  assert.equal(headKind(new Uint8Array([0xd0, 0xcf])), 'other');
});

test('only encrypted-looking .hwp/.hwpx files need Hangul', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rhwp-hangul-'));
  try {
    const put = (name: string, bytes: number[]) => {
      const p = join(dir, name);
      writeFileSync(p, Buffer.from(bytes));
      return p;
    };
    assert.equal(needsHangulImport(put('plain.hwp', [...OLE, 1, 2])), false);
    assert.equal(needsHangulImport(put('plain.hwpx', [0x50, 0x4b, 0x03, 0x04, 9])), false);
    assert.equal(needsHangulImport(put('drm.hwp', [0x9b, 0x20, 0x44, 0x52, 0x4d, 0x4f, 0x4e, 0x45, 0])), true);
    assert.equal(needsHangulImport(put('drm.hwpx', [1, 2, 3, 4, 5, 6, 7, 8])), true);
    assert.equal(needsHangulImport(put('saved.json', [1, 2, 3, 4, 5, 6, 7, 8])), false);
    assert.equal(needsHangulImport(put('empty.hwp', [])), false); // rhwp's own error message is clearer
    assert.equal(needsHangulImport(join(dir, 'missing.hwp')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the script is ASCII, travels in the environment and the command line stays short', () => {
  assert.doesNotMatch(HANGUL_SCRIPT, /[^\x00-\x7f]/);
  const args = powershellArgs();
  // the encoded command is only the bootstrap (UTF-16LE); the script is in RHWP_HANGUL_SCRIPT
  assert.equal(Buffer.from(args.at(-1) ?? '', 'base64').toString('utf16le'), BOOTSTRAP);
  assert.ok(args.join(' ').length < 1000);
  const env = hangulEnv('C:\\docs\\a.hwp', 120);
  assert.equal(env.RHWP_HANGUL_SCRIPT, compactScript());
  // one environment variable holds 32767 characters at most: keep room for changes
  assert.ok(compactScript().length < 28000, `script too long: ${compactScript().length}`);
  // no forbidden Hangul calls in the script itself
  for (const bad of ["'Save'", "'SaveAs'", "'Open'", 'DispatchEx', 'RegisterModule', 'MovePos', 'Clipboard']) {
    assert.ok(!HANGUL_SCRIPT.includes(bad), bad);
  }
});

test('the DRM popup phrase: passed by environment, exact, never shown by this app', () => {
  assert.equal(KNOWN_DRM_POPUP, '보안 정책상 사용할 수 없는 기능입니다');
  assert.equal(hangulEnv('a.hwp', 120).RHWP_HANGUL_POPUP_TEXT, KNOWN_DRM_POPUP);
  assert.equal(hangulEnv('a.hwp', 120, null).RHWP_HANGUL_POPUP_TEXT, undefined);
  // the watcher closes windows showing the phrase: this app's own messages must never contain it
  const own = parseHangulOutput('');
  const codes = ['language-mode', 'add-type', 'rot', 'launch', 'timeout', 'activate', 'export', 'empty', 'other'];
  for (const code of codes) {
    own.error = { code, message: 'm', hresult: '0x80004005', detail: 'd' };
    assert.ok(!describeHangulError(own).includes(KNOWN_DRM_POPUP), code);
  }
  assert.ok(HANGUL_SCRIPT.includes('$env:RHWP_HANGUL_POPUP_TEXT'));
  // closing only: WM_CLOSE (0x0010) is the one message posted, no button clicks (BM_CLICK 0x00F5)
  assert.ok(HANGUL_SCRIPT.includes('PostMessage(h, 0x0010,'));
  assert.ok(!/BM_CLICK|0x00F5|SendInput|keybd_event|mouse_event/i.test(HANGUL_SCRIPT));
});

test('output parsing', () => {
  const data = Buffer.from([...OLE, 1, 2, 3]).toString('base64');
  const text = [
    'noise from the host',
    '@@RHWP step {"step":"start","ms":5,"language":"FullLanguage"}',
    '@@RHWP step {"step":"exported","ms":900,"chars":12}',
    `@@RHWP data ${data}`,
    '@@RHWP step not-json',
    '@@RHWP end {"ok":true}',
    '',
  ].join('\r\n');
  const out = parseHangulOutput(text);
  assert.equal(out.steps.length, 2);
  assert.equal(out.ended, true);
  assert.equal(out.error, null);
  assert.deepEqual([...out.data!], [...OLE, 1, 2, 3]);
  assert.deepEqual(stepReport(out), ['   0.0s  start  language=FullLanguage', '   0.9s  exported  chars=12']);

  const failed = parseHangulOutput('@@RHWP error {"code":"export","message":"GetTextFile failed","hresult":"0x80070005","detail":"denied"}\n@@RHWP end {"ok":false}');
  assert.equal(failed.error?.code, 'export');
  assert.match(describeHangulError(failed), /0x80070005: denied/);
  assert.match(describeHangulError(parseHangulOutput(''), 'blocked by policy'), /PowerShell.*\n?blocked by policy/s);
  assert.match(describeHangulError(parseHangulOutput('@@RHWP error {"code":"timeout","message":"x","hresult":null,"detail":null}')), /2분/);
});

// ------------------------------------------------------------ fake Hangul

const FAKE = String.raw`
$global:RhwpLog = New-Object System.Collections.ArrayList
$global:spec = $env:RHWP_FAKE_SPEC | ConvertFrom-Json
$global:W = @{ inst = New-Object System.Collections.ArrayList; launched = $false; polls = 0 }
if ($env:RHWP_FAKE_POPUP) { $global:RhwpFakePopup = @{ Closed = [int]$env:RHWP_FAKE_POPUP } }
function global:New-FakeInst([string]$name) {
  $h = @{ type = 'hwp'; id = $name; quit = $false; busy = [int]$spec.busy }
  $h.docs = @{ type = 'docs'; id = $name; list = New-Object System.Collections.ArrayList; active = $null }
  [void]$W.inst.Add($h)
  return $h
}
function global:Add-FakeDoc($h, $d) {
  $o = @{ type = 'doc'; id = $d.full; full = $d.full; did = $d.id; modified = [bool]$d.modified; parent = $h.docs }
  [void]$h.docs.list.Add($o)
  return $o
}
if ($spec.instances) {
  foreach ($i in $spec.instances) {
    $h = New-FakeInst $i.name
    foreach ($d in $i.docs) { [void](Add-FakeDoc $h $d) }
    $h.docs.active = $h.docs.list[[int]$i.active]
  }
}
$global:RhwpFakeLaunch = {
  param($p)
  [void]$RhwpLog.Add('launch')
  if (-not $spec.launch) { throw 'no program is associated' }
  $W.launched = $true
}
$global:RhwpFakeRot = {
  if ($W.launched -and $spec.launch.appearAfter -gt 0) {
    $W.polls++
    if ($W.polls -eq [int]$spec.launch.appearAfter) {
      $h = $null
      foreach ($x in $W.inst) { if ($x.id -eq $spec.launch.instance) { $h = $x } }
      if (-not $h) { $h = New-FakeInst $spec.launch.instance }
      $h.docs.active = Add-FakeDoc $h $spec.launch.doc
      if ($spec.launch.alsoOpens) { [void](Add-FakeDoc $h $spec.launch.alsoOpens) }
    }
  }
  foreach ($h in $W.inst) { if (-not $h.quit) { $h.id; $h } }
}
$global:RhwpFakeCom = {
  param($o, $name, $kind, $a)
  [void]$RhwpLog.Add(('{0}.{1}({2})' -f $o.type, $name, (@($a) -join ',')))
  $t = $o.type
  if ($t -eq 'hwp' -and $name -eq 'XHwpDocuments' -and $kind -eq 'get') { return $o.docs }
  if ($t -eq 'hwp' -and $name -eq 'GetTextFile' -and $kind -eq 'call') {
    if (@($a).Count -ne 2) { throw 'GetTextFile needs both arguments' }
    if ($o.busy -gt 0) { $o.busy--; throw (New-Object System.Runtime.InteropServices.COMException 'busy', -2147418111) }
    if ($spec.exportFails) { throw (New-Object System.Runtime.InteropServices.COMException 'denied', -2147024891) }
    if ([int]$spec.emptyFirst -gt 0) { $spec.emptyFirst = [int]$spec.emptyFirst - 1; return '' }
    if ($spec.modifiedAfterExport -and $o.docs.active) { $o.docs.active.modified = $true }
    return $spec.data
  }
  if ($t -eq 'hwp' -and $name -eq 'Quit') { $o.quit = $true; return $null }
  if ($t -eq 'docs' -and $name -eq 'Count') { return $o.list.Count }
  if ($t -eq 'docs' -and $name -eq 'Item') {
    if ($spec.itemFails) { throw (New-Object System.Runtime.InteropServices.COMException 'Member not found', -2147352573) }
    return $o.list[[int]$a[0]]
  }
  if ($t -eq 'docs' -and $name -eq 'Active_XHwpDocument') { return $o.active }
  if ($t -eq 'doc' -and $name -eq 'FullName') { return $o.full }
  if ($t -eq 'doc' -and $name -eq 'DocumentID') { return $o.did }
  if ($t -eq 'doc' -and $name -eq 'Modified') { return $o.modified }
  if ($t -eq 'doc' -and $name -eq 'SetActive_XHwpDocument') { $o.parent.active = $o; return $true }
  if ($t -eq 'doc' -and $name -eq 'Close') {
    if (@($a).Count -ne 1) { throw 'Close needs its argument' }
    if ([int]$spec.closeFails -gt 0) { $spec.closeFails = [int]$spec.closeFails - 1; throw (New-Object System.Runtime.InteropServices.COMException 'Unspecified error', -2147467259) }
    if ([int]$spec.closeIgnored -gt 0) { $spec.closeIgnored = [int]$spec.closeIgnored - 1; return $true }
    $o.parent.list.Remove($o)
    if ($o.parent.active -eq $o) { $o.parent.active = $null; if ($o.parent.list.Count) { $o.parent.active = $o.parent.list[0] } }
    return $true
  }
  throw ('forbidden or unknown call ' + $t + '.' + $name)
}
`;

const EPILOGUE = String.raw`
$state = @()
foreach ($h in $W.inst) {
  $act = $null
  if ($h.docs.active) { $act = $h.docs.active.full }
  $state += [ordered]@{ name = $h.id; quit = $h.quit; docs = @($h.docs.list | ForEach-Object { $_.full }); active = $act }
}
[Console]::Out.WriteLine('@@FAKE ' + (ConvertTo-Json -InputObject ([ordered]@{ log = @($RhwpLog); inst = $state }) -Compress -Depth 5))
`;

type Runner = (scriptPath: string, dir: string, env: Record<string, string>) => string;

function findRunner(): Runner | null {
  if (spawnSync('pwsh', ['-NoProfile', '-Command', '1'], { encoding: 'utf8' }).status === 0) {
    return (script, _dir, env) =>
      spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 120_000 }).stdout;
  }
  const image = 'mcr.microsoft.com/powershell:latest';
  if (spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0) {
    return (script, dir, env) => {
      const e = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
      const inside = `/w/${script.slice(dir.length + 1)}`;
      return spawnSync('docker', ['run', '--rm', '-v', `${dir}:/w`, ...e, image, 'pwsh', '-NoProfile', '-NonInteractive', '-File', inside], {
        encoding: 'utf8',
        timeout: 180_000,
      }).stdout;
    };
  }
  return null;
}

const runner = findRunner();

interface FakeResult {
  out: ReturnType<typeof parseHangulOutput>;
  log: string[];
  inst: { name: string; quit: boolean; docs: string[]; active: string | null }[];
}

function runFake(spec: unknown, path = '/docs/a.hwp', extraEnv: Record<string, string> = {}): FakeResult {
  const dir = mkdtempSync(join(tmpdir(), 'rhwp-hangul-ps-'));
  try {
    const script = join(dir, 'run.ps1');
    // the script as it is sent: in RHWP_HANGUL_SCRIPT, run by the bootstrap (read from a file here, so that
    // Docker does not need the multi-line value on its command line)
    writeFileSync(join(dir, 'script.txt'), compactScript());
    const load = "$env:RHWP_HANGUL_SCRIPT = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'script.txt'))";
    writeFileSync(script, `${FAKE}\n${load}\n${BOOTSTRAP}\n${EPILOGUE}`);
    const stdout = runner!(script, dir, {
      RHWP_FAKE_SPEC: JSON.stringify(spec),
      RHWP_HANGUL_PATH: path,
      RHWP_HANGUL_TIMEOUT: '2',
      RHWP_HANGUL_POLL_MS: '50',
      ...extraEnv,
    });
    const fake = stdout.split(/\r?\n/).find((l) => l.startsWith('@@FAKE '));
    assert.ok(fake, `no fake state in output:\n${stdout}`);
    const state = JSON.parse(fake.slice(7)) as { log: string[]; inst: FakeResult['inst'] };
    return { out: parseHangulOutput(stdout), log: state.log, inst: state.inst.map((i) => ({ ...i, docs: [i.docs].flat().filter(Boolean) })) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const DOC = Buffer.from([...OLE, ...Array.from({ length: 200 }, (_, i) => i & 0xff)]);
// Hangul's base64 comes with line breaks
const DATA = (DOC.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');

const skip = runner ? false : 'PowerShell 7 not available (pwsh or Docker image mcr.microsoft.com/powershell)';

test('fake Hangul: a closed file is opened, taken, closed and the new Hangul quits', { skip }, () => {
  const r = runFake({
    instances: [],
    launch: { appearAfter: 2, instance: '!HwpObject.120.4242', doc: { full: '/docs/a.hwp', id: 7, modified: false } },
    data: DATA,
    busy: 2,
  });
  assert.equal(r.out.error, null, JSON.stringify(r.out.error));
  assert.equal(r.out.ended, true);
  assert.deepEqual([...r.out.data!], [...DOC]);
  assert.ok(r.log.includes('launch'));
  assert.equal(r.log.filter((l) => l === 'hwp.GetTextFile(HWP,)').length, 3); // two busy refusals, then the data
  assert.ok(r.log.includes('doc.Close(False)'));
  assert.ok(r.log.includes('hwp.Quit()'));
  assert.deepEqual(r.inst, [{ name: '!HwpObject.120.4242', quit: true, docs: [], active: null }]);
  const cleanup = r.out.steps.find((s) => s.step === 'cleanup');
  assert.equal(cleanup?.closed, true);
  assert.equal(cleanup?.quit, true);
  assert.ok(!r.out.steps.some((s) => s.step === 'popup'), 'no phrase given: no popup watcher');
});

test('fake Hangul: with a phrase the popup watcher runs through the cleanup and reports what it closed', { skip }, () => {
  const r = runFake(
    {
      instances: [],
      launch: { appearAfter: 1, instance: '!HwpObject.120.11', doc: { full: '/docs/a.hwp', id: 1, modified: false } },
      data: DATA,
    },
    '/docs/a.hwp',
    { RHWP_HANGUL_POPUP_TEXT: 'POPUP-A; POPUP-B', RHWP_FAKE_POPUP: '2' },
  );
  assert.equal(r.out.error, null, JSON.stringify(r.out.error));
  assert.deepEqual([...r.out.data!], [...DOC]);
  const names = r.out.steps.map((s) => s.step);
  assert.equal(r.out.steps.find((s) => s.step === 'popup')?.closed, 2);
  assert.ok(names.indexOf('popup') > names.indexOf('cleanup'), names.join(','));
  assert.deepEqual(r.inst, [{ name: '!HwpObject.120.11', quit: true, docs: [], active: null }]);
});

test('fake Hangul: an open tab that answers empty right after the switch is asked once more', { skip }, () => {
  const spec = (emptyFirst: number) => ({
    instances: [
      {
        name: '!HwpObject.120.100',
        active: 0,
        docs: [
          { full: '/docs/other.hwp', id: 1, modified: true },
          { full: '/docs/a.hwp', id: 2, modified: true },
        ],
      },
    ],
    launch: null,
    emptyFirst,
    data: DATA,
  });
  const r = runFake(spec(1));
  assert.equal(r.out.error, null, JSON.stringify(r.out.error));
  assert.deepEqual([...r.out.data!], [...DOC]);
  assert.equal(r.log.filter((l) => l === 'hwp.GetTextFile(HWP,)').length, 2);
  assert.equal(r.out.steps.find((s) => s.step === 'exported')?.attempts, 2);
  assert.deepEqual(r.inst[0]!.docs, ['/docs/other.hwp', '/docs/a.hwp'], 'nothing is closed');

  // empty twice: no third call, and the message says to close the document in Hangul
  const e = runFake(spec(5));
  assert.equal(e.out.error?.code, 'empty');
  assert.equal(e.log.filter((l) => l === 'hwp.GetTextFile(HWP,)').length, 2);
  assert.match(describeHangulError(e.out), /이미 열려 있던 문서/);
  assert.equal(e.inst[0]!.active, '/docs/other.hwp', 'the user tab comes back after a failure too');
});

test('fake Hangul: an open background tab is read, the user tab comes back, nothing is closed', { skip }, () => {
  const r = runFake({
    instances: [
      {
        name: '!HwpObject.120.100',
        active: 0,
        docs: [
          { full: '/docs/other.hwp', id: 1, modified: true },
          { full: '/docs/a.hwp', id: 2, modified: true },
        ],
      },
    ],
    launch: null,
    data: DATA,
  });
  assert.equal(r.out.error, null, JSON.stringify(r.out.error));
  assert.deepEqual([...r.out.data!], [...DOC]);
  assert.ok(!r.log.includes('launch'));
  assert.ok(!r.log.some((l) => l.startsWith('doc.Close') || l.startsWith('hwp.Quit')));
  assert.equal(r.log.filter((l) => l === 'doc.SetActive_XHwpDocument()').length, 2); // ours, then the user's tab again
  assert.equal(leftOpenReason(r.out), null, 'a document that was open before is not ours to close');
  assert.deepEqual(r.inst, [{ name: '!HwpObject.120.100', quit: false, docs: ['/docs/other.hwp', '/docs/a.hwp'], active: '/docs/other.hwp' }]);
});

test('fake Hangul: the active document is not activated again; a user Hangul is never quit', { skip }, () => {
  const r = runFake({
    instances: [{ name: '!HwpObject.120.100', active: 0, docs: [{ full: '/docs/b.hwp', id: 1, modified: false }] }],
    launch: { appearAfter: 1, instance: '!HwpObject.120.100', doc: { full: '/docs/a.hwp', id: 2, modified: false } },
    data: DATA,
  });
  assert.equal(r.out.error, null, JSON.stringify(r.out.error));
  assert.ok(!r.log.includes('doc.SetActive_XHwpDocument()')); // the opened document became the active one
  assert.ok(r.log.includes('doc.Close(False)'));
  assert.ok(!r.log.includes('hwp.Quit()'));
  assert.deepEqual(r.inst[0]?.docs, ['/docs/b.hwp']);
});

test('fake Hangul: a document modified meanwhile stays open', { skip }, () => {
  const r = runFake({
    instances: [],
    launch: { appearAfter: 1, instance: '!HwpObject.120.9', doc: { full: '/docs/a.hwp', id: 3, modified: true } },
    data: DATA,
  });
  assert.equal(r.out.error, null);
  assert.ok(!r.log.some((l) => l.startsWith('doc.Close') || l.startsWith('hwp.Quit')));
  assert.deepEqual(r.inst[0]?.docs, ['/docs/a.hwp']);
  const cleanup = r.out.steps.find((s) => s.step === 'cleanup');
  assert.equal(cleanup?.modifiedBefore, true);
  assert.equal(cleanup?.exportMarked, false);
  assert.match(leftOpenReason(r.out) ?? '', /수정된 상태/);
});

test('fake Hangul: a Close that does not take is tried again and checked', { skip }, () => {
  const r = runFake({
    instances: [],
    launch: { appearAfter: 1, instance: '!HwpObject.120.12', doc: { full: '/docs/a.hwp', id: 1, modified: false } },
    data: DATA,
    closeIgnored: 1,
  });
  assert.equal(r.out.error, null, JSON.stringify(r.out.error));
  assert.equal(r.log.filter((l) => l === 'doc.Close(False)').length, 2);
  const cleanup = r.out.steps.find((s) => s.step === 'cleanup');
  assert.equal(cleanup?.closed, true);
  assert.equal(cleanup?.attempts, 2);
  assert.equal(cleanup?.stillOpen, false);
  assert.equal(cleanup?.quit, true);
  assert.equal(leftOpenReason(r.out), null);
  assert.deepEqual(r.inst, [{ name: '!HwpObject.120.12', quit: true, docs: [], active: null }]);
});

test('fake Hangul: a Close that keeps failing is reported, Hangul is not quit', { skip }, () => {
  const r = runFake({
    instances: [],
    launch: { appearAfter: 1, instance: '!HwpObject.120.13', doc: { full: '/docs/a.hwp', id: 1, modified: false } },
    data: DATA,
    closeFails: 99,
  });
  assert.equal(r.out.error, null, JSON.stringify(r.out.error));
  assert.deepEqual([...r.out.data!], [...DOC]); // the document was taken all the same
  assert.equal(r.log.filter((l) => l === 'doc.Close(False)').length, 3);
  assert.ok(!r.log.includes('hwp.Quit()'));
  const cleanup = r.out.steps.find((s) => s.step === 'cleanup');
  assert.equal(cleanup?.closed, false);
  assert.equal(cleanup?.stillOpen, true);
  assert.equal(cleanup?.attempts, 3);
  assert.match(String(cleanup?.closeError), /^Close 0x80004005/);
  assert.match(leftOpenReason(r.out) ?? '', /닫기 요청을 받지 않았습니다\(Close 0x80004005/);
  assert.deepEqual(r.inst[0]?.docs, ['/docs/a.hwp']);
});

test('fake Hangul: a document Hangul marks modified on the export is closed all the same', { skip }, () => {
  // measured on Windows: modifiedBefore=false, then modified=true right after GetTextFile
  const r = runFake({
    instances: [],
    launch: { appearAfter: 1, instance: '!HwpObject.120.14', doc: { full: '/docs/a.hwp', id: 1, modified: false } },
    data: DATA,
    modifiedAfterExport: true,
  });
  assert.equal(r.out.error, null, JSON.stringify(r.out.error));
  assert.ok(r.log.includes('doc.Close(False)'));
  assert.ok(r.log.includes('hwp.Quit()'));
  const cleanup = r.out.steps.find((s) => s.step === 'cleanup');
  assert.equal(cleanup?.modifiedBefore, false);
  assert.equal(cleanup?.modified, true);
  assert.equal(cleanup?.exportMarked, true);
  assert.equal(cleanup?.closed, true);
  assert.equal(cleanup?.stillOpen, false);
  assert.equal(leftOpenReason(r.out), null);
  assert.deepEqual(r.inst, [{ name: '!HwpObject.120.14', quit: true, docs: [], active: null }]);
});

test('fake Hangul: failures are reported and clean up', { skip }, () => {
  const timeout = runFake({ instances: [], launch: { appearAfter: 0 }, data: DATA });
  assert.equal(timeout.out.error?.code, 'timeout');
  assert.equal(timeout.out.data, null);
  assert.equal(timeout.out.ended, true);

  const noProgram = runFake({ instances: [], launch: null, data: DATA });
  assert.equal(noProgram.out.error?.code, 'launch');

  const refused = runFake({
    instances: [],
    launch: { appearAfter: 1, instance: '!HwpObject.120.5', doc: { full: '/docs/a.hwp', id: 4, modified: false } },
    data: DATA,
    exportFails: true,
  });
  assert.equal(refused.out.error?.code, 'export');
  assert.equal(refused.out.error?.hresult, '0x80070005');
  assert.equal(refused.out.data, null);
  assert.ok(refused.log.includes('doc.Close(False)')); // the document it opened is closed again
  assert.deepEqual(refused.inst[0]?.docs, []);
});

test('fake Hangul: a path written differently is matched by a single new document of that file name', { skip }, () => {
  const r = runFake({
    instances: [{ name: '!HwpObject.120.100', active: 0, docs: [{ full: '/old/a.hwp', id: 1, modified: false }] }],
    launch: { appearAfter: 1, instance: '!HwpObject.120.100', doc: { full: '/mnt/share/A.HWP', id: 2, modified: false } },
    data: DATA,
  });
  assert.equal(r.out.error, null, JSON.stringify(r.out.error));
  assert.equal(r.out.steps.find((s) => s.step === 'appeared')?.matchedBy, 'name');
  assert.deepEqual(r.inst[0]?.docs, ['/old/a.hwp'], 'the old same-name document is not taken, the new one is closed');

  // two new candidates: no guess, the wait reports what it sees
  const two = runFake({
    instances: [],
    launch: {
      appearAfter: 1,
      instance: '!HwpObject.120.7',
      doc: { full: '/x/a.hwp', id: 1, modified: false },
      alsoOpens: { full: '/y/a.hwp', id: 2, modified: false },
    },
    data: DATA,
  });
  assert.equal(two.out.error?.code, 'timeout');
  const waiting = two.out.steps.filter((s) => s.step === 'waiting');
  assert.ok(waiting.some((s) => s.documents === 2 && s.newDocuments === 2 && s.sameName === 2), JSON.stringify(waiting));
  assert.ok(!two.log.some((l) => l.startsWith('hwp.GetTextFile') || l.startsWith('doc.Close')));
});

test('fake Hangul: a failing call while waiting shows up in the report', { skip }, () => {
  const r = runFake({
    instances: [],
    launch: { appearAfter: 1, instance: '!HwpObject.120.8', doc: { full: '/docs/a.hwp', id: 1, modified: false } },
    data: DATA,
    itemFails: true,
  });
  assert.equal(r.out.error?.code, 'timeout');
  const waiting = r.out.steps.filter((s) => s.step === 'waiting');
  assert.ok(waiting.some((s) => s.instances === 1 && String(s.error).startsWith('Item 0x80020003')), JSON.stringify(waiting));
  assert.ok(stepReport(r.out).some((l) => l.includes('waiting') && l.includes('error=Item 0x80020003')));
});
