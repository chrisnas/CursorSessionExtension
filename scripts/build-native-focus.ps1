$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$source = Join-Path $root 'native\WindowFocus.cs'
$output = Join-Path $root 'resources\cursor-session-window-focus.exe'
$runtime = [Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()
$compiler = Join-Path $runtime 'csc.exe'

if (-not (Test-Path -LiteralPath $compiler)) {
  throw "The .NET Framework C# compiler was not found at '$compiler'."
}

New-Item -ItemType Directory -Path (Split-Path -Parent $output) -Force |
  Out-Null
Remove-Item -LiteralPath $output -Force -ErrorAction SilentlyContinue

& $compiler `
  /nologo `
  /target:exe `
  /platform:anycpu `
  /optimize+ `
  "/out:$output" `
  $source

if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $output)) {
  throw 'Failed to build the Windows native focus helper.'
}
