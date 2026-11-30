// RED STUB (#3379) — 구현은 다음 커밋. 시그니처만 고정한다.
export type AlarmKitAuthStatus = 'authorized' | 'denied' | 'notDetermined' | 'unsupported';
export type AlarmKitScheduleStatus = 'scheduled' | 'unauthorized' | 'unsupported' | 'error';
export type CompanionAlarmKitStatus = AlarmKitScheduleStatus | 'foreground-skip';

export async function requestAlarmKitAuthorization(): Promise<AlarmKitAuthStatus> {
  return 'unsupported';
}
export async function scheduleAlarmKitNow(_title: string): Promise<AlarmKitScheduleStatus> {
  return 'unsupported';
}
export async function stopAllAlarmKitAlarms(): Promise<void> {}
