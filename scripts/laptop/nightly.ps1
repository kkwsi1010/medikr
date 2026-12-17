# medikr 새벽 배치 (홈 노트북): 식약처 수집, GitHub 릴리스 업로드, 빌드 호출.
# 빌드와 배포는 GitHub 이 한다. 이 스크립트는 식약처 키를 서버 번들에 박는 astro build 를 돌리지 않는다.
#
# 사용: nightly.ps1 [-Mode Full|CollectOnly] [-Tag mfds-data] [-Ref main]
#   CollectOnly: 수집까지만 하고 올리지 않는다(첫 점검용).
#   시험은 -Tag mfds-data-test -Ref <브랜치> 로 한다. 운영 수집본과 운영 배포에 닿지 않는다.
# 비밀값은 ~/.secrets/medikr.env 에서 환경 변수로만 올린다. 어디에도 출력하거나 기록하지 않는다.
param(
  [ValidateSet('Full', 'CollectOnly')][string]$Mode = 'Full',
  [string]$Tag = 'mfds-data',
  [string]$Ref = 'main'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}

# 예약 작업(S4U)에서는 환경 변수가 비어 있을 수 있어 홈 폴더를 직접 구한다.
$home_ = [Environment]::GetFolderPath('UserProfile')
if (-not $home_) { $home_ = "C:\Users\$env:USERNAME" }
$repo = Join-Path $home_ 'medikr'
$batch = Join-Path $home_ 'medikr-batch'
$logDir = Join-Path $batch 'logs'
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir ('nightly-{0:yyyyMMdd}.log' -f (Get-Date))
$status = Join-Path $batch 'last-run.txt'

function Log([string]$m) {
  $line = '[{0:HH:mm:ss}] {1}' -f (Get-Date), $m
  Add-Content -Path $log -Value $line -Encoding UTF8
  Write-Host $line
}
# 외부 명령 실행. 출력은 로그로 보내고 종료 코드를 돌려준다.
# PowerShell 5.1 은 외부 명령이 stderr 에 쓰면(git, npm 의 진행 표시) Stop 모드에서 예외를 던지므로 잠시 Continue 로 둔다.
function Run([string]$exe, [string[]]$a) {
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { & $exe @a 2>&1 | ForEach-Object { Log ('  ' + $_.ToString()) }; return $LASTEXITCODE }
  finally { $ErrorActionPreference = $prev }
}
function Fail([string]$step, [string]$why) {
  Log "실패: $step. $why"
  Set-Content -Path $status -Value ('FAIL {0:yyyy-MM-dd HH:mm} {1}' -f (Get-Date), $step) -Encoding UTF8
  exit 1
}

Log "=== 시작 (Mode=$Mode, Tag=$Tag, Ref=$Ref, 계정=$env:USERNAME) ==="

# 1. 비밀값 올리기
$envFile = Join-Path $home_ '.secrets\medikr.env'
if (-not (Test-Path $envFile)) { Fail '비밀값' "파일이 없다: $envFile" }
foreach ($l in (Get-Content $envFile -Encoding UTF8)) {
  if ($l -match '^\s*([A-Z_]+)\s*=\s*(.*?)\s*$' -and $Matches[2]) { Set-Item -Path ("Env:" + $Matches[1]) -Value $Matches[2] }
}
if (-not $env:MFDS_API_KEY) { Fail '비밀값' 'MFDS_API_KEY 가 비어 있다' }
if ($env:MFDS_API_KEY -match '%') { Fail '비밀값' 'MFDS_API_KEY 가 Encoding 형태로 보인다(% 포함). Decoding 형태로 바꿔라' }
if ($Mode -eq 'Full' -and -not $env:GITHUB_PAT) { Fail '비밀값' 'GITHUB_PAT 가 비어 있다' }
Log '비밀값 확인함(값은 기록하지 않는다)'

if (-not (Test-Path (Join-Path $repo '.git'))) { Fail '저장소' "없다: $repo (git clone 필요)" }
Set-Location $repo

# 2. 코드 최신화. 저장소 변경이 노트북에 손으로 안 가도 되게 매일 당긴다. 실패해도 지금 코드로 계속한다.
$rc = Run 'git' @('pull', '--ff-only', 'origin', $Ref)
if ($rc -ne 0) { Log "경고: git pull 실패(종료 $rc). 현재 코드로 계속한다." }

# 3. 의존성. package.json 이나 lock 이 바뀌었을 때만 설치한다.
$stampFile = Join-Path $batch 'npm.stamp'
$h = (Get-FileHash -Algorithm SHA256 -Path (Join-Path $repo 'package.json')).Hash
if (Test-Path (Join-Path $repo 'package-lock.json')) { $h += (Get-FileHash -Algorithm SHA256 -Path (Join-Path $repo 'package-lock.json')).Hash }
$old = if (Test-Path $stampFile) { Get-Content $stampFile -Raw } else { '' }
if (-not (Test-Path (Join-Path $repo 'node_modules')) -or $old.Trim() -ne $h) {
  Log 'npm install'
  $rc = Run 'npm.cmd' @('install', '--no-audit', '--no-fund')
  if ($rc -ne 0) { Fail 'npm install' "종료 $rc" }
  Set-Content -Path $stampFile -Value $h -Encoding ASCII
}

# 3.5. 키 점검. 키가 거절되는데 수집기를 돌리면 재수집 대기 7분 뒤에야 실패하고 원인도 흐려진다.
$rc = Run 'node' @('scripts/check-mfds-key.mjs')
if ($rc -ne 0) { Fail '키 점검' '식약처가 키를 거절했거나 닿지 않는다. 수집은 시도하지 않았다. 위 [key] 줄을 보라.' }

# 4. 수집. 옛 출력이 남아 있으면 수집이 실패해도 그것이 올라가므로 먼저 지운다.
$out = Join-Path $repo '.mfds-out\mfds-raw.json.gz'
Remove-Item $out -Force -ErrorAction SilentlyContinue
Log '식약처 수집 시작'
$rc = Run 'npx.cmd' @('--no-install', 'tsx', 'scripts/collect-mfds.ts')
if ($rc -ne 0) { Fail '수집' "종료 $rc. 올리지 않았다. 직전에 올린 수집본이 그대로 남는다." }
if (-not (Test-Path $out)) { Fail '수집' '출력 파일이 없다' }
Log ('수집본: {0:N1} MB' -f ((Get-Item $out).Length / 1MB))

if ($Mode -eq 'CollectOnly') {
  Set-Content -Path $status -Value ('OK(CollectOnly) {0:yyyy-MM-dd HH:mm}' -f (Get-Date)) -Encoding UTF8
  Log '=== 끝 (CollectOnly: 올리지 않음) ==='
  exit 0
}

# 5. 업로드와 빌드 호출
$rc = Run 'node' @('scripts/publish-mfds.mjs', $out, '--tag', $Tag, '--ref', $Ref)
if ($rc -ne 0) { Fail '업로드' "종료 $rc" }

# 6. 오래된 로그 정리
Get-ChildItem $logDir -Filter 'nightly-*.log' | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-14) } | Remove-Item -Force -ErrorAction SilentlyContinue
Set-Content -Path $status -Value ('OK {0:yyyy-MM-dd HH:mm}' -f (Get-Date)) -Encoding UTF8
Log '=== 끝 (성공) ==='