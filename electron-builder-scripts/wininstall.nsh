/**
 *  EnvVarUpdate.nsh
 *    : Environmental Variables: append, prepend, and remove entries
 *
 *     WARNING: If you use StrFunc.nsh header then include it before this file
 *              with all required definitions. This is to avoid conflicts
 *
 *  Usage:
 *    ${EnvVarUpdate} "ResultVar" "EnvVarName" "Action" "RegLoc" "PathString"
 *
 *  Credits:
 *  Version 1.0 
 *  * Cal Turney (turnec2)
 *  * Amir Szekely (KiCHiK) and e-circ for developing the forerunners of this
 *    function: AddToPath, un.RemoveFromPath, AddToEnvVar, un.RemoveFromEnvVar,
 *    WriteEnvStr, and un.DeleteEnvStr
 *  * Diego Pedroso (deguix) for StrTok
 *  * Kevin English (kenglish_hi) for StrContains
 *  * Hendri Adriaens (Smile2Me), Diego Pedroso (deguix), and Dan Fuhry  
 *    (dandaman32) for StrReplace
 *
 *  Version 1.1 (compatibility with StrFunc.nsh)
 *  * techtonik
 *
 *  http://nsis.sourceforge.net/Environmental_Variables:_append%2C_prepend%2C_and_remove_entries
 *
 */
 
 
!ifndef ENVVARUPDATE_FUNCTION
!define ENVVARUPDATE_FUNCTION
!verbose push
!verbose 3
!include "LogicLib.nsh"
!include "WinMessages.NSH"
!include "StrFunc.nsh"
 
; ---- Fix for conflict if StrFunc.nsh is already includes in main file -----------------------
!macro _IncludeStrFunction StrFuncName
  !ifdef BUILD_UNINSTALLER
    !ifndef Un${StrFuncName}_INCLUDED
      ${Un${StrFuncName}}
    !endif
    !define un.${StrFuncName} "${Un${StrFuncName}}"
  !else
    !ifndef ${StrFuncName}_INCLUDED
      ${${StrFuncName}}
    !endif
  !endif
!macroend
 
!insertmacro _IncludeStrFunction StrTok
!insertmacro _IncludeStrFunction StrStr
!insertmacro _IncludeStrFunction StrRep
 
; ---------------------------------- Macro Definitions ----------------------------------------
!macro _EnvVarUpdateConstructor ResultVar EnvVarName Action Regloc PathString
  Push "${EnvVarName}"
  Push "${Action}"
  Push "${RegLoc}"
  Push "${PathString}"
    Call EnvVarUpdate
  Pop "${ResultVar}"
!macroend
!define EnvVarUpdate '!insertmacro "_EnvVarUpdateConstructor"'
 
!macro _unEnvVarUpdateConstructor ResultVar EnvVarName Action Regloc PathString
  Push "${EnvVarName}"
  Push "${Action}"
  Push "${RegLoc}"
  Push "${PathString}"
    Call un.EnvVarUpdate
  Pop "${ResultVar}"
!macroend
!define un.EnvVarUpdate '!insertmacro "_unEnvVarUpdateConstructor"'
; ---------------------------------- Macro Definitions end-------------------------------------
 
;----------------------------------- EnvVarUpdate start----------------------------------------
!define hklm_all_users     'HKLM "SYSTEM\CurrentControlSet\Control\Session Manager\Environment"'
!define hkcu_current_user  'HKCU "Environment"'
 
!macro EnvVarUpdate UN
 
