# Recreates the node_modules links this plugin needs to import the DSH runtime
# packages (@deepseek-ai/dsh-tools, @deepseek-ai/schemastery).
#
# Why this exists: the profile installs the plugin as a junction, so Node resolves
# index.js through its real path on this checkout. Node's lookup walks up from the
# checkout directory and therefore never reaches the DSH install on C:, so the two
# packages are linked into the checkout's own node_modules instead.
#
# Run this after moving the checkout or after a DSH reinstall.
[CmdletBinding()]
param(
    [string]$InstallRoot = $env:DSH_INSTALL_DIR
)

$ErrorActionPreference = 'Stop'

if (-not $InstallRoot) { $InstallRoot = Join-Path $env:USERPROFILE 'node_modules\@deepseek-ai\dsh' }
$scope = Split-Path -Parent $InstallRoot
$packageRoot = $PSScriptRoot
$modules = Join-Path $packageRoot 'node_modules\@deepseek-ai'

New-Item -ItemType Directory -Force -Path $modules | Out-Null

foreach ($name in @('dsh-tools', 'schemastery')) {
    $target = Join-Path $scope $name
    if (-not (Test-Path (Join-Path $target 'package.json'))) {
        throw "DSH package not found: $target (pass -InstallRoot pointing at the dsh package)"
    }
    $link = Join-Path $modules $name
    if (Test-Path $link) { Remove-Item $link -Force -Recurse }
    New-Item -ItemType Junction -Path $link -Target $target | Out-Null
    Write-Host "linked $name -> $target"
}

Write-Host "Import check:"
node -e "console.log('  dsh-tools   ', require.resolve('@deepseek-ai/dsh-tools/package.json')); console.log('  schemastery ', require.resolve('@deepseek-ai/schemastery/package.json'))"
