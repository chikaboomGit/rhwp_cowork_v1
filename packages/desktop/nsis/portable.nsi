; rhwp-cowork portable launcher: electron-builder's templates/nsis/portable.nsi (app-builder-lib 26.18.0), changed
; so that the app is unpacked once and kept instead of on every start (user decision 2026-12-19):
; - every version lives in the same folder, %LOCALAPPDATA%\rhwp-cowork\app (user request 2026-12-23: Windows Firewall
;   allows a program by its path, so the allow rule given once must hold for later versions), and stays there after
;   the app ends;
; - before every start each kept file is checked against the SHA-256 list baked into this exe at build time
;   (nsis/cache-hashes.cjs, afterSign hook) and the number of files must match: a changed, missing or added file, or
;   another build, means the folder is unpacked again from this exe, which the updater checked against the trust server;
; - the folder is replaced only when no program runs from it (its exe can be deleted). Right after an update
;   (--after-update) the old version is still closing, so that is waited for up to 30 s, else 3 s; while another
;   version still runs from it, this build uses a folder of its own, app-<version>-<package id> (as before 0.9.6;
;   Windows then asks about that exe once more);
; - two starts at the same time (a second double-click while the first one unpacks, likely right after an automatic
;   update) take turns: check and unpack run under a mutex, and the exe in the folder is held open from then until the
;   app ends, so that the next launcher sees a folder in use and not one it may replace (2026-12-30);
; - app-* folders other than the one in use are removed when no program runs from them.
; scripts/build-exe.sh mounts this file over the template inside its container, scripts/build-exe.ps1 swaps it in
; for the build; cache-hashes.cjs refuses to build without it. After an electron-builder upgrade compare with the
; new template and update APP_BUILDER_LIB in cache-hashes.cjs.
!include "common.nsh"
!include "extractAppPackage.nsh"
!include "FileFunc.nsh"
!include "$%RHWP_CACHE_HASHES%"
!ifndef RC_CACHE_FILE_COUNT
  !error "the hash list (RHWP_CACHE_HASHES) defines no RC_CACHE_FILE_COUNT"
!endif
; updater.ts AFTER_UPDATE: the new version started by the old one, which quits right after
!define RC_AFTER_UPDATE "--after-update"

# https://github.com/electron-userland/electron-builder/issues/3972#issuecomment-505171582
CRCCheck off
WindowIcon Off
AutoCloseWindow True
RequestExecutionLevel ${REQUEST_EXECUTION_LEVEL}

Var rcRoot
Var rcOk
Var rcCount
Var rcAlg
Var rcBuf
Var rcDigest
Var rcArgs
Var rcTries
Var rcMutex
Var rcHeld

Function .onInit
  !ifndef SPLASH_IMAGE
    SetSilent silent
  !endif

  !insertmacro check64BitAndSetRegView
FunctionEnd

Function .onGUIInit
  InitPluginsDir

  !ifdef SPLASH_IMAGE
    File /oname=$PLUGINSDIR\splash.bmp "${SPLASH_IMAGE}"
    BgImage::SetBg $PLUGINSDIR\splash.bmp
    BgImage::Redraw
  !endif
FunctionEnd

; SHA-256 through Windows CNG (bcrypt.dll), no extra plugin
Function rcOpenHasher
  StrCpy $rcAlg 0
  System::Call 'bcrypt::BCryptOpenAlgorithmProvider(*p .r0, w "SHA256", p 0, i 0) i .r1'
  IntCmp $1 0 0 +2 +2
    StrCpy $rcAlg $0
  System::Alloc 1048576
  Pop $rcBuf
  System::Alloc 32
  Pop $rcDigest
FunctionEnd

Function rcCloseHasher
  IntCmp $rcAlg 0 +2
    System::Call 'bcrypt::BCryptCloseAlgorithmProvider(p $rcAlg, i 0)'
  System::Free $rcBuf
  System::Free $rcDigest
FunctionEnd

