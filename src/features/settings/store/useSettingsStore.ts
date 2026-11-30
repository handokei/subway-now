import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  SLEEP_MODE_KEY,
  SLEEP_ALARM_CONFIG_KEY,
  ALLOW_SPEAKER_KEY,
  ACCESSIBILITY_MODE_KEY,
} from '../../../shared/constants/storageKeys';
import type { SleepAlarmConfig } from '../../../shared/constants/sleepAlarm';
import { normalizeSleepAlarmConfig } from '../../../shared/utils/sleepAlarmCells';
import { requestAlarmKitAuthorization } from '../../../shared/infra/alarmKit/alarmKit';
import { getSentryOptIn, setSentryOptIn } from '../../../shared/infra/monitoring/sentryInit';

/**
 * Settings store — ADR 후속 Step 6 (#892).
 *
 * 사용자 토글 묶음: sleepMode / allowSpeaker / accessibilityMode.
 * 각 토글은 AsyncStorage에 개별 키로 영속화되고 boolean 단일 값만 갖는다.
 *
 * 원본: `src/store/useAppStore.ts` settings slice (god object 분해).
 */
export interface SettingsState {
  sleepMode: boolean;
  setSleepMode: (enabled: boolean) => Promise<void>;
  loadSleepMode: () => Promise<void>;

  /**
   * #3100 — 취침 알람 "N역 전" 설정. `undefined` = 기본(1역 전 하나). 기본값과 같은 설정은 항상
   * `undefined`로 정규화되어 저장 키가 없고, register body에도 실리지 않는다(기본 사용자 바이트 동일).
   */
  sleepAlarm: SleepAlarmConfig | undefined;
  setSleepAlarm: (raw: unknown) => Promise<void>;
  loadSleepAlarm: () => Promise<void>;

  allowSpeaker: boolean;
  setAllowSpeaker: (enabled: boolean) => Promise<void>;
  loadAllowSpeaker: () => Promise<void>;

  accessibilityMode: boolean;
  setAccessibilityMode: (enabled: boolean) => Promise<void>;
  loadAccessibilityMode: () => Promise<void>;

  /**
   * #1038 follow-up — Sentry 오류 진단 정보 전송 opt-in. 기본 OFF.
   * Storage 형식은 `sentryInit.ts`가 boot path에서 읽는 raw 'true'/'false' 문자열.
   * 토글 시 `setSentryOptIn`이 Sentry SDK를 런타임에 enable/disable한다.
   */
  sentryOptIn: boolean;
  setSentryOptIn: (enabled: boolean) => Promise<void>;
  loadSentryOptIn: () => Promise<void>;
}

export const useSettingsStore = create<SettingsState>((set) => ({
  sleepMode: false,
  sleepAlarm: undefined,
  allowSpeaker: true,
  accessibilityMode: false,
  // #1038 — privacy stance. 사용자가 명시 동의해야 활성화.
  sentryOptIn: false,

  setSleepMode: async (enabled: boolean) => {
    set({ sleepMode: enabled });
    await AsyncStorage.setItem(SLEEP_MODE_KEY, JSON.stringify(enabled));
    // #3379 — iOS 26 AlarmKit 권한은 BG에서 프롬프트가 불가라 취침 ON(FG 사용자 조작) 시점에 요청한다. fire-and-forget.
    if (enabled) void requestAlarmKitAuthorization().catch(() => undefined);
  },

  loadSleepMode: async () => {
    try {
      const raw = await AsyncStorage.getItem(SLEEP_MODE_KEY);
      if (raw) {
        set({ sleepMode: JSON.parse(raw) });
      }
    } catch {
      // 저장된 데이터 없음 — false 유지
    }
  },

  setSleepAlarm: async (raw: unknown) => {
    const next = normalizeSleepAlarmConfig(raw);
    set({ sleepAlarm: next });
    if (next === undefined) {
      await AsyncStorage.removeItem(SLEEP_ALARM_CONFIG_KEY);
      return;
    }
    await AsyncStorage.setItem(SLEEP_ALARM_CONFIG_KEY, JSON.stringify(next));
  },

  loadSleepAlarm: async () => {
    try {
      const raw = await AsyncStorage.getItem(SLEEP_ALARM_CONFIG_KEY);
      set({ sleepAlarm: raw ? normalizeSleepAlarmConfig(JSON.parse(raw)) : undefined });
    } catch {
      // 손상 JSON / 읽기 실패 — 기본(undefined)
      set({ sleepAlarm: undefined });
    }
  },

  setAllowSpeaker: async (enabled: boolean) => {
    set({ allowSpeaker: enabled });
    await AsyncStorage.setItem(ALLOW_SPEAKER_KEY, JSON.stringify(enabled));
  },

  loadAllowSpeaker: async () => {
    try {
      const raw = await AsyncStorage.getItem(ALLOW_SPEAKER_KEY);
      if (raw) {
        set({ allowSpeaker: JSON.parse(raw) === true });
      }
    } catch {
      // 저장된 데이터 없음 — true 유지
    }
  },

  setAccessibilityMode: async (enabled: boolean) => {
    set({ accessibilityMode: enabled });
    await AsyncStorage.setItem(ACCESSIBILITY_MODE_KEY, JSON.stringify(enabled));
  },

  loadAccessibilityMode: async () => {
    try {
      const raw = await AsyncStorage.getItem(ACCESSIBILITY_MODE_KEY);
      if (raw) {
        set({ accessibilityMode: JSON.parse(raw) === true });
      }
    } catch {
      // 저장된 데이터 없음 — false 유지
    }
  },

  setSentryOptIn: async (enabled: boolean) => {
    set({ sentryOptIn: enabled });
    await setSentryOptIn(enabled);
  },

  loadSentryOptIn: async () => {
    const value = await getSentryOptIn();
    set({ sentryOptIn: value });
  },
}));
