; The Tauri app lived in its own folder with its own uninstaller. Once this version is in place, that one goes, so an
; updated PC is not left with two m4codes. `/UPDATE` keeps what both share: shortcuts, sign-in start and data.
!macro customInstall
  IfFileExists "$LOCALAPPDATA\m4code\uninstall.exe" 0 +3
    ExecWait '"$LOCALAPPDATA\m4code\uninstall.exe" /S /UPDATE _?=$LOCALAPPDATA\m4code'
    RMDir /r "$LOCALAPPDATA\m4code"
!macroend