; $R5: a file -> $R6: its SHA-256 in lowercase hex, "" when it cannot be read (counts as changed)
Function rcHashFile
  StrCpy $R6 ""
  ; GENERIC_READ, share read|write|delete (files of a running app), OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN
  System::Call 'kernel32::CreateFileW(w R5, i 0x80000000, i 7, p 0, i 3, i 0x08000000, p 0) p .r0'
  IntCmp $0 -1 hashEnd
  System::Call 'bcrypt::BCryptCreateHash(p $rcAlg, *p .r1, p 0, i 0, p 0, i 0, i 0) i .r2'
  IntCmp $2 0 0 hashClose hashClose
hashRead:
  System::Call 'kernel32::ReadFile(p r0, p $rcBuf, i 1048576, *i .r3, p 0) i .r4'
  IntCmp $4 0 hashDestroy
  IntCmp $3 0 hashFinish
  System::Call 'bcrypt::BCryptHashData(p r1, p $rcBuf, i r3, i 0) i .r2'
  IntCmp $2 0 hashRead hashDestroy hashDestroy
hashFinish:
  System::Call 'bcrypt::BCryptFinishHash(p r1, p $rcDigest, i 32, i 0) i .r2'
  IntCmp $2 0 0 hashDestroy hashDestroy
  StrCpy $5 0
hashHex:
  IntOp $6 $rcDigest + $5
  System::Call '*$6(&i1 .r7)'
  IntOp $7 $7 & 0xFF
  IntFmt $7 "%02x" $7
  StrCpy $R6 "$R6$7"
  IntOp $5 $5 + 1
  IntCmp $5 32 hashDestroy hashHex hashDestroy
hashDestroy:
  System::Call 'bcrypt::BCryptDestroyHash(p r1)'
hashClose:
  System::Call 'kernel32::CloseHandle(p r0)'
hashEnd:
FunctionEnd

; used by RC_CACHE_CHECK_ALL from the hash list, one line per file
!macro RC_CACHE_CHECK FILE HASH
  ${If} $rcOk == 1
    StrCpy $R5 "$INSTDIR\${FILE}"
    Call rcHashFile
    ${If} $R6 != "${HASH}"
      StrCpy $rcOk 0
    ${EndIf}
  ${EndIf}
!macroend

Function rcCountFile
  IntOp $rcCount $rcCount + 1
  Push 0
FunctionEnd

; $rcOk = 1 when $INSTDIR holds exactly the files of this build, unchanged
Function rcCheckCache
  StrCpy $rcOk 0
  StrCpy $rcCount 0
  IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 checkEnd
  ${Locate} "$INSTDIR" "/L=F" "rcCountFile"
  IntCmp $rcCount ${RC_CACHE_FILE_COUNT} 0 checkEnd checkEnd
  StrCpy $rcOk 1
  !insertmacro RC_CACHE_CHECK_ALL
checkEnd:
FunctionEnd

; $rcOk = 1 when no program runs from $INSTDIR: it has no exe, or its exe could be deleted (Windows keeps the exe of
; a running program, wine too)
Function rcFolderFree
  StrCpy $rcOk 1
  IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 freeEnd
  ClearErrors
  Delete "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  IfErrors 0 freeEnd
  StrCpy $rcOk 0
freeEnd:
FunctionEnd

; $rcTries: how many times (250 ms apart) to try freeing the folder; 120 (30 s) when the parameters hold --after-update
Function rcWaitBudget
  StrCpy $rcTries 12
  StrLen $2 "${RC_AFTER_UPDATE}"
  StrCpy $1 0
budgetLoop:
  StrCpy $3 $rcArgs $2 $1
  StrCmp $3 "" budgetEnd
  StrCmp $3 "${RC_AFTER_UPDATE}" budgetFound
  IntOp $1 $1 + 1
  Goto budgetLoop
budgetFound:
  StrCpy $rcTries 120
budgetEnd:
FunctionEnd

; other builds' folders, unless a program still runs from one (its exe cannot be deleted then)
Function rcRemoveOtherBuilds
  FindFirst $1 $2 "$rcRoot\app-*"
otherLoop:
  StrCmp $2 "" otherDone
  ${If} "$rcRoot\$2" != $INSTDIR
  ${AndIf} ${FileExists} "$rcRoot\$2\*.*"
    ClearErrors
    Delete "$rcRoot\$2\${APP_EXECUTABLE_FILENAME}"
    ${IfNot} ${Errors}
      RMDir /r "$rcRoot\$2"
    ${EndIf}
  ${EndIf}
  FindNext $1 $2
  Goto otherLoop