Function ${UN}EnvVarUpdate
 
  Push $0
  Exch 4
  Exch $1
  Exch 3
  Exch $2
  Exch 2
  Exch $3
  Exch
  Exch $4
  Push $5
  Push $6
  Push $7
  Push $8
  Push $9
  Push $R0
 
  /* After this point:
  -------------------------
     $0 = ResultVar     (returned)
     $1 = EnvVarName    (input)
     $2 = Action        (input)
     $3 = RegLoc        (input)
     $4 = PathString    (input)
     $5 = Orig EnvVar   (read from registry)
     $6 = Len of $0     (temp)
     $7 = tempstr1      (temp)
     $8 = Entry counter (temp)
     $9 = tempstr2      (temp)
     $R0 = tempChar     (temp)  */
 
  ; Step 1:  Read contents of EnvVarName from RegLoc
  ;
  ; Check for empty EnvVarName
  ${If} $1 == ""
    SetErrors
    DetailPrint "ERROR: EnvVarName is blank"
    Goto EnvVarUpdate_Restore_Vars
  ${EndIf}
 
  ; Check for valid Action
  ${If}    $2 != "A"
  ${AndIf} $2 != "P"
  ${AndIf} $2 != "R"
    SetErrors
    DetailPrint "ERROR: Invalid Action - must be A, P, or R"
    Goto EnvVarUpdate_Restore_Vars
  ${EndIf}
 
  ClearErrors
  ${If} $3 == HKLM
    ReadRegStr $5 ${hklm_all_users} $1     ; Get EnvVarName from all users into $5
  ${ElseIf} $3 == HKCU
    ReadRegStr $5 ${hkcu_current_user} $1  ; Read EnvVarName from current user into $5
  ${Else}
    SetErrors
    DetailPrint 'ERROR: Action is [$3] but must be "HKLM" or HKCU"'
    Goto EnvVarUpdate_Restore_Vars
  ${EndIf}

  ; NSIS ReadRegStr returns an empty string with the error flag set both when
  ; the value is missing and when it exceeds NSIS_MAX_STRLEN. Check via Win32
  ; whether the key/value actually does not exist (ERROR_FILE_NOT_FOUND = 2)
  ; before treating it as empty; otherwise abort so an oversized or unreadable
  ; PATH is never overwritten.
  ${If} ${Errors}
    StrCpy $8 0
    ${If} $3 == HKLM
      System::Call 'ADVAPI32::RegOpenKeyExW(p 0x80000002, w "SYSTEM\CurrentControlSet\Control\Session Manager\Environment", i 0, i 0x0001, *p .r8)i.r9'
    ${Else}
      System::Call 'ADVAPI32::RegOpenKeyExW(p 0x80000001, w "Environment", i 0, i 0x0001, *p .r8)i.r9'
    ${EndIf}
    ${If} $9 == 0
      System::Call 'ADVAPI32::RegQueryValueExW(p r8, w r1, p 0, p 0, p 0, p 0)i.r9'
      System::Call 'ADVAPI32::RegCloseKey(p r8)'
    ${EndIf}
    ${If} $9 != 2
      SetErrors
      DetailPrint "ERROR: $1 could not be read safely (code $9); leaving unchanged"
      Goto EnvVarUpdate_Restore_Vars
    ${EndIf}
  ${EndIf}
  ClearErrors
 
  ; Check for empty PathString
  ${If} $4 == ""
    SetErrors
    DetailPrint "ERROR: PathString is blank"
    Goto EnvVarUpdate_Restore_Vars
  ${EndIf}
 
  ; Make sure we've got some work to do
  ${If} $5 == ""
  ${AndIf} $2 == "R"
    SetErrors
    DetailPrint "$1 is empty - Nothing to remove"
    Goto EnvVarUpdate_Restore_Vars
  ${EndIf}
 
  ; Step 2: Scrub EnvVar
  ;
  StrCpy $0 $5                             ; Copy the contents to $0
  ; Remove spaces around semicolons (NOTE: spaces before the 1st entry or
  ; after the last one are not removed here but instead in Step 3)
  ${If} $0 != ""                           ; If EnvVar is not empty ...
    ${Do}
      ${${UN}StrStr} $7 $0 " ;"
      ${If} $7 == ""
        ${ExitDo}
      ${EndIf}
      ${${UN}StrRep} $0  $0 " ;" ";"         ; Remove '<space>;'
    ${Loop}
    ${Do}
      ${${UN}StrStr} $7 $0 "; "
      ${If} $7 == ""
        ${ExitDo}
      ${EndIf}
      ${${UN}StrRep} $0  $0 "; " ";"         ; Remove ';<space>'
    ${Loop}
    ${Do}
      ${${UN}StrStr} $7 $0 ";;" 
      ${If} $7 == ""
        ${ExitDo}
      ${EndIf}
      ${${UN}StrRep} $0  $0 ";;" ";"
    ${Loop}
 
    ; Remove a leading or trailing semicolon from EnvVar
    StrCpy  $7  $0 1 0
    ${If} $7 == ";"
      StrCpy $0  $0 "" 1                   ; Change ';<EnvVar>' to '<EnvVar>'
    ${EndIf}
    StrLen $6 $0
    IntOp $6 $6 - 1
    StrCpy $7  $0 1 $6
    ${If} $7 == ";"
     StrCpy $0  $0 $6                      ; Change ';<EnvVar>' to '<EnvVar>'
    ${EndIf}
    ; DetailPrint "Scrubbed $1: [$0]"      ; Uncomment to debug
  ${EndIf}
 
  /* Step 3. Remove all instances of the target path/string (even if "A" or "P")
     $6 = bool flag (1 = found and removed PathString)
     $7 = a string (e.g. path) delimited by semicolon(s)
     $8 = entry counter starting at 0
     $9 = copy of $0
     $R0 = tempChar      */
 
  ${If} $5 != ""                           ; If EnvVar is not empty ...
    StrCpy $9 $0
    StrCpy $0 ""
    StrCpy $8 0
    StrCpy $6 0
 
    ${Do}
      ${${UN}StrTok} $7 $9 ";" $8 "0"      ; $7 = next entry, $8 = entry counter
 
      ${If} $7 == ""                       ; If we've run out of entries,
        ${ExitDo}                          ;    were done
      ${EndIf}                             ;
 
      ; Remove leading and trailing spaces from this entry (critical step for Action=Remove)
      ${Do}
        StrCpy $R0  $7 1
        ${If} $R0 != " "
          ${ExitDo}
        ${EndIf}
        StrCpy $7   $7 "" 1                ;  Remove leading space
      ${Loop}
      ${Do}
        StrCpy $R0  $7 1 -1
        ${If} $R0 != " "
          ${ExitDo}
        ${EndIf}
        StrCpy $7   $7 -1                  ;  Remove trailing space
      ${Loop}
      ${If} $7 == $4                       ; If string matches, remove it by not appending it
        StrCpy $6 1                        ; Set 'found' flag
      ${ElseIf} $7 != $4                   ; If string does NOT match
      ${AndIf}  $0 == ""                   ;    and the 1st string being added to $0,
        StrCpy $0 $7                       ;    copy it to $0 without a prepended semicolon
      ${ElseIf} $7 != $4                   ; If string does NOT match
      ${AndIf}  $0 != ""                   ;    and this is NOT the 1st string to be added to $0,
        StrCpy $0 $0;$7                    ;    append path to $0 with a prepended semicolon
      ${EndIf}                             ;
 
      IntOp $8 $8 + 1                      ; Bump counter
    ${Loop}                                ; Check for duplicates until we run out of paths
  ${EndIf}
 
  ; Step 4:  Perform the requested Action
  ;
  ${If} $2 != "R"                          ; If Append or Prepend
    ${If} $6 == 1                          ; And if we found the target
      DetailPrint "Target is already present in $1. It will be removed and"
    ${EndIf}
    ${If} $0 == ""                         ; If EnvVar is (now) empty
      StrCpy $0 $4                         ;   just copy PathString to EnvVar
      ${If} $6 == 0                        ; If found flag is either 0
      ${OrIf} $6 == ""                     ; or blank (if EnvVarName is empty)
        DetailPrint "$1 was empty and has been updated with the target"
      ${EndIf}
    ${ElseIf} $2 == "A"                    ;  If Append (and EnvVar is not empty),
      StrLen $7 $0
      StrLen $8 $4
      IntOp $7 $7 + $8
      IntOp $7 $7 + 2
      ${If} $7 > ${NSIS_MAX_STRLEN}
        SetErrors
        DetailPrint "ERROR: updated $1 would exceed NSIS string limit; leaving unchanged"
        Goto EnvVarUpdate_Restore_Vars
      ${EndIf}
      StrCpy $0 $0;$4                      ;     append PathString
      ${If} $6 == 1
        DetailPrint "appended to $1"
      ${Else}
        DetailPrint "Target was appended to $1"
      ${EndIf}
    ${Else}                                ;  If Prepend (and EnvVar is not empty),
      StrLen $7 $0
      StrLen $8 $4
      IntOp $7 $7 + $8
      IntOp $7 $7 + 2
      ${If} $7 > ${NSIS_MAX_STRLEN}
        SetErrors
        DetailPrint "ERROR: updated $1 would exceed NSIS string limit; leaving unchanged"
        Goto EnvVarUpdate_Restore_Vars
      ${EndIf}
      StrCpy $0 $4;$0                      ;     prepend PathString
      ${If} $6 == 1
        DetailPrint "prepended to $1"
      ${Else}
        DetailPrint "Target was prepended to $1"
      ${EndIf}
    ${EndIf}
  ${Else}                                  ; If Action = Remove
    ${If} $6 == 1                          ;   and we found the target
      DetailPrint "Target was found and removed from $1"
    ${Else}
      DetailPrint "Target was NOT found in $1 (nothing to remove)"
    ${EndIf}
    ${If} $0 == ""
      DetailPrint "$1 is now empty"
    ${EndIf}
  ${EndIf}
 
  ; Do not rewrite or broadcast if Action = Remove found nothing to remove
  ${If} $2 == "R"
  ${AndIf} $6 == 0
    Goto EnvVarUpdate_Restore_Vars
  ${EndIf}

  ; Step 5:  Update the registry at RegLoc with the updated EnvVar and announce the change
  ;
  ClearErrors
  ${If} $3  == HKLM
    WriteRegExpandStr ${hklm_all_users} $1 $0     ; Write it in all users section
  ${ElseIf} $3 == HKCU
    WriteRegExpandStr ${hkcu_current_user} $1 $0  ; Write it to current user section
  ${EndIf}
 
  IfErrors 0 +4
    MessageBox MB_OK|MB_ICONEXCLAMATION "Could not write updated $1 to $3" /SD IDOK
    DetailPrint "Could not write updated $1 to $3"
    Goto EnvVarUpdate_Restore_Vars
 
  ; "Export" our change
  SendMessage ${HWND_BROADCAST} ${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=5000
 
  EnvVarUpdate_Restore_Vars:
  ;
  ; Restore the user's variables and return ResultVar
  Pop $R0
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Push $0  ; Push my $0 (ResultVar)
  Exch
  Pop $0   ; Restore his $0
 
FunctionEnd
 
!macroend   ; EnvVarUpdate UN
!ifdef BUILD_UNINSTALLER
  !insertmacro EnvVarUpdate "un."
!else
  !insertmacro EnvVarUpdate ""
!endif
;----------------------------------- EnvVarUpdate end----------------------------------------
 
!verbose pop
!endif


;--- ScigetApp Custom Install Configuration ---

!ifndef BUILD_UNINSTALLER
!macro customHeader
  !include "getProcessInfo.nsh"
  Var pid
  Var migratedFromJupyterLab
!macroend

!macro _CheckLegacyRoot ROOT CODE
  ${If} $R2 == "0"
    StrLen $R3 "${ROOT}"
    StrCpy $R1 $R0 $R3
    ${If} $R1 == "${ROOT}"
      StrCpy $R1 $R0 1 $R3
      ${If} $R1 == ""
      ${OrIf} $R1 == "\"
      ${OrIf} $R1 == '"'
      ${OrIf} $R1 == " "
      ${OrIf} $R1 == "$\t"
        StrCpy $R2 "${CODE}"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

; Returns "1" on the stack if the given path or command refers to C:\ScigetApp
; or C:\NeurodeskApp, "2" if it refers to C:\JupyterLab (v0.1.0-v1.8.0), else
; "0". Uses StrLen via _CheckLegacyRoot so prefix lengths cannot drift.
Function IsLegacyInstallPath
  Exch $R0
  Push $R1
  Push $R2
  Push $R3

  ; Trim leading spaces/tabs and an optional opening quote.
  ${Do}
    StrCpy $R1 $R0 1
    ${If} $R1 == " "
    ${OrIf} $R1 == "$\t"
      StrCpy $R0 $R0 "" 1
    ${Else}
      ${ExitDo}
    ${EndIf}
  ${Loop}
  StrCpy $R1 $R0 1
  ${If} $R1 == '"'
    StrCpy $R0 $R0 "" 1
  ${EndIf}

  ; Normalize forward slashes and strip an optional \\?\ prefix.
  ${StrRep} $R0 $R0 "/" "\"
  StrCpy $R1 $R0 4
  ${If} $R1 == "\\?\"
    StrCpy $R0 $R0 "" 4
  ${EndIf}

  StrCpy $R2 "0"
  !insertmacro _CheckLegacyRoot "C:\ScigetApp" "1"
  !insertmacro _CheckLegacyRoot "C:\NeurodeskApp" "1"
  !insertmacro _CheckLegacyRoot "C:\JupyterLab" "2"

  StrCpy $R0 $R2
  Pop $R3
  Pop $R2
  Pop $R1
  Exch $R0
FunctionEnd

; Redirects $INSTDIR in memory if a previous install (or /D=) pointed at a
; legacy shared root folder. Makes no registry changes before license approval.
!macro customInit
  Push $0
  Push $INSTDIR
  Call IsLegacyInstallPath
  Pop $0
  ${If} $0 != "0"
    ${If} $0 == "2"
      StrCpy $migratedFromJupyterLab "1"
    ${EndIf}
    StrCpy $0 "$LocalAppData\Programs"

    Push $1
    Push $2
    StrCpy $2 0
    System::Call 'SHELL32::SHGetKnownFolderPath(g "${FOLDERID_UserProgramFiles}", i ${KF_FLAG_CREATE}, p 0, *p .r2)i.r1'
    ${If} $1 == 0
      System::Call 'KERNEL32::lstrcpynW(w .r0, p r2, i ${NSIS_MAX_STRLEN})p'
    ${EndIf}
    ${If} $2 != 0
      System::Call 'OLE32::CoTaskMemFree(p r2)'
    ${EndIf}
    Pop $2
    Pop $1

    StrCpy $INSTDIR "$0\${APP_FILENAME}"
    ; Move working directory out of any legacy /D= folder before running tools.
    SetOutPath "$TEMP"
  ${EndIf}
  Pop $0
!macroend

; Runs inside the install section (after license approval) right before
; KeepShortcuts and uninstallOldVersion. Clears legacy shared-folder registry
; entries and verifies no legacy UninstallString remains so uninstallOldVersion
; never executes an uninstaller from C:\ScigetApp, C:\NeurodeskApp, or
; C:\JupyterLab, and shortcuts are recreated for $INSTDIR.
!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING

  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  Push $0
  Call IsLegacyInstallPath
  Pop $1
  ${If} $1 != "0"
    ${If} $1 == "2"
      StrCpy $migratedFromJupyterLab "1"
    ${EndIf}
    DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
    DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" "KeepShortcuts"
    DeleteRegValue HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
    DeleteRegValue HKCU "${UNINSTALL_REGISTRY_KEY}" "QuietUninstallString"
    !ifdef UNINSTALL_REGISTRY_KEY_2
      DeleteRegValue HKCU "${UNINSTALL_REGISTRY_KEY_2}" "UninstallString"
      DeleteRegValue HKCU "${UNINSTALL_REGISTRY_KEY_2}" "QuietUninstallString"
    !endif
  ${EndIf}

  ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
  Push $0
  Call IsLegacyInstallPath
  Pop $1
  ${If} $1 != "0"
    ${If} $1 == "2"
      StrCpy $migratedFromJupyterLab "1"
    ${EndIf}
    DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" "KeepShortcuts"
    DeleteRegValue HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
    DeleteRegValue HKCU "${UNINSTALL_REGISTRY_KEY}" "QuietUninstallString"
  ${EndIf}

  !ifdef UNINSTALL_REGISTRY_KEY_2
    ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY_2}" "UninstallString"
    Push $0
    Call IsLegacyInstallPath
    Pop $1
    ${If} $1 != "0"
      ${If} $1 == "2"
        StrCpy $migratedFromJupyterLab "1"
      ${EndIf}
      DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" "KeepShortcuts"
      DeleteRegValue HKCU "${UNINSTALL_REGISTRY_KEY_2}" "UninstallString"
      DeleteRegValue HKCU "${UNINSTALL_REGISTRY_KEY_2}" "QuietUninstallString"
    ${EndIf}
  !endif

  ; Verify deletion succeeded; abort if any legacy UninstallString remains.
  ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
  Push $0
  Call IsLegacyInstallPath
  Pop $1
  ${If} $1 != "0"
    MessageBox MB_OK|MB_ICONSTOP "Could not clear the legacy uninstaller registration. Installation stopped so the old uninstaller will not be run." /SD IDOK
    DetailPrint "ERROR: Legacy UninstallString could not be removed; aborting."
    SetErrorLevel 2
    Quit
  ${EndIf}

  !ifdef UNINSTALL_REGISTRY_KEY_2
    ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY_2}" "UninstallString"
    Push $0
    Call IsLegacyInstallPath
    Pop $1
    ${If} $1 != "0"
      MessageBox MB_OK|MB_ICONSTOP "Could not clear the legacy uninstaller registration. Installation stopped so the old uninstaller will not be run." /SD IDOK
      DetailPrint "ERROR: Legacy UninstallString (key 2) could not be removed; aborting."
      SetErrorLevel 2
      Quit
    ${EndIf}
  !endif
