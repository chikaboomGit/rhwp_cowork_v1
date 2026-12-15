// Importing a DRM-protected document through the Hangul (Hancom Office) program on the host PC.
//
// DRM agents (Fasoo) hand .hwp/.hwpx files to other programs encrypted, so rhwp cannot read them.
// Hangul itself opens them normally. As described in docs/hwp_lesson_learn/README.md, the only route that
// works is: let Hangul open the file the way a double click does (ShellExecute, Hangul and the DRM agent
// handle it as usual), find Hangul's automation object in the running object table (`!HwpObject.<ver>.<pid>`)
// and take the document from memory. Here that is `GetTextFile("HWP", "")`, which returns the whole document
// in HWP format, base64 encoded (InitScan, used by the lessons document, gives plain text only).
//
// Rules taken over from the lessons document:
//   - no COM Open() / hidden DispatchEx (they stop at Hangul's security confirmation), no RegisterModule
//   - security dialogs are never clicked by the tool: the user answers them (we wait up to two minutes).
//     One exception, KNOWN_DRM_POPUP below: a Fasoo popup the security team and Fasoo confirmed (2026-12-14)
//     to be a DRM bug is closed (WM_CLOSE only, exact phrase only, while the import runs; setting dismissDrmPopup)
//   - Hangul never saves (no Save/SaveAs), no clipboard, no temporary document files
//   - objects from the ROT are dynamic IDispatch: every argument is passed explicitly (Close(False) ...)
//   - a tab is activated only when it is not the active one, and the previous tab is activated again
//   - only a document this run opened, and only while it is unmodified, is closed (Close(False)); "unmodified"
//     is read just before GetTextFile, since Hangul marks the document modified on GetTextFile itself (measured
//     on Windows 2026-12-14: modifiedBefore=false, modified=true right after the export)
//     Hangul is quit only when this run started it and nothing else is open in it
//   - the report (steps) has numbers and flags only, never document text or names
//
// The bridge is Windows PowerShell 5.1 (on every Windows 10, no Python needed) with a few lines of C#
// (Add-Type) for the running object table. The script is ASCII only and goes in an environment variable, run by
// a one-line -EncodedCommand (BOOTSTRAP); the document path goes in an environment variable too (no quoting). Results come back on stdout as
// `@@RHWP <kind> <json>` lines, the document as one `@@RHWP data <base64>` line.

import { spawn } from 'node:child_process';
import { closeSync, openSync, readSync } from 'node:fs';
import { extname, join } from 'node:path';

const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

/** What the first bytes of a file are: an HWP (OLE) or HWPX (zip) document, or something else (encrypted). */
export function headKind(head: Uint8Array): 'hwp' | 'hwpx' | 'other' {
  const starts = (m: number[]) => head.length >= m.length && m.every((b, i) => head[i] === b);
  return starts(OLE_MAGIC) ? 'hwp' : starts(ZIP_MAGIC) ? 'hwpx' : 'other';
}

