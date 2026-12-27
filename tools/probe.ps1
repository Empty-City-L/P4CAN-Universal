$out = @()
$out += (netsh wlan show interfaces | Select-String "State|SSID" | ForEach-Object { $_.Line.Trim() })
foreach ($i in 1..8) {
  try {
    $c = (Invoke-WebRequest -Uri "http://192.168.4.1/api/profile/status" -TimeoutSec 8 -UseBasicParsing).Content
    $out += "OK len=" + $c.Length
    $out += $c.Substring(0,[Math]::Min(1500,$c.Length))
    break
  } catch { $out += ("try " + $i + " : " + $_.Exception.Message); Start-Sleep -Seconds 3 }
}
$out -join [Environment]::NewLine