!macroend

!macro RemoveLegacyShortcut LINK_PATH KEEP_PATH
  ${If} "${LINK_PATH}" != ""
  ${AndIf} "${LINK_PATH}" != "${KEEP_PATH}"
  ${AndIf} ${FileExists} "${LINK_PATH}"
    WinShell::UninstShortcut "${LINK_PATH}"
    Delete "${LINK_PATH}"
  ${EndIf}
!macroend

!macro RemoveLegacyFileHandler SUBKEY
  ReadRegStr $0 HKCU "${SUBKEY}\shell\open\command" ""
  Push $0
  Call IsLegacyInstallPath
  Pop $1
  ${If} $1 != "0"
    DeleteRegKey HKCU "${SUBKEY}"
  ${EndIf}
!macroend
!endif

!macro customInstall
	; Remove legacy shared install directories from the user's PATH without
	; deleting the directories themselves (they may hold user files or links).
	${EnvVarUpdate} $0 "PATH" "R" "HKCU" "C:\ScigetApp"
	${EnvVarUpdate} $0 "PATH" "R" "HKCU" "C:\ScigetApp\"
	${EnvVarUpdate} $0 "PATH" "R" "HKCU" '$\"C:\ScigetApp$\"'
	${EnvVarUpdate} $0 "PATH" "R" "HKCU" '$\"C:\ScigetApp\$\"'
	${EnvVarUpdate} $0 "PATH" "R" "HKCU" "C:\NeurodeskApp"
	${EnvVarUpdate} $0 "PATH" "R" "HKCU" "C:\NeurodeskApp\"
	${EnvVarUpdate} $0 "PATH" "R" "HKCU" '$\"C:\NeurodeskApp$\"'
	${EnvVarUpdate} $0 "PATH" "R" "HKCU" '$\"C:\NeurodeskApp\$\"'
	; Only remove C:\JupyterLab from HKCU PATH when migrating an install owned
	; by this app's GUID so a separate JupyterLab Desktop install is untouched.
	${If} $migratedFromJupyterLab == "1"
		${EnvVarUpdate} $0 "PATH" "R" "HKCU" "C:\JupyterLab"
		${EnvVarUpdate} $0 "PATH" "R" "HKCU" "C:\JupyterLab\"
		${EnvVarUpdate} $0 "PATH" "R" "HKCU" '$\"C:\JupyterLab$\"'
		${EnvVarUpdate} $0 "PATH" "R" "HKCU" '$\"C:\JupyterLab\$\"'
	${EndIf}

	${EnvVarUpdate} $0 "PATH" "A" "HKCU" "$INSTDIR"

	; Remove stale per-user shortcuts that could still launch the old copy.
	!insertmacro RemoveLegacyShortcut "$oldDesktopLink" "$newDesktopLink"
	!insertmacro RemoveLegacyShortcut "$oldStartMenuLink" "$newStartMenuLink"
	!insertmacro RemoveLegacyShortcut "$DESKTOP\NeurodeskApp.lnk" "$newDesktopLink"
	!insertmacro RemoveLegacyShortcut "$SMPROGRAMS\NeurodeskApp.lnk" "$newStartMenuLink"
	!insertmacro RemoveLegacyShortcut "$SMPROGRAMS\NeurodeskApp\NeurodeskApp.lnk" "$newStartMenuLink"
	RMDir "$SMPROGRAMS\NeurodeskApp"
	!insertmacro RemoveLegacyShortcut "$DESKTOP\ScigetApp.lnk" "$newDesktopLink"
	!insertmacro RemoveLegacyShortcut "$SMPROGRAMS\ScigetApp.lnk" "$newStartMenuLink"

	; Clean up per-user Open With / legacy ProgID handlers pointing to old folders.
	!insertmacro RemoveLegacyFileHandler "Software\Classes\Applications\ScigetApp.exe"
	!insertmacro RemoveLegacyFileHandler "Software\Classes\Applications\NeurodeskApp.exe"
	!insertmacro RemoveLegacyFileHandler "Software\Classes\NeurodeskApp.ipynb"
	!insertmacro RemoveLegacyFileHandler "Software\Classes\ScigetApp.ipynb"

	!insertmacro UPDATEFILEASSOC
!macroend

!macro customUnInstall
	${un.EnvVarUpdate} $0 "PATH" "R" "HKCU" "$INSTDIR"
!macroend
