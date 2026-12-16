# Generate/append a hashed credential to config/mosquitto_passwd for the
# production Mosquitto profile (config/mosquitto.prod.conf).
#
# Usage: .\scripts\generate-mosquitto-password.ps1 -Username <username> -Password <password>
param(
    [Parameter(Mandatory=$true)][string]$Username,
    [Parameter(Mandatory=$true)][string]$Password
)

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ConfigDir = Join-Path (Split-Path -Parent $ScriptDir) "config"
$PasswdFile = Join-Path $ConfigDir "mosquitto_passwd"

$CreateFlag = "-b"
if (-not (Test-Path $PasswdFile)) {
    $CreateFlag = "-c", "-b"
}

docker run --rm `
  -v "${ConfigDir}:/mosquitto/config" `
  eclipse-mosquitto:2 `
  mosquitto_passwd $CreateFlag /mosquitto/config/mosquitto_passwd $Username $Password

Write-Host "Credential for '$Username' written to $PasswdFile"
