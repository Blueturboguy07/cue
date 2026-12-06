# Guide steps: npm install, then npm.cmd run dist:win. Bug: no Setup .exe in dist.
$ErrorActionPreference = 'Continue'
npm install --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { Write-Host "BUGFIX_LAB_ERROR npm install failed"; exit 2 }
npm.cmd run dist:win
Write-Host "dist:win exit code: $LASTEXITCODE"
Get-ChildItem dist -Recurse -Depth 1 | Select-Object -ExpandProperty FullName
$setup = Get-ChildItem dist -Filter *.exe -ErrorAction SilentlyContinue | Select-Object -First 1
if ($setup) { Write-Host "BUGFIX_LAB_ABSENT $($setup.FullName)"; exit 0 }
Write-Host "BUGFIX_LAB_PRESENT no .exe in dist"; exit 1
