; Installerar för inloggad användare, utan adminrättigheter. Allt som behövs ingår.
Unicode true
!include MUI2.nsh
!include FileFunc.nsh
!define APP "KogerConnect"
!define OLD "SSH-hanteraren" ; appens tidigare namn
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP}"
Name "${APP}"
OutFile "${OUT}"
RequestExecutionLevel user
SetCompressor /SOLID lzma
AllowSkipFiles off
VIProductVersion "${VERSION}.0"
VIAddVersionKey ProductName "${APP}"
VIAddVersionKey CompanyName "Pilen Productions"
VIAddVersionKey FileDescription "Installation av ${APP}"
VIAddVersionKey FileVersion "${VERSION}"
VIAddVersionKey ProductVersion "${VERSION}"
VIAddVersionKey LegalCopyright "Pilen Productions"
!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP}.exe"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Swedish"

; Väntar tills programfilen inte längre används
!macro WaitForExit DIR NAME
  StrCpy $0 0
  ${Do}
    ${IfNot} ${FileExists} "${DIR}\${NAME}.exe"
      ${ExitDo}
    ${EndIf}
    ClearErrors
    FileOpen $1 "${DIR}\${NAME}.exe" a
    ${IfNot} ${Errors}
      FileClose $1
      ${ExitDo}
    ${EndIf}
    IntOp $0 $0 + 1
    ${If} $0 > 30
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${NAME} är igång. Stäng programmet och försök igen." /SD IDCANCEL IDRETRY +2
      Abort
      StrCpy $0 0
    ${EndIf}
    Sleep 500
  ${Loop}
!macroend

Function .onInit
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${APP}"
FunctionEnd
Function un.onInit
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${APP}"
FunctionEnd

Section
  ; Packa upp bredvid och byt sedan, så att den gamla versionen finns kvar om något går fel
  RMDir /r "$INSTDIR.ny"
  SetOutPath "$INSTDIR.ny"
  File /r "${SRC}\*.*"
  SetOutPath "$TEMP"
  !insertmacro WaitForExit "$INSTDIR" "${APP}"
  !insertmacro WaitForExit "$LOCALAPPDATA\Programs\${OLD}" "${OLD}"
  RMDir /r "$INSTDIR.gammal"
  ClearErrors
  ${If} ${FileExists} "$INSTDIR\*.*"
    Rename "$INSTDIR" "$INSTDIR.gammal"
  ${EndIf}
  ${IfNot} ${Errors}
    Rename "$INSTDIR.ny" "$INSTDIR"
    ${If} ${Errors}
      Rename "$INSTDIR.gammal" "$INSTDIR"
      SetErrors
    ${EndIf}
  ${EndIf}
  ${If} ${Errors}
    RMDir /r "$INSTDIR.ny"
    MessageBox MB_OK|MB_ICONSTOP "Programfilerna kunde inte bytas ut. Stäng ${APP} och försök igen." /SD IDOK
    Abort
  ${EndIf}
  RMDir /r "$INSTDIR.gammal"
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\Avinstallera.exe"
  CreateShortcut "$SMPROGRAMS\${APP}.lnk" "$INSTDIR\${APP}.exe"
  WriteRegStr HKCU "${UNKEY}" DisplayName "${APP}"
  WriteRegStr HKCU "${UNKEY}" DisplayVersion "${VERSION}"
  WriteRegStr HKCU "${UNKEY}" Publisher "Pilen Productions"
  WriteRegStr HKCU "${UNKEY}" DisplayIcon "$INSTDIR\${APP}.exe"
  WriteRegStr HKCU "${UNKEY}" UninstallString '"$INSTDIR\Avinstallera.exe"'
  WriteRegStr HKCU "${UNKEY}" QuietUninstallString '"$INSTDIR\Avinstallera.exe" /S'
  WriteRegDWORD HKCU "${UNKEY}" NoModify 1
  WriteRegDWORD HKCU "${UNKEY}" NoRepair 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${UNKEY}" EstimatedSize "$0"
  ; Ersätter programmet under det tidigare namnet. Maskiner och lösenord ligger i profilen och hämtas av appen vid första starten.
  RMDir /r "$LOCALAPPDATA\Programs\${OLD}"
  Delete "$SMPROGRAMS\${OLD}.lnk"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${OLD}"
  ; Vid uppdatering inifrån appen startas den igen
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/UPDATE" $R1
  ${IfNot} ${Errors}
    Exec '"$INSTDIR\${APP}.exe"'
  ${EndIf}
SectionEnd

Section Uninstall
  !insertmacro WaitForExit "$INSTDIR" "${APP}"
  RMDir /r "$INSTDIR"
  Delete "$SMPROGRAMS\${APP}.lnk"
  DeleteRegKey HKCU "${UNKEY}"
  MessageBox MB_YESNO|MB_DEFBUTTON2 "Vill du även ta bort sparade maskiner, lösenord och nyckelkopior?" /SD IDNO IDNO behall
  RMDir /r "$APPDATA\${APP}"
  RMDir /r "$APPDATA\${OLD}"
  behall:
SectionEnd
