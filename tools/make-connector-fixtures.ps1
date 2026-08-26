$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function New-Xlsx([string]$path) {
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  if (Test-Path $path) { Remove-Item -LiteralPath $path -Force }
  $zip = [System.IO.Compression.ZipFile]::Open($path, [System.IO.Compression.ZipArchiveMode]::Create)

  function Add-Entry([System.IO.Compression.ZipArchive]$archive, [string]$name, [string]$content) {
    $entry = $archive.CreateEntry($name, [System.IO.Compression.CompressionLevel]::Optimal)
    $writer = New-Object System.IO.StreamWriter($entry.Open(), $utf8)
    $writer.Write($content)
    $writer.Close()
  }

  Add-Entry $zip '[Content_Types].xml' @'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>
'@

  Add-Entry $zip '_rels/.rels' @'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>
'@

  Add-Entry $zip 'xl/workbook.xml' @'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Counterparties" sheetId="1" r:id="rId1"/></sheets></workbook>
'@

  Add-Entry $zip 'xl/_rels/workbook.xml.rels' @'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>
'@

  $rows = @(
    @(@('A', 'id'), @('B', 'name'), @('C', 'inn')),
    @(@('A', '1'), @('B', 'ООО Альфа Трейд'), @('C', '7707083893')),
    @(@('A', '2'), @('B', 'ООО Бета Логистика'), @('C', '7707083894')),
    @(@('A', '3'), @('B', 'ООО Гамма Снаб'), @('C', '7707083895'))
  )
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>')
  for ($i = 0; $i -lt $rows.Count; $i++) {
    [void]$sb.Append('<row r="').Append($i + 1).Append('">')
    foreach ($cell in $rows[$i]) {
      $col = $cell[0]
      $value = $cell[1]
      [void]$sb.Append('<c r="').Append($col).Append($i + 1).Append('" t="inlineStr"><is><t xml:space="preserve">')
      [void]$sb.Append([System.Security.SecurityElement]::Escape($value))
      [void]$sb.Append('</t></is></c>')
    }
    [void]$sb.Append('</row>')
  }
  [void]$sb.Append('</sheetData></worksheet>')
  Add-Entry $zip 'xl/worksheets/sheet1.xml' $sb.ToString()
  $zip.Dispose()
}

New-Item -ItemType Directory -Force -Path tools/connector-s3-init | Out-Null
New-Item -ItemType Directory -Force -Path tools/connector-smb-init | Out-Null
New-Xlsx 'tools/connector-sftp-init/counterparties.xlsx'
New-Xlsx 'tools/connector-s3-init/counterparties.xlsx'
New-Xlsx 'tools/connector-smb-init/counterparties.xlsx'

$ndjson = @(
  '{"id":"1","name":"ООО Альфа Трейд","inn":"7707083893"}',
  '{"id":"2","name":"ООО Бета Логистика","inn":"7707083894"}',
  '{"id":"3","name":"ООО Гамма Снаб","inn":"7707083895"}'
) -join "`n"
[System.IO.File]::WriteAllText(
  (Join-Path (Get-Location) 'tools/connector-s3-init/counterparties.ndjson'),
  $ndjson + "`n",
  (New-Object System.Text.UTF8Encoding($false))
)
$json = '[' + ($ndjson -replace "`n", ',') + ']'
[System.IO.File]::WriteAllText(
  (Join-Path (Get-Location) 'tools/connector-s3-init/counterparties.json'),
  $json,
  (New-Object System.Text.UTF8Encoding($false))
)
$tsv = "id`tname`tinn`n1`tООО Альфа Трейд`t7707083893`n2`tООО Бета Логистика`t7707083894`n3`tООО Гамма Снаб`t7707083895`n"
[System.IO.File]::WriteAllText(
  (Join-Path (Get-Location) 'tools/connector-sftp-init/counterparties.tsv'),
  $tsv,
  (New-Object System.Text.UTF8Encoding($false))
)
$csv = "id,name,inn`n1,ООО Альфа Трейд,7707083893`n2,ООО Бета Логистика,7707083894`n3,ООО Гамма Снаб,7707083895`n"
[System.IO.File]::WriteAllText(
  (Join-Path (Get-Location) 'tools/connector-smb-init/counterparties.csv'),
  $csv,
  (New-Object System.Text.UTF8Encoding($false))
)

Get-ChildItem tools/connector-sftp-init, tools/connector-s3-init, tools/connector-smb-init -File | Select-Object FullName, Length
