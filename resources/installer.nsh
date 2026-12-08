; Register the app to start in the background at Windows sign-in right after installation,
; so users do not have to launch it once before it starts automatically.
;
; The value name and data MUST match what Electron's app.setLoginItemSettings() writes
; (see loginItemOptions() in src/main/main.ts):
;   - value name: default AppUserModelID = "electron.app.<ProductName>"
;   - value data: unquoted "<exe path> --background"
; Otherwise getLoginItemSettings().openAtLogin (the tray "launch at login" checkbox) would
; not recognize the entry and the app could not turn it off.

!define PCMA_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define PCMA_STARTUP_APPROVED_KEY "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"
!define PCMA_LOGIN_ITEM_NAME "electron.app.${PRODUCT_NAME}"

!macro customInstall
  ; Auto-updates must not re-enable a login item the user turned off.
  ${ifNot} ${isUpdated}
    WriteRegStr HKCU "${PCMA_RUN_KEY}" "${PCMA_LOGIN_ITEM_NAME}" "$INSTDIR\${APP_EXECUTABLE_FILENAME} --background"
  ${endIf}
!macroend

!macro customUnInstall
  ; Keep the entry while an update removes the previous version; clean up on real uninstall.
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "${PCMA_RUN_KEY}" "${PCMA_LOGIN_ITEM_NAME}"
    DeleteRegValue HKCU "${PCMA_STARTUP_APPROVED_KEY}" "${PCMA_LOGIN_ITEM_NAME}"
  ${endIf}
!macroend
