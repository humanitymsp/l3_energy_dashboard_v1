# Enable Internet Connection Sharing from Wi-Fi to the physical Ethernet NIC.
#
# The ncpa.cpl Sharing tab is unreliable on machines with VPN adapters: the
# "Home networking connection" dropdown lists virtual TAP/Speedify adapters
# with confusingly similar names, and re-ticking the box after an unbind often
# fails silently. This binds it explicitly and reports the result.
#
# Run in an ELEVATED PowerShell:
#   powershell -ExecutionPolicy Bypass -File scripts\enable-ics.ps1
#
# Undo with:
#   powershell -ExecutionPolicy Bypass -File scripts\enable-ics.ps1 -Disable

param(
    [string]$Public  = 'Wi-Fi',      # the connection WITH internet
    [string]$Private = 'Ethernet',   # the bench segment to share TO
    [switch]$Disable
)

$ErrorActionPreference = 'Stop'

if (-not ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()
      ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host ''
    Write-Host '  Must be run from an ELEVATED PowerShell.' -ForegroundColor Red
    Write-Host '  Right-click PowerShell -> Run as administrator, then re-run.'
    Write-Host ''
    exit 1
}

# ICS is driven through a COM interface; there is no supported cmdlet.
$share = New-Object -ComObject HNetCfg.HNetShare

function Get-Connection([string]$name) {
    foreach ($c in $share.EnumEveryConnection) {
        if ($share.NetConnectionProps($c).Name -eq $name) { return $c }
    }
    return $null
}

Write-Host ''
Write-Host '  Connections visible to ICS:' -ForegroundColor Cyan
foreach ($c in $share.EnumEveryConnection) {
    $p = $share.NetConnectionProps($c)
    $cfg = $share.INetSharingConfigurationForINetConnection($c)
    $flag = if ($cfg.SharingEnabled) { "SHARED (type $($cfg.SharingConnectionType))" } else { '' }
    '    {0,-32} {1,-42} {2}' -f $p.Name, $p.DeviceName, $flag | Write-Host
}
Write-Host ''

# Always clear existing bindings first. Stale bindings are the usual reason
# re-enabling appears to do nothing.
foreach ($c in $share.EnumEveryConnection) {
    $cfg = $share.INetSharingConfigurationForINetConnection($c)
    if ($cfg.SharingEnabled) {
        $name = $share.NetConnectionProps($c).Name
        $cfg.DisableSharing()
        Write-Host "  cleared existing sharing on '$name'" -ForegroundColor Yellow
    }
}

if ($Disable) {
    Write-Host ''
    Write-Host '  ICS disabled.' -ForegroundColor Green
    Write-Host ''
    exit 0
}

$pub = Get-Connection $Public
$priv = Get-Connection $Private

if (-not $pub)  { Write-Host "  No connection named '$Public'." -ForegroundColor Red; exit 1 }
if (-not $priv) { Write-Host "  No connection named '$Private'." -ForegroundColor Red; exit 1 }

# 0 = public (the one with internet), 1 = private (the shared-to segment)
$share.INetSharingConfigurationForINetConnection($pub).EnableSharing(0)
$share.INetSharingConfigurationForINetConnection($priv).EnableSharing(1)

Write-Host ''
Write-Host "  Sharing '$Public' -> '$Private'" -ForegroundColor Green
Start-Sleep -Seconds 3

$addr = Get-NetIPAddress -AddressFamily IPv4 -InterfaceAlias $Private -ErrorAction SilentlyContinue
if ($addr) {
    foreach ($a in $addr) { "    {0} = {1}/{2}" -f $Private, $a.IPAddress, $a.PrefixLength | Write-Host }
}

Write-Host ''
if ($addr.IPAddress -contains '192.168.137.1') {
    Write-Host '  Correct. The DHCP server is now running on this segment.' -ForegroundColor Green
    Write-Host '  Unplug and replug the Ethernet cable so devices request an address, then:'
    Write-Host '    node scripts\find-devices.mjs 192.168.137'
} else {
    Write-Host '  Expected 192.168.137.1 and did not get it.' -ForegroundColor Yellow
    Write-Host '  Disconnect any VPN (Speedify / WireGuard) and re-run. If it still fails,'
    Write-Host '  use the mini server as the DHCP source instead - see docs/wiki, Bench setup.'
}
Write-Host ''