export function hexHead(bytes: Uint8Array, n = 8): string {
  return Array.from(bytes.subarray(0, n), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** First bytes of a file as this process receives them (null when it cannot be read). */
export function readHead(path: string, n = 8): Uint8Array | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(n);
    const got = readSync(fd, buf, 0, n, 0);
    return new Uint8Array(buf.subarray(0, got));
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** A .hwp/.hwpx file whose content this process cannot read as a document (DRM-encrypted, most likely). */
export function needsHangulImport(path: string, head: Uint8Array | null = readHead(path)): boolean {
  const ext = extname(path).toLowerCase();
  if (ext !== '.hwp' && ext !== '.hwpx') return false;
  return head !== null && head.length > 0 && headKind(head) === 'other';
}

// ------------------------------------------------------------------ script

/**
 * The message of the Fasoo popup that appears when the document is taken from Hangul (GetTextFile) and when it is
 * closed, although the read works. The security team and Fasoo confirmed on 2026-12-14 that this popup is a DRM bug,
 * not a security control; the import closes it (WM_CLOSE) while it runs. Full phrase on purpose: a shorter one such
 * as "보안 정책" would also match this app's own error messages. It reaches the ASCII script through
 * RHWP_HANGUL_POPUP_TEXT.
 */
export const KNOWN_DRM_POPUP = '보안 정책상 사용할 수 없는 기능입니다';

/**
 * The PowerShell side. ASCII only (Windows PowerShell 5.1), C# 5 only (5.1 compiles Add-Type with the
 * .NET Framework compiler). Reads $env:RHWP_HANGUL_PATH and $env:RHWP_HANGUL_TIMEOUT (seconds).
 */
export const HANGUL_SCRIPT = String.raw`
# Test hooks (tests/unit/hangul-import.test.ts): $global:RhwpFakeCom, $global:RhwpFakeRot, $global:RhwpFakeLaunch.
# The app never sets them (the script runs alone in a new powershell.exe).
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$ctx = @{ t0 = [Environment]::TickCount; match = $null; prevActive = $null; switched = $false; opened = $false; newInstance = $false; done = $false; call = ''; matchedBy = ''; popup = $false; poll = 1000; modBefore = $null }

function Out-Line([string]$kind, $obj) {
  $json = ConvertTo-Json -InputObject $obj -Compress -Depth 3
  [Console]::Out.WriteLine('@@RHWP ' + $kind + ' ' + $json)
  [Console]::Out.Flush()
}
function Step([string]$name, $info) {
  $o = [ordered]@{ step = $name; ms = [Environment]::TickCount - $ctx.t0 }
  if ($info) { foreach ($k in $info.Keys) { $o[$k] = $info[$k] } }
  Out-Line 'step' $o
}
function Inner($err) {
  $e = $err
  if ($e -is [System.Management.Automation.ErrorRecord]) { $e = $e.Exception }
  while ($e.InnerException) { $e = $e.InnerException }
  return $e
}
function Fail([string]$code, [string]$message, $err) {
  $o = [ordered]@{ code = $code; message = $message; hresult = $null; detail = $null }
  if ($err) { $e = Inner $err; $o.hresult = ('0x{0:X8}' -f $e.HResult); $o.detail = [string]$e.Message }
  Out-Line 'error' $o
  throw 'RHWP_FAIL'
}
# Late-bound IDispatch calls, made in C# (RhwpRot.Invoke): objects from the ROT are dynamic Dispatch, every
# argument is passed. Calls go as DISPATCH_METHOD|DISPATCH_PROPERTYGET like pywin32 does (Item(i) may be a property).
# Hangul refuses calls while it is busy (starting, showing a dialog): RPC_E_CALL_REJECTED / RPC_E_SERVERCALL_RETRYLATER
function Com($o, [string]$name, [string]$kind, [object[]]$a) {
  $ctx.call = $name
  for ($i = 1; ; $i++) {
    try {
      if ($global:RhwpFakeCom -and $o -is [hashtable]) { return ,(& $global:RhwpFakeCom $o $name $kind $a) }
      return ,([RhwpRot]::Invoke($o, $name, ($kind -eq 'get'), $a))
    } catch {
      $hr = (Inner $_).HResult
      if ($i -ge 20 -or ($hr -ne -2147418111 -and $hr -ne -2147417846)) { throw }
      Start-Sleep -Milliseconds 300
    }
  }
}
function Norm([string]$p) {
  if (-not $p) { return '' }
  try { return [IO.Path]::GetFullPath($p).ToLowerInvariant() } catch { return $p.ToLowerInvariant() }
}
function Leaf([string]$p) {
  if (-not $p) { return '' }
  $i = $p.LastIndexOfAny([char[]]@([char]92, [char]47))
  return $p.Substring($i + 1).ToLowerInvariant()
}
# A failed call for the report: which call, HRESULT, message (no document names)
function Describe($err) {
  $e = Inner $err
  return ('{0} 0x{1:X8} {2}' -f $ctx.call, $e.HResult, [string]$e.Message).Trim()
}

$cs = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Reflection;
using System.Runtime.InteropServices.ComTypes;
using System.Text;
using System.Threading;
public static class RhwpRot {
  public static object Invoke(object o, string name, bool get, object[] args) {
    Type t = o.GetType();
    BindingFlags both = BindingFlags.InvokeMethod | BindingFlags.GetProperty;
    if (!get) return t.InvokeMember(name, both, null, o, args);
    try { return t.InvokeMember(name, BindingFlags.GetProperty, null, o, args); }
    catch (Exception first) {
      if (Busy(first)) throw;
      try { return t.InvokeMember(name, both, null, o, args); }
      catch { throw first; }
    }
  }
  static bool Busy(Exception e) {
    while (e.InnerException != null) e = e.InnerException;
    return e.HResult == unchecked((int)0x80010001) || e.HResult == unchecked((int)0x8001010A);
  }
  [DllImport("ole32.dll")] static extern int GetRunningObjectTable(int reserved, out IRunningObjectTable rot);
  [DllImport("ole32.dll")] static extern int CreateBindCtx(int reserved, out IBindCtx ctx);
  public static object[] Find(string prefix) {
    List<object> found = new List<object>();
    IRunningObjectTable rot;
    IBindCtx ctx;
    if (GetRunningObjectTable(0, out rot) != 0 || CreateBindCtx(0, out ctx) != 0) return found.ToArray();
    IEnumMoniker e;
    rot.EnumRunning(out e);
    IMoniker[] m = new IMoniker[1];
    while (e.Next(1, m, IntPtr.Zero) == 0) {
      string name = null;
      try { m[0].GetDisplayName(ctx, null, out name); } catch { }
      if (name == null || !name.StartsWith(prefix, StringComparison.Ordinal)) continue;
      object o;
      try { rot.GetObject(m[0], out o); } catch { continue; }
      found.Add(name);
      found.Add(o);
    }
    return found.ToArray();
  }
}
public static class RhwpPopup {
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, StringBuilder l, uint flags, uint ms, out IntPtr res);
  delegate bool EnumProc(IntPtr h, IntPtr p);
  static string[] _markers = new string[0];
  static volatile bool _run;
  static int _closed;
  static Thread _t;
  static bool _hit;
  public static int Closed { get { return _closed; } }
  public static void Start(string[] markers) {
    _markers = markers; _closed = 0; _run = true;
    _t = new Thread(new ThreadStart(Loop)); _t.IsBackground = true; _t.Start();
  }
  public static void Stop() {
    _run = false;
    Thread t = _t;
    if (t != null) { try { t.Join(700); } catch { } }
  }
  static void Loop() {
    while (_run) {
      try { EnumWindows(OnTop, IntPtr.Zero); } catch { }
      Thread.Sleep(250);
    }
  }
  static bool OnTop(IntPtr h, IntPtr p) {
    if (!IsWindowVisible(h)) return true;
    _hit = Matches(Text(h));
    if (!_hit) { try { EnumChildWindows(h, OnChild, IntPtr.Zero); } catch { } }
    if (_hit) { PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero); _closed++; }
    return true;
  }
  static bool OnChild(IntPtr h, IntPtr p) {
    if (Matches(Text(h))) { _hit = true; return false; }
    return true;
  }
  static string Text(IntPtr h) {
    StringBuilder sb = new StringBuilder(512);
    IntPtr res;
    SendMessageTimeout(h, 0x000D, (IntPtr)512, sb, 0x0002, 200, out res);
    return sb.ToString();
  }
  static bool Matches(string s) {
    if (s == null || s.Length == 0) return false;
    for (int i = 0; i < _markers.Length; i++)
      if (_markers[i] != null && _markers[i].Length > 0 && s.IndexOf(_markers[i], StringComparison.Ordinal) >= 0) return true;
    return false;
  }
}
'@

# One known Fasoo DRM popup ("feature not allowed by security policy") appears on GetTextFile and on Close
# although the read succeeds. The security team and Fasoo confirmed on 2026-12-14 that it is a DRM bug, not a
# control, so it is closed while the import runs: only a window showing the exact phrase from
# $env:RHWP_HANGUL_POPUP_TEXT (set by the app, kept out of this ASCII script; ';' separates phrases), by WM_CLOSE,
# never a button or a choice. No phrase: no watcher. Test hook: $global:RhwpFakePopup (Closed = count).
function Start-Popup {
  if (-not $env:RHWP_HANGUL_POPUP_TEXT) { return }
  $mk = @($env:RHWP_HANGUL_POPUP_TEXT -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  if (-not $mk.Count) { return }
  $ctx.popup = $true
  if ($global:RhwpFakePopup) { return }
  try { [RhwpPopup]::Start([string[]]$mk) } catch { }
}
function Stop-Popup {
  if (-not $ctx.popup) { return }
  $n = 0
  # the popup may come a moment after Close/Quit: keep watching a little longer
  if ($global:RhwpFakePopup) { $n = [int]$global:RhwpFakePopup.Closed } else { try { Start-Sleep -Milliseconds 1500; [RhwpPopup]::Stop(); $n = [RhwpPopup]::Closed } catch { } }
  Step 'popup' ([ordered]@{ closed = $n })
}

# Every document in every running Hangul (one ROT entry per Hangul window, documents are its tabs).
function Get-HwpDocs {
  $r = @{ instances = @{}; docs = New-Object System.Collections.ArrayList; error = '' }
  if ($global:RhwpFakeRot) { $pairs = @(& $global:RhwpFakeRot) } else { $pairs = [RhwpRot]::Find('!HwpObject.') }
  for ($i = 0; $i -lt $pairs.Length; $i += 2) {
    $name = [string]$pairs[$i]
    $hwp = $pairs[$i + 1]
    $r.instances[$name] = $true
    try {
      $docs = Com $hwp 'XHwpDocuments' 'get' $null
      $n = [int](Com $docs 'Count' 'get' $null)
      for ($k = 0; $k -lt $n; $k++) {
        $d = Com $docs 'Item' 'call' @($k)
        $full = [string](Com $d 'FullName' 'get' $null)
        $id = ''
        try { $id = [string](Com $d 'DocumentID' 'get' $null) } catch { }
        [void]$r.docs.Add([pscustomobject]@{ Name = $name; Hwp = $hwp; Docs = $docs; Doc = $d; Full = (Norm $full); Leaf = (Leaf $full); Key = ($name + '|' + $id + '|' + $full) })
      }
    } catch { $r.error = Describe $_ }
  }
  return $r
}
# The document with this path; after launching it, also a single new document with the same file name
# (the path Hangul reports may be written differently: mapped drive or UNC, short names ...). Never a guess beyond that.
function Find-Doc($list, [string]$want, $before) {
  foreach ($x in $list.docs) { if ($x.Full -eq $want) { $ctx.matchedBy = 'path'; return $x } }
  if (-not $before) { return $null }
  $leaf = Leaf $want
  $same = @()
  foreach ($x in $list.docs) {
    $old = $false
    foreach ($y in $before.docs) { if ($y.Key -eq $x.Key) { $old = $true } }
    if (-not $old -and $x.Leaf -eq $leaf) { $same += $x }
  }
  if ($same.Count -eq 1) { $ctx.matchedBy = 'name'; return $same[0] }
  return $null
}
# What the wait sees, for the report: counts and the last failed call only
function Seen($list, $before, [string]$want) {
  $leaf = Leaf $want
  $new = 0
  $names = 0
  foreach ($x in $list.docs) {
    $old = $false
    foreach ($y in $before.docs) { if ($y.Key -eq $x.Key) { $old = $true } }
    if (-not $old) { $new++ }
    if ($x.Leaf -eq $leaf) { $names++ }
  }
  return [ordered]@{ instances = $list.instances.Count; documents = $list.docs.Count; newDocuments = $new; sameName = $names; error = $list.error }
}

function Main {
  $path = $env:RHWP_HANGUL_PATH
  $timeout = 120
  if ($env:RHWP_HANGUL_TIMEOUT) { $timeout = [int]$env:RHWP_HANGUL_TIMEOUT }
  $poll = 1000
  if ($env:RHWP_HANGUL_POLL_MS) { $poll = [int]$env:RHWP_HANGUL_POLL_MS }
  $ctx.poll = $poll
  $mode = [string]$ExecutionContext.SessionState.LanguageMode
  Step 'start' ([ordered]@{ language = $mode; ps = [string]$PSVersionTable.PSVersion; bits = [IntPtr]::Size * 8 })
  if (-not $path) { Fail 'no-path' 'no document path' $null }
  if ($mode -ne 'FullLanguage') { Fail 'language-mode' $mode $null }
  try { Add-Type -TypeDefinition $cs -Language CSharp } catch { Fail 'add-type' 'Add-Type failed' $_ }
  Start-Popup
  $want = Norm $path
  $before = $null
  try { $before = Get-HwpDocs } catch { Fail 'rot' 'running object table' $_ }
  Step 'rot' ([ordered]@{ instances = $before.instances.Count; documents = $before.docs.Count; error = $before.error })
  $m = Find-Doc $before $want $null
  if ($m) {
    Step 'already-open' $null
  } else {
    # like a double click: Hangul opens the file with the user's rights, the DRM agent works as usual
    try {
      if ($global:RhwpFakeLaunch) { & $global:RhwpFakeLaunch $path } else { [void][System.Diagnostics.Process]::Start($path) }
    } catch { Fail 'launch' 'could not open the file with its program' $_ }
    $ctx.opened = $true
    Step 'launched' $null
    $deadline = [DateTime]::UtcNow.AddSeconds($timeout)
    $last = ''
    $lastAt = [DateTime]::UtcNow
    while (-not $m) {
      if ([DateTime]::UtcNow -gt $deadline) { Fail 'timeout' 'the document did not appear in Hangul' $null }
      Start-Sleep -Milliseconds $poll
      $seen = $null
      try {
        $now = Get-HwpDocs
        $m = Find-Doc $now $want $before
        $seen = Seen $now $before $want
      } catch { $seen = [ordered]@{ error = (Describe $_) } }
      # report what the wait sees whenever it changes (and every 15 seconds)
      $sig = ConvertTo-Json -InputObject $seen -Compress
      if (-not $m -and ($sig -ne $last -or ([DateTime]::UtcNow - $lastAt).TotalSeconds -ge 15)) {
        Step 'waiting' $seen
        $last = $sig
        $lastAt = [DateTime]::UtcNow
      }
    }
    $ctx.newInstance = -not $before.instances.ContainsKey($m.Name)
    Step 'appeared' ([ordered]@{ newInstance = $ctx.newInstance; matchedBy = $ctx.matchedBy })
    Start-Sleep -Milliseconds $poll
  }
  $ctx.match = $m

  # Hangul reads and writes the active tab only: activate the document when it is not the active one
  $active = $null
  $activeId = $null
  try { $active = Com $m.Docs 'Active_XHwpDocument' 'get' $null; $activeId = Com $active 'DocumentID' 'get' $null } catch { }
  $targetId = $null
  try { $targetId = Com $m.Doc 'DocumentID' 'get' $null } catch { }
  if ($null -eq $activeId -or $activeId -ne $targetId) {
    try { [void](Com $m.Doc 'SetActive_XHwpDocument' 'call' @()) } catch { Fail 'activate' 'could not activate the document' $_ }
    $ctx.prevActive = $active
    $ctx.switched = $true
    Step 'activated' $null
    # give Hangul the same pause as after opening a file: right after the switch it returned no data (2026-12-15)
    Start-Sleep -Milliseconds $poll
  }

  try { $ctx.modBefore = [bool](Com $m.Doc 'Modified' 'get' $null) } catch { }
  # an empty answer is asked again once, after a pause (GetTextFile is the only call used to read)
  $clean = ''
  $attempts = 0
  while ($clean.Length -eq 0 -and $attempts -lt 2) {
    if ($attempts -gt 0) { Start-Sleep -Milliseconds $poll }
    $attempts++
    $data = $null
    try { $data = [string](Com $m.Hwp 'GetTextFile' 'call' @('HWP', '')) } catch { Fail 'export' 'GetTextFile failed' $_ }
    if ($data) { $clean = $data -replace '\s', '' }
  }
  $modified = $false
  try { $modified = [bool](Com $m.Doc 'Modified' 'get' $null) } catch { }
  Step 'exported' ([ordered]@{ format = 'HWP'; chars = $clean.Length; modified = $modified; attempts = $attempts })
  if ($clean.Length -eq 0) { Fail 'empty' 'Hangul returned no data' $null }
  [Console]::Out.WriteLine('@@RHWP data ' + $clean)
  [Console]::Out.Flush()
  $ctx.done = $true
}

# The opened document, looked up again by its key: $null when it is gone, 'unknown' when Hangul could not be asked
function Find-Opened([string]$key) {
  $l = Get-HwpDocs
  foreach ($x in $l.docs) { if ($x.Key -eq $key) { return $x } }
  if ($l.error) { $ctx.closeError = $l.error; return 'unknown' }
  return $null
}
# Close(False) the document this run opened while it is unmodified, then check that it is really gone
# Unmodified: Hangul sets Modified on GetTextFile itself, so a document that was unmodified right before the
# export (modifiedBefore = false) still counts as unmodified (exportMarked = true in the report).
# (a Close can be refused or swallowed while Hangul shows a popup): up to 3 tries.
function Close-Opened($m, $r) {
  $wait = [Math]::Min([int]$ctx.poll, 250)
  for ($i = 1; $i -le 3; $i++) {
    $d = Find-Opened $m.Key
    if ($null -eq $d) { $r.closed = $true; return }
    if ($d -is [string]) { return }
    try { $r.modified = [bool](Com $d.Doc 'Modified' 'get' $null) } catch { $r.modified = $null; $r.closeError = Describe $_; return }
    if ($r.modified) {
      if ($ctx.modBefore -ne $false) { return }
      $r.exportMarked = $true
    }
    $r.attempts = $i
    try { [void](Com $d.Doc 'Close' 'call' @($false)) } catch { $r.closeError = Describe $_ }
    for ($k = 0; $k -lt 20; $k++) {
      Start-Sleep -Milliseconds $wait
      $d = Find-Opened $m.Key
      if ($null -eq $d) { $r.closed = $true; return }
      if ($d -is [string]) { return }
    }
  }
}

function Cleanup {
  $m = $ctx.match
  if (-not $m) { return }
  $quit = $false
  $r = [ordered]@{ closed = $false; attempts = 0; modifiedBefore = $ctx.modBefore; modified = $null; exportMarked = $false; closeError = '' }
  $ctx.closeError = ''
  if ($ctx.opened) {
    Close-Opened $m $r
    if (-not $r.closeError) { $r.closeError = $ctx.closeError }
  }
  $closed = $r.closed
  if ($ctx.switched -and $ctx.prevActive -and -not ($ctx.opened -and -not $closed)) {
    try { [void](Com $ctx.prevActive 'SetActive_XHwpDocument' 'call' @()) } catch { }
  }
  if ($closed -and $ctx.newInstance) {
    # a Hangul this run started, left with nothing or an untouched empty document: quit it
    try {
      $n = [int](Com $m.Docs 'Count' 'get' $null)
      $idle = $n -eq 0
      if ($n -eq 1) {
        $d = Com $m.Docs 'Item' 'call' @(0)
        $idle = (-not [string](Com $d 'FullName' 'get' $null)) -and (-not [bool](Com $d 'Modified' 'get' $null))
      }
      if ($idle) { [void](Com $m.Hwp 'Quit' 'call' @()); $quit = $true }
    } catch { }
  }
  Step 'cleanup' ([ordered]@{ opened = $ctx.opened; closed = $closed; stillOpen = ($ctx.opened -and -not $closed); attempts = $r.attempts; modifiedBefore = $r.modifiedBefore; modified = $r.modified; exportMarked = $r.exportMarked; closeError = $r.closeError; restored = $ctx.switched; quit = $quit })
}

try {
  Main
} catch {
  if ([string]$_.Exception.Message -ne 'RHWP_FAIL') {
    try { Fail 'unexpected' 'unexpected error' $_ } catch { }
  }
} finally {
  try { Cleanup } catch { }
  try { Stop-Popup } catch { }
  Out-Line 'end' ([ordered]@{ ok = $ctx.done })
}
`;

/**
 * The script as sent: comment lines, indentation and empty lines removed. Safe for this script: no line starts
 * with '#' inside the C# here-string, and the here-string terminator has to start its line anyway.
 */
export function compactScript(script = HANGUL_SCRIPT): string {
  return script
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .join('\n');
}

/**
 * What -EncodedCommand runs. The script itself travels in the environment variable RHWP_HANGUL_SCRIPT (up to 32767
 * characters); encoded on the command line (UTF-16LE, base64: 2.7 characters per script character) it no longer fits
 * the 32767-character Windows command line. The variable is removed before anything starts, so Hangul does not inherit it.
 */
export const BOOTSTRAP = '$rhwpScript = $env:RHWP_HANGUL_SCRIPT; $env:RHWP_HANGUL_SCRIPT = $null; Invoke-Expression $rhwpScript';

/** powershell.exe arguments: the bootstrap, encoded (the script comes from hangulEnv). */
export function powershellArgs(): string[] {
  const encoded = Buffer.from(BOOTSTRAP, 'utf16le').toString('base64');
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
}

// ------------------------------------------------------------------ output

export interface HangulStep {
  step: string;
  ms: number;
  [k: string]: unknown;
}

export interface HangulError {
  code: string;
  message: string;
  hresult: string | null;
  detail: string | null;
}

export interface HangulOutput {
  steps: HangulStep[];
  error: HangulError | null;
  /** The document (base64 decoded), when Hangul returned one. */
  data: Uint8Array | null;
  /** The script reached its end (false: killed, crashed or PowerShell refused to run it). */
  ended: boolean;
}

export function parseHangulOutput(text: string): HangulOutput {
  const out: HangulOutput = { steps: [], error: null, data: null, ended: false };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('@@RHWP ')) continue;
    const rest = line.slice(7);
    const sp = rest.indexOf(' ');
    const kind = sp < 0 ? rest : rest.slice(0, sp);
    const body = sp < 0 ? '' : rest.slice(sp + 1);
    if (kind === 'data') {
      out.data = new Uint8Array(Buffer.from(body, 'base64'));
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(body);
    } catch {
      continue;
    }
    if (!value || typeof value !== 'object') continue;
    if (kind === 'step') out.steps.push(value as HangulStep);
    else if (kind === 'error' && !out.error) out.error = value as HangulError;
    else if (kind === 'end') out.ended = true;
  }
  return out;
}

