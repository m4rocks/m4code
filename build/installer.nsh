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
