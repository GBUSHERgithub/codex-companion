Unicode true
RequestExecutionLevel user
ManifestDPIAware true
ManifestSupportedOS all
SetCompressor zlib
SetDatablockOptimize on
CRCCheck force
ShowInstDetails nevershow
ShowUninstDetails nevershow
SetOverwrite on
!include MUI2.nsh
!include LogicLib.nsh
!include x64.nsh
!include WinVer.nsh
!define PRODUCT "Companion Demo"
!define BINARY "Companion Demo.exe"
!define REGKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\studio.companion.demo"
!define TOKEN "studio.companion.demo / installer-layout-v1"
!define MARKER "CompanionDemo.install"
!define SHORTCUT "$SMPROGRAMS\Companion Demo.lnk"
!ifdef FIXTURE
  !define TARGET "$EXEDIR\Папка для теста\Программы\Companion Demo"
!else
  !define TARGET "$LOCALAPPDATA\Programs\Companion Demo"
!endif
Name "${PRODUCT}"
Caption "Установка Companion Demo"
UninstallCaption "Удаление Companion Demo"
BrandingText "Companion Demo  1.0.0"
OutFile "${BUILD}\Bundle.exe"
InstallDir "${TARGET}"
VIProductVersion "1.0.0.0"
VIAddVersionKey /LANG=1049 "ProductName" "Companion Demo"
VIAddVersionKey /LANG=1049 "FileDescription" "Установка Companion Demo"
VIAddVersionKey /LANG=1049 "ProductVersion" "1.0.0"
VIAddVersionKey /LANG=1049 "FileVersion" "1.0.0.0"
VIAddVersionKey /LANG=1049 "CompanyName" "Companion"
VIAddVersionKey /LANG=1049 "LegalCopyright" "Companion Demo"
!define MUI_ICON "${BUILD}\icon.ico"
!define MUI_UNICON "${BUILD}\icon.ico"
!define MUI_WELCOMEFINISHPAGE_BITMAP "${BUILD}\brand.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "${BUILD}\brand.bmp"
!define MUI_WELCOMEFINISHPAGE_BITMAP_STRETCH FitControl
!define MUI_UNWELCOMEFINISHPAGE_BITMAP_STRETCH FitControl
!define MUI_ABORTWARNING
!define MUI_UNABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "Установка Companion Demo"
!define MUI_WELCOMEPAGE_TEXT "Демоверсия установится отдельно и сохранит свои настройки в новом профиле.$\r$\n$\r$\nРабочая версия Компаньона продолжит работать. Её подключений и настроек установка не коснётся.$\r$\n$\r$\nЯрлык появится в меню «Пуск»."
!define MUI_WELCOMEPAGE_TITLE_3LINES
!define MUI_PAGE_CUSTOMFUNCTION_SHOW WelcomeButton
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "Companion Demo установлен"
!define MUI_FINISHPAGE_TEXT "Откройте приложение, чтобы выбрать программы и попробовать настройку подключения."
!define MUI_FINISHPAGE_RUN "$INSTDIR\${BINARY}"
!define MUI_FINISHPAGE_RUN_TEXT "Открыть Companion Demo"
!define MUI_FINISHPAGE_NOAUTOCLOSE
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "Будут удалены файлы Companion Demo и его ярлык. Настройки демоверсии сохранятся для повторной установки. Другие версии останутся без изменений."
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Russian"

Var Previous
Var WorkDir
Var HadOld
Var Mutex
Var OwnLink
Var OwnedReg

!macro fail Message
  !ifdef FIXTURE
    FileOpen $8 "$INSTDIR.qa-error" w
    FileWriteUTF16LE $8 "${Message}"
    FileClose $8
  !endif
  MessageBox MB_ICONEXCLAMATION|MB_OK "${Message}" /SD IDOK
  SetErrorLevel 2
  Quit
!macroend

!macro Mutex
  System::Call 'kernel32::CreateMutexW(p 0,i 0,w "Local\studio.companion.demo.install") p .s ?e'
  Pop $0
  Pop $Mutex
  ${If} $Mutex == 0
  ${OrIf} $0 == 183
    !insertmacro fail "Другой установщик Companion Demo уже работает. Закройте его и повторите попытку."
  ${EndIf}
