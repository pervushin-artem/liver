; Установочный файл Windows (Inno Setup 6). Собирает tools/build-package.mjs:
;   iscc /DVersion=1.3001.0 /DDisplayVersion=1.3001 /DPayload=<папка с app> /DOutput=<куда> install\package\windows.iss
; Version — номер для системы (три части), DisplayVersion — как его видит человек («Liver 1.3001»).
; Работает без прав администратора: их один раз просит только создание папки в Program Files
; (prepare-folder.ps1), чтобы Liver потом обновлял себя сам.

#ifndef DisplayVersion
  #define DisplayVersion Version
#endif
; Откуда установка берёт последние правки (проверка сети до раскладки — git ls-remote).
#define Origin "https://github.com/pervushin-artem/liver.git"

[Setup]
AppId={{6F1B7D2E-6C0B-4C43-9E0E-6B3B5D0C9A41}
AppName=Liver
AppVersion={#Version}
AppVerName=Liver {#DisplayVersion}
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
en.FinishLater=Liver is installed, but the latest fixes did not install. Liver will install them itself when it starts.%n%n%1
ru.FinishLater=Liver установлен, но последние исправления не встали. Liver поставит их сам при запуске.%n%n%1
en.Stopping=Liver could not be stopped, so nothing was removed. Open Liver, stop all agents and try again.%n%n%1
ru.Stopping=Liver не удалось остановить, поэтому ничего не удалено. Откройте Liver, остановите всех агентов и повторите.%n%n%1
en.DataKept=Your agents, chats and settings are kept in %1. Delete this folder yourself if you no longer need them.
ru.DataKept=Ваши агенты, переписка и настройки остались в папке %1. Если они больше не нужны, удалите её сами.

[Files]
Source: "{#SourcePath}\prepare-folder.ps1"; Flags: dontcopy
Source: "{#SourcePath}\check-online.ps1"; Flags: dontcopy
; Свой git — ещё и во временную папку до раскладки: сеть проверяет тот же git, что потом
; обновляет (с прокси системы). Тот же исходный файл Inno Setup хранит один раз.
Source: "{#Payload}\app\runtime\git\*"; DestDir: "{tmp}\git"; Flags: dontcopy recursesubdirs createallsubdirs
Source: "{#Payload}\app\*"; DestDir: "{app}\app"; Excludes: "\runtime\voice-seed\*"; Flags: recursesubdirs createallsubdirs ignoreversion
; Распознавание голоса (архивы и модель) уже сжато — не тратим минуты сборки на повторное сжатие.
Source: "{#Payload}\app\runtime\voice-seed\*"; DestDir: "{app}\app\runtime\voice-seed"; Flags: ignoreversion nocompression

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

function Prepared: Boolean;
begin
  Result := Ready;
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

{ Node пишет в журнал через cmd: у Exec вывода нет. }
function RunNode(const App, Script, Log: String): Boolean;
var
  Code: Integer;
begin
  Result := Exec(ExpandConstant('{cmd}'), '/d /s /c ""' + App + '\runtime\node\node.exe" "' + App + '\install\' + Script + '" > "' + Log + '" 2>&1"', ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0);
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
  ExtractTemporaryFile('prepare-folder.ps1');
  if not Exec(PowerShell, '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{tmp}\prepare-folder.ps1') + '" -Path "' + Dir + '"', '', SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) or not DirExists(Dir) then
    Result := FmtMessage(CustomMessage('NoFolder'), [Dir]);
end;

procedure CurStepChanged(Step: TSetupStep);
var
  Log: String;
begin
  if Step <> ssPostInstall then exit;
  WizardForm.StatusLabel.Caption := CustomMessage('Finishing');
  Log := ExpandConstant('{tmp}\liver.log');
  Ready := RunNode(ExpandConstant('{app}\app'), 'install.mjs', Log);
  if not Ready then begin
    SuppressibleMsgBox(FmtMessage(CustomMessage('Failed'), [LastLines(Log)]), mbError, MB_OK, IDOK);
    exit;
  end;
  { До последней правки main (install\finish-install.mjs). Не вышло — копия рабочая и помечена
    незаконченной: панель доделает при запуске. }
  WizardForm.StatusLabel.Caption := CustomMessage('Updating');
  Log := ExpandConstant('{tmp}\liver-update.log');
  if not RunNode(ExpandConstant('{app}\app'), 'finish-install.mjs', Log) then
    SuppressibleMsgBox(FmtMessage(CustomMessage('FinishLater'), [LastLines(Log)]), mbInformation, MB_OK, IDOK);
end;

function GetCustomSetupExitCode: Integer;
begin
  if Ready then Result := 0 else Result := 10;
end;

function InitializeUninstall: Boolean;
var
  Log: String;
begin
  Result := True;
  if not FileExists(ExpandConstant('{app}\app\runtime\node\node.exe')) then exit;
  Log := ExpandConstant('{tmp}\liver-uninstall.log');
  Result := RunNode(ExpandConstant('{app}\app'), 'uninstall.mjs', Log);
  if not Result then SuppressibleMsgBox(FmtMessage(CustomMessage('Stopping'), [LastLines(Log)]), mbError, MB_OK, IDOK);
end;

procedure CurUninstallStepChanged(Step: TUninstallStep);
begin
  if (Step = usPostUninstall) and DirExists(ExpandConstant('{app}\data')) then
    SuppressibleMsgBox(FmtMessage(CustomMessage('DataKept'), [ExpandConstant('{app}\data')]), mbInformation, MB_OK, IDOK);
end;
