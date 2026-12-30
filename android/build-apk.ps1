# Muse Tailchat - Android Debug APK 一键构建脚本
# 要求：JDK 17 + Android SDK（ANDROID_HOME / ANDROID_SDK_ROOT）

$ErrorActionPreference = "Stop"
$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$DistDir = Join-Path (Split-Path -Parent $ProjectDir) "dist"

# 自动探测常见 JDK 17 与 Android SDK 路径
if (-not $env:JAVA_HOME) {
    $candidates = @(
        "$env:LOCALAPPDATA\Programs\MicrosoftOpenJDK17\jdk-17*",
        "C:\Program Files\Microsoft\jdk-17*",
        "C:\Program Files\Eclipse Adoptium\jdk-17*",
        "C:\Program Files\Java\jdk-17*"
    )
    foreach ($pattern in $candidates) {
        $match = Get-ChildItem $pattern -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($match) {
            $env:JAVA_HOME = $match.FullName
            $env:PATH = "$env:JAVA_HOME\bin;$env:PATH"
            break
        }
    }
}

if (-not $env:ANDROID_HOME -and -not $env:ANDROID_SDK_ROOT) {
    $sdkCandidates = @(
        "$env:LOCALAPPDATA\Android\Sdk",
        "D:\Android\Sdk",
        "C:\Android\Sdk"
    )
    foreach ($p in $sdkCandidates) {
        if (Test-Path $p) {
            $env:ANDROID_HOME = $p
            $env:ANDROID_SDK_ROOT = $p
            break
        }
    }
}

if (-not (Get-Command java -ErrorAction SilentlyContinue)) {
    Write-Host "[缺失] 未检测到 JDK 17。请安装后重试（参考 .\README.md）。" -ForegroundColor Red
    exit 1
}

if (-not $env:ANDROID_HOME) {
    Write-Host "[缺失] 未检测到 Android SDK (ANDROID_HOME)。请安装后重试（参考 .\README.md）。" -ForegroundColor Red
    exit 1
}

Write-Host "JAVA_HOME    = $env:JAVA_HOME" -ForegroundColor Cyan
Write-Host "ANDROID_HOME = $env:ANDROID_HOME" -ForegroundColor Cyan

Push-Location $ProjectDir
try {
    node scripts\sync-web.js
    if (-not (Test-Path "android")) {
        npx.cmd cap add android
    } else {
        npx.cmd cap sync android
    }

    # 确保 local.properties 指向 Android SDK
    $escapedSdk = ($env:ANDROID_HOME -replace '\\', '\\' -replace ':', '\:')
    Set-Content -Path "android\local.properties" -Value "sdk.dir=$escapedSdk" -Encoding ASCII

    Push-Location "android"
    try {
        .\gradlew.bat assembleDebug
    } finally {
        Pop-Location
    }

    $apkSrc = "android\app\build\outputs\apk\debug\app-debug.apk"
    if (Test-Path $apkSrc) {
        New-Item -ItemType Directory -Force $DistDir | Out-Null
        $apkDst = Join-Path $DistDir "muse-tailchat-debug.apk"
        Copy-Item $apkSrc $apkDst -Force
        Write-Host "[成功] Debug APK 已输出至: $apkDst" -ForegroundColor Green
    } else {
        Write-Host "[失败] 未找到构建产物: $apkSrc" -ForegroundColor Red
        exit 1
    }
} finally {
    Pop-Location
}
