# 建置韌體。多板時用 -SerialNumber 指定 ST-LINK，或 -All 全部燒錄。
# 用法（在專案根目錄）： powershell -ExecutionPolicy Bypass -File tools\flash.ps1
#
# 注意：燒錄時序列埠不能被占用，請先關掉 bridge.py。

param([switch]$Wifi, [switch]$Ble, [string]$SerialNumber, [switch]$All, [ValidateRange(100,4000)][int]$SwdKHz = 1000)
$ErrorActionPreference = 'Stop'
if ($Wifi -and $Ble) { throw 'Choose either -Wifi or -Ble.' }
$Wifi = !$Ble
$root = Split-Path -Parent $PSScriptRoot
$fw = Join-Path $root 'firmware'
$build = Join-Path $fw 'build'
if ($Wifi) { $build = Join-Path $fw 'build-wifi' }

$radio = if ($Wifi) { 'ON' } else { 'OFF' }
cmake -S $fw -B $build -G Ninja "-DCMAKE_TOOLCHAIN_FILE=$fw\cmake\arm-none-eabi.cmake" "-DRACKET_WIFI=$radio" -DRACKET_OS_BENCH=OFF -DCMAKE_BUILD_TYPE=Release
if ($LASTEXITCODE -ne 0) { throw 'cmake 設定失敗' }
cmake --build $build
if ($LASTEXITCODE -ne 0) { throw '編譯失敗' }

$list = & STM32_Programmer_CLI -l stlink | Out-String
$serials = [regex]::Matches($list, 'ST-LINK SN\s*:\s*(\w+)') | ForEach-Object { $_.Groups[1].Value }
if (-not $serials) { throw '找不到 ST-Link，請確認板子有接上' }
if ($SerialNumber) {
    if ($All -or $SerialNumber -notin $serials) { throw 'Check -SerialNumber against STM32_Programmer_CLI -l stlink' }
    $serials = @($SerialNumber)
} elseif (@($serials).Count -gt 1 -and !$All) {
    throw 'Multiple boards found. Specify -SerialNumber or -All.'
}

foreach ($sn in $serials) {
    Write-Host "燒錄 $sn ..."
    & STM32_Programmer_CLI -c port=SWD sn=$sn mode=UR reset=HWrst freq=$SwdKHz -w (Join-Path $build 'racket.elf') -v -rst | Tee-Object -Variable out
    if ($LASTEXITCODE -eq 0 -and ($out -match 'Download verified successfully')) { Write-Host "  完成" }
    else { throw "燒錄 $sn 失敗" }
}
Write-Host "共燒錄 $(@($serials).Count) 塊板子。"
