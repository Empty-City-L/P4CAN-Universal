# 编译并烧录引脚探针，打印电平判定和边沿计数。跑完记得重新烧固件。
$ErrorActionPreference = 'Stop'
$cli  = Join-Path $env:LOCALAPPDATA 'Arduino15\bin\arduino-cli.exe'
$core = Join-Path $env:LOCALAPPDATA 'Arduino15\packages\esp32\hardware\esp32\3.3.12'
$fqbn = 'esp32:esp32:esp32s3:FlashSize=16M,PartitionScheme=app3M_fat9M_16MB,PSRAM=opi,USBMode=hwcdc,CDCOnBoot=cdc,FlashMode=qio,CPUFreq=240'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$sketch = 'C:\Users\foam\Desktop\P4CAN_NoReboot_S3_NewIO'
& $cli compile --fqbn $fqbn --build-path (Join-Path $sketch 'build_probe') --library (Join-Path $core 'libraries\BLE') --library (Join-Path $core 'libraries\WiFi') $here | Select-Object -Last 3
if ($LASTEXITCODE -ne 0) { throw 'compile failed' }
& $cli upload -p COM6 --fqbn $fqbn --input-dir (Join-Path $sketch 'build_probe') $here | Select-Object -Last 4
Start-Sleep -Seconds 4
$sp = New-Object System.IO.Ports.SerialPort 'COM6',115200,'None',8,'One'
$sp.ReadTimeout = 300; $sp.Open(); Start-Sleep -Milliseconds 300
$all = ''; $deadline = (Get-Date).AddSeconds(11)
while ((Get-Date) -lt $deadline) { $all += $sp.ReadExisting(); Start-Sleep -Milliseconds 100 }
$sp.Close()
($all -split "`n") | Where-Object { $_ -like '@LEVEL*' -or $_ -like '@PROBE*' } | Select-Object -Last 10
