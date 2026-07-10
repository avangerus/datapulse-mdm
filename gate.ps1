$ErrorActionPreference = "Stop"
node "$PSScriptRoot/tools/full-gate.mjs"
exit $LASTEXITCODE
