# Build the ESP32-S3 port of P4-CAN Universal with arduino-cli.
#
#   .\build_s3.ps1                  # 编译（沿用当前 index_html.h 里的语言）
#   .\build_s3.ps1 -Language zh-CN  # 先切中文界面再编译
#   .\build_s3.ps1 -Upload -Port COM34
[CmdletBinding()]
param(
  [ValidateSet('en','zh-CN','keep')]
  [string]$Language = 'keep',
  [switch]$Upload,
  [string]$Port = 'COM34',
  [string]$ArduinoCli = 'C:\Program Files\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe'
)

$ErrorActionPreference = 'Stop'
$sketch = $PSScriptRoot
$cli = (Get-Command $ArduinoCli -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$core = Join-Path $env:LOCALAPPDATA 'Arduino15\packages\esp32\hardware\esp32\3.3.12'

# ESP32-S3, 16 MB flash, OPI PSRAM, native USB CDC.
# app3M_fat9M_16MB leaves 3 MB for the application, which this firmware needs.
$fqbn = 'esp32:esp32:esp32s3:FlashSize=16M,PartitionScheme=app3M_fat9M_16MB,PSRAM=opi,USBMode=hwcdc,CDCOnBoot=cdc,FlashMode=qio,CPUFreq=240'

# The dashboard is one embedded gzip blob; switching language re-embeds it.
if ($Language -ne 'keep') {
  $python = (Get-Command python -CommandType Application | Select-Object -First 1).Source
  & $python (Join-Path $sketch 'tools\set_language.py') $Language
  if ($LASTEXITCODE -ne 0) { throw "set_language.py failed" }
}

# A stale third-party "ESP32 BLE Arduino" in the user library folder shadows the
# core BLE stack; --library gives the core copies top priority.
$args = @('compile', '--fqbn', $fqbn, '--build-path', (Join-Path $sketch 'build'),
          '--library', (Join-Path $core 'libraries\BLE'),
          '--library', (Join-Path $core 'libraries\WiFi'),
          $sketch)

Write-Host "arduino-cli $($args -join ' ')"
& $cli @args
if ($LASTEXITCODE -ne 0) { throw "compile failed with exit code $LASTEXITCODE" }

if ($Upload) {
  & $cli upload -p $Port --fqbn $fqbn --input-dir (Join-Path $sketch 'build') $sketch
  if ($LASTEXITCODE -ne 0) { throw "upload failed with exit code $LASTEXITCODE" }
}
