$ErrorActionPreference = "Stop"
$versions = Get-Content "$PSScriptRoot/versions.json" | ConvertFrom-Json

node "$PSScriptRoot/tools/quality-gate.mjs"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

if (Get-Command gradle -ErrorAction SilentlyContinue) {
  gradle --no-daemon clean build
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} elseif (Get-Command docker -ErrorAction SilentlyContinue) {
  docker run --rm -v "${PSScriptRoot}:/workspace" -w /workspace "gradle:$($versions.gradle)-jdk25-alpine" gradle --no-daemon clean build
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
  throw "No Gradle or Docker runtime: compilation gate cannot fail closed."
}

$nodeVersion = if (Get-Command node -ErrorAction SilentlyContinue) { (node --version).TrimStart('v') } else { "" }
$npmVersion = if (Get-Command npm -ErrorAction SilentlyContinue) { (npm --version) } else { "" }
if ($nodeVersion -eq $versions.node -and $npmVersion -eq $versions.npm) {
  npm --prefix "$PSScriptRoot/frontend" ci --ignore-scripts
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  npm --prefix "$PSScriptRoot/frontend" run gate
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} elseif (Get-Command docker -ErrorAction SilentlyContinue) {
  docker run --rm -v "${PSScriptRoot}/frontend:/workspace" -w /workspace "node:$($versions.node)-alpine$($versions.alpine)" sh -c "npm install -g npm@$($versions.npm) --ignore-scripts && npm ci --ignore-scripts && npm run gate"
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
  throw "Exact Node/npm toolchain unavailable and Docker fallback is missing."
}

$env:POSTGRES_PASSWORD = "ci-only"
$env:APP_DB_PASSWORD = "ci-only"
$env:OIDC_ISSUER_URI = "https://identity.invalid"
docker compose -f "$PSScriptRoot/deploy/compose.yaml" config --quiet
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "ALL QUALITY GATES PASSED" -ForegroundColor Green
