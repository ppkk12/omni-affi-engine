<#
  ブラウザでキーを「コピー」するだけで .env に保存する（自分のPC専用）。
  クリップボードを1秒ごとに見て、下の形に一致したものだけを保存する。値は画面に出さず、どこにも送らない。
  使い方: pwsh -File scripts/copy-keys.ps1 [-Instagram]
#>
param([switch]$Instagram, [string]$EnvFile = (Join-Path $PSScriptRoot '../.env'), [int]$Minutes = 60)
$ErrorActionPreference = 'Stop'
$keys = [ordered]@{
  YT_CLIENT_ID        = @('Google の クライアント ID', '\b\d{6,}-[a-z0-9]+\.apps\.googleusercontent\.com\b')
  YT_CLIENT_SECRET    = @('Google の クライアント シークレット', '\bGOCSPX-[\w-]{20,}')
  GEMINI_API_KEY      = @('Gemini の APIキー', '(?<![\w-])(AIza[\w-]{35}|AQ\.[\w-]{20,})(?![\w-])')
  DISCORD_WEBHOOK_URL = @('Discord の ウェブフックURL', 'https://(?:ptb\.|canary\.)?discord(?:app)?\.com/api/webhooks/\d+/[\w-]+')
}
if ($Instagram) { $keys = [ordered]@{ IG_ACCESS_TOKEN = @('Instagram の トークン', '\b(?:EAA|IGA)[A-Za-z0-9_-]{40,}') } }
if (-not (Test-Path $EnvFile)) { Copy-Item (Join-Path $PSScriptRoot '../.env.example') $EnvFile }

function Save-Key([string]$Name, [string]$Value) {
  $text = [IO.File]::ReadAllText($EnvFile)
  $line = "$Name=$Value"
  $text = if ($text -match "(?m)^$Name=") { [regex]::Replace($text, "(?m)^$Name=[^\r\n]*", { $line }) } else { $text.TrimEnd() + "`n$line`n" }
  [IO.File]::WriteAllText($EnvFile, $text)
}
function Show-List {
  foreach ($k in $keys.Keys) { if ($done[$k]) { Write-Host "  [保存済み] $($keys[$k][0])" -ForegroundColor Green } else { Write-Host "  [まだ]     $($keys[$k][0])" } }
}

$done = @{}
$now = [IO.File]::ReadAllText($EnvFile)
foreach ($k in $keys.Keys) { $done[$k] = $now -match "(?m)^$k=[^\s]" }
Write-Host "`nブラウザで「コピー」を押すと自動で保存します。順番は自由です（やめるときは Ctrl+C）`n"
Show-List
$last = $null
$until = (Get-Date).AddMinutes($Minutes)
while ($done.Values -contains $false -and (Get-Date) -lt $until) {
  $clip = try { Get-Clipboard -Raw } catch { $null }
  if ($clip -and $clip -cne $last) {
    $last = $clip
    foreach ($k in $keys.Keys) {
      $m = [regex]::Match($clip, $keys[$k][1])
      if ($m.Success) { Save-Key $k $m.Value; $done[$k] = $true; Write-Host "`n保存しました: $($keys[$k][0])" -ForegroundColor Cyan; Show-List }
    }
  }
  Start-Sleep -Milliseconds 800
}
if ($done.Values -contains $false) { Write-Host "`n時間切れです。もう一度実行すると続きからできます。" -ForegroundColor Yellow } else { Write-Host "`nすべて保存できました。チャットで「できた」と送ってください。" -ForegroundColor Green }