/** What went wrong, for the user (Korean). */
export function describeHangulError(out: HangulOutput, stderr = ''): string {
  const e = out.error;
  if (!e) {
    if (out.data && headKind(out.data) !== 'hwp') return '한글이 돌려준 내용이 HWP 문서 형식이 아닙니다.';
    if (!out.steps.length) {
      return `PowerShell을 실행하지 못했습니다.${stderr.trim() ? `\n${stderr.trim().split(/\r?\n/).slice(0, 3).join('\n')}` : ''}`;
    }
    return '한글에서 문서를 가져오지 못했습니다(작업이 중간에 끝남).';
  }
  const why = e.hresult ? ` (${e.hresult}${e.detail ? `: ${e.detail}` : ''})` : '';
  switch (e.code) {
    case 'language-mode':
      return `이 PC의 보안 정책(PowerShell 제한 언어 모드: ${e.message})으로 한글 연동을 쓸 수 없습니다.`;
    case 'add-type':
      return `이 PC에서 한글 연동 부품을 준비하지 못했습니다${why}. 보안 정책(응용 프로그램 제어)이 막고 있을 수 있습니다.`;
    case 'rot':
      return `실행 중인 한글을 찾는 중에 오류가 났습니다${why}.`;
    case 'launch':
      return `문서를 한글로 열지 못했습니다${why}. 한글이 설치되어 있고 .hwp/.hwpx 파일이 한글에 연결되어 있는지 확인해 주세요.`;
    case 'timeout':
      return '2분을 기다렸지만 한글에 열린 문서를 찾지 못했습니다. 한글에 확인 창이나 암호 입력 창이 떠 있으면 처리한 뒤 다시 시도해 주세요. 관리자 권한으로 실행한 한글은 연결할 수 없습니다. 한글에 문서가 열려 있었다면 아래 진행 기록(waiting 줄)을 담당자에게 알려 주세요.';
    case 'activate':
      return `한글에서 문서 탭을 선택하지 못했습니다${why}.`;
    case 'export':
      return `한글이 문서 내용을 내주지 않았습니다${why}. 배포용·암호 문서이거나 보안 정책이 막았을 수 있습니다.`;
    case 'empty':
      // seen with a document that was already open (and modified) in Hangul; closing it there helped (2026-12-15)
      return out.steps.some((s) => s.step === 'already-open')
        ? '한글이 빈 내용을 돌려주었습니다. 한글에 이미 열려 있던 문서는 가져오지 못할 수 있습니다. 한글에서 그 문서를 닫은 뒤(필요하면 먼저 저장) 다시 시도해 주세요. 그래도 안 되면 보안 정책이 막은 것일 수 있습니다.'
        : '한글이 빈 내용을 돌려주었습니다. 보안 정책이 막았을 수 있습니다.';
    default:
      return `한글에서 문서를 가져오지 못했습니다${why}.`;
  }
}