otherDone:
  FindClose $1
FunctionEnd

Section
  !ifdef SPLASH_IMAGE
    HideWindow
  !endif

  StrCpy $rcRoot "$LOCALAPPDATA\${UNPACK_DIR_NAME}"
  ${StdUtils.GetAllParameters} $rcArgs 0
  ; the same folder for every version: Windows Firewall's allow rule for its exe holds for later versions
  StrCpy $INSTDIR "$rcRoot\app"

  ; one launcher at a time from here to the unpacked app (at most 3 minutes, then on without the turn)
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\${UNPACK_DIR_NAME}-unpack") p .r0'
  StrCpy $rcMutex $0
  System::Call 'kernel32::WaitForSingleObject(p $rcMutex, i 180000) i .r0'

  Call rcOpenHasher
  Call rcCheckCache
  ${If} $rcOk != 1
    ; another build or a changed file: replace it once no program runs from it
    Call rcWaitBudget
    ${Do}
      Call rcFolderFree
      ${If} $rcOk == 1
        ${ExitDo}
      ${EndIf}
      IntOp $rcTries $rcTries - 1
      ${If} $rcTries <= 0
        ${ExitDo}
      ${EndIf}
      Sleep 250
    ${Loop}
    ${If} $rcOk == 1
      StrCpy $rcOk 0
    ${Else}
      ; another version still runs from it: a folder of this build's own; the package's SHA-512 tells builds of the
      ; same version apart (test builds)
      !ifdef APP_64_HASH
        StrCpy $0 "${APP_64_HASH}" 16
      !else
        StrCpy $0 "build"
      !endif
      StrCpy $INSTDIR "$rcRoot\app-${VERSION}-$0"
      Call rcCheckCache
    ${EndIf}
  ${EndIf}
  Call rcCloseHasher

  ${If} $rcOk != 1
    RMDir /r $INSTDIR
    SetOutPath $INSTDIR

    !ifdef APP_DIR_64
      !ifdef APP_DIR_ARM64
        !ifdef APP_DIR_32
          ${if} ${IsNativeARM64}
            File /r "${APP_DIR_ARM64}\*.*"
          ${elseif} ${RunningX64}
            File /r "${APP_DIR_64}\*.*"
          ${else}
            File /r "${APP_DIR_32}\*.*"
          ${endIf}
        !else
          ${if} ${IsNativeARM64}
            File /r "${APP_DIR_ARM64}\*.*"
          ${else}
            File /r "${APP_DIR_64}\*.*"
          ${endIf}
        !endif
      !else
        !ifdef APP_DIR_32
          ${if} ${RunningX64}
            File /r "${APP_DIR_64}\*.*"
          ${else}
            File /r "${APP_DIR_32}\*.*"
          ${endIf}
        !else
          File /r "${APP_DIR_64}\*.*"
        !endif
      !endif
    !else
      !ifdef APP_DIR_32
        File /r "${APP_DIR_32}\*.*"
      !else
        !insertmacro extractEmbeddedAppPackage
      !endif
    !endif
  ${EndIf}
  SetOutPath $INSTDIR

  Call rcRemoveOtherBuilds

  ; GENERIC_READ, share read only: the exe cannot be deleted (rcFolderFree) while this launcher lives
  StrCpy $R5 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  System::Call 'kernel32::CreateFileW(w R5, i 0x80000000, i 1, p 0, i 3, i 0, p 0) p .r0'
  StrCpy $rcHeld $0
  System::Call 'kernel32::ReleaseMutex(p $rcMutex)'
  System::Call 'kernel32::CloseHandle(p $rcMutex)'

  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_DIR", "$EXEDIR").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_FILE", "$EXEPATH").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_APP_FILENAME", "${APP_FILENAME}").r0'

  !ifdef SPLASH_IMAGE
    BgImage::Destroy
  !endif

  ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" $rcArgs' $0
  SetErrorLevel $0

  System::Call 'kernel32::CloseHandle(p $rcHeld)'

  ; the app stays for the next start
  SetOutPath $EXEDIR
SectionEnd
