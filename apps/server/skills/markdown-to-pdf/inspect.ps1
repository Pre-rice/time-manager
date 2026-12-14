param(
  [Parameter(Mandatory = $true)][string]$Pdf,
  [ValidateSet('source', 'scan', 'review')][string]$Mode = 'source'
)

$ErrorActionPreference = 'Stop'
$inputFile = (Get-Item -LiteralPath $Pdf).FullName
$temporary = Join-Path $env:TEMP ('tm-pdf-inspect-' + [guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($temporary) | Out-Null
$text = Join-Path $temporary 'text.txt'
& pdftotext -layout -enc UTF-8 $inputFile $text
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$pages = [IO.File]::ReadAllText($text, [Text.Encoding]::UTF8).Split([char]12)
$count = $pages.Length
if ($pages[$count - 1] -eq '') { $count-- }
if ($count -eq 0) { throw '无法从 PDF 读取任何页面' }

$selected = @()
if ($Mode -eq 'source') {
  for ($i = 0; $i -lt $count; $i++) {
    if ([string]::IsNullOrWhiteSpace($pages[$i])) { $selected += $i + 1 }
  }
  $list = & pdfimages -list $inputFile
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  if (-not ($list -match '^page\s+num\s+type\s')) { throw '无法识别 PDF 图片列表' }
  foreach ($line in $list) {
    if ($line -match '^\s*(\d+)\s+\d+\s+image\s') { $selected += [int]$Matches[1] }
  }
  $selected = @($selected | Sort-Object -Unique)
} else {
  $selected = @(1..$count)
}

$dpi = if ($Mode -eq 'review') { 105 } else { 288 }
$prefix = Join-Path $temporary 'page'
for ($i = 0; $i -lt $selected.Count; $i++) {
  $first = $selected[$i]
  $last = $first
  while ($i + 1 -lt $selected.Count -and $selected[$i + 1] -eq $last + 1) {
    $i++
    $last = $selected[$i]
  }
  & pdftoppm -png -r $dpi -f $first -l $last $inputFile $prefix
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

# 先等子进程结束，避免只读取 JSON 首行的管道在 Windows PowerShell 中中断子进程。
$output = & node (Join-Path $PSScriptRoot 'inspect.mjs') $temporary $Mode ($selected -join ',')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$output
