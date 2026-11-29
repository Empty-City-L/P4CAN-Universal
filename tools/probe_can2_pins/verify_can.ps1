# 读启动日志里的 CAN2 诊断行，并按总线统计 8 秒实时帧数。
$ErrorActionPreference = 'Stop'
Start-Sleep -Seconds 2
$sp = New-Object System.IO.Ports.SerialPort 'COM6',115200,'None',8,'One'
$sp.ReadTimeout = 300; $sp.Open(); Start-Sleep -Milliseconds 300
$boot = ''
$deadline = (Get-Date).AddSeconds(6)
while ((Get-Date) -lt $deadline) { $boot += $sp.ReadExisting(); Start-Sleep -Milliseconds 100 }
Write-Output '--- boot ---'
($boot -split "`n") | Where-Object { $_ -like '*P4-CAN*' }
$sp.Write("LOGGER START PASSIVE" + [char]10)
Start-Sleep -Milliseconds 400
$raw = ''
$deadline = (Get-Date).AddSeconds(8)
while ((Get-Date) -lt $deadline) { $raw += $sp.ReadExisting(); Start-Sleep -Milliseconds 80 }
$sp.Write("LOGGER START ACTIVE" + [char]10); Start-Sleep -Milliseconds 600
$sp.Write("LOGGER STOP" + [char]10); Start-Sleep -Milliseconds 400
$raw += $sp.ReadExisting(); $sp.Close()
$frames = ($raw -split "`n") | Where-Object { $_ -like '@CAN,*' }
Write-Output ("--- frames: " + $frames.Count + " (bus1=BODY bus2=CHASSIS bus3=PARTY) ---")
$frames | ForEach-Object { ($_ -split ',')[4] } | Group-Object | Select-Object Count,Name | Format-Table -AutoSize | Out-String | Write-Output
