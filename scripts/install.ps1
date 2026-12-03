#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Cross-platform PowerShell wrapper for the codex-orchestrator plugin lifecycle manager.
.DESCRIPTION
  Verifies Node.js >= 20 is available and forwards all arguments to scripts/manage.mjs.
#>
$ErrorActionPreference = 'Stop'

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  [Console]::Error.WriteLine('Error: Node.js (>= 20) is required but was not found on PATH.')
  exit 1
}

$versionRaw = (& $nodeCmd.Source -p "process.versions.node.split('.')[0]" 2>$null)
$major = 0
if (-not [int]::TryParse($versionRaw, [ref]$major) -or $major -lt 20) {
  [Console]::Error.WriteLine("Error: Node.js >= 20 is required (found: $(& $nodeCmd.Source -v)).")
  exit 1
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$manageScript = Join-Path (Join-Path $repoRoot 'scripts') 'manage.mjs'

& $nodeCmd.Source $manageScript @args
exit $LASTEXITCODE
