$xml = @"
<?xml version="1.0"?>
<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1">
  <name>P4-CAN-4F90</name>
  <SSIDConfig><SSID><name>P4-CAN-4F90</name></SSID></SSIDConfig>
  <connectionType>ESS</connectionType>
  <connectionMode>manual</connectionMode>
  <MSM><security><authEncryption>
    <authentication>WPA2PSK</authentication>
    <encryption>AES</encryption>
    <useOneX>false</useOneX>
  </authEncryption>
  <sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>12345678</keyMaterial></sharedKey>
  </security></MSM>
</WLANProfile>
"@
$f = "$env:TEMP\ap6.xml"
Set-Content -Path $f -Value $xml -Encoding ascii
netsh wlan add profile filename="$f" user=current | Out-Null
netsh wlan connect name="P4-CAN-4F90" ssid="P4-CAN-4F90" | Out-Null
Start-Sleep -Seconds 10
netsh wlan show interfaces | Select-String "State|SSID"