/** Why the document this run opened is still open in Hangul (Korean), or null when it was closed or was open before. */
export function leftOpenReason(out: HangulOutput): string | null {
  const c = out.steps.find((s) => s.step === 'cleanup');
  if (!c || c.opened !== true || c.closed === true) return null;
  if (c.modified === true && c.modifiedBefore !== false) return '한글에서 문서가 수정된 상태입니다';
  if (c.closeError) return `한글이 닫기 요청을 받지 않았습니다(${String(c.closeError)})`;
  return '닫기를 요청했지만 문서가 그대로 열려 있습니다';
}

/** The steps as short report lines (numbers and flags only). */
export function stepReport(out: HangulOutput): string[] {
  return out.steps.map((s) => {
    const extra = Object.entries(s)
      .filter(([k]) => k !== 'step' && k !== 'ms')
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(' ');
    return `${(s.ms / 1000).toFixed(1).padStart(6)}s  ${s.step}${extra ? `  ${extra}` : ''}`;
  });
}

// ------------------------------------------------------------------ run

export interface HangulImportResult {
  /** The document in HWP format, or null (see `error`). */
  bytes: Uint8Array | null;
  error: string | null;
  out: HangulOutput;
}

export function powershellPath(): string {
  return join(process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** Environment of the PowerShell run. `dismissPopup`: phrase of the popup to close (default KNOWN_DRM_POPUP, null: none). */
export function hangulEnv(path: string, timeoutSec: number, dismissPopup: string | null = KNOWN_DRM_POPUP): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, RHWP_HANGUL_SCRIPT: compactScript(), RHWP_HANGUL_PATH: path, RHWP_HANGUL_TIMEOUT: String(timeoutSec) };
  delete env.RHWP_HANGUL_POPUP_TEXT;
  if (dismissPopup) env.RHWP_HANGUL_POPUP_TEXT = dismissPopup;
  return env;
}