!macroend

!macro checkNotLink directory
  System::Call 'kernel32::GetFileAttributesW(w "${directory}") i .r0'
  ${If} $0 != -1
    IntOp $1 $0 & 0x410
    ${If} $1 != 16
      !insertmacro fail "Путь установки занят или перенаправлен. Проверьте папку Companion Demo."
    ${EndIf}
  ${EndIf}
!macroend

!macro owner
  !insertmacro checkNotLink "$INSTDIR"
  !insertmacro checkNotLink "$INSTDIR\locales"
  !insertmacro checkNotLink "$INSTDIR\resources"
  ClearErrors
  StrCpy $1 ""
  FileOpen $0 "$INSTDIR\${MARKER}" r
  IfErrors +3
  FileRead $0 $1
  FileClose $0
  ${If} $1 != "${TOKEN}"
    !insertmacro fail "Папка назначения занята другими файлами. Установка и удаление остановлены."
  ${EndIf}
  IfFileExists "$INSTDIR\${BINARY}" 0 locked_ok
  System::Call 'kernel32::CreateFileW(w "$INSTDIR\${BINARY}",i 0xc0000000,i 0,p 0,i 3,i 0,p 0) p .r0'
  ${If} $0 == -1
    !insertmacro fail "Закройте Companion Demo, в том числе в области уведомлений, и повторите попытку. Рабочий Компаньон закрывать не нужно."
  ${EndIf}
  System::Call 'kernel32::CloseHandle(p r0)'
  locked_ok:
!macroend

!include "${BUILD}\files.nsh"

Function .onInit
  SetShellVarContext current
  SetRegView 64
  StrCpy $INSTDIR "${TARGET}"
  ${IfNot} ${RunningX64}
    !insertmacro fail "Для этой версии нужна 64-разрядная Windows."
  ${EndIf}
  ${IfNot} ${AtLeastWin10}
    !insertmacro fail "Для этой версии нужна Windows 10 или новее."
  ${EndIf}
  !insertmacro Mutex
FunctionEnd

Function WelcomeButton
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:Установить"
FunctionEnd

Function un.onInit
  SetShellVarContext current
  SetRegView 64
  !ifndef FIXTURE
    ${If} $INSTDIR != "$LOCALAPPDATA\Programs\Companion Demo"
      !insertmacro fail "Путь установки отличается от исходного. Удаление остановлено."
    ${EndIf}
  !endif
  !insertmacro Mutex
FunctionEnd

