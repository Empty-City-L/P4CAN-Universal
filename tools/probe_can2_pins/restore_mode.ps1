$ErrorActionPreference = 'Stop'
$sp = New-Object System.IO.Ports.SerialPort 'COM6',115200,'None',8,'One'
$sp.ReadTimeout = 300
$sp.Open()
Start-Sleep -Milliseconds 300
while ($sp.BytesToRead -gt 0) { $null = $sp.ReadExisting() }
$sp.Write("LOGGER START ACTIVE" + [char]10)
Start-Sleep -Milliseconds 700
$sp.Write("LOGGER STOP" + [char]10)
Start-Sleep -Milliseconds 600
$out = $sp.ReadExisting()
$sp.Close()
Write-Output '--- mode restore ---'
($out -split "`n") | Where-Object { $_ -like '@START*' -or $_ -like '@STOP*' -or $_ -like '@ERROR*' }
