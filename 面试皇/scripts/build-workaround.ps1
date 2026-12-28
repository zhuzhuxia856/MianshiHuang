param(
  [switch]$Minify
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$esbuild = Join-Path $projectRoot 'node_modules/@esbuild/win32-x64/esbuild.exe'
if (-not (Test-Path -LiteralPath $esbuild)) {
  throw 'esbuild.exe is missing. Install project dependencies first.'
}

Push-Location $projectRoot
try {
  $mainArgs = @('electron/main.ts', '--bundle', '--platform=node', '--target=node20', '--format=cjs', '--packages=external', '--outfile=out/main/index.js')
  & $esbuild @mainArgs
  if ($LASTEXITCODE -ne 0) { throw 'Main process build failed.' }

  $preloadArgs = @('electron/preload/index.ts', '--bundle', '--platform=node', '--target=node20', '--format=cjs', '--packages=external', '--outfile=out/preload/index.js')
  & $esbuild @preloadArgs
  if ($LASTEXITCODE -ne 0) { throw 'Preload build failed.' }

  $rendererArgs = @('src/main.tsx', '--bundle', '--platform=browser', '--target=chrome120', '--format=esm', '--jsx=automatic', '--outdir=out/renderer/assets', '--entry-names=app')
  if ($Minify) { $rendererArgs += '--minify' }
  & $esbuild @rendererArgs
  if ($LASTEXITCODE -ne 0) { throw 'Renderer build failed.' }

  $assetsDir = Join-Path $projectRoot 'out/renderer/assets'
  Copy-Item -LiteralPath (Join-Path $projectRoot 'src/audio/pcm-worklet.js') -Destination (Join-Path $assetsDir 'pcm-worklet.js') -Force

  $sourceHtml = [System.IO.File]::ReadAllText((Join-Path $projectRoot 'index.html'))
  $sourceTag = '<script type="module" src="/src/main.tsx"></script>'
  if (-not $sourceHtml.Contains($sourceTag)) { throw 'Renderer HTML entry was not found.' }
  $builtHtml = $sourceHtml.Replace($sourceTag, '<link rel="stylesheet" href="./assets/app.css" /><script type="module" src="./assets/app.js"></script>')
  [System.IO.File]::WriteAllText((Join-Path $projectRoot 'out/renderer/index.html'), $builtHtml, [System.Text.UTF8Encoding]::new($false))

  Write-Host 'Built out/main, out/preload, and out/renderer without Node child_process.'
} finally {
  Pop-Location
}
