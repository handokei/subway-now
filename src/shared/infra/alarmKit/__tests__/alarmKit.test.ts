/**
 * #3379 — AlarmKit JS 래퍼. 모듈 null(jest/web/iOS<26 빌드) → 'unsupported', 네이티브 throw → 'error'(삼킴).
 */
const mockNative = {
  requestAuthorization: jest.fn(),
  scheduleAlarmNow: jest.fn(),
  stopAllAlarms: jest.fn(),
};
const mockRequire = jest.fn();
jest.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (...args: unknown[]) => mockRequire(...args),
}));

import { requestAlarmKitAuthorization, scheduleAlarmKitNow, stopAllAlarmKitAlarms } from '../alarmKit';

describe('alarmKit wrapper (#3379)', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  describe('모듈 null → unsupported', () => {
    beforeEach(() => mockRequire.mockReturnValue(null));

    it('requestAlarmKitAuthorization → unsupported', async () => {
      await expect(requestAlarmKitAuthorization()).resolves.toBe('unsupported');
    });
    it('scheduleAlarmKitNow → unsupported', async () => {
      await expect(scheduleAlarmKitNow('t')).resolves.toBe('unsupported');
    });
    it('stopAllAlarmKitAlarms → no-op(throw 없음)', async () => {
      await expect(stopAllAlarmKitAlarms()).resolves.toBeUndefined();
    });
  });

  describe('네이티브 모듈 존재', () => {
    beforeEach(() => mockRequire.mockReturnValue(mockNative));

    it("모듈 이름은 'AlarmKit'", async () => {
      mockNative.requestAuthorization.mockResolvedValue('authorized');
      await requestAlarmKitAuthorization();
      expect(mockRequire).toHaveBeenCalledWith('AlarmKit');
    });

    it.each(['authorized', 'denied', 'notDetermined', 'unsupported'] as const)(
      'requestAuthorization 결과 %s 그대로 전달',
      async (status) => {
        mockNative.requestAuthorization.mockResolvedValue(status);
        await expect(requestAlarmKitAuthorization()).resolves.toBe(status);
      },
    );

    it('requestAuthorization throw → 삼키고 unsupported', async () => {
      mockNative.requestAuthorization.mockRejectedValue(new Error('boom'));
      await expect(requestAlarmKitAuthorization()).resolves.toBe('unsupported');
    });

    it.each(['scheduled', 'unauthorized', 'unsupported', 'error'] as const)(
      'scheduleAlarmNow 결과 %s 그대로 전달 + title 인자 전달',
      async (status) => {
        mockNative.scheduleAlarmNow.mockResolvedValue(status);
        await expect(scheduleAlarmKitNow('뚝섬 1역 전')).resolves.toBe(status);
        expect(mockNative.scheduleAlarmNow).toHaveBeenCalledWith('뚝섬 1역 전');
      },
    );

    it('scheduleAlarmNow throw → error (알람 경로를 막지 않는다)', async () => {
      mockNative.scheduleAlarmNow.mockRejectedValue(new Error('boom'));
      await expect(scheduleAlarmKitNow('t')).resolves.toBe('error');
    });

    it('stopAllAlarms 호출 전달', async () => {
      mockNative.stopAllAlarms.mockResolvedValue(undefined);
      await stopAllAlarmKitAlarms();
      expect(mockNative.stopAllAlarms).toHaveBeenCalledTimes(1);
    });

    it('stopAllAlarms throw → 삼킴', async () => {
      mockNative.stopAllAlarms.mockRejectedValue(new Error('boom'));
      await expect(stopAllAlarmKitAlarms()).resolves.toBeUndefined();
    });
  });
});
