; Установочный файл Windows (Inno Setup 6). Собирает tools/build-package.mjs:
;   iscc /DVersion=1.3001.0 /DDisplayVersion=1.3001 /DPayload=<папка с app> /DWebview=<установщик WebView2> /DShell=<Liver.exe из неё> /DOutput=<куда> install\package\windows.iss
; Version — номер для системы (три части, список программ Windows). Человек номера не видит:
; окно установки — просто «Liver», установка доводит программу до последней правки main
; (finish-install.mjs), номер этого файла ничего не значит. DisplayVersion — для журнала сборки.
; Работает без прав администратора: их один раз просит создание папки в Program Files
; (Liver.exe --make-folder: окно UAC называет Liver), чтобы Liver потом обновлял себя сам. Второй раз — задача Планировщика
; заданий, которой Liver на Windows запускается с правами администратора (install\elevation.mjs
; on: агенты управляют «Диспетчером задач» и окнами
; администратора). Галочка снята — Liver работает без этих прав, включаются они в «Настройках».

#ifndef DisplayVersion
  #define DisplayVersion Version
#endif
; Откуда установка берёт последние правки (проверка сети до раскладки — git ls-remote).
#define Origin "https://github.com/pervushin-artem/liver.git"

[Setup]
AppId={{6F1B7D2E-6C0B-4C43-9E0E-6B3B5D0C9A41}
AppName=Liver
AppVersion={#Version}
AppVerName=Liver
AppPublisher=Liver
AppPublisherURL=https://github.com/pervushin-artem/liver
DefaultDirName={commonpf}\Liver
DisableDirPage=no
DirExistsWarning=no
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
Compression=lzma2/normal
SolidCompression=yes
LZMANumBlockThreads=4
WizardStyle=modern
ShowLanguageDialog=auto
SetupIconFile={#SourcePath}\..\..\desktop\icon.ico
UninstallDisplayIcon={app}\app\desktop\icon.ico
OutputDir={#Output}
OutputBaseFilename=Liver-Setup-Windows
SetupLogging=yes

[Languages]
Name: "en"; MessagesFile: "compiler:Default.isl"
Name: "ru"; MessagesFile: "compiler:Languages\Russian.isl"

[CustomMessages]
en.Exists=Liver is already installed: %1%n%nIt updates itself from inside the program.
ru.Exists=Liver уже установлен: %1%n%nОбновляется он сам, кнопкой в программе.
en.NoFolder=The folder %1 was not created. Allow it when Windows asks, or go back and choose another folder.
ru.NoFolder=Папка %1 не создана. Разрешите это в окне Windows или вернитесь назад и выберите другую папку.
en.FolderFailed=The folder %1 could not be created (code %2). Go back and choose another one: on a drive of this computer and not inside the Windows folder.
ru.FolderFailed=Папку %1 создать не удалось (код %2). Вернитесь назад и выберите другую: на диске этого компьютера и не внутри папки Windows.
en.Finishing=Preparing Liver...
ru.Finishing=Подготовка Liver...
en.Failed=Liver was copied but could not be prepared:%n%n%1
ru.Failed=Liver скопирован, но подготовить его не удалось:%n%n%1
en.Open=Open Liver
ru.Open=Открыть Liver
en.PreparingClaude=Installing Claude Code and the Telegram plugin…
ru.PreparingClaude=Устанавливаю Claude Code и плагин Telegram…
en.NeedInternet=Installing Liver needs the internet — connect and run the installer again.
ru.NeedInternet=Для установки нужен интернет — подключитесь и запустите установку снова.
en.Updating=Downloading the latest fixes…
ru.Updating=Скачиваю последние исправления…
en.Webview=Installing Microsoft WebView2…
ru.Webview=Устанавливаю Microsoft WebView2…
en.Parts=Windows component:%n      Microsoft WebView2 shows pages in the Liver window. If Windows does not have it, it is installed under Microsoft's own terms; it includes Microsoft Defender SmartScreen and sends information to Microsoft (https://aka.ms/privacy). Terms: Liver → Settings → Licenses.
ru.Parts=Компонент Windows:%n      Microsoft WebView2 показывает страницы в окне Liver. Если в Windows его нет, он ставится на условиях самой Microsoft; в нём включён Microsoft Defender SmartScreen, он отправляет сведения в Microsoft (https://aka.ms/privacy). Условия: Liver → «Настройки» → «Лицензии».
en.FinishLater=Liver is installed, but the latest fixes did not install. Liver will install them itself when it starts.%n%n%1
ru.FinishLater=Liver установлен, но последние исправления не встали. Liver поставит их сам при запуске.%n%n%1
en.Stopping=Liver could not be stopped, so nothing was removed. Open Liver, stop all agents and try again.%n%n%1
ru.Stopping=Liver не удалось остановить, поэтому ничего не удалено. Откройте Liver, остановите всех агентов и повторите.%n%n%1
en.Admin=Run Liver with administrator rights: agents can control Task Manager and programs started as administrator, and they can also change anything on this computer. Windows asks for permission once.
ru.Admin=Запускать Liver с правами администратора: агенты смогут управлять «Диспетчером задач» и программами, запущенными от имени администратора, но и менять на этом компьютере что угодно. Windows спросит разрешение один раз.
en.AdminFailed=Liver is installed, but administrator rights were not turned on. You can turn them on later in Liver: Settings → Administrator rights.
ru.AdminFailed=Liver установлен, но права администратора не включены. Включить их можно потом в Liver: «Настройки» → «Права администратора».
en.DataKept=Your agents, chats and settings are kept in %1. Delete this folder yourself if you no longer need them.
ru.DataKept=Ваши агенты, переписка и настройки остались в папке %1. Если они больше не нужны, удалите её сами.

[Tasks]
Name: "admin"; Description: "{cm:Admin}"

[Files]
; Программа окна — ещё и до раскладки: папку Liver создаёт она (shell\src\platform\folder.rs).
Source: "{#Shell}"; Flags: dontcopy
Source: "{#SourcePath}\check-online.ps1"; Flags: dontcopy
; Свой git — ещё и во временную папку до раскладки: сеть проверяет тот же git, что потом
; обновляет (с прокси системы). Тот же исходный файл Inno Setup хранит один раз.
Source: "{#Payload}\app\runtime\git\*"; DestDir: "{tmp}\git"; Flags: dontcopy recursesubdirs createallsubdirs
Source: "{#Payload}\app\*"; DestDir: "{app}\app"; Excludes: "\runtime\voice-seed\*"; Flags: recursesubdirs createallsubdirs ignoreversion
; Распознавание голоса (архивы и модель) уже сжато — не тратим минуты сборки на повторное сжатие.
Source: "{#Payload}\app\runtime\voice-seed\*"; DestDir: "{app}\app\runtime\voice-seed"; Flags: ignoreversion nocompression
; Движок страниц окна (WebView2). Извлекается и ставится, только если в Windows его нет.
Source: "{#Webview}"; DestName: "webview2.exe"; Flags: dontcopy nocompression

[Run]
; Установка — это установлено всё: Claude Code (его официальным установщиком — раздавать его нельзя)
; и плагин Telegram, без входа. Нет сети — панель доставит сама при запуске (claude-setup.mjs).
Filename: "{app}\app\runtime\node\node.exe"; Parameters: """{app}\app\console-core\claude-setup.mjs"" --prepare"; WorkingDir: "{app}\app"; StatusMsg: "{cm:PreparingClaude}"; Flags: runhidden waituntilterminated; Check: Prepared
Filename: "{app}\app\desktop\node_modules\electron\dist\electron.exe"; Parameters: """{app}\app\desktop"""; WorkingDir: "{app}\app\desktop"; Description: "{cm:Open}"; Flags: postinstall nowait skipifsilent; Check: Prepared

[UninstallDelete]
Type: filesandordirs; Name: "{app}\app"

[Code]
var
  Ready: Boolean;
  LeftToDo: String;

function Prepared: Boolean;
begin
  Result := Ready;
end;

{ Последняя страница перед установкой: кроме выбранного — про чужой компонент и его условия. }
function UpdateReadyMemo(Space, NewLine, MemoUserInfoInfo, MemoDirInfo, MemoTypeInfo, MemoComponentsInfo, MemoGroupInfo, MemoTasksInfo: String): String;
begin
  Result := MemoDirInfo + NewLine + NewLine;
  if MemoTasksInfo <> '' then Result := Result + MemoTasksInfo + NewLine + NewLine;
  Result := Result + CustomMessage('Parts');
end;

function PowerShell: String;
begin
  Result := ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe');
end;

function LastLines(const FileName: String): String;
var
  Text: AnsiString;
begin
  Result := '';
  if LoadStringFromFile(FileName, Text) then Result := Trim(UTF8Decode(Text));
  if Length(Result) > 600 then Result := Copy(Result, Length(Result) - 599, 600);
end;

{ Node пишет в журнал через cmd: у Exec вывода нет. Args — постоянные слова и пути в кавычках. }
function RunNodeArgs(const App, Script, Args, LogFile: String): Boolean;
var
  Code: Integer;
begin
  Result := Exec(ExpandConstant('{cmd}'), '/d /s /c ""' + App + '\runtime\node\node.exe" "' + App + '\install\' + Script + '" ' + Args + ' > "' + LogFile + '" 2>&1"', ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0);
end;

function RunNode(const App, Script, LogFile: String): Boolean;
begin
  Result := RunNodeArgs(App, Script, '', LogFile);
end;

function NextButtonClick(Page: Integer): Boolean;
begin
  Result := True;
  if (Page = wpSelectDir) and DirExists(ExpandConstant('{app}\app')) then begin
    SuppressibleMsgBox(FmtMessage(CustomMessage('Exists'), [ExpandConstant('{app}')]), mbInformation, MB_OK, IDOK);
    Result := False;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
  Dir, Git: String;
begin
  Result := '';
  Dir := ExpandConstant('{app}');
  if DirExists(Dir + '\app') then begin
    Result := FmtMessage(CustomMessage('Exists'), [Dir]);
    exit;
  end;
  { Установка доводит Liver до последней правки с GitHub: без сети она не начинается. }
  ExtractTemporaryFile('check-online.ps1');
  { Свой git не извлёкся — без -Git: check-online.ps1 проверит сеть запасным путём (Invoke-WebRequest). }
  Git := '';
  try
    if ExtractTemporaryFiles('{tmp}\git\*') > 0 then Git := ' -Git "' + ExpandConstant('{tmp}\git\cmd\git.exe') + '"';
  except
    Git := '';
  end;
  if not Exec(PowerShell, '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{tmp}\check-online.ps1') + '" -Url "{#Origin}"' + Git, '', SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then begin
    Result := CustomMessage('NeedInternet');
    exit;
  end;
  ExtractTemporaryFile('Liver.exe');
  { Коды — shell\src\platform\admin.rs; 1223 — человек ответил «Нет» в окне UAC. }
  if not Exec(ExpandConstant('{tmp}\Liver.exe'), '--make-folder "' + Dir + '"', '', SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) or not DirExists(Dir) then begin
    Log('Liver.exe --make-folder: ' + IntToStr(Code) + ', ' + SysErrorMessage(Code));
    if Code = 1223 then Result := FmtMessage(CustomMessage('NoFolder'), [Dir])
    else Result := FmtMessage(CustomMessage('FolderFailed'), [Dir, IntToStr(Code)]);
  end;
end;

{ Движок страниц окна: есть в Windows — не трогаем. Не встал — не сбой установки: Liver откроется прежним
  окном, панель попробует сама (install\webview2.mjs). }
procedure InstallWebview;
var
  App: String;
begin
  App := ExpandConstant('{app}\app');
  if not RunNodeArgs(App, 'webview2.mjs', 'needed', ExpandConstant('{tmp}\liver-webview2.log')) then exit;
  WizardForm.StatusLabel.Caption := CustomMessage('Webview');
  try
    ExtractTemporaryFile('webview2.exe');
  except
    Log('WebView2: ' + GetExceptionMessage);
    exit;
  end;
  if not RunNodeArgs(App, 'webview2.mjs', 'install "' + ExpandConstant('{tmp}\webview2.exe') + '"', ExpandConstant('{tmp}\liver-webview2.log')) then
    Log('WebView2: ' + LastLines(ExpandConstant('{tmp}\liver-webview2.log')));
end;

procedure CurStepChanged(Step: TSetupStep);
var
  LogFile: String;
begin
  if Step <> ssPostInstall then exit;
  WizardForm.StatusLabel.Caption := CustomMessage('Finishing');
  LogFile := ExpandConstant('{tmp}\liver.log');
  Ready := RunNode(ExpandConstant('{app}\app'), 'install.mjs', LogFile);
  if not Ready then begin
    SuppressibleMsgBox(FmtMessage(CustomMessage('Failed'), [LastLines(LogFile)]), mbError, MB_OK, IDOK);
    exit;
  end;
  InstallWebview;
  { До последней правки main (install\finish-install.mjs). Не вышло — копия рабочая и помечена
    незаконченной: панель доделает при запуске. }
  WizardForm.StatusLabel.Caption := CustomMessage('Updating');
  LogFile := ExpandConstant('{tmp}\liver-update.log');
  if not RunNode(ExpandConstant('{app}\app'), 'finish-install.mjs', LogFile) then
    SuppressibleMsgBox(FmtMessage(CustomMessage('FinishLater'), [LastLines(LogFile)]), mbInformation, MB_OK, IDOK);
  { Права администратора: окно UAC — только при галочке и не в тихой установке (там включат
    в «Настройках»). Отказ в окне Windows — не сбой установки. }
  if WizardIsTaskSelected('admin') and not WizardSilent then begin
    if not RunNodeArgs(ExpandConstant('{app}\app'), 'elevation.mjs', 'on', ExpandConstant('{tmp}\liver-admin.log')) then
      SuppressibleMsgBox(CustomMessage('AdminFailed'), mbInformation, MB_OK, IDOK);
  end
  else if not WizardIsTaskSelected('admin') then
    RunNodeArgs(ExpandConstant('{app}\app'), 'elevation.mjs', 'off', ExpandConstant('{tmp}\liver-admin.log'));
end;

function GetCustomSetupExitCode: Integer;
begin
  if Ready then Result := 0 else Result := 10;
end;

function InitializeUninstall: Boolean;
var
  LogFile: String;
begin
  Result := True;
  if not FileExists(ExpandConstant('{app}\app\runtime\node\node.exe')) then exit;
  LogFile := ExpandConstant('{tmp}\liver-uninstall.log');
  { Осталось сделать человеку самому — показывается в конце удаления. }
  Result := RunNodeArgs(ExpandConstant('{app}\app'), 'uninstall.mjs', '"' + ExpandConstant('{tmp}\liver-left.txt') + '"', LogFile);
  LeftToDo := LastLines(ExpandConstant('{tmp}\liver-left.txt'));
  if not Result then SuppressibleMsgBox(FmtMessage(CustomMessage('Stopping'), [LastLines(LogFile)]), mbError, MB_OK, IDOK);
end;

procedure CurUninstallStepChanged(Step: TUninstallStep);
begin
  if (Step = usPostUninstall) and (LeftToDo <> '') then SuppressibleMsgBox(LeftToDo, mbInformation, MB_OK, IDOK);
  if (Step = usPostUninstall) and DirExists(ExpandConstant('{app}\data')) then
    SuppressibleMsgBox(FmtMessage(CustomMessage('DataKept'), [ExpandConstant('{app}\data')]), mbInformation, MB_OK, IDOK);
end;
