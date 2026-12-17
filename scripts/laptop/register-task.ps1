# medikr 새벽 배치를 작업 스케줄러에 등록한다. 이 계정으로, 창 없이, 노트북이 잠들어 있어도 깨워서 돈다.
# 사용: register-task.ps1 [-At 03:30] [-TaskName medikr-nightly] [-Mode Full|CollectOnly] [-Tag ..] [-Ref ..]
# 배터리 노트북의 기본값('전원 연결 때만 시작', '배터리로 바뀌면 중지')은 작업이 조용히 건너뛰어지게 하므로 둘 다 끈다.
param(
  [string]$At = '03:30',
  [string]$TaskName = 'medikr-nightly',
  [ValidateSet('Full', 'CollectOnly')][string]$Mode = 'Full',
  [string]$Tag = 'mfds-data',
  [string]$Ref = 'main'
)
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot 'nightly.ps1'
$arg = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`" -Mode $Mode -Tag $Tag -Ref $Ref"
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg
$trigger = New-ScheduledTaskTrigger -Daily -At $At
# StartWhenAvailable: 그 시각에 꺼져 있었으면 켜진 뒤 바로 돈다. WakeToRun: 잠든 노트북을 깨운다.
$settings = New-ScheduledTaskSettingsSet -WakeToRun -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew
# S4U: 비밀번호를 저장하지 않고, 로그인 상태가 아니어도 돈다. 네트워크 공유 인증은 안 되지만 인터넷은 된다.
# 계정 이름은 환경 변수가 아니라 현재 신원에서 읽는다. ssh 세션은 USERDOMAIN 이 WORKGROUP 이라
# 'WORKGROUP\Me' 로 조합되어 'No mapping between account names and security IDs' 로 등록이 실패한다.
$who = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $who -LogonType S4U -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
$t = Get-ScheduledTask -TaskName $TaskName
"등록함: $TaskName ($At 매일), 계정=$($t.Principal.UserId), 로그온 방식=$($t.Principal.LogonType)"
"설정: WakeToRun=$($t.Settings.WakeToRun) StartWhenAvailable=$($t.Settings.StartWhenAvailable) 배터리 시작 허용=$($t.Settings.AllowStartIfOnBatteries) 배터리 중지 안 함=$($t.Settings.DontStopIfGoingOnBatteries)"