# Checks that signing worked and that packaging kept it intact:
#   - every program and installer is signed and unchanged since
#   - the faro.exe inside each installer is the exact file that was signed
# A test certificate isn't trusted by Windows, so by default only the signature
# itself is checked. -RequireTrusted also wants a certificate Windows accepts.
param(
  [Parameter(Mandatory)][string]$Programs,
  [Parameter(Mandatory)][string]$Installers,
  [switch]$RequireTrusted
)
$ErrorActionPreference = 'Stop'

function Assert-Signed([string]$Path) {
  $signature = Get-AuthenticodeSignature -LiteralPath $Path
  $status = "$($signature.Status)"
  if (-not $signature.SignerCertificate -or $status -in 'NotSigned', 'HashMismatch') {
    throw "Not signed correctly ($status): $Path"
  }
  if ($RequireTrusted -and $status -ne 'Valid') { throw "Not trusted by Windows ($status): $Path" }
  Write-Host "signed  $(Split-Path $Path -Leaf)  [$($signature.SignerCertificate.Subject)]"
}

function Assert-Same([string]$Packed, [string]$Signed) {
  if ((Get-FileHash $Packed).Hash -ne (Get-FileHash $Signed).Hash) {
    throw "Packaging changed the signed program: $Packed"
  }
  Write-Host "intact  $Packed"
}

$programFiles = @('app-nsis\faro.exe', 'app-msi\faro.exe', 'app-portable\faro.exe', 'faro-cli.exe', 'faro-agentd.exe')
foreach ($name in $programFiles) { Assert-Signed (Join-Path $Programs $name) }

$setup = Get-Item (Join-Path $Installers 'Faro_*_x64-setup.exe')
$msi = Get-Item (Join-Path $Installers 'Faro_*_x64_en-US.msi')
if (@($setup).Count -ne 1 -or @($msi).Count -ne 1) { throw "Expected one setup.exe and one msi in $Installers" }
Assert-Signed $setup.FullName
Assert-Signed $msi.FullName

$work = Join-Path ([IO.Path]::GetTempPath()) "faro-signing-$([guid]::NewGuid())"
New-Item -ItemType Directory $work | Out-Null
try {
  & 7z x $setup.FullName "-o$work\nsis" -y | Out-Null
  if ($LASTEXITCODE) { throw "Could not unpack $($setup.Name)" }
  # An administrative install only unpacks the files; nothing is installed.
  $unpack = Start-Process msiexec -Wait -PassThru -ArgumentList '/a', "`"$($msi.FullName)`"", '/qn', "TARGETDIR=`"$work\msi`""
  if ($unpack.ExitCode) { throw "Could not unpack $($msi.Name) (msiexec $($unpack.ExitCode))" }
  foreach ($kind in 'nsis', 'msi') {
    $packed = @(Get-ChildItem "$work\$kind" -Recurse -Filter faro.exe)
    if ($packed.Count -ne 1) { throw "Expected one faro.exe in the $kind installer, found $($packed.Count)" }
    Assert-Same $packed[0].FullName (Join-Path $Programs "app-$kind\faro.exe")
  }
} finally {
  Remove-Item -Recurse -Force $work
}
Write-Host 'All signatures are in place.'
