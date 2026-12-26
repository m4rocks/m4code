; Replaces electron-builder's default CHECK_APP_RUNNING, which in v26.18.0 fails to count a single running process in
; Windows PowerShell 5.1 (scalar `.Count` evaluates to `$null`), does not exclude its own PID when run in place, and
; leaves lingering processes that cause "m4code cannot be closed" during updates.
!macro _M4_FIND_RUNNING
  ${if} $R2 == 0
    nsExec::Exec `"$PowerShellPath" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$d = $$env:M4CODE_INSTDIR.TrimEnd('\') + '\'; $$s = [int]$$env:M4CODE_SELF_PID; $$p = @(Get-CimInstance -ClassName Win32_Process | Where-Object { $$_.ProcessId -ne $$s -and $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d, [System.StringComparison]::OrdinalIgnoreCase) }); if ($$p.Count -gt 0) { exit 0 } else { exit 1 }"`
    Pop $R0
  ${else}
    nsExec::Exec `"$CmdPath" /C tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
    Pop $R0
  ${endIf}
!macroend

!macro _M4_KILL_RUNNING
  ${if} $R2 == 0
    nsExec::Exec `"$PowerShellPath" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$d = $$env:M4CODE_INSTDIR.TrimEnd('\') + '\'; $$s = [int]$$env:M4CODE_SELF_PID; @(Get-CimInstance -ClassName Win32_Process | Where-Object { $$_.ProcessId -ne $$s -and $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d, [System.StringComparison]::OrdinalIgnoreCase) }) | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
    Pop $1
  ${else}
    nsExec::Exec `"$CmdPath" /C taskkill /T /F /IM "${APP_EXECUTABLE_FILENAME}" /FI "PID ne $0" /FI "USERNAME eq %USERNAME%"`
    Pop $1
  ${endIf}
!macroend

!macro customCheckAppRunning
  System::Call 'kernel32::GetCurrentProcessId() i .r0'
  System::Call 'kernel32::SetEnvironmentVariable(t "M4CODE_INSTDIR", t "$INSTDIR")'
  System::Call 'kernel32::SetEnvironmentVariable(t "M4CODE_SELF_PID", t "$0")'

  nsExec::Exec `"$PowerShellPath" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command "if (Get-Command Get-CimInstance -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"`
  Pop $R2

  ${if} ${isUpdated}
    Sleep 500
  ${endIf}

  !insertmacro _M4_FIND_RUNNING
  ${if} $R0 == 0
    ${if} ${isUpdated}
      Sleep 1000
      !insertmacro _M4_FIND_RUNNING
      ${if} $R0 != 0
        Goto m4_check_done
      ${endIf}
      Goto m4_check_stop
    ${endIf}
    MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK m4_check_stop
    Quit

    m4_check_stop:
      DetailPrint "$(appClosing)"
      StrCpy $R1 0

    m4_check_loop:
      IntOp $R1 $R1 + 1
      !insertmacro _M4_KILL_RUNNING
      Sleep 500
      !insertmacro _M4_FIND_RUNNING
      ${if} $R0 != 0
        Goto m4_check_done
      ${endIf}
      DetailPrint `Waiting for "${PRODUCT_NAME}" to close.`
      Sleep 1000

      ${if} $R1 >= 5
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY m4_check_stop
        Quit
      ${else}
        Goto m4_check_loop
      ${endIf}
  ${endIf}

  m4_check_done:
!macroend

; The Tauri app lived in its own folder with its own uninstaller. Once this version is in place, that one goes, so an
; updated PC is not left with two m4codes. `/UPDATE` keeps what both share: shortcuts, sign-in start and data.
; Only the real m4code does this: a trial build installed beside it must never remove it.
!macro customInstall
  !if "${APP_ID}" == "rocks.m4.code"
    IfFileExists "$LOCALAPPDATA\m4code\uninstall.exe" 0 +3
      ExecWait '"$LOCALAPPDATA\m4code\uninstall.exe" /S /UPDATE _?=$LOCALAPPDATA\m4code'
      RMDir /r "$LOCALAPPDATA\m4code"
  !endif
!macroend

!macro customUnInstall
  !if "${APP_ID}" == "rocks.m4.code"
    ${ifNot} ${isUpdated}
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "m4code"
    ${endIf}
  !endif
!macroend