Section "Companion Demo" Main
  StrCpy $INSTDIR "${TARGET}"
  StrCpy $Previous "$INSTDIR.previous"
  StrCpy $WorkDir "$INSTDIR.installing"
  StrCpy $HadOld 0
  StrCpy $OwnLink 0
  StrCpy $OwnedReg 0
  !ifndef FIXTURE
    !insertmacro checkNotLink "$LOCALAPPDATA\Programs"
    ReadRegStr $0 HKCU "${REGKEY}" "InstallLocation"
    ${If} $0 != ""
    ${AndIf} $0 != "$INSTDIR"
      !insertmacro fail "Уже зарегистрирована установка демоверсии по другому пути."
    ${EndIf}
    ${If} $0 == "$INSTDIR"
      StrCpy $OwnedReg 1
    ${EndIf}
    IfFileExists "${SHORTCUT}" 0 link_free
    ${If} $OwnedReg != 1
      !insertmacro fail "Ярлык Companion Demo уже существует в меню «Пуск». Проверьте его перед установкой."
    ${EndIf}
    Goto link_done
    link_free:
    StrCpy $OwnLink 1
    link_done:
  !endif
  !insertmacro checkNotLink "$INSTDIR"
  !insertmacro checkNotLink "$Previous"
  !insertmacro checkNotLink "$WorkDir"
  IfFileExists "$WorkDir\*.*" conflict
  IfFileExists "$Previous\*.*" conflict
  Goto paths_ok
  conflict:
    !insertmacro fail "Обнаружена временная папка от предыдущей установки. Проверьте каталоги Companion Demo.installing и Companion Demo.previous."
  paths_ok:
  IfFileExists "$INSTDIR\*.*" 0 fresh
    !insertmacro owner
    StrCpy $HadOld 1
  fresh:
  AllowSkipFiles off
  ClearErrors
  CreateDirectory "$WorkDir"
  IfErrors cannot_stage
  SetOutPath "$WorkDir"
  !insertmacro CopyPayload
  IfErrors cannot_stage
  SetOutPath "$WorkDir"
  WriteUninstaller "$WorkDir\Uninstall.exe"
  IfErrors cannot_stage
  FileOpen $0 "$WorkDir\${MARKER}" w
  IfErrors cannot_stage
  FileWrite $0 "${TOKEN}"
  FileClose $0
  IfErrors cannot_stage
  SetOutPath "$EXEDIR"
  ${If} $HadOld == 1
    ClearErrors
    Rename "$INSTDIR" "$Previous"
    IfErrors cannot_stage
  ${EndIf}
  ClearErrors
  Rename "$WorkDir" "$INSTDIR"
  IfErrors undo
  !ifndef FIXTURE
    ClearErrors
    SetOutPath "$INSTDIR"
    ${If} $OwnLink == 1
      CreateShortCut "${SHORTCUT}" "$INSTDIR\${BINARY}" "" "$INSTDIR\${BINARY}" 0
      IfErrors undo_new
      WinShell::SetLnkAUMI "${SHORTCUT}" "studio.companion.demo"
      ClearErrors
    ${EndIf}
    WriteRegStr HKCU "${REGKEY}" "DisplayName" "Companion Demo"
    WriteRegStr HKCU "${REGKEY}" "DisplayVersion" "1.0.0"
    WriteRegStr HKCU "${REGKEY}" "Publisher" "Companion"
    WriteRegStr HKCU "${REGKEY}" "DisplayIcon" "$INSTDIR\${BINARY},0"
    WriteRegStr HKCU "${REGKEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${REGKEY}" "UninstallString" '$\"$INSTDIR\Uninstall.exe$\"'
    WriteRegStr HKCU "${REGKEY}" "QuietUninstallString" '$\"$INSTDIR\Uninstall.exe$\" /S'
    WriteRegDWORD HKCU "${REGKEY}" "NoModify" 1
    WriteRegDWORD HKCU "${REGKEY}" "NoRepair" 1
    WriteRegDWORD HKCU "${REGKEY}" "EstimatedSize" ${SIZE_KB}
    IfErrors undo_new
  !endif
  ${If} $HadOld == 1
    !insertmacro RemovePayload "$Previous"
  ${EndIf}
  SetOutPath "$INSTDIR"
  Goto success
  !ifndef FIXTURE
    undo_new:
    SetOutPath "$EXEDIR"
    ${If} $OwnLink == 1
      Delete "${SHORTCUT}"
    ${EndIf}
    ${If} $OwnedReg == 0
      DeleteRegKey HKCU "${REGKEY}"
    ${EndIf}
    !insertmacro RemovePayload "$INSTDIR"
  !endif
  undo:
  ${If} $HadOld == 1
    Rename "$Previous" "$INSTDIR"
  ${EndIf}
  cannot_stage:
  SetOutPath "$EXEDIR"
  !insertmacro RemovePayload "$WorkDir"
  !insertmacro fail "Не удалось записать файлы. Закройте демоверсию и проверьте свободное место и права на папку установки."
  success:
SectionEnd

Section "Uninstall"
  !ifndef FIXTURE
    !insertmacro checkNotLink "$LOCALAPPDATA\Programs"
  !endif
  !insertmacro owner
  SetOutPath "$TEMP"
  !insertmacro RemovePayload "$INSTDIR"
  IfFileExists "$INSTDIR\${BINARY}" 0 +5
  MessageBox MB_ICONEXCLAMATION|MB_OK "Не удалось удалить файлы. Закройте Companion Demo и повторите попытку." /SD IDOK
  SetErrorLevel 2
  Quit
  Nop
  !ifndef FIXTURE
    ReadRegStr $0 HKCU "${REGKEY}" "InstallLocation"
    ${If} $0 == "$INSTDIR"
      Delete "${SHORTCUT}"
      DeleteRegKey HKCU "${REGKEY}"
    ${EndIf}
  !endif
SectionEnd
