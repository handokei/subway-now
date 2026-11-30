/**
 * #3379 — iOS 26 AlarmKit JS 래퍼(`modules/alarm-kit`).
 *
 * 모듈 부재(jest/web/Android/구 빌드) → 'unsupported', 네이티브 throw → 'error'(삼킴).
 * 알람 경로(진동·TTS·배너 fallback)를 절대 막지 않는다 — 실패는 상태값으로만 보고한다.
 */
import { requireOptionalNativeModule } from 'expo-modules-core';

export type AlarmKitAuthStatus = 'authorized' | 'denied' | 'notDetermined' | 'unsupported';
export type AlarmKitScheduleStatus = 'scheduled' | 'unauthorized' | 'unsupported' | 'error';
/** companion 발사 결과의 AlarmKit 상태 — FG는 호출 자체를 생략(`foreground-skip`). */
export type CompanionAlarmKitStatus = AlarmKitScheduleStatus | 'foreground-skip';

interface AlarmKitNative {
  requestAuthorization(): Promise<AlarmKitAuthStatus>;
  scheduleAlarmNow(title: string): Promise<AlarmKitScheduleStatus>;
  stopAllAlarms(): Promise<void>;
}

function getNativeModule(): AlarmKitNative | null {
  return requireOptionalNativeModule<AlarmKitNative>('AlarmKit') ?? null;
}

export async function requestAlarmKitAuthorization(): Promise<AlarmKitAuthStatus> {
  const native = getNativeModule();
  if (!native) return 'unsupported';
  try {
    return await native.requestAuthorization();
  } catch {
    return 'unsupported';
  }
}

export async function scheduleAlarmKitNow(title: string): Promise<AlarmKitScheduleStatus> {
  const native = getNativeModule();
  if (!native) return 'unsupported';
  try {
    return await native.scheduleAlarmNow(title);
  } catch {
    return 'error';
  }
}

export async function stopAllAlarmKitAlarms(): Promise<void> {
  const native = getNativeModule();
  if (!native) return;
  try {
    await native.stopAllAlarms();
  } catch {
    /* 정지 실패는 삼킨다 — dismiss 경로를 막지 않는다 */
  }
}
