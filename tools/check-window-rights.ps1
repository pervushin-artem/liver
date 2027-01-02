# Проверка прав окна Liver на Windows (.github/workflows/checks.yml): машина GitHub работает встроенной учётной записью
# «Администратор», а у неё обычных прав нет вовсе. Поэтому здесь заводится обычный администратор, как у человека дома, —
# у него и обычные права, и права администратора по запросу, — открывается его сеанс (удалённый рабочий стол на саму эту
# машину), и в нём работает tools/check-window-rights.mjs. Только для CI: меняет настройки Windows и учётные записи.
#
#   powershell -File tools/check-window-rights.ps1 -Shots <папка снимков экрана>
param([Parameter(Mandatory)][string]$Shots)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'только для CI' }

$person = 'person'
$app = 'C:\Liver check\app'
$work = 'C:\liver-check'
New-Item -ItemType Directory -Force $work, $Shots | Out-Null

# Пароль живёт, пока жива машина; в журнал он не попадает.
$password = 'Aa1!' + [Guid]::NewGuid().ToString('N').Substring(0, 16)
Write-Output "::add-mask::$password"
New-LocalUser $person -Password (ConvertTo-SecureString $password -AsPlainText -Force) -PasswordNeverExpires | Out-Null
foreach ($sid in 'S-1-5-32-544', 'S-1-5-32-555') { Add-LocalGroupMember -SID $sid -Member $person }

robocopy (Split-Path $PSScriptRoot) $app /e /xd target /nfl /ndl /njh /njs /np | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy: $LASTEXITCODE" }
foreach ($folder in (Split-Path $app), $work) {
  icacls $folder /grant "${person}:(OI)(CI)F" /q | Out-Null
  if ($LASTEXITCODE) { throw "icacls: $LASTEXITCODE" }
}

function Set-Policy([string]$Key, [string]$Name, $Value) {
  if (-not (Test-Path $Key)) { New-Item $Key -Force | Out-Null }
  Set-ItemProperty $Key $Name $Value
}
# Node проверки — и программам, которые откроет Проводник этого человека.
$node = (Get-Command node).Source
[Environment]::SetEnvironmentVariable('LIVER_NODE', $node, 'Machine')
[Environment]::SetEnvironmentVariable('Path', "$(Split-Path $node);$([Environment]::GetEnvironmentVariable('Path', 'Machine'))", 'Machine')
# Первый вход — сразу на рабочий стол, подключение к самой себе — без вопросов.
Set-Policy 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE' 'DisablePrivacyExperience' 1
$server = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
Set-Policy $server 'fDenyTSConnections' 0
Set-Policy "$server\WinStations\RDP-Tcp" 'UserAuthentication' 0
Set-Policy 'HKCU:\Software\Microsoft\Terminal Server Client' 'AuthenticationLevelOverride' 0
$delegation = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\CredentialsDelegation'
foreach ($name in 'AllowSavedCredentials', 'AllowSavedCredentialsWhenNTLMOnly') {
  Set-Policy $delegation $name 1
  Set-Policy "$delegation\$name" '1' 'TERMSRV/*'
}
cmdkey /generic:TERMSRV/127.0.0.2 "/user:$person" "/pass:$password" | Out-Null

function Save-Screen([string]$Name) {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $bounds = [Windows.Forms.Screen]::PrimaryScreen.Bounds
  $image = New-Object Drawing.Bitmap $bounds.Width, $bounds.Height
  try {
    [Drawing.Graphics]::FromImage($image).CopyFromScreen(0, 0, 0, 0, $image.Size)
    $image.Save((Join-Path $Shots "$Name.png"))
  } catch { Write-Output "снимок ${Name}: $_" } finally { $image.Dispose() }
}
function Wait-Until([string]$What, [int]$Seconds, [scriptblock]$Ready) {
  $until = [DateTime]::UtcNow.AddSeconds($Seconds)
  while (-not (& $Ready)) {
    if ([DateTime]::UtcNow -gt $until) { Save-Screen 'failed'; throw "не дождались: $What" }
    Start-Sleep 2
  }
}

Start-Process mstsc.exe -ArgumentList '/v:127.0.0.2 /w:1280 /h:900'
Wait-Until 'рабочий стол человека' 180 { Get-Process explorer -IncludeUserName -ErrorAction SilentlyContinue | Where-Object { $_.UserName -like "*\$person" } }
Start-Sleep 15 # рабочий стол рисуется, программы первого входа отрабатывают

# С правами администратора этого человека: обычные процессы проверка запускает сама.
$log = Join-Path $work 'check.log'
$code = Join-Path $work 'code.txt'
$command = "/d /c `"`"$node`" `"$app\tools\check-window-rights.mjs`" `"$work`" > `"$log`" 2>&1 & call echo ^%errorlevel^% > `"$code`"`""
Register-ScheduledTask -TaskName 'liver-check' -Force `
  -Action (New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument $command -WorkingDirectory $work) `
  -Principal (New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$person" -LogonType Interactive -RunLevel Highest) | Out-Null
Start-ScheduledTask -TaskName 'liver-check'
try { Wait-Until 'конец проверки' 1200 { Test-Path $code } } finally {
  Save-Screen 'end'
  if (Test-Path $log) { Get-Content $log -Encoding utf8 }
  Get-ChildItem $work -Filter *.png | Copy-Item -Destination $Shots
}
exit [int](Get-Content $code -Raw).Trim()
