<#
.SYNOPSIS
Copia i pacchetti finali di una release, costruiti da GitHub Actions, in una cartella fuori dal repository.

.DESCRIPTION
Estensione, componente e app Android si costruiscono in CI; qui si scaricano solo i pacchetti finali,
in una sottocartella per versione della cartella dei pacchetti (per esempio su Google Drive). Le cartelle
di lavoro delle build restano dove sono (build\ nel repository, il runner di GitHub).

  -Tag v1.9.0          -> <cartella>\estensioni-1.9.0\  zip per gli store, zip per Firefox, zip
                          dell'estensione e SHA256SUMS della release; con -Installer anche
                          WhisperForWhatsAppWeb-Setup.exe e il tarball per Linux.
  -Tag android-v1.5.0  -> <cartella>\android-1.5.0\     APK della release e AAB per Google Play
                          (artifact "aab" della build del tag), più SHA256SUMS calcolato qui.

I file scaricati si controllano con lo SHA256SUMS della release (estensioni) o con la firma
dell'AAB (chiave di caricamento) e la versione nel nome (Android).

La cartella dei pacchetti è -Dest oppure la variabile d'ambiente WWT_PACCHETTI. Su ogni PC la si imposta
una volta, con il percorso di Drive di quel PC:
  [Environment]::SetEnvironmentVariable('WWT_PACCHETTI', 'G:\Il mio Drive\...\whisper-for-whatsapp-web\build', 'User')

Serve gh autenticato sul repository. L'artifact AAB di Actions scade dopo 90 giorni.

.EXAMPLE
pwsh tools\scarica_pacchetti.ps1 -Tag v1.9.0 -Installer
.EXAMPLE
pwsh tools\scarica_pacchetti.ps1 -Tag android-v1.5.0
#>
param(
    [Parameter(Mandatory)][string]$Tag,
    [string]$Dest = $env:WWT_PACCHETTI,
    [switch]$Installer
)

$ErrorActionPreference = 'Stop'
$Repo = 'alessandrotucci/whisper-for-whatsapp-web'
$UploadCertSha256 = 'BC:FA:D0:36:B0:2F:F6:3A:DE:41:25:FC:28:5A:4F:81:A6:28:39:71:12:0E:96:85:1D:08:3C:CB:3E:0E:7F:54'

if (-not $Dest) {
    throw 'Cartella dei pacchetti assente: passa -Dest oppure imposta la variabile d''ambiente WWT_PACCHETTI.'
}
if (-not (Test-Path -LiteralPath $Dest -PathType Container)) {
    throw "La cartella dei pacchetti non esiste: $Dest"
}

function Test-Sha256Sums([string]$Dir, [string[]]$Names) {
    $sums = @{}
    foreach ($line in Get-Content -LiteralPath (Join-Path $Dir 'SHA256SUMS')) {
        if ($line -match '^([0-9a-f]{64})\s+\*?(.+)$') { $sums[$Matches[2]] = $Matches[1] }
    }
    foreach ($n in $Names) {
        $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $Dir $n)).Hash.ToLower()
        if ($sums[$n] -ne $actual) { throw "SHA-256 diverso da SHA256SUMS: $n" }
    }
}

function Write-Sha256Sums([string]$Dir) {
    $lines = Get-ChildItem -LiteralPath $Dir -File | Where-Object Name -ne 'SHA256SUMS' | Sort-Object Name | ForEach-Object {
        '{0}  {1}' -f (Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash.ToLower(), $_.Name
    }
    [IO.File]::WriteAllText((Join-Path $Dir 'SHA256SUMS'), (($lines -join "`n") + "`n"))
}

if ($Tag -match '^v(\d+\.\d+\.\d+)$') {
    $version = $Matches[1]
    $out = Join-Path $Dest "estensioni-$version"
    $names = @(
        'whisper-for-whatsapp-web-store.zip',
        'whisper-for-whatsapp-web-firefox.zip',
        'whisper-for-whatsapp-web-extension.zip'
    )
    if ($Installer) {
        $names += 'WhisperForWhatsAppWeb-Setup.exe', 'whisper-for-whatsapp-web-linux-x86_64.tar.gz'
    }
    New-Item -ItemType Directory -Force -Path $out | Out-Null
    $patterns = ($names + 'SHA256SUMS') | ForEach-Object { '-p'; $_ }
    gh release download $Tag --repo $Repo --dir $out --clobber @patterns
    if ($LASTEXITCODE) { throw "download della release $Tag fallito" }
    Test-Sha256Sums $out $names
}
elseif ($Tag -match '^android-v(\d+\.\d+\.\d+)$') {
    $version = $Matches[1]
    $out = Join-Path $Dest "android-$version"
    New-Item -ItemType Directory -Force -Path $out | Out-Null
    gh release download $Tag --repo $Repo --dir $out --clobber -p '*.apk'
    if ($LASTEXITCODE) { throw "download della release $Tag fallito" }

    $run = gh run list --repo $Repo --workflow android.yml --branch $Tag --event push --status success --limit 1 --json databaseId --jq '.[0].databaseId'
    if (-not $run) { throw "nessuna build riuscita del workflow android per $Tag" }
    $tmp = Join-Path ([IO.Path]::GetTempPath()) "wwt-aab-$run"
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    gh run download $run --repo $Repo -n aab -D $tmp
    if ($LASTEXITCODE) { throw "artifact aab della build $run non disponibile (scaduto?)" }
    $aab = Get-ChildItem -LiteralPath $tmp -Filter '*.aab' | Select-Object -First 1
    if (-not $aab -or $aab.Name -notlike "*-$version.aab") { throw "l'artifact della build $run non contiene l'AAB $version" }
    $cert = & keytool -printcert -jarfile $aab.FullName 2>$null | Select-String 'SHA256:'
    if (-not $cert -or $cert.Line -notmatch [regex]::Escape($UploadCertSha256)) {
        throw "l'AAB non è firmato con la chiave di caricamento attesa"
    }
    Copy-Item -LiteralPath $aab.FullName -Destination $out -Force
    Remove-Item -LiteralPath $tmp -Recurse -Force
    Write-Sha256Sums $out
}
else {
    throw "Tag non riconosciuto: $Tag (attesi vX.Y.Z o android-vX.Y.Z)"
}

Get-ChildItem -LiteralPath $out -File | Select-Object Name, @{ n = 'MB'; e = { [math]::Round($_.Length / 1MB, 2) } } | Format-Table -AutoSize
"Pacchetti in $out"
