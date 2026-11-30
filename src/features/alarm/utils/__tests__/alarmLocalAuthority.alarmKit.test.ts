/**
 * #3379 — fireCompanionAlarm × AlarmKit 셀 매트릭스.
 *  active → AlarmKit 0회 / BG·잠금 × (scheduled | unauthorized | unsupported | error) / not-sleep-mode·dedup → 0회 / 칸 3→2→1.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import { fireCompanionAlarm, __resetAlarmLocalLedgerForTest } from '../alarmLocalAuthority';
import { vibrateAlarm } from '../alarmSound';
import { speakAlarm } from '../tts';
import { scheduleAlarmKitNow, stopAllAlarmKitAlarms } from '../../../../shared/infra/alarmKit/alarmKit';
import { SLEEP_MODE_KEY } from '../../../../shared/constants/storageKeys';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../../../../shared/utils/logger', () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));
jest.mock('../alarmSound', () => ({ vibrateAlarm: jest.fn() }));
jest.mock('../tts', () => ({ speakAlarm: jest.fn() }));
jest.mock('expo-notifications', () => ({
  scheduleNotificationAsync: jest.fn().mockResolvedValue('id'),
  getPresentedNotificationsAsync: jest.fn().mockResolvedValue([]),
  dismissNotificationAsync: jest.fn(),
  AndroidNotificationPriority: { MAX: 'max' },
}));
jest.mock('../stationNotification', () => ({
  ALARM_NOTIFICATION_ID: 'station-alarm',
  ALARM_CHANNEL_ID: 'station-alarm',
  iosTimeSensitiveOption: () => ({}),
}));
jest.mock('../../../../shared/infra/alarmKit/alarmKit', () => ({
  scheduleAlarmKitNow: jest.fn(),
  stopAllAlarmKitAlarms: jest.fn(),
}));

const mockSchedule = scheduleAlarmKitNow as jest.Mock;
const mockStop = stopAllAlarmKitAlarms as jest.Mock;
const mockBanner = Notifications.scheduleNotificationAsync as jest.Mock;

const base = {
  tripToken: 'trip-1',
  station: '뚝섬',
  kind: 'destination' as const,
  title: '곧 도착',
  body: '다음 역 뚝섬',
};

/** stop/schedule 호출 순서 기록 */
let callLog: string[];

describe('fireCompanionAlarm × AlarmKit (#3379)', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    callLog = [];
    mockStop.mockImplementation(async () => {
      callLog.push('stop');
    });
    mockSchedule.mockImplementation(async () => {
      callLog.push('schedule');
      return 'scheduled';
    });
    await __resetAlarmLocalLedgerForTest();
    await AsyncStorage.setItem(SLEEP_MODE_KEY, JSON.stringify(true));
  });

  describe('active(FG) — AlarmKit 0회, 기존 동작 그대로', () => {
    it('stop/schedule 호출 0회 + 진동·TTS·소리 배너 + alarmKit=foreground-skip', async () => {
      const result = await fireCompanionAlarm({ ...base, isForeground: true });
      expect(mockStop).not.toHaveBeenCalled();
      expect(mockSchedule).not.toHaveBeenCalled();
      expect(vibrateAlarm).toHaveBeenCalledWith(true);
      expect(speakAlarm).toHaveBeenCalledTimes(1);
      expect(mockBanner.mock.calls[0][0].content.sound).toBeDefined();
      expect(result).toMatchObject({ fired: true, alarmKit: 'foreground-skip' });
    });
  });

  describe('BG/잠금 + AlarmKit scheduled', () => {
    it('stop이 schedule보다 먼저, 각 1회. title을 schedule에 전달', async () => {
      const result = await fireCompanionAlarm({ ...base, isForeground: false });
      expect(callLog).toEqual(['stop', 'schedule']);
      expect(mockSchedule).toHaveBeenCalledWith('곧 도착');
      expect(result).toMatchObject({ fired: true, alarmKit: 'scheduled' });
    });

    it('진동·TTS 0회 + 로컬 배너 1회는 sound 없음(배너 자체는 유지, data 포함)', async () => {
      await fireCompanionAlarm({
        ...base,
        isForeground: false,
        overlay: { nextStation: '뚝섬', nextLine: '2', targetKind: 'destination', originStation: '성수' },
      });
      expect(vibrateAlarm).not.toHaveBeenCalled();
      expect(speakAlarm).not.toHaveBeenCalled();
      expect(mockBanner).toHaveBeenCalledTimes(1);
      const { content } = mockBanner.mock.calls[0][0];
      expect(content).not.toHaveProperty('sound');
      expect(content.title).toBe('곧 도착');
      expect(content.data).toEqual({ nextStation: '뚝섬', nextLine: '2', targetKind: 'destination', originStation: '성수' });
    });
  });

  describe.each(['unauthorized', 'unsupported', 'error'] as const)('BG/잠금 + AlarmKit %s → 기존 3종 그대로', (status) => {
    it('진동 + TTS + 소리 배너, alarmKit 상태 보고', async () => {
      mockSchedule.mockResolvedValue(status);
      const result = await fireCompanionAlarm({ ...base, isForeground: false });
      expect(vibrateAlarm).toHaveBeenCalledWith(true);
      expect(speakAlarm).toHaveBeenCalledTimes(1);
      expect(mockBanner.mock.calls[0][0].content.sound).toBeDefined();
      expect(result).toMatchObject({ fired: true, alarmKit: status });
    });
  });

  describe('발사되지 않는 경우 — stop·schedule 0회', () => {
    it('not-sleep-mode', async () => {
      await AsyncStorage.setItem(SLEEP_MODE_KEY, JSON.stringify(false));
      const result = await fireCompanionAlarm({ ...base, isForeground: false });
      expect(result).toEqual({ fired: false, reason: 'not-sleep-mode' });
      expect(mockStop).not.toHaveBeenCalled();
      expect(mockSchedule).not.toHaveBeenCalled();
    });

    it('dedup(같은 칸 재수신) — 두 번째는 호출 0회', async () => {
      await fireCompanionAlarm({ ...base, isForeground: false });
      mockStop.mockClear();
      mockSchedule.mockClear();
      const second = await fireCompanionAlarm({ ...base, isForeground: false });
      expect(second).toEqual({ fired: false, reason: 'dedup' });
      expect(mockStop).not.toHaveBeenCalled();
      expect(mockSchedule).not.toHaveBeenCalled();
    });
  });

  it('칸 3→2→1 연속 BG 발사: stop 3회·schedule 3회, 매번 stop이 해당 schedule 직전', async () => {
    await fireCompanionAlarm({ ...base, remaining: 3, isForeground: false });
    await fireCompanionAlarm({ ...base, remaining: 2, isForeground: false });
    await fireCompanionAlarm({ ...base, isForeground: false });
    expect(callLog).toEqual(['stop', 'schedule', 'stop', 'schedule', 'stop', 'schedule']);
  });
});
