; rhwp-cowork portable launcher: electron-builder's templates/nsis/portable.nsi (app-builder-lib 26.18.0), changed
; so that the app is unpacked once and kept instead of on every start (user decision 2026-12-19):
; - the app lives in %LOCALAPPDATA%\rhwp-cowork\app-<version>-<package id> and stays there after the app ends;
; - before every start each kept file is checked against the SHA-256 list baked into this exe at build time
;   (nsis/cache-hashes.cjs, afterSign hook) and the number of files must match: a changed, missing or added file
;   means the folder is unpacked again from this exe, which the updater checked against the trust server;
; - folders of other builds are removed when no program runs from them (their exe can be deleted).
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
  ; the package's SHA-512 tells builds of the same version apart (test builds)
  !ifdef APP_64_HASH
    StrCpy $0 "${APP_64_HASH}" 16
  !else
    StrCpy $0 "build"
  !endif
  StrCpy $INSTDIR "$rcRoot\app-${VERSION}-$0"

  Call rcOpenHasher
  Call rcCheckCache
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

  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_DIR", "$EXEDIR").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_FILE", "$EXEPATH").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_APP_FILENAME", "${APP_FILENAME}").r0'
  ${StdUtils.GetAllParameters} $R0 0

  !ifdef SPLASH_IMAGE
    BgImage::Destroy
  !endif

  ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" $R0' $0
  SetErrorLevel $0

  ; the app stays for the next start
  SetOutPath $EXEDIR
SectionEnd
