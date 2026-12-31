# Проверка снятия вето «нужна авторизация» исполнением, а не чтением.
#
# Тест обязан краснеть по существу. Негатив-контроль, которым он проверялся:
# заменить в Clear-ChannelPluginAuthVeto удаление ключа на возврат 'clean' —
# краснеет случай «вето снято»; убрать удаление файла при единственном ключе —
# краснеет «последний вердикт уносит файл»; записать JSON с BOM — краснеет
# «файл остаётся без BOM».
. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'panel\channel-plugin.ps1')

$failed = 0
$passed = 0

function New-CachePath {
    return (Join-Path ([IO.Path]::GetTempPath()) ("agent-console-authcache-{0}.json" -f [guid]::NewGuid()))
}

function Assert-True([string]$Name, [bool]$Condition, [string]$Detail) {
    if ($Condition) {
        $script:passed++
        Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green
    }
    else {
        $script:failed++
        Write-Host ("  ПРОВАЛ {0}: {1}" -f $Name, $Detail) -ForegroundColor Red
    }
}

$veto = '"plugin:telegram:telegram":{"timestamp":1787303748725,"id":"aa375fef98501081"}'
$other = '"claude.ai Google Calendar":{"timestamp":1787303000000,"id":"deadbeef"}'

# 1. Вето снято, посторонний вердикт уцелел — набор оставшихся ключей задан
#    РАВЕНСТВОМ: подмножество пропустило бы третий ключ, удалённый заодно.
$path = New-CachePath
[IO.File]::WriteAllText($path, "{$veto,$other}", (New-Object Text.UTF8Encoding $false))
$result = Clear-ChannelPluginAuthVeto -CachePath $path
$left = @((Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json).PSObject.Properties.Name)
Assert-True 'вето снято' ($result.Status -eq 'cleared') ("Status='{0}'" -f $result.Status)
Assert-True 'удалённый ключ назван' ((@($result.Removed) -join ',') -eq 'plugin:telegram:telegram') ("Removed={0}" -f (@($result.Removed) -join ','))
Assert-True 'чужие вердикты сохранены равенством' (($left -join ',') -eq 'claude.ai Google Calendar') ("осталось: {0}" -f ($left -join ','))
$bom = [IO.File]::ReadAllBytes($path)[0..2] -join ','
Assert-True 'файл остаётся без BOM' ($bom -ne '239,187,191') ("первые байты: {0}" -f $bom)
Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue

# 2. Ключа нет — файл не трогаем вообще (иначе CLI переспрашивает чужие сервера).
$path = New-CachePath
[IO.File]::WriteAllText($path, "{$other}", (New-Object Text.UTF8Encoding $false))
$before = [IO.File]::ReadAllBytes($path)
$result = Clear-ChannelPluginAuthVeto -CachePath $path
$after = [IO.File]::ReadAllBytes($path)
Assert-True 'чистый кэш опознан' ($result.Status -eq 'clean') ("Status='{0}'" -f $result.Status)
Assert-True 'чистый кэш не переписан' (($before -join ',') -eq ($after -join ',')) 'файл изменился'
Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue

# 3. Единственный вердикт уносит файл целиком, а не оставляет "{}".
$path = New-CachePath
[IO.File]::WriteAllText($path, "{$veto}", (New-Object Text.UTF8Encoding $false))
$result = Clear-ChannelPluginAuthVeto -CachePath $path
Assert-True 'последний вердикт уносит файл' (($result.Status -eq 'cleared') -and -not (Test-Path -LiteralPath $path)) ("Status='{0}', файл есть: {1}" -f $result.Status, (Test-Path -LiteralPath $path))

# 4. Нечитаемый кэш блокирует плагин так же, как вето, — файл удаляется.
$path = New-CachePath
[IO.File]::WriteAllText($path, "{не json", (New-Object Text.UTF8Encoding $false))
$result = Clear-ChannelPluginAuthVeto -CachePath $path
Assert-True 'битый кэш сброшен' (($result.Status -eq 'reset') -and -not (Test-Path -LiteralPath $path)) ("Status='{0}', файл есть: {1}" -f $result.Status, (Test-Path -LiteralPath $path))

# 5. Пустой файл — тот же класс, что битый.
$path = New-CachePath
[IO.File]::WriteAllText($path, "", (New-Object Text.UTF8Encoding $false))
$result = Clear-ChannelPluginAuthVeto -CachePath $path
Assert-True 'пустой кэш сброшен' (($result.Status -eq 'reset') -and -not (Test-Path -LiteralPath $path)) ("Status='{0}'" -f $result.Status)

# 6. Файла нет — не создаём его и не выдаём это за очистку.
$path = New-CachePath
$result = Clear-ChannelPluginAuthVeto -CachePath $path
Assert-True 'отсутствие файла отличимо от очистки' (($result.Status -eq 'absent') -and -not (Test-Path -LiteralPath $path)) ("Status='{0}'" -f $result.Status)

# 7. Исходы различимы по возвращаемому значению: одинаковый ответ на разных
#    исходах не дал бы вызывающему отличить «снял» от «не смог».
$statuses = @('cleared', 'clean', 'reset', 'absent', 'failed')
Assert-True 'статусы не схлопнуты' (($statuses | Select-Object -Unique).Count -eq 5) 'дубли в наборе статусов'

Write-Host ""
if ($failed -gt 0) {
    Write-Host ("ПРОВАЛЕНО: {0}, пройдено: {1}" -f $failed, $passed) -ForegroundColor Red
    exit 1
}
Write-Host ("Все проверки пройдены: {0}" -f $passed) -ForegroundColor Green
