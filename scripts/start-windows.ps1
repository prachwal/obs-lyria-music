# Start OBS Lyria Music agent locally on Windows 11
# Default config runs in safe mock mode with BillingGuard fail-closed.
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if (-not (Test-Path "dist/cli/index.js")) {
  Write-Host "Building project..."
  npm run build
}

Write-Host "Starting OBS Lyria Music agent (overlay on http://127.0.0.1:4460/)..."
node dist/cli/index.js start
