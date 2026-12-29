# Builds the two Windows (x64) local engines used by Uchqun:
#   llama-server.exe      llama.cpp (free tier, GGUF)
#   ik-llama-server.exe   ik_llama.cpp (Plus tier, GGUF)
#
# Run on Windows with Visual Studio 2022 (C++ workload), CMake and Git.
# The engines are CPU builds. GPU acceleration (CUDA/Vulkan) can be added later
# with extra CMake flags; the app starts both engines with the same arguments
# on macOS and Windows.
#
# Usage:
#   pwsh desktop/engines/build-engines-win.ps1

$ErrorActionPreference = 'Stop'

if ([System.Environment]::OSVersion.Platform -ne 'Win32NT') {
  throw 'desktop engines must be built on Windows.'
}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$OutputDir = if ($env:UCHQUN_ENGINE_OUTPUT) { $env:UCHQUN_ENGINE_OUTPUT } else { Join-Path $ScriptDir '..\resources\engines' }
$WorkDir = if ($env:UCHQUN_ENGINE_WORK) { $env:UCHQUN_ENGINE_WORK } else { Join-Path $env:TEMP 'uchqun-engines-build' }
$LlamaTag = if ($env:LLAMA_CPP_TAG) { $env:LLAMA_CPP_TAG } else { 'b11960' }
$IkCommit = if ($env:IK_LLAMA_CPP_COMMIT) { $env:IK_LLAMA_CPP_COMMIT } else { '89bba35c8841618502b2be8273fb5265b405aca1' }
$Jobs = if ($env:NUMBER_OF_PROCESSORS) { [int]$env:NUMBER_OF_PROCESSORS } else { 4 }

foreach ($tool in @('cmake', 'git')) {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
    throw "$tool is required. Install Visual Studio 2022 (C++ workload), CMake and Git first."
  }
}

New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null

function Find-EngineBinary {
  param([string]$BuildDir, [string]$Name)
  $found = Get-ChildItem -Path $BuildDir -Recurse -File -Filter $Name -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if (-not $found) {
    throw "build did not produce $Name in $BuildDir"
  }
  return $found.FullName
}

$CommonServerFlags = @(
  '-DCMAKE_BUILD_TYPE=Release',
  '-DBUILD_SHARED_LIBS=OFF',
  '-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded',
  '-DGGML_NATIVE=OFF',
  '-DLLAMA_CURL=OFF',
  '-DLLAMA_BUILD_TESTS=OFF',
  '-DLLAMA_BUILD_SERVER=ON'
)

Write-Host '==> Building llama.cpp (free engine)'
$LlamaSrc = Join-Path $WorkDir 'llama.cpp'
if (-not (Test-Path (Join-Path $LlamaSrc '.git'))) {
  git clone --depth 1 --branch $LlamaTag https://github.com/ggml-org/llama.cpp.git $LlamaSrc
}
$LlamaBuild = Join-Path $LlamaSrc 'build'
cmake -S $LlamaSrc -B $LlamaBuild -G 'Visual Studio 17 2022' -A x64 @CommonServerFlags `
  -DLLAMA_OPENSSL=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_TOOLS=ON `
  -DLLAMA_BUILD_UI=OFF -DLLAMA_USE_PREBUILT_UI=OFF
cmake --build $LlamaBuild --config Release --target llama-server --parallel $Jobs
$LlamaBin = Find-EngineBinary -BuildDir $LlamaBuild -Name 'llama-server.exe'
Copy-Item -Force $LlamaBin (Join-Path $OutputDir 'llama-server.exe')

Write-Host '==> Building ik_llama.cpp (Plus engine)'
$IkSrc = Join-Path $WorkDir 'ik_llama.cpp'
if (-not (Test-Path (Join-Path $IkSrc '.git'))) {
  git clone https://github.com/ikawrakow/ik_llama.cpp.git $IkSrc
}
git -C $IkSrc fetch --depth 1 origin $IkCommit
git -C $IkSrc checkout --detach FETCH_HEAD
$IkBuild = Join-Path $IkSrc 'build'
cmake -S $IkSrc -B $IkBuild -G 'Visual Studio 17 2022' -A x64 @CommonServerFlags `
  -DLLAMA_BUILD_EXAMPLES=ON
cmake --build $IkBuild --config Release --target llama-server --parallel $Jobs
$IkBin = Find-EngineBinary -BuildDir $IkBuild -Name 'llama-server.exe'
Copy-Item -Force $IkBin (Join-Path $OutputDir 'ik-llama-server.exe')

Write-Host '==> Verifying engine binaries'
foreach ($name in @('llama-server.exe', 'ik-llama-server.exe')) {
  $path = Join-Path $OutputDir $name
  if (-not (Test-Path $path)) {
    throw "missing built binary $path"
  }
}
& (Join-Path $OutputDir 'llama-server.exe') --version
& (Join-Path $OutputDir 'ik-llama-server.exe') --version
Write-Host "==> Engines ready in $OutputDir"
Get-ChildItem $OutputDir | Format-Table Name, Length