/** Opens `path` in Hangul (unless it is open already) and takes the document from it. Windows only. */
export function importViaHangul(path: string, opts: { timeoutSec?: number; dismissPopup?: string | null } = {}): Promise<HangulImportResult> {
  const timeoutSec = opts.timeoutSec ?? 120;
  return new Promise((resolve) => {
    const child = spawn(powershellPath(), powershellArgs(), {
      env: hangulEnv(path, timeoutSec, opts.dismissPopup === undefined ? KNOWN_DRM_POPUP : opts.dismissPopup),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => {
      if (stderr.length < 4000) stderr += c.toString('utf8');
    });
    // the script waits up to timeoutSec for the document; the export itself gets a few minutes more
    const killer = setTimeout(() => child.kill(), (timeoutSec + 240) * 1000);
    let finished = false;
    const finish = (spawnError?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(killer);
      const out = parseHangulOutput(Buffer.concat(chunks).toString('utf8'));
      const ok = !out.error && out.data !== null && headKind(out.data) === 'hwp';
      resolve({
        bytes: ok ? out.data : null,
        error: ok ? null : spawnError ? `PowerShell을 실행하지 못했습니다: ${spawnError.message}` : describeHangulError(out, stderr),
        out,
      });
    };
    child.on('error', (err) => finish(err));
    child.on('close', () => finish());
  });
}
