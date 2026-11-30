import * as Notifications from 'expo-notifications';
import { AppState, Platform } from 'react-native';
import i18next from 'i18next';
import {
  setupNotificationHandler,
  initStationNotification,
  updateStationNotification,
  clearStationNotification,
  clearAlarmNotification,
  buildAlarmContent,
  buildStationPassedContent,
  fireFgAuxStationPassedNotification,
  fireLocalAlarmNotification,
  buildLiveActivityData,
  _resetFallbackNotificationDedupForTests,
} from '../stationNotification';
import { buildStationNotifCollapseId } from '../stationNotifCollapseId';
import { STATION_TRACKING_CATEGORY } from '../notificationCategory';
import { APNS_TOKEN_KEY } from '../../../../shared/constants/storageKeys';
import { Station } from '../../../../shared/types/station';
import {
  makeDirectRoute,
  makeMultiTransferRoute,
  makeTransferRoute,
} from '../../../../testUtils/routeFixtures';

jest.mock('expo-notifications');
jest.mock('../../../../shared/utils/logger', () => ({
  createLogger: () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }),
}));

jest.mock('../../../../shared/infra/alarmKit/alarmKit', () => ({
  stopAllAlarmKitAlarms: jest.fn().mockResolvedValue(undefined),
}));
import { stopAllAlarmKitAlarms } from '../../../../shared/infra/alarmKit/alarmKit';

const mockVibrateAlarm = jest.fn();
const mockStopVibration = jest.fn();
jest.mock('../alarmSound', () => ({
  vibrateAlarm: (...args: unknown[]) => mockVibrateAlarm(...args),
  stopVibration: () => mockStopVibration(),
}));

const mockSpeakAlarm = jest.fn();
jest.mock('../tts', () => ({
  speakAlarm: (...args: unknown[]) => mockSpeakAlarm(...args),
}));

const mockStartLiveActivity = jest.fn().mockResolvedValue(undefined);
const mockUpdateLiveActivity = jest.fn().mockResolvedValue(undefined);
const mockEndLiveActivity = jest.fn().mockResolvedValue(undefined);
const mockIsLiveActivityEnabled = jest.fn().mockReturnValue(true);
// #2806 — 활성 LA 존재 여부. 기본 true — 이 가드 도입 전부터 있던 기존 테스트가 영향받지
// 않도록. update-only 가드 전용 테스트에서만 false로 override.
const mockHasActiveLiveActivity = jest.fn().mockReturnValue(true);

jest.mock('live-activity', () => ({
  startLiveActivity: (...args: unknown[]) => mockStartLiveActivity(...args),
  updateLiveActivity: (...args: unknown[]) => mockUpdateLiveActivity(...args),
  endLiveActivity: () => mockEndLiveActivity(),
  isLiveActivityEnabled: () => mockIsLiveActivityEnabled(),
  hasActiveLiveActivity: () => mockHasActiveLiveActivity(),
}));

// #3221 PR-4 — 탑승 LA 종료 호출 검증용. 채널 자체는 boardingActivityChannel.test.ts에서 검증한다.
const mockEndBoardingActivity = jest.fn().mockResolvedValue(undefined);
jest.mock('../boardingActivityChannel', () => ({
  endBoardingActivity: (...args: unknown[]) => mockEndBoardingActivity(...args),
}));

const mockEnsureLiveActivityRegistered = jest.fn().mockResolvedValue(undefined);
const mockEndLiveActivityWithDeregister = jest.fn().mockResolvedValue(undefined);
// #2481 — 기본값 false(=device가 계속 쓴다). 게이트 자체 로직은 liveActivityPushChannel.test.ts가
// 단독 검증하고, 여기서는 updateStationNotification이 이 판정 결과를 존중해 조기 return하는지만
// wire-up 검증한다.
const mockShouldSkipDeviceLiveActivityWrite = jest.fn().mockReturnValue(false);
const mockStartAmbientLiveActivityTokenRegistration = jest.fn(() => () => undefined);
// #2735 PR-4 — 침묵 판정 뒤 device 쓰기에 붙일 출처(ADR-041 결정 4). 기본 undefined(붙이지 않음).
const mockResolveDeviceFallbackSource = jest.fn(async (..._args: unknown[]) => undefined as string | undefined);
jest.mock('../liveActivityPushChannel', () => ({
  resolveDeviceFallbackSource: (...args: unknown[]) => mockResolveDeviceFallbackSource(...args),
  ensureLiveActivityRegistered: (...args: unknown[]) =>
    mockEnsureLiveActivityRegistered(...args),
  endLiveActivityWithDeregister: (...args: unknown[]) =>
    mockEndLiveActivityWithDeregister(...args),
  shouldSkipDeviceLiveActivityWrite: (...args: unknown[]) =>
    mockShouldSkipDeviceLiveActivityWrite(...args),
  // #2667 — LA 생성 가능 호출 직전에 ambient token 구독을 보장한다(멱등). 구독 동작 자체는
  // liveActivityPushChannel.test.ts가 단독 검증 — 여기서는 wire-up만 본다.
  startAmbientLiveActivityTokenRegistration: () =>
    mockStartAmbientLiveActivityTokenRegistration(),
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { ACTIVE_TRIP_KEY } from '../../../../shared/constants/storageKeys';

const mockHasFiredPushId = jest.fn();
jest.mock('../firedPushIds', () => ({
  hasFiredPushId: (...args: unknown[]) => mockHasFiredPushId(...args),
}));

// #2122 (FG 보조 발사) — 로컬 station-passed 발사 기록/조회 store. 2b 억제 판정과
// fireFgAuxStationPassedNotification 후처리 stamp를 분리 검증하기 위해 mock으로 격리.
const mockMarkLocalStationFired = jest.fn().mockResolvedValue(undefined);
const mockHasRecentLocalStationFire = jest.fn().mockResolvedValue(false);
jest.mock('../recentLocalStationFires', () => ({
  markLocalStationFired: (...args: unknown[]) => mockMarkLocalStationFired(...args),
  hasRecentLocalStationFire: (...args: unknown[]) => mockHasRecentLocalStationFire(...args),
}));

const mockSaveStationToWidget = jest.fn().mockResolvedValue(undefined);
const mockClearWidgetStation = jest.fn().mockResolvedValue(undefined);
const mockAddDomainBreadcrumb = jest.fn();
jest.mock('../../../../shared/infra/monitoring/breadcrumb', () => ({
  addLogBreadcrumb: jest.fn(),
  addDomainBreadcrumb: (...args: unknown[]) => mockAddDomainBreadcrumb(...args),
}));

jest.mock('../../../widget/api/widgetStorage', () => ({
  saveStationToWidget: (...args: unknown[]) => mockSaveStationToWidget(...args),
  clearWidgetStation: () => mockClearWidgetStation(),
}));

// #3177 PR-7a — 하차문 좌/우는 event.stationId 기반(platformExitSide.json)으로만 판정한다.
// 이 파일은 본문 조립 배선 검증용으로 잠실(2-016 right)·왕십리(2-008 left)에만 명시 매핑을 둔 mock을 쓴다.
// 강남(2-022)·시청(1-033/2-001)은 빈 매핑. 실데이터 표 검증은 stationNotification.exitSideLine.test.ts.
jest.mock('../../../../data/platformExitSide.json', () => ({
  '2-016': { side: 'right', grade: 'official-derived' },
  '2-008': { side: 'left', grade: 'official-derived' },
}));

// 빠른하차 힌트 분기 테스트용 — 잠실(2-016)·왕십리(2-008)만 등록.
// 기존 테스트들이 자주 쓰는 강남(2-022)·시청(1-033)에는 데이터를 두지 않아 기존 본문 비교가 깨지지 않도록 한다.
jest.mock('../../../../data/quickExit.json', () => ({
  '2-016': { stairs: [{ doorNumber: '3-2' }] },
  '2-008': { elevator: [{ doorNumber: '5-1' }] },
}));

// #2687 — LA fallback 알림 content dedup 발사/억제 stamp. alarmLog 실제 AsyncStorage 배치
// flush(FLUSH_DEBOUNCE_MS)와 무관하게 호출 여부/인자만 검증하기 위해 mock으로 격리.
const mockLogFiredLaFallbackNotification = jest.fn();
const mockLogSuppressedLaFallbackContentDedup = jest.fn();
const mockLogLiveActivityUpdated = jest.fn();
const mockLogExitSideUnknownStationId = jest.fn();
const mockLogLaWrite = jest.fn();
jest.mock('../alarmLog', () => ({
  logLaWrite: (...args: unknown[]) => mockLogLaWrite(...args),
  logExitSideUnknownStationId: (...args: unknown[]) => mockLogExitSideUnknownStationId(...args),
  logFiredLaFallbackNotification: (...args: unknown[]) =>
    mockLogFiredLaFallbackNotification(...args),
  logSuppressedLaFallbackContentDedup: (...args: unknown[]) =>
    mockLogSuppressedLaFallbackContentDedup(...args),
  logLiveActivityUpdated: (...args: unknown[]) => mockLogLiveActivityUpdated(...args),
}));

const mockStation: Station = {
  id: 'si-cheong-1',
  name: '시청',
  line: '1',
  lineColor: '#0052A4',
  lat: 37.5651,
  lng: 126.9774,
};

const mockDestination: Station = {
  id: 'seong-sin-4',
  name: '성신여대입구',
  line: '4',
  lineColor: '#00A2D1',
  lat: 37.5926,
  lng: 127.0163,
};

const directRoute = makeDirectRoute(4, '1');
const transferRoute = makeTransferRoute({
  transferName: '동대문',
  fromLine: '1',
  toLine: '4',
  stopsToTransfer: 3,
  stopsFromTransfer: 2,
});
const multiTransferRoute = makeMultiTransferRoute({
  transfers: [
    { transferName: '잠실', fromLine: '8', toLine: '2', stopsToTransfer: 3 },
    { transferName: '시청', fromLine: '2', toLine: '1', stopsToTransfer: 5 },
  ],
  stopsAfterLastTransfer: 4,
});

// #2822 — LA fallback(scheduleFallbackStationNotification)은 이 스위트 전체에서 항상
// mockStation('시청', line '1')을 currentStation으로 호출한다 — payload도 그 값 기준으로 고정
// assert(유령 알림 근절: data(kind/stationName/line) + categoryIdentifier 항상 실림, kind=
// 'intermediate'라 sound는 항상 false).
function expectNotificationContent(title: string, body: string) {
  expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(
    expect.objectContaining({
      content: {
        title,
        body,
        sound: false,
        categoryIdentifier: STATION_TRACKING_CATEGORY,
        data: { kind: 'intermediate', stationName: '시청', line: '1' },
      },
    }),
  );
}

describe('stationNotification', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (Notifications.setNotificationHandler as jest.Mock).mockReturnValue(undefined);
    (Notifications.requestPermissionsAsync as jest.Mock).mockResolvedValue({ status: 'granted' });
    (Notifications.getPermissionsAsync as jest.Mock).mockResolvedValue({ status: 'granted' });
    (Notifications.dismissNotificationAsync as jest.Mock).mockResolvedValue(undefined);
    (Notifications.scheduleNotificationAsync as jest.Mock).mockResolvedValue('current-station');
    (Notifications.setNotificationChannelAsync as jest.Mock).mockResolvedValue(undefined);
    mockIsLiveActivityEnabled.mockReturnValue(true);
    // #2687 — 모듈 in-memory content dedup 상태를 test case 사이에 격리. 리셋하지 않으면 이전
    // test의 마지막 fallback 내용이 다음 test의 첫 발사를 우연히 dedup으로 억제할 수 있다.
    _resetFallbackNotificationDedupForTests();
  });

  describe('setupNotificationHandler', () => {
    it('setNotificationHandler를 호출한다', () => {
      setupNotificationHandler();
      expect(Notifications.setNotificationHandler).toHaveBeenCalledWith(
        expect.objectContaining({ handleNotification: expect.any(Function) })
      );
    });

    it('일반 알림은 shouldPlaySound false, 알람 알림(sound 있음)은 true를 반환한다', async () => {
      setupNotificationHandler();
      const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];
      const normalResult = await handleNotification({ request: { identifier: 'current-station', content: { sound: null } } });
      expect(normalResult).toEqual({ shouldShowAlert: true, shouldShowBanner: true, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: false });

      const alarmResult = await handleNotification({ request: { identifier: 'station-alarm', content: { sound: 'alarm.wav' } } });
      expect(alarmResult).toEqual({ shouldShowAlert: true, shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false });

      const silentAlarmResult = await handleNotification({ request: { identifier: 'station-alarm', content: { sound: null } } });
      expect(silentAlarmResult).toEqual({ shouldShowAlert: true, shouldShowBanner: true, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: false });
    });

    // #3373 — 취침 모드 backend 원격 alert(identifier가 ALARM_NOTIFICATION_ID 아님)는 FG에서 소리 없이
    // 표시됐다. iOS는 content.sound를 'custom'으로만 직렬화(파일명 소실)하므로 파일명은 원 push payload
    // (trigger.payload.aps.sound)에서 판정한다.
    describe('#3373 원격 취침 알람 alert FG 소리', () => {
      const remote = (apsSound: unknown, contentSound: unknown = 'custom', categoryIdentifier?: string) => ({
        request: {
          identifier: 'remote-uuid',
          content: { sound: contentSound, categoryIdentifier },
          trigger: { type: 'push', payload: { aps: { sound: apsSound } } },
        },
      });
      const getHandler = () => {
        setupNotificationHandler();
        return (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0].handleNotification;
      };

      it('원격 push의 aps.sound가 alarm.wav면 shouldPlaySound=true', async () => {
        const result = await getHandler()(remote('alarm.wav'));
        expect(result.shouldPlaySound).toBe(true);
        expect(result.shouldShowBanner).toBe(true);
      });

      it('일반 모드 원격 알림(sound 없음)은 shouldPlaySound=false 유지', async () => {
        const result = await getHandler()(remote(undefined, null));
        expect(result.shouldPlaySound).toBe(false);
      });

      it('alarm.wav가 아닌 다른 원격 sound(default)는 shouldPlaySound=false', async () => {
        const result = await getHandler()(remote('default', 'default'));
        expect(result.shouldPlaySound).toBe(false);
      });

      it('trigger가 없는 알림(로컬 비-알람)에는 적용되지 않는다', async () => {
        const result = await getHandler()({
          request: { identifier: 'current-station', content: { sound: 'custom' } },
        });
        expect(result.shouldPlaySound).toBe(false);
      });

      it('payload가 없는 push trigger는 false', async () => {
        const result = await getHandler()({
          request: { identifier: 'x', content: { sound: 'custom' }, trigger: { type: 'push' } },
        });
        expect(result.shouldPlaySound).toBe(false);
      });

      it('prompt 카테고리 원격 알림은 기존대로 소리 true', async () => {
        const result = await getHandler()(remote(undefined, null, 'BOARDING_PROMPT'));
        expect(result.shouldPlaySound).toBe(true);
      });
    });

    // #2591 (code review 1번, 치명) — 이 FG 핸들러가 shouldPlaySound를 ALARM_NOTIFICATION_ID
    // identifier로만 게이트해, boarding/disembark-prompt(로컬 발사, FG 전용 채널)는 content에
    // sound를 실어도 항상 무음 처리됐다(root — presentation 동급화만으로는 FG에서 무효). 이
    // 게이트 자체를 직접 assert해 payload만 보던 기존 테스트의 구멍을 봉인한다.
    it('#2591 — categoryIdentifier가 BOARDING_PROMPT/DISEMBARK_PROMPT이고 sound가 있으면 shouldPlaySound=true', async () => {
      setupNotificationHandler();
      const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];

      const boardingResult = await handleNotification({
        request: {
          identifier: 'boarding-prompt-local-1',
          content: { sound: true, categoryIdentifier: 'BOARDING_PROMPT' },
        },
      });
      expect(boardingResult.shouldPlaySound).toBe(true);

      const disembarkResult = await handleNotification({
        request: {
          identifier: 'disembark-prompt-local-1',
          content: { sound: true, categoryIdentifier: 'DISEMBARK_PROMPT' },
        },
      });
      expect(disembarkResult.shouldPlaySound).toBe(true);
    });

    it('#2591 — categoryIdentifier가 prompt 카테고리가 아니고 identifier도 alarm이 아니면(sound 있어도) shouldPlaySound=false', async () => {
      setupNotificationHandler();
      const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];

      const result = await handleNotification({
        request: {
          identifier: 'station-notif-abc',
          content: { sound: true, categoryIdentifier: 'SOME_OTHER_CATEGORY' },
        },
      });
      expect(result.shouldPlaySound).toBe(false);
    });

    // #3146 (#2591 개정) — backend가 LA alert 성공 시 일반 프롬프트 알림을 무음(payload sound 없음)으로
    // 보낸다. 앱이 FG면 LA가 안 보이므로 소리는 payload가 아니라 카테고리가 결정해야 한다
    // (3단 우선순위: 프롬프트=소리 필수). 구 "sound 없으면 무음" 테스트를 반전한다.
    it.each(['BOARDING_PROMPT', 'DISEMBARK_PROMPT'])(
      '#3146 — %s 카테고리는 payload sound가 null이어도 FG shouldPlaySound=true',
      async (categoryIdentifier) => {
        setupNotificationHandler();
        const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];

        const result = await handleNotification({
          request: {
            identifier: 'boarding-prompt-remote-1',
            content: { sound: null, categoryIdentifier },
          },
        });
        expect(result.shouldPlaySound).toBe(true);
      },
    );

    it('#3146 — 비-prompt 카테고리 + sound null 이면 여전히 shouldPlaySound=false (거부)', async () => {
      setupNotificationHandler();
      const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];

      const result = await handleNotification({
        request: {
          identifier: 'station-notif-abc',
          content: { sound: null, categoryIdentifier: 'STATION_TRACKING' },
        },
      });
      expect(result.shouldPlaySound).toBe(false);
    });

    it('#3146 — 매역(station-passed) 알림 FG 동작 불변: 카테고리 없는 kind 알림은 sound 유무와 무관하게 false', async () => {
      setupNotificationHandler();
      const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];

      for (const sound of [null, true]) {
        const result = await handleNotification({
          request: {
            identifier: 'station-notif-xyz',
            content: { sound, data: { kind: 'intermediate', nextWaypoint: '강남' } },
          },
        });
        expect(result.shouldPlaySound).toBe(false);
      }
    });

    it('#574 P2e — pushId가 firedPushIds에 있으면 모든 show 플래그 false로 suppress', async () => {
      mockHasFiredPushId.mockResolvedValueOnce(true);
      setupNotificationHandler();
      const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];
      const result = await handleNotification({
        request: { identifier: 'station-alarm', content: { sound: 'alarm.wav', data: { pushId: 'p1' } } },
      });
      expect(mockHasFiredPushId).toHaveBeenCalledWith('p1');
      expect(result).toEqual({
        shouldShowAlert: false,
        shouldShowBanner: false,
        shouldShowList: false,
        shouldPlaySound: false,
        shouldSetBadge: false,
      });
    });

    it('#574 P2e — pushId가 fired set에 없으면 정상 표시', async () => {
      mockHasFiredPushId.mockResolvedValueOnce(false);
      setupNotificationHandler();
      const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];
      const result = await handleNotification({
        request: { identifier: 'station-alarm', content: { sound: 'alarm.wav', data: { pushId: 'fresh' } } },
      });
      expect(result.shouldShowAlert).toBe(true);
      expect(result.shouldPlaySound).toBe(true);
    });

    it('#574 P2e — data 없거나 pushId 누락이면 정상 표시 (hasFiredPushId 호출 안 함)', async () => {
      setupNotificationHandler();
      const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];
      const noData = await handleNotification({
        request: { identifier: 'station-alarm', content: { sound: null } },
      });
      expect(noData.shouldShowAlert).toBe(true);
      const dataNoPushId = await handleNotification({
        request: { identifier: 'station-alarm', content: { sound: null, data: { other: 'x' } } },
      });
      expect(dataNoPushId.shouldShowAlert).toBe(true);
      const emptyPushId = await handleNotification({
        request: { identifier: 'station-alarm', content: { sound: null, data: { pushId: '' } } },
      });
      expect(emptyPushId.shouldShowAlert).toBe(true);
      expect(mockHasFiredPushId).not.toHaveBeenCalled();
    });

    // #2122 (FG 보조 발사) — 2차 방어선. backend alert push data.nextWaypoint/kind가 최근 로컬
    // 발사(station-passed)와 일치하면 표시를 억제한다(1차 방어선은 apns-collapse-id 문자열 일치).
    describe('#2122 — 최근 로컬 발사(station,kind) 표시 억제 (2b)', () => {
      it('data.kind=intermediate + hasRecentLocalStationFire=true → 표시 억제', async () => {
        mockHasRecentLocalStationFire.mockResolvedValueOnce(true);
        setupNotificationHandler();
        const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];
        const result = await handleNotification({
          request: {
            identifier: 'station-notif-abc',
            content: { sound: null, data: { nextWaypoint: '중곡', kind: 'intermediate' } },
          },
        });
        expect(mockHasRecentLocalStationFire).toHaveBeenCalledWith('중곡', 'station-passed');
        expect(result).toEqual({
          shouldShowAlert: false,
          shouldShowBanner: false,
          shouldShowList: false,
          shouldPlaySound: false,
          shouldSetBadge: false,
        });
      });

      it('data.kind=intermediate + hasRecentLocalStationFire=false → 정상 표시', async () => {
        mockHasRecentLocalStationFire.mockResolvedValueOnce(false);
        setupNotificationHandler();
        const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];
        const result = await handleNotification({
          request: {
            identifier: 'station-notif-abc',
            content: { sound: null, data: { nextWaypoint: '중곡', kind: 'intermediate' } },
          },
        });
        expect(result.shouldShowAlert).toBe(true);
      });

      it('data.kind가 매핑 대상(intermediate/transfer/destination) 외이면 hasRecentLocalStationFire 호출 안 함 (정상 표시)', async () => {
        setupNotificationHandler();
        const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];
        const result = await handleNotification({
          request: {
            identifier: 'station-alarm',
            // #918 — transfer/destination도 이제 매핑 대상에 포함(OS 사전예약 3-소스 dedup
            // 확장)되므로, 매핑되지 않는 예시로는 두 채널 모두에 없는 임의 kind를 사용한다.
            content: { sound: null, data: { nextWaypoint: '중곡', kind: 'boarding-prompt' } },
          },
        });
        expect(mockHasRecentLocalStationFire).not.toHaveBeenCalled();
        expect(result.shouldShowAlert).toBe(true);
      });

      it('data 없거나 nextWaypoint/kind 누락이면 hasRecentLocalStationFire 호출 안 함 (정상 표시)', async () => {
        setupNotificationHandler();
        const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];
        const noData = await handleNotification({
          request: { identifier: 'station-notif-abc', content: { sound: null } },
        });
        expect(noData.shouldShowAlert).toBe(true);
        const noKind = await handleNotification({
          request: {
            identifier: 'station-notif-abc',
            content: { sound: null, data: { nextWaypoint: '중곡' } },
          },
        });
        expect(noKind.shouldShowAlert).toBe(true);
        const emptyStation = await handleNotification({
          request: {
            identifier: 'station-notif-abc',
            content: { sound: null, data: { nextWaypoint: '', kind: 'intermediate' } },
          },
        });
        expect(emptyStation.shouldShowAlert).toBe(true);
        expect(mockHasRecentLocalStationFire).not.toHaveBeenCalled();
      });
    });

    // #2422 — 로컬 boarding-prompt 발사 직후 뒤늦게 도착한 backend remote alert push의
    // 중복 표시 억제(2차 방어선, station-passed isRecentLocalAuxFireDuplicate와 동형).
    describe('#2422 — 최근 로컬 boarding-prompt 발사 표시 억제', () => {
      it('data.kind=boarding-prompt + hasRecentLocalStationFire=true → 표시 억제', async () => {
        mockHasRecentLocalStationFire.mockResolvedValueOnce(true);
        setupNotificationHandler();
        const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];
        const result = await handleNotification({
          request: {
            identifier: 'boarding-prompt-local-x',
            content: { sound: null, data: { kind: 'boarding-prompt', originStation: '중곡' } },
          },
        });
        expect(mockHasRecentLocalStationFire).toHaveBeenCalledWith('중곡', 'boarding-prompt');
        expect(result).toEqual({
          shouldShowAlert: false,
          shouldShowBanner: false,
          shouldShowList: false,
          shouldPlaySound: false,
          shouldSetBadge: false,
        });
      });

      it('data.kind=boarding-prompt + hasRecentLocalStationFire=false → 정상 표시', async () => {
        mockHasRecentLocalStationFire.mockResolvedValueOnce(false);
        setupNotificationHandler();
        const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];
        const result = await handleNotification({
          request: {
            identifier: 'boarding-prompt-local-x',
            content: { sound: null, data: { kind: 'boarding-prompt', originStation: '중곡' } },
          },
        });
        expect(result.shouldShowAlert).toBe(true);
      });

      it('data.kind가 boarding-prompt가 아니면 hasRecentLocalStationFire 호출 안 함 (정상 표시)', async () => {
        setupNotificationHandler();
        const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];
        const result = await handleNotification({
          request: {
            identifier: 'station-alarm',
            content: { sound: null, data: { kind: 'intermediate', originStation: '중곡' } },
          },
        });
        expect(mockHasRecentLocalStationFire).not.toHaveBeenCalled();
        expect(result.shouldShowAlert).toBe(true);
      });

      it('data 없거나 originStation 누락/빈 문자열이면 hasRecentLocalStationFire 호출 안 함 (정상 표시)', async () => {
        setupNotificationHandler();
        const { handleNotification } = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];
        const noData = await handleNotification({
          request: { identifier: 'boarding-prompt-local-x', content: { sound: null } },
        });
        expect(noData.shouldShowAlert).toBe(true);
        const noOrigin = await handleNotification({
          request: {
            identifier: 'boarding-prompt-local-x',
            content: { sound: null, data: { kind: 'boarding-prompt' } },
          },
        });
        expect(noOrigin.shouldShowAlert).toBe(true);
        const emptyOrigin = await handleNotification({
          request: {
            identifier: 'boarding-prompt-local-x',
            content: { sound: null, data: { kind: 'boarding-prompt', originStation: '' } },
          },
        });
        expect(emptyOrigin.shouldShowAlert).toBe(true);
        expect(mockHasRecentLocalStationFire).not.toHaveBeenCalled();
      });
    });
  });

  describe('initStationNotification', () => {
    it('iOS에서는 critical alerts 포함 권한 요청만 한다', async () => {
      jest.replaceProperty(Platform, 'OS', 'ios');
      await initStationNotification();
      expect(Notifications.requestPermissionsAsync).toHaveBeenCalledWith({
        ios: {
          allowAlert: true,
          allowSound: true,
          allowCriticalAlerts: true,
        },
      });
      expect(Notifications.setNotificationChannelAsync).not.toHaveBeenCalled();
    });

    it('Android에서는 채널 생성 후 권한 요청한다', async () => {
      jest.replaceProperty(Platform, 'OS', 'android');
      (Notifications.deleteNotificationChannelAsync as jest.Mock).mockResolvedValue(undefined);
      await initStationNotification();
      expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledWith('station', {
        name: '현재 역',
        importance: Notifications.AndroidImportance.HIGH,
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      });
      expect(Notifications.deleteNotificationChannelAsync).toHaveBeenCalledWith('station-alarm');
      expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledWith('station-alarm', {
        name: '하차/환승 알림',
        importance: Notifications.AndroidImportance.MAX,
        sound: 'alarm.wav',
        enableVibrate: true,
        vibrationPattern: [0, 1000, 500, 1000],
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
        bypassDnd: true,
      });
      expect(Notifications.deleteNotificationChannelAsync).toHaveBeenCalledWith('station-alarm-silent');
      // #2158 P1 — stationPrescheduler(일반모드)가 이 채널을 재사용하므로 MAX+bypassDnd(취침용
      // 강제 알림 속성)를 제거하고 HIGH 이하로 낮춘다. Android 8+에서는 채널 속성이 고정이라
      // per-notification content.sound=false만으로는 loud를 막을 수 없다(채널 자체가 무음이어야 함).
      expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledWith('station-alarm-silent', {
        name: '하차/환승 알림 (무음)',
        importance: Notifications.AndroidImportance.HIGH,
        sound: null,
        enableVibrate: true,
        vibrationPattern: [0, 1000, 500, 1000],
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      });
      expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledWith('station-passed', {
        name: '역 도착 알림',
        importance: Notifications.AndroidImportance.DEFAULT,
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
        sound: null,
        enableVibrate: false,
      });
      expect(Notifications.requestPermissionsAsync).toHaveBeenCalledTimes(1);
    });

    it('Android에서 기존 채널 삭제 실패해도 정상 동작한다', async () => {
      jest.replaceProperty(Platform, 'OS', 'android');
      (Notifications.deleteNotificationChannelAsync as jest.Mock).mockRejectedValue(new Error('채널 없음'));
      await initStationNotification();
      expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledWith('station-alarm', expect.anything());
    });

    it('권한 요청 후 permission 카테고리 breadcrumb 추가', async () => {
      mockAddDomainBreadcrumb.mockClear();
      jest.replaceProperty(Platform, 'OS', 'ios');
      (Notifications.requestPermissionsAsync as jest.Mock).mockResolvedValueOnce({ status: 'granted' });
      await initStationNotification();
      expect(mockAddDomainBreadcrumb).toHaveBeenCalledWith('permission', 'notification', {
        status: 'granted',
      });
    });
  });

  describe('updateStationNotification (iOS - Live Activity)', () => {
    beforeEach(async () => {
      jest.replaceProperty(Platform, 'OS', 'ios');
      jest.clearAllMocks();
      mockIsLiveActivityEnabled.mockReturnValue(true);
      mockHasActiveLiveActivity.mockReturnValue(true);
      await AsyncStorage.clear();
      mockEnsureLiveActivityRegistered.mockResolvedValue(undefined);
      mockEndLiveActivityWithDeregister.mockResolvedValue(undefined);
    });

    it('#1288 — ACTIVE_TRIP_KEY가 있으면 ensureLiveActivityRegistered 경로 사용', async () => {
      await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
      await updateStationNotification(mockStation, 154);
      expect(mockEnsureLiveActivityRegistered).toHaveBeenCalledWith(
        'apns-token-abc',
        expect.objectContaining({ stationName: '시청', distanceM: 154 }),
      );
      expect(mockUpdateLiveActivity).not.toHaveBeenCalled();
    });

    // #2667 (리뷰 P1-1) — 이 함수는 BG headless JS(backgroundLocationTask)에서도 실행되고,
    // 그 인스턴스에는 HomeScreen이 mount된 적이 없어 훅으로 건 ambient 구독이 존재하지 않는다.
    // LA를 만들 수 있는 호출 직전에 여기서 직접 구독을 보장하지 않으면 그 컨텍스트에서 emit된
    // push token이 그대로 버려진다(= 이 PR이 고치려는 증상이 BG에서 그대로 재현).
    it('#2667 — trip 유무와 무관하게 LA 호출 직전에 ambient token 구독을 보장한다', async () => {
      await AsyncStorage.removeItem(ACTIVE_TRIP_KEY);
      await updateStationNotification(mockStation, 154);
      expect(mockStartAmbientLiveActivityTokenRegistration).toHaveBeenCalled();

      mockStartAmbientLiveActivityTokenRegistration.mockClear();
      await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
      await updateStationNotification(mockStation, 154);
      expect(mockStartAmbientLiveActivityTokenRegistration).toHaveBeenCalled();
    });

    it('#1288 — ensureLiveActivityRegistered 실패 시 expo-notifications fallback', async () => {
      await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
      mockEnsureLiveActivityRegistered.mockRejectedValueOnce(new Error('LA 등록 실패'));
      await updateStationNotification(mockStation, 154);
      expectNotificationContent('시청역', '1호선 · 약 154m');
    });

    describe('#2687 — LA 실패(catch) fallback content dedup', () => {
      it('연속 LA 실패로 같은 내용이 재발사 시도되면 한 번만 예약한다', async () => {
        await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
        mockEnsureLiveActivityRegistered.mockRejectedValue(new Error('LA 등록 실패'));
        await updateStationNotification(mockStation, 154);
        await updateStationNotification(mockStation, 154);
        expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
        expect(mockLogSuppressedLaFallbackContentDedup).toHaveBeenCalledWith('시청');
      });

      it('LA 비활성 fallback과 LA catch fallback이 같은 dedup 상태를 공유한다', async () => {
        // 1) LA 비활성 상태로 fallback 발사
        mockIsLiveActivityEnabled.mockReturnValue(false);
        await updateStationNotification(mockStation, 154);
        // 2) 이후 LA가 (일시) 활성으로 보였다가 update가 실패해 같은 내용으로 catch fallback 진입
        mockIsLiveActivityEnabled.mockReturnValue(true);
        mockEnsureLiveActivityRegistered.mockRejectedValueOnce(new Error('LA 등록 실패'));
        await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
        await updateStationNotification(mockStation, 154);
        expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
      });
    });

    // #2481 — backend-authority(dogfood 플래그 OFF) + backend가 이 trip의 LA push 채널을 이미
    // 쥐고 있으면(shouldSkipDeviceLiveActivityWrite=true) device는 LA content를 전혀 쓰지 않는다
    // (backend push가 단독 저자, Wave 2).
    describe('#2481 backend-authority device 쓰기 억제 게이트', () => {
      it('게이트가 true를 반환하면 ensureLiveActivityRegistered/updateLiveActivity 둘 다 호출 안 함', async () => {
        await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
        mockShouldSkipDeviceLiveActivityWrite.mockReturnValueOnce(true);
        await updateStationNotification(mockStation, 154);
        expect(mockShouldSkipDeviceLiveActivityWrite).toHaveBeenCalledWith('apns-token-abc');
        expect(mockEnsureLiveActivityRegistered).not.toHaveBeenCalled();
        expect(mockUpdateLiveActivity).not.toHaveBeenCalled();
        expect(Notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
      });

      // #2735 PR-4 — FG D1도 같은 게이트를 받는다. 이 케이스는 판정이 async(storage 읽기)여도 await로 존중된다.
      it('게이트가 비동기로 true를 resolve해도 쓰기를 막는다 (await 누락 회귀 방지)', async () => {
        await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
        mockShouldSkipDeviceLiveActivityWrite.mockResolvedValueOnce(true);
        await updateStationNotification(mockStation, 154);
        expect(mockEnsureLiveActivityRegistered).not.toHaveBeenCalled();
        expect(mockUpdateLiveActivity).not.toHaveBeenCalled();
      });

      it('침묵 뒤 device 쓰기(deviceFallback)는 sourceLabel을 싣는다 (ADR-041 결정 4)', async () => {
        await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
        mockResolveDeviceFallbackSource.mockResolvedValueOnce('deviceFallback');
        await updateStationNotification(mockStation, 154);
        expect(mockResolveDeviceFallbackSource).toHaveBeenCalledWith('apns-token-abc');
        expect(mockEnsureLiveActivityRegistered).toHaveBeenCalledWith(
          'apns-token-abc',
          expect.objectContaining({ sourceLabel: '기기 추정' }),
        );
      });

      it('[거부] 출처 판정이 없으면 sourceLabel을 붙이지 않는다', async () => {
        await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
        await updateStationNotification(mockStation, 154);
        expect(mockEnsureLiveActivityRegistered).toHaveBeenCalledWith(
          'apns-token-abc',
          expect.not.objectContaining({ sourceLabel: expect.anything() }),
        );
      });

      it('게이트가 false면(기본값) 기존처럼 ensureLiveActivityRegistered 경로로 진행한다', async () => {
        await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
        await updateStationNotification(mockStation, 154);
        expect(mockShouldSkipDeviceLiveActivityWrite).toHaveBeenCalledWith('apns-token-abc');
        expect(mockEnsureLiveActivityRegistered).toHaveBeenCalledTimes(1);
      });

      it('ACTIVE_TRIP_KEY 없을 때도 게이트에 null을 넘기고, 게이트가 false면 updateLiveActivity로 계속 진행(blank LA 방지)', async () => {
        await updateStationNotification(mockStation, 154);
        expect(mockShouldSkipDeviceLiveActivityWrite).toHaveBeenCalledWith(null);
        expect(mockUpdateLiveActivity).toHaveBeenCalledTimes(1);
      });
    });

    // #2735 PR-1 — D1(GPS 파이프라인) 쓰기 관측. 성공한 쓰기만, 두 갈래(tripToken 유/무)를 구분한다.
    describe('#2735 PR-1 la-write (D1)', () => {
      it('tripToken 있음 — 채널 경유 쓰기 성공 후 source=gps-trip, 권위 not-active로 1건', async () => {
        await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
        await updateStationNotification(mockStation, 154);
        expect(mockLogLaWrite).toHaveBeenCalledTimes(1);
        expect(mockLogLaWrite).toHaveBeenCalledWith({
          writer: 'D1',
          source: 'gps-trip',
          data: expect.objectContaining({ stationName: '시청' }),
          authority: 'not-active',
        });
      });

      it('tripToken 없음(lockless) — source=gps-lockless, 권위 n/a로 1건', async () => {
        await updateStationNotification(mockStation, 154);
        expect(mockLogLaWrite).toHaveBeenCalledTimes(1);
        expect(mockLogLaWrite).toHaveBeenCalledWith({
          writer: 'D1',
          source: 'gps-lockless',
          data: expect.objectContaining({ stationName: '시청' }),
          authority: 'n/a',
        });
      });

      it.each([
        ['권위 backend-active skip', async () => {
          await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
          mockShouldSkipDeviceLiveActivityWrite.mockReturnValueOnce(true);
        }],
        ['tripToken 분기 활성 LA 없음', async () => {
          await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
          mockHasActiveLiveActivity.mockReturnValue(false);
        }],
        ['lockless 분기 활성 LA 없음', async () => {
          mockHasActiveLiveActivity.mockReturnValue(false);
        }],
        ['채널 쓰기 실패(fallback)', async () => {
          await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
          mockEnsureLiveActivityRegistered.mockRejectedValueOnce(new Error('LA 등록 실패'));
        }],
        ['LA 비활성', async () => {
          mockIsLiveActivityEnabled.mockReturnValue(false);
        }],
      ])('쓰기가 일어나지 않으면(%s) 적재하지 않는다', async (_label, arrange) => {
        await arrange();
        await updateStationNotification(mockStation, 154);
        expect(mockLogLaWrite).not.toHaveBeenCalled();
      });
    });

    // #2806 — GPS writer(ACTIVE_TRIP_KEY 없음, lock 전 구간)가 update-only 가드 없이 native
    // updateLiveActivity를 호출하면, 활성 LA가 없을 때 native update()가 내부적으로 start()로
    // fall-through해 BG 컨텍스트에서 `Activity.request`가 throw → catch → 일반 알림 폴백 버스트로
    // 이어진다(dump la-fallback-notification×14, 전부 트립 경계). mirror 경로(#2610,
    // updateLiveActivityFromMirrorStation)엔 이미 있는 동일 가드를 이 GPS 경로에도 적용한다.
    describe('#2806 GPS writer(tripToken 없음) update-only 가드', () => {
      it('활성 LA 없으면 updateLiveActivity를 호출하지 않고 skip한다(fallback도 발사 안 함 — start-fallthrough 자체를 막는 것이 목적)', async () => {
        await AsyncStorage.removeItem(ACTIVE_TRIP_KEY);
        mockHasActiveLiveActivity.mockReturnValue(false);
        await updateStationNotification(mockStation, 154);
        expect(mockUpdateLiveActivity).not.toHaveBeenCalled();
        expect(mockStartLiveActivity).not.toHaveBeenCalled();
        expect(Notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
      });

      it('활성 LA 있으면 기존처럼 updateLiveActivity를 정상 호출한다', async () => {
        await AsyncStorage.removeItem(ACTIVE_TRIP_KEY);
        mockHasActiveLiveActivity.mockReturnValue(true);
        await updateStationNotification(mockStation, 154);
        expect(mockUpdateLiveActivity).toHaveBeenCalledTimes(1);
      });

      it('tripToken이 있어도 활성 LA가 없으면 ensureLiveActivityRegistered를 호출하지 않고 skip한다 — BG start-fallthrough 방지(#2806 잔여 절반)', async () => {
        await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
        mockHasActiveLiveActivity.mockReturnValue(false);
        await updateStationNotification(mockStation, 154);
        expect(mockEnsureLiveActivityRegistered).not.toHaveBeenCalled();
        expect(mockUpdateLiveActivity).not.toHaveBeenCalled();
        expect(Notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
      });

      // 9/30 BG 시퀀스 모사 — lock 트립(tripToken 존재) + 채널 세션은 없지만(BG headless) native
      // LA는 이미 활성(FG pre-boarding 훅이 채널 밖에서 직접 start한 세션). 이 경우 adopt 경로를
      // 타는 ensureLiveActivityRegistered로 정상 진행해야 한다 — fallback 0 + LA 갱신 경로 진입.
      it('tripToken 존재 + 활성 LA 존재(BG, 채널 세션 미등록)면 fallback 없이 ensureLiveActivityRegistered로 진행한다', async () => {
        await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');
        mockHasActiveLiveActivity.mockReturnValue(true);
        await updateStationNotification(mockStation, 154);
        expect(mockEnsureLiveActivityRegistered).toHaveBeenCalledTimes(1);
        expect(Notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
      });
    });

    it('updateLiveActivity를 호출한다', async () => {
      await updateStationNotification(mockStation, 154);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({
          stationName: '시청',
          lineName: '1호선',
          lineColorHex: '#0052A4',
          distanceM: 154,
        })
      );
      expect(mockStartLiveActivity).not.toHaveBeenCalled();
    });

    it('연속 호출 시 항상 updateLiveActivity를 호출한다', async () => {
      await updateStationNotification(mockStation, 154);
      await updateStationNotification(mockStation, 100);
      expect(mockUpdateLiveActivity).toHaveBeenCalledTimes(2);
      expect(mockStartLiveActivity).not.toHaveBeenCalled();
    });

    it('목적지 없으면 destinationName이 없다', async () => {
      await updateStationNotification(mockStation, 154);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.not.objectContaining({ destinationName: expect.anything() })
      );
    });

    it('직통 경로이면 stopsRemaining을 포함한다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, directRoute);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({
          destinationName: '성신여대입구',
          stopsRemaining: 4,
        })
      );
    });

    it('환승 경로이면 환승 정보를 포함한다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, transferRoute);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({
          destinationName: '성신여대입구',
          stopsToTransfer: 3,
          transferStationName: '동대문',
          stopsFromTransfer: 2,
        })
      );
    });

    it('multi-transfer 경로이면 두 환승 정보를 포함한다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, multiTransferRoute);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({
          destinationName: '성신여대입구',
          stopsToTransfer: 3,
          transferStationName: '잠실',
          stopsToSecondTransfer: 5,
          secondTransferStationName: '시청',
          stopsAfterLastTransfer: 4,
        })
      );
    });

    it('etaMinutes를 전달하면 Live Activity 데이터에 포함된다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, directRoute, 12);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({
          etaMinutes: 12,
        })
      );
    });

    it('isMock이 true이면 Live Activity 데이터에 포함된다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, directRoute, 12, true);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({
          etaMinutes: 12,
          isMock: true,
        })
      );
    });

    it('etaMinutes가 없으면 Live Activity 데이터에 포함되지 않는다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, directRoute);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.not.objectContaining({ etaMinutes: expect.anything() })
      );
    });

    it('목적지만 있고 경로가 없으면 destinationName만 포함한다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, null);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({ destinationName: '성신여대입구' })
      );
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.not.objectContaining({ stopsRemaining: expect.anything() })
      );
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.not.objectContaining({ stopsToTransfer: expect.anything() })
      );
    });

    it('expo-notifications를 호출하지 않는다', async () => {
      await updateStationNotification(mockStation, 154);
      expect(Notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
    });

    it('isLiveActivityEnabled가 false이면 expo-notifications로 fallback한다', async () => {
      mockIsLiveActivityEnabled.mockReturnValue(false);
      await updateStationNotification(mockStation, 154);
      expect(mockStartLiveActivity).not.toHaveBeenCalled();
      expect(mockUpdateLiveActivity).not.toHaveBeenCalled();
      expectNotificationContent('시청역', '1호선 · 약 154m');
    });

    it('updateLiveActivity 실패 시 expo-notifications로 폴백한다', async () => {
      mockUpdateLiveActivity.mockRejectedValueOnce(new Error('ActivityKit 오류'));
      await updateStationNotification(mockStation, 154);
      expectNotificationContent('시청역', '1호선 · 약 154m');
    });

    it('alarmEvent가 있으면 alarmType과 alarmStationName이 포함된다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, transferRoute, 12, false, { phaseId: 'early', type: 'transfer', stationName: '동대문', stationId: '1-029' });
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({
          alarmType: 'transfer',
          alarmStationName: '동대문',
          alarmBody: '다음 역 동대문에서 환승하세요!',
          alarmShortLabel: '환승',
        })
      );
    });

    it('alarmEvent가 destination 타입이면 alarmType이 destination이다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, directRoute, 12, false, { phaseId: 'early', type: 'destination', stationName: '강남', stationId: '2-022' });
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({
          alarmType: 'destination',
          alarmStationName: '강남',
          alarmBody: '다음 역 강남에서 하차하세요!',
          alarmShortLabel: '하차',
        })
      );
    });

    it('#3100 alarmEvent에 band가 있으면 LA alarmBody도 N역 전 문구 (오버레이·알림과 같은 키)', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, directRoute, 12, false, { phaseId: 'early', type: 'destination', stationName: '강남', band: 3, stationId: '2-022' });
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({
          alarmBody: '일어나서 하차 준비하세요',
          alarmShortLabel: '하차',
        })
      );
    });

    it('alarmEvent에 stationId가 있으면 alarmBody에 좌/우 라인이 포함되고 alarmExitSide 필드가 채워진다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, directRoute, 12, false, { phaseId: 'early', type: 'destination', stationName: '잠실', stationId: '2-016', direction: 'up' });
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({
          alarmBody: '다음 역 잠실에서 하차하세요!\n오른쪽 문으로 하차하세요\n출구가 빠른 위치에서 하차하세요',
          alarmExitSide: 'right',
        })
      );
    });

    it('alarmEvent에 stationId가 없으면 이름이 같은 역이 있어도 alarmExitSide가 빠진다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, directRoute, 12, false, { phaseId: 'early', type: 'destination', stationName: '잠실', direction: 'up' } as unknown as Parameters<typeof updateStationNotification>[6]);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.not.objectContaining({ alarmExitSide: expect.anything() })
      );
    });

    it('direct route + ETA가 있으면 routeSubtext/routeSummary/etaText/distanceText가 빌드된다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, directRoute, 12, false);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({
          routeSubtext: expect.stringContaining('도착'),
          routeSummary: expect.stringContaining('→'),
          etaText: expect.stringContaining('12'),
          etaSubtext: '소요',
          distanceText: expect.stringContaining('154'),
        })
      );
    });

    it('isMock=true면 etaSubtext가 예상으로 빌드된다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, directRoute, 12, true);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({ etaSubtext: '예상' })
      );
    });

    it('transfer route이면 routeSubtext에 환승 역명이 포함된다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, transferRoute);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({
          routeSubtext: expect.stringContaining('환승'),
          routeSummary: expect.stringContaining('환승'),
        })
      );
    });

    it('destination만 있고 route가 없으면 summaryDestinationOnly로 빌드된다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({
          routeSummary: expect.stringMatching(/^→ /),
        })
      );
    });

    it('alarmEvent가 없으면 alarmType이 포함되지 않는다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, directRoute);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.not.objectContaining({ alarmType: expect.anything() })
      );
    });

    it('source 인자 전달 시 sourceLabel을 i18n 빌드해 LA 데이터에 포함 (#327)', async () => {
      await updateStationNotification(
        mockStation,
        154,
        mockDestination,
        directRoute,
        12,
        false,
        null,
        'gpsOnly',
      );
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.objectContaining({ sourceLabel: 'GPS 추정' }),
      );
    });

    it('source 미지정 시 sourceLabel은 포함되지 않음 (호환 안전)', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, directRoute);
      expect(mockUpdateLiveActivity).toHaveBeenCalledWith(
        expect.not.objectContaining({ sourceLabel: expect.anything() }),
      );
    });
  });

  describe('updateStationNotification (Android - expo-notifications)', () => {
    beforeEach(() => {
      jest.replaceProperty(Platform, 'OS', 'android');
    });

    it('목적지 없으면 역 이름과 거리를 표시한다', async () => {
      await updateStationNotification(mockStation, 154);
      expectNotificationContent('시청역', '1호선 · 약 154m');
    });

    it('직통 경로이면 목적지와 정거장 수를 표시한다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, directRoute);
      expectNotificationContent('시청 → 성신여대입구', '1호선 · 4정거장 남음');
    });

    it('환승 경로이면 환승 정보를 표시한다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, transferRoute);
      expectNotificationContent('시청 → 성신여대입구', '3정거장 후 동대문 환승');
    });

    it('multi-transfer 경로이면 두 환승 정보를 표시한다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, multiTransferRoute);
      expectNotificationContent('시청 → 성신여대입구', '3정거장 후 잠실 환승');
    });

    it('etaMinutes가 있으면 알림 body에 소요 시간이 포함된다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, directRoute, 12);
      expectNotificationContent('시청 → 성신여대입구', '1호선 · 4정거장 남음 · 약 12분');
    });

    it('isMock이면 알림 body에 (예상) 표시가 포함된다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, directRoute, 12, true);
      expectNotificationContent('시청 → 성신여대입구', '1호선 · 4정거장 남음 · 약 12분 (예상)');
    });

    it('dismiss가 실패해도 schedule은 호출된다', async () => {
      (Notifications.dismissNotificationAsync as jest.Mock).mockRejectedValue(new Error('없음'));
      await updateStationNotification(mockStation, 154);
      expect(Notifications.scheduleNotificationAsync).toHaveBeenCalled();
    });

    it('dismiss가 schedule보다 먼저 호출된다', async () => {
      const callOrder: string[] = [];
      (Notifications.dismissNotificationAsync as jest.Mock).mockImplementation(async () => { callOrder.push('dismiss'); });
      (Notifications.scheduleNotificationAsync as jest.Mock).mockImplementation(async () => { callOrder.push('schedule'); return 'id'; });
      await updateStationNotification(mockStation, 154);
      expect(callOrder).toEqual(['dismiss', 'schedule']);
    });

    it('목적지만 있고 경로가 없으면 제목에 목적지가 표시된다', async () => {
      await updateStationNotification(mockStation, 154, mockDestination, null);
      expectNotificationContent('시청 → 성신여대입구', '1호선 · 약 154m');
    });

    it('Live Activity를 호출하지 않는다', async () => {
      await updateStationNotification(mockStation, 154);
      expect(mockStartLiveActivity).not.toHaveBeenCalled();
    });

    describe('#2817 — 역 정체성 + TTL(45s) dedup (구 #2687 content 기준에서 교체)', () => {
      afterEach(() => {
        jest.restoreAllMocks();
      });

      it('직전과 (title, body)가 완전히 동일하면 재예약하지 않는다', async () => {
        await updateStationNotification(mockStation, 154);
        await updateStationNotification(mockStation, 154);
        expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
      });

      it('같은 역이면 거리/ETA가 바뀌어도(content 변경) TTL 창 안에서는 재예약하지 않는다 — content 기준 아님, 역 정체성 기준', async () => {
        await updateStationNotification(mockStation, 154);
        await updateStationNotification(mockStation, 100);
        await updateStationNotification(mockStation, 42);
        expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
        expect(mockLogSuppressedLaFallbackContentDedup).toHaveBeenCalledWith('시청');
        expect(mockLogSuppressedLaFallbackContentDedup).toHaveBeenCalledTimes(2);
      });

      it('거부 케이스 — 다른 역이면 같은 시각이어도 억제하지 않는다', async () => {
        await updateStationNotification(mockStation, 154);
        // mockDestination을 currentStation으로 재사용 — 시청과 다른 역명.
        await updateStationNotification(mockDestination, 200);
        expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(2);
        expect(mockLogSuppressedLaFallbackContentDedup).not.toHaveBeenCalled();
        expect(mockLogFiredLaFallbackNotification).toHaveBeenNthCalledWith(1, '시청');
        expect(mockLogFiredLaFallbackNotification).toHaveBeenNthCalledWith(2, '성신여대입구');
      });

      it('거부 케이스 — TTL(45s) 경과 후에는 같은 역이라도 재발사한다', async () => {
        let now = 1_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);

        await updateStationNotification(mockStation, 154);
        now += 45_000; // TTL 정확히 도달
        await updateStationNotification(mockStation, 154);

        expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(2);
        expect(mockLogSuppressedLaFallbackContentDedup).not.toHaveBeenCalled();
        expect(mockLogFiredLaFallbackNotification).toHaveBeenCalledTimes(2);
      });

      it('TTL 경과 전(44.9s)에는 여전히 억제한다', async () => {
        let now = 1_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);

        await updateStationNotification(mockStation, 154);
        now += 44_900;
        await updateStationNotification(mockStation, 154);

        expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
        expect(mockLogSuppressedLaFallbackContentDedup).toHaveBeenCalledWith('시청');
      });

      it('flapping(a↔c) — 역이 번갈아도 각 역은 자신의 TTL 창 기준으로만 억제된다', async () => {
        await updateStationNotification(mockStation, 154); // a: 시청, 발사
        await updateStationNotification(mockDestination, 200); // c: 성신여대입구, 다른 역 → 발사
        await updateStationNotification(mockStation, 160); // a로 복귀, TTL 이내 → 억제
        expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(2);
        expect(mockLogSuppressedLaFallbackContentDedup).toHaveBeenCalledWith('시청');
        expect(mockLogSuppressedLaFallbackContentDedup).toHaveBeenCalledTimes(1);
      });

      it('발사 1건 적재 — logFiredLaFallbackNotification(stationName)', async () => {
        await updateStationNotification(mockStation, 154);
        expect(mockLogFiredLaFallbackNotification).toHaveBeenCalledWith('시청');
        expect(mockLogSuppressedLaFallbackContentDedup).not.toHaveBeenCalled();
      });

      it('억제 1건 적재 — logSuppressedLaFallbackContentDedup(stationName)', async () => {
        await updateStationNotification(mockStation, 154);
        mockLogFiredLaFallbackNotification.mockClear();
        await updateStationNotification(mockStation, 154);
        expect(mockLogSuppressedLaFallbackContentDedup).toHaveBeenCalledWith('시청');
        expect(mockLogFiredLaFallbackNotification).not.toHaveBeenCalled();
      });
    });

    describe('#2687 — 도착 시 목적지 title 분기', () => {
      it('현재역 == 목적지면 "OO역 도착" 문구를 쓴다("OO → OO" 금지)', async () => {
        const arrivedDestination: Station = { ...mockStation, id: 'other-id' };
        await updateStationNotification(mockStation, 0, arrivedDestination, makeDirectRoute(0, '1'));
        expectNotificationContent('시청역 도착', '1호선 · 0정거장 남음');
      });

      it('현재역 != 목적지면 기존처럼 "현재 → 목적지" 문구를 쓴다', async () => {
        await updateStationNotification(mockStation, 154, mockDestination, directRoute);
        expectNotificationContent('시청 → 성신여대입구', '1호선 · 4정거장 남음');
      });
    });
  });

  describe('clearStationNotification', () => {
    beforeEach(async () => {
      jest.clearAllMocks();
      await AsyncStorage.clear();
      mockEnsureLiveActivityRegistered.mockResolvedValue(undefined);
      mockEndLiveActivityWithDeregister.mockResolvedValue(undefined);
    });

    it('iOS에서 endLiveActivity를 호출하고 station-passed 알림도 해제한다', async () => {
      jest.replaceProperty(Platform, 'OS', 'ios');
      mockIsLiveActivityEnabled.mockReturnValue(true);

      await clearStationNotification();
      expect(mockEndLiveActivity).toHaveBeenCalled();
      expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith('station-passed');
    });

    // #3221 PR-4 — 종료 3곳 중 2: 안내 종료(clearStationNotification)도 탑승 LA를 닫는다.
    it('#3221 — iOS+LA 활성: 탑승 LA도 종료 (B4 clear-station-notification)', async () => {
      jest.replaceProperty(Platform, 'OS', 'ios');
      mockIsLiveActivityEnabled.mockReturnValue(true);
      mockEndBoardingActivity.mockClear();

      await clearStationNotification();
      expect(mockEndBoardingActivity).toHaveBeenCalledTimes(1);
      expect(mockEndBoardingActivity).toHaveBeenCalledWith('clear-station-notification');
    });

    it('#3221 — 여정 LA 종료가 reject해도 탑승 LA 종료는 호출된다', async () => {
      jest.replaceProperty(Platform, 'OS', 'ios');
      mockIsLiveActivityEnabled.mockReturnValue(true);
      mockEndLiveActivity.mockRejectedValueOnce(new Error('종료 실패'));
      mockEndBoardingActivity.mockClear();

      await clearStationNotification();
      expect(mockEndBoardingActivity).toHaveBeenCalledTimes(1);
    });

    it('#1288 — ACTIVE_TRIP_KEY가 있으면 endLiveActivityWithDeregister 사용', async () => {
      jest.replaceProperty(Platform, 'OS', 'ios');
      mockIsLiveActivityEnabled.mockReturnValue(true);
      await AsyncStorage.setItem(ACTIVE_TRIP_KEY, 'apns-token-abc');

      await clearStationNotification();
      expect(mockEndLiveActivityWithDeregister).toHaveBeenCalledWith('apns-token-abc');
      expect(mockEndLiveActivity).not.toHaveBeenCalled();
    });

    it('iOS에서 endLiveActivity가 실패해도 에러를 던지지 않는다', async () => {
      jest.replaceProperty(Platform, 'OS', 'ios');
      mockIsLiveActivityEnabled.mockReturnValue(true);
      mockEndLiveActivity.mockRejectedValueOnce(new Error('종료 실패'));

      await expect(clearStationNotification()).resolves.toBeUndefined();
    });

    it('station-passed dismiss 실패해도 에러를 던지지 않는다', async () => {
      jest.replaceProperty(Platform, 'OS', 'ios');
      mockIsLiveActivityEnabled.mockReturnValue(true);
      (Notifications.dismissNotificationAsync as jest.Mock).mockRejectedValue(new Error('dismiss 실패'));

      await expect(clearStationNotification()).resolves.toBeUndefined();
    });

    it('iOS에서 Live Activity 비활성화 시 dismissNotificationAsync를 호출한다', async () => {
      jest.replaceProperty(Platform, 'OS', 'ios');
      mockIsLiveActivityEnabled.mockReturnValue(false);
      await clearStationNotification();
      expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith('current-station');
      expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith('station-passed');
      expect(mockEndLiveActivity).not.toHaveBeenCalled();
    });

    it('Android에서 dismissNotificationAsync를 호출한다', async () => {
      jest.replaceProperty(Platform, 'OS', 'android');
      await clearStationNotification();
      expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith('current-station');
      expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith('station-passed');
      expect(mockEndLiveActivity).not.toHaveBeenCalled();
    });

    it('#2687 — clear 후 다음 trip 첫 발사가 이전 trip과 같은 내용이어도 dedup에 막히지 않는다', async () => {
      jest.replaceProperty(Platform, 'OS', 'android');
      await updateStationNotification(mockStation, 154);
      expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(1);

      await clearStationNotification();

      await updateStationNotification(mockStation, 154);
      expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(2);
    });
  });

  // #2067 (Phase 2-device, D1) — sendAlarmNotification 제거(알람 배너는 원격 visible push가 담당).
  // 본 함수가 감싸던 buildAlarmContent(exit side / quick hint / phase 문구 조립)는 여전히
  // alarmScheduler/tripBoundScheduler/boardingLockScheduler(#2089 대상, 이번 PR 범위 밖)가
  // 소비하므로 stationNotification.ts에 남아있다 — 아래는 그 로직을 직접 검증한다.
  describe('buildAlarmContent', () => {
    const earlyDest = { phaseId: 'early' as const, type: 'destination' as const, stationName: '강남', stationId: '2-022' };
    const earlyTransfer = { phaseId: 'early' as const, type: 'transfer' as const, stationName: '시청', stationId: '1-033' };
    const imminentDest = { phaseId: 'imminent' as const, type: 'destination' as const, stationName: '강남', stationId: '2-022' };
    const imminentTransfer = { phaseId: 'imminent' as const, type: 'transfer' as const, stationName: '시청', stationId: '1-033' };

    it('early destination이면 하차 문구를 만든다', () => {
      expect(buildAlarmContent(earlyDest)).toEqual({
        title: '하차 알림',
        body: '다음 역 강남에서 하차하세요!',
      });
    });

    it('early transfer이면 환승 문구를 만든다', () => {
      expect(buildAlarmContent(earlyTransfer)).toEqual({
        title: '환승 알림',
        body: '다음 역 시청에서 환승하세요!',
      });
    });

    it('imminent destination이면 "{역} 도착" 문구를 만든다', () => {
      expect(buildAlarmContent(imminentDest)).toEqual({
        title: '강남 도착',
        body: '이번 역에서 내리세요',
      });
    });

    it('imminent transfer이면 "{역} 환승" 문구를 만든다', () => {
      expect(buildAlarmContent(imminentTransfer)).toEqual({
        title: '시청 환승',
        body: '이번 역에서 내려 갈아타세요',
      });
    });

    // #3100 — N역 전 칸(band = 실제 남은 정거장 수). 백엔드 sleepAlarmContent와 같은 문구.
    describe('N역 전 band 문구 (#3100)', () => {
      it('early destination + band 3 → 강남 도착까지 3정거장', () => {
        expect(buildAlarmContent({ ...earlyDest, band: 3 })).toEqual({
          title: '강남 도착까지 3정거장',
          body: '일어나서 하차 준비하세요',
        });
      });

      it('early transfer + band 2 → 시청 환승까지 2정거장', () => {
        expect(buildAlarmContent({ ...earlyTransfer, band: 2 })).toEqual({
          title: '시청 환승까지 2정거장',
          body: '일어나서 환승 준비하세요',
        });
      });

      it('band 없음은 현행 1역 전 문구 그대로', () => {
        expect(buildAlarmContent(earlyDest).body).toBe('다음 역 강남에서 하차하세요!');
      });

      it('band가 있어도 좌/우 하차 라인(stationId 기반)은 그대로 덧붙는다', () => {
        const { body } = buildAlarmContent({
          phaseId: 'early',
          type: 'destination',
          stationName: '잠실',
          stationId: '2-016',
          direction: 'up',
          band: 2,
        });
        expect(body.startsWith('일어나서 하차 준비하세요')).toBe(true);
        expect(body).toContain('오른쪽 문으로 하차하세요');
      });

      it('imminent는 band와 무관하게 현행 문구 (band는 early 전용)', () => {
        expect(buildAlarmContent({ ...imminentDest, band: 3 })).toEqual({
          title: '강남 도착',
          body: '이번 역에서 내리세요',
        });
      });
    });

    describe('좌/우 하차 라인 (exitSide, stationId 기반 — #3177)', () => {
      const jamsil = { phaseId: 'early', type: 'destination', stationName: '잠실', stationId: '2-016' } as const;

      beforeEach(() => mockLogExitSideUnknownStationId.mockClear());

      it('event.stationId가 없으면 이름이 같은 역이 있어도 좌/우 라인을 추가하지 않고 unknown 로그를 남긴다', () => {
        // stationId 필수 타입이어도 런타임에 누락된 구버전 이벤트(저장분)는 좌/우 줄 없이 처리돼야 한다.
        const legacy = { ...earlyDest, stationId: undefined } as unknown as Parameters<typeof buildAlarmContent>[0];
        expect(buildAlarmContent(legacy).body).toBe('다음 역 강남에서 하차하세요!');
        expect(mockLogExitSideUnknownStationId).toHaveBeenCalledWith('강남');
      });

      it('stationId가 있으면 direction이 없어도 platformExitSide 값으로 라인이 추가된다', () => {
        // 잠실(2-016)='right' fixture. quickExit 힌트도 같이 등록돼 있어 함께 표시된다.
        expect(buildAlarmContent(jamsil).body).toBe(
          '다음 역 잠실에서 하차하세요!\n오른쪽 문으로 하차하세요\n출구가 빠른 위치에서 하차하세요',
        );
      });

      it('direction이 있어도 방향별 항목이 없으면 platformExitSide 값을 쓴다 (왕십리 2-008 left)', () => {
        expect(
          buildAlarmContent({
            phaseId: 'early',
            type: 'transfer',
            stationName: '왕십리(성동구청)',
            stationId: '2-008',
            direction: 'up',
          }).body,
        ).toBe('다음 역 왕십리(성동구청)에서 환승하세요!\n왼쪽 문으로 하차하세요\n환승이 빠른 위치에서 하차하세요');
      });

      it('stations.json에 없는 stationId는 라인을 생략하고 unknown 로그를 남긴다', () => {
        expect(buildAlarmContent({ ...jamsil, stationId: 'nope-999', stationName: '없는역' }).body).toBe(
          '다음 역 없는역에서 하차하세요!',
        );
        expect(mockLogExitSideUnknownStationId).toHaveBeenCalledWith('없는역');
      });

      it('유효한 stationId인데 데이터가 없는 역(강남 2-022)은 라인 없이 로그도 남기지 않는다', () => {
        expect(buildAlarmContent({ ...earlyDest, stationId: '2-022' }).body).toBe('다음 역 강남에서 하차하세요!');
        expect(mockLogExitSideUnknownStationId).not.toHaveBeenCalled();
      });
    });

    // 방향별 위키 확정값(platformExitSideByDirection.json, 실데이터)이 알림 본문까지 연결되는지.
    describe('방향별 위키 확정값 (platformExitSideByDirection)', () => {
      const seongsu = { phaseId: 'early', type: 'destination', stationName: '성수', stationId: '2-011' } as const;

      it.each([
        ['up', '오른쪽 문으로 하차하세요'],
        ['down', '오른쪽 문으로 하차하세요'],
      ] as const)('성수 본선 통과 %s는 %s', (direction, line) => {
        expect(buildAlarmContent({ ...seongsu, direction, trainTerminal: '왕십리' }).body).toBe(
          `다음 역 성수에서 하차하세요!\n${line}`,
        );
      });

      it.each([
        ['up', '오른쪽 문으로 하차하세요'],
        ['down', '왼쪽 문으로 하차하세요'],
      ] as const)('새절 %s는 %s', (direction, line) => {
        expect(
          buildAlarmContent({ phaseId: 'early', type: 'destination', stationName: '새절', stationId: '6-007', direction }).body,
        ).toBe(`다음 역 새절에서 하차하세요!\n${line}`);
      });

      // 성수 외선=down(2호선 규약). trainTerminal = 잠긴 열차의 종착역(Seoul bstatnNm).
      const seongsuLine = (direction: 'up' | 'down', trainTerminal?: string) =>
        buildAlarmContent({ ...seongsu, direction, ...(trainTerminal && { trainTerminal }) }).body;
      const withLine = (side: string) => `다음 역 성수에서 하차하세요!\n${side} 문으로 하차하세요`;
      const NO_LINE = '다음 역 성수에서 하차하세요!';

      it('성수 외선 당역 종착 열차는 왼쪽', () => {
        expect(seongsuLine('down', '성수')).toBe(withLine('왼쪽'));
      });

      it('성수 외선 통과 열차는 오른쪽', () => {
        expect(seongsuLine('down', '왕십리')).toBe(withLine('오른쪽'));
      });

      it('성수 내선은 종착 여부와 무관하게 통과/불명이면 오른쪽', () => {
        expect(seongsuLine('up', '건대입구')).toBe(withLine('오른쪽'));
        expect(seongsuLine('up')).toBe(withLine('오른쪽'));
      });

      it('성수 외선인데 종착역을 모르면 단정하지 않고 문 라인을 생략한다', () => {
        expect(seongsuLine('down')).toBe(NO_LINE);
      });

      it('성수 내선 당역 종착은 근거 값이 없어 문 라인을 생략한다', () => {
        expect(seongsuLine('up', '성수')).toBe(NO_LINE);
      });

      it('다른 역(새절)은 종착 정보가 있어도 기존 값 그대로', () => {
        const base = { phaseId: 'early', type: 'destination', stationName: '새절', stationId: '6-007' } as const;
        expect(buildAlarmContent({ ...base, direction: 'down', trainTerminal: '신내' }).body).toBe(
          '다음 역 새절에서 하차하세요!\n왼쪽 문으로 하차하세요',
        );
        expect(buildAlarmContent({ ...base, direction: 'down' }).body).toBe(
          '다음 역 새절에서 하차하세요!\n왼쪽 문으로 하차하세요',
        );
      });

      it('방향이 없으면 방향별 값은 쓰지 않고 문 라인을 생략한다', () => {
        expect(buildAlarmContent(seongsu).body).toBe('다음 역 성수에서 하차하세요!');
      });

      it('문장 근거 없는 방화는 방향이 있어도 문 라인을 생략한다', () => {
        expect(
          buildAlarmContent({ phaseId: 'early', type: 'destination', stationName: '방화', stationId: '5-001', direction: 'up' }).body,
        ).toBe('다음 역 방화에서 하차하세요!');
      });
    });

    describe('빠른하차 힌트 (quickExit)', () => {
      // #1504 SonarCloud dedup — quickExit 분기 매트릭스를 it.each로 통합.
      // 각 row: [label, phaseId, type, stationName, title, body, stationId?]. 좌/우 줄은 stationId 기반, 빠른하차 힌트도 stationId 기반(PR-7b).
      // 잠실/왕십리는 platformExitSide fallback fixture가 있어 좌/우 라인이 함께 붙는다.
      it.each([
        [
          '해당 역의 빠른하차 데이터가 없으면 본문에 힌트가 붙지 않는다',
          'early', 'destination', '시청',
          '하차 알림', '다음 역 시청에서 하차하세요!',
          undefined,
        ],
        [
          'destination 알람이고 데이터가 있으면 "출구가 빠른 위치" 힌트가 붙는다',
          'early', 'destination', '잠실',
          '하차 알림', '다음 역 잠실에서 하차하세요!\n오른쪽 문으로 하차하세요\n출구가 빠른 위치에서 하차하세요',
          '2-016',
        ],
        [
          'transfer 알람이고 데이터가 있으면 "환승이 빠른 위치" 힌트가 붙는다',
          'early', 'transfer', '왕십리(성동구청)',
          '환승 알림', '다음 역 왕십리(성동구청)에서 환승하세요!\n왼쪽 문으로 하차하세요\n환승이 빠른 위치에서 하차하세요',
          '2-008',
        ],
        [
          '알람 대상역이 stations.json에도 없으면 힌트 없이 본문만 표시한다',
          'early', 'destination', '없는역',
          '하차 알림', '다음 역 없는역에서 하차하세요!',
          undefined,
        ],
        [
          '정규화 fallback — 괄호 부제가 붙은 이름이어도 매칭된다',
          'imminent', 'destination', '잠실',
          '잠실 도착', '이번 역에서 내리세요\n오른쪽 문으로 하차하세요\n출구가 빠른 위치에서 하차하세요',
          '2-016',
        ],
      ] as const)('%s', (_label, phaseId, type, stationName, title, body, stationId) => {
        expect(buildAlarmContent({ phaseId, type, stationName, stationId } as Parameters<typeof buildAlarmContent>[0])).toEqual({ title, body });
      });
    });
  });

  // #2064 (Phase 1-device) — sendStationPassedNotification 제거(매역 알림 backend visible push 단일
  // 채널 전환). STATION_PASSED_CHANNEL_ID 채널 설정 자체(sound:null/enableVibrate:false, #1224)는
  // 'Android 채널 재생성' 테스트(위, refreshNotificationChannels 전체 assert)가 계속 커버한다.

  // #2069 (Phase 3) — sendTripEndedNotification(D11) 제거. B12가 원격 alert push 단일 채널이라
  // 로컬 알림 재생성이 더 이상 필요 없다. 관련 테스트 전체 제거.

  // #1224 회귀 가드 — transfer/destination 알람 채널/페이로드는 변경 없음
  describe('#1224 회귀 가드 (transfer/destination 변경 없음)', () => {
    it('ALARM_CHANNEL_ID는 sound: alarm.wav + enableVibrate: true 유지', async () => {
      jest.replaceProperty(Platform, 'OS', 'android');
      (Notifications.deleteNotificationChannelAsync as jest.Mock).mockResolvedValue(undefined);
      await initStationNotification();
      expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledWith('station-alarm', {
        name: '하차/환승 알림',
        importance: Notifications.AndroidImportance.MAX,
        sound: 'alarm.wav',
        enableVibrate: true,
        vibrationPattern: [0, 1000, 500, 1000],
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
        bypassDnd: true,
      });
    });

    it('#2158 P1 — ALARM_SILENT_CHANNEL_ID는 sound: null + importance HIGH, bypassDnd 없음(stationPrescheduler 일반모드 재사용)', async () => {
      jest.replaceProperty(Platform, 'OS', 'android');
      (Notifications.deleteNotificationChannelAsync as jest.Mock).mockResolvedValue(undefined);
      await initStationNotification();
      expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledWith('station-alarm-silent', {
        name: '하차/환승 알림 (무음)',
        importance: Notifications.AndroidImportance.HIGH,
        sound: null,
        enableVibrate: true,
        vibrationPattern: [0, 1000, 500, 1000],
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      });
    });

  });

  describe('clearAlarmNotification', () => {
    it('사운드를 정지하고 station-alarm을 dismiss한다', async () => {
      await clearAlarmNotification();
      expect(mockStopVibration).toHaveBeenCalled();
      expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith('station-alarm');
    });

    it('dismiss 실패해도 에러를 던지지 않는다', async () => {
      (Notifications.dismissNotificationAsync as jest.Mock).mockRejectedValueOnce(new Error('없음'));
      await expect(clearAlarmNotification()).resolves.toBeUndefined();
    });

    // #3379 — dismiss SSoT: FG(active)일 때만 AlarmKit 정지. BG/잠금에서 울리는 알람을 사용자 행동 없이 끄지 않는다.
    describe('#3379 AlarmKit 정지', () => {
      const original = AppState.currentState;
      const setAppState = (state: string) =>
        Object.defineProperty(AppState, 'currentState', { value: state, configurable: true, writable: true });
      afterEach(() => setAppState(original));

      it('active → stopAllAlarmKitAlarms 1회 (+ 기존 stopVibration·dismiss 유지)', async () => {
        setAppState('active');
        (stopAllAlarmKitAlarms as jest.Mock).mockClear();
        await clearAlarmNotification();
        expect(stopAllAlarmKitAlarms).toHaveBeenCalledTimes(1);
        expect(mockStopVibration).toHaveBeenCalled();
        expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith('station-alarm');
      });

      it.each(['background', 'inactive'])('%s → stopAllAlarmKitAlarms 0회 (기존 stopVibration·dismiss 유지)', async (state) => {
        setAppState(state);
        (stopAllAlarmKitAlarms as jest.Mock).mockClear();
        mockStopVibration.mockClear();
        await clearAlarmNotification();
        expect(stopAllAlarmKitAlarms).not.toHaveBeenCalled();
        expect(mockStopVibration).toHaveBeenCalled();
        expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith('station-alarm');
      });
    });
  });

  // #2379 (Phase 2-device 복원, #2067 되돌리기) — EXPO_PUBLIC_MINIMAL_ALARM 플래그 ON일 때 BG
  // pipeline이 직접 발사하는 device 로컬 transfer/destination 알람 배너.
  describe('fireLocalAlarmNotification (#2379 — #2067 sendAlarmNotification 복원)', () => {
    const earlyDest = { phaseId: 'early' as const, type: 'destination' as const, stationName: '강남', stationId: '2-022' };

    it('buildAlarmContent와 동일한 title/body로 ALARM_NOTIFICATION_ID 알림을 예약한다', async () => {
      await fireLocalAlarmNotification(earlyDest);
      expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          identifier: 'station-alarm',
          content: expect.objectContaining({
            title: '하차 알림',
            body: '다음 역 강남에서 하차하세요!',
            sound: 'alarm.wav',
          }),
        }),
      );
    });

    it('iOS에서는 interruptionLevel: timeSensitive를 부착한다', async () => {
      jest.replaceProperty(Platform, 'OS', 'ios');
      await fireLocalAlarmNotification(earlyDest);
      expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.objectContaining({ interruptionLevel: 'timeSensitive' }),
        }),
      );
    });

    it('Android에서는 ALARM_CHANNEL_ID + MAX priority를 부착한다', async () => {
      jest.replaceProperty(Platform, 'OS', 'android');
      await fireLocalAlarmNotification(earlyDest);
      expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.objectContaining({
            channelId: 'station-alarm',
            priority: Notifications.AndroidNotificationPriority.MAX,
          }),
        }),
      );
    });

    it('source가 있으면 breadcrumb에 전달한다', async () => {
      await fireLocalAlarmNotification(earlyDest, 'positionTrain');
      expect(mockAddDomainBreadcrumb).toHaveBeenCalledWith('alarm', 'fire-local', {
        type: 'destination',
        phase: 'early',
        station: '강남',
        source: 'positionTrain',
      });
    });
  });

  describe('fireFgAuxStationPassedNotification (#2122 FG 보조 발사, #2362 count/target 배선)', () => {
    beforeEach(async () => {
      await AsyncStorage.clear();
    });

    it('device token 보유 시 backend collapse-id와 동일한 identifier로 "역 도착 / N정거장 남음" 로컬 알림을 발사하고 markLocalStationFired를 stamp한다', async () => {
      await AsyncStorage.setItem(APNS_TOKEN_KEY, 'a'.repeat(64));

      await fireFgAuxStationPassedNotification('중곡', 1, 'destination', '강남', '7');

      const expectedId = buildStationNotifCollapseId('a'.repeat(64));
      expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          identifier: expectedId,
          content: expect.objectContaining({
            title: '중곡역 도착',
            body: '강남까지 1정거장 남음',
            sound: false,
          }),
          trigger: null,
        }),
      );
      expect(mockMarkLocalStationFired).toHaveBeenCalledWith('중곡', 'station-passed');
    });

    // #2822 — root RCA: 이 발사점이 data(kind)/categoryIdentifier 없이 발사돼 device가
    // "유령"(무음+kind=unknown)으로 인식하던 결함. kind='intermediate'(매역 통과, 항상 무음
    // 유지 — 회귀 안전) + stationName/line이 payload에 실려야 한다.
    it('#2822 — content.data에 kind=intermediate/stationName/line + categoryIdentifier가 실린다', async () => {
      await AsyncStorage.setItem(APNS_TOKEN_KEY, 'a'.repeat(64));

      await fireFgAuxStationPassedNotification('중곡', 1, 'destination', '강남', '7');

      expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.objectContaining({
            sound: false,
            categoryIdentifier: STATION_TRACKING_CATEGORY,
            data: { kind: 'intermediate', stationName: '중곡', line: '7' },
          }),
        }),
      );
    });

    it('targetKind=transfer 전달 시에도 동일 템플릿으로 환승역명이 대상에 채워진다', async () => {
      await AsyncStorage.setItem(APNS_TOKEN_KEY, 'c'.repeat(64));

      await fireFgAuxStationPassedNotification('중곡', 2, 'transfer', '홍대입구', '7');

      expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.objectContaining({
            body: '홍대입구 환승까지 2정거장',
          }),
        }),
      );
    });

    it('기존 동일 identifier 알림을 dismiss한 뒤 재발사한다 (scheduleNotification 공용 helper 재사용)', async () => {
      await AsyncStorage.setItem(APNS_TOKEN_KEY, 'b'.repeat(64));
      await fireFgAuxStationPassedNotification('강남', 3, 'destination', '홍대입구', '2');
      const expectedId = buildStationNotifCollapseId('b'.repeat(64));
      expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith(expectedId);
    });

    it('device token 미보유 시(등록 전) 스킵 — 알림 발사/stamp 모두 안 함, return false', async () => {
      const fired = await fireFgAuxStationPassedNotification('중곡', 1, 'destination', '강남', '1');
      expect(Notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
      expect(mockMarkLocalStationFired).not.toHaveBeenCalled();
      expect(fired).toBe(false);
    });

    // #2927 (ADR-040 2단계) — 유예 타이머의 만료 콜백이 "실제로 발사했는지"를 구분해 로그 사유
    // (device-proxy-fired)를 정확히 기록하려면 boolean 반환이 필요하다. 정상 발사(device token
    // 보유 + hasRecentLocalStationFire=false) → true.
    it('#2927 — 정상 발사 시 true를 반환한다', async () => {
      await AsyncStorage.setItem(APNS_TOKEN_KEY, 'a'.repeat(64));

      const fired = await fireFgAuxStationPassedNotification('중곡', 1, 'destination', '강남', '7');

      expect(fired).toBe(true);
    });

    // #2927 — backend push가 먼저 표시됐다면(#2902 양방향 가드, hasRecentLocalStationFire=true)
    // 발사하지 않고 false를 반환한다 — 유예 타이머 만료 콜백이 이 값으로 "스킵됨"을 구분해
    // device-proxy-fired를 오기록하지 않는다(ⓑ 과발사 0 + 측정 정확도).
    it('#2927 — hasRecentLocalStationFire=true(backend 선표시)면 발사 skip + false를 반환한다', async () => {
      await AsyncStorage.setItem(APNS_TOKEN_KEY, 'a'.repeat(64));
      mockHasRecentLocalStationFire.mockResolvedValueOnce(true);

      const fired = await fireFgAuxStationPassedNotification('중곡', 1, 'destination', '강남', '7');

      expect(Notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
      expect(mockMarkLocalStationFired).not.toHaveBeenCalled();
      expect(fired).toBe(false);
    });
  });

  describe('buildStationPassedContent (#2362 — 역 도착 + N정거장 남음)', () => {
    afterEach(async () => {
      await i18next.changeLanguage('ko');
    });

    // 강남/중곡 모두 stations.json에 동일 노선 중복 항목이 있어도 nameEn/nameJa/nameHanja가
    // 일치하는 안정적 실역명 — 4개 locale × count 단수/복수(destination target).
    it.each([
      ['ko', 1, '강남까지 1정거장 남음'],
      ['ko', 3, '강남까지 3정거장 남음'],
      ['en', 1, '1 stop to Gangnam'],
      ['en', 3, '3 stops to Gangnam'],
      ['ja', 1, 'カンナムまで残り1駅'],
      ['ja', 3, 'カンナムまで残り3駅'],
      ['zh', 1, '距江南还有1站'],
      ['zh', 3, '距江南还有3站'],
    ])('locale=%s, count=%s(destination target) → %s', async (lang, count, expectedBody) => {
      await i18next.changeLanguage(lang);
      const { body } = buildStationPassedContent('중곡', count as number, 'destination', '강남');
      expect(body).toBe(expectedBody);
    });

    // 환승 전(targetKind='transfer')도 환승 전용 템플릿(#3223 후속) — 대상만 환승역명으로 바뀐다.
    it.each([
      ['ko', '홍대입구 환승까지 2정거장'],
      ['en', '2 stops to transfer at Hongik Univ.'],
    ])('locale=%s, 환승 전(targetKind=transfer) → %s', async (lang, expectedBody) => {
      await i18next.changeLanguage(lang);
      const { body } = buildStationPassedContent('중곡', 2, 'transfer', '홍대입구');
      expect(body).toBe(expectedBody);
    });

    it('title은 targetKind와 무관하게 "{{역}}역 도착" 고정', () => {
      const { title } = buildStationPassedContent('중곡', 1, 'destination', '강남');
      expect(title).toBe('중곡역 도착');
    });
  });

  describe('widget storage 연동', () => {
    beforeEach(() => {
      jest.replaceProperty(Platform, 'OS', 'ios');
      mockSaveStationToWidget.mockResolvedValue(undefined);
      mockClearWidgetStation.mockResolvedValue(undefined);
    });

    it('updateStationNotification은 saveStationToWidget을 호출하지 않는다 (#1079)', async () => {
      // 위젯 갱신은 useWidgetMirror가 직접 담당. updateStationNotification은 LA/알림만 담당.
      await updateStationNotification(mockStation, 250);
      expect(mockSaveStationToWidget).not.toHaveBeenCalled();
    });

    it('clearStationNotification은 위젯을 비우지 않는다 (#1094)', async () => {
      // 위젯 lifecycle은 HomeScreen mirror effect가 담당. destination이 사라져도
      // 사용자가 역 근처에 있는 동안 위젯이 "감지 중"으로 깜빡이는 회귀를 막기 위함.
      await clearStationNotification();
      expect(mockClearWidgetStation).not.toHaveBeenCalled();
    });
  });

  describe('source 라벨 자백 (#327)', () => {
    const earlyDest = { phaseId: 'early' as const, type: 'destination' as const, stationName: '강남', stationId: '2-022' };
    const baseBody = '다음 역 강남에서 하차하세요!';

    // 자백 대상(gpsOnly/uncertain)만 라벨 부착. positionTrain/routeProgress는 정상 신뢰 케이스라 생략.
    it.each([
      ['gpsOnly', 'GPS 추정'],
      ['uncertain', '위치 확인 중'],
    ] as const)('buildAlarmContent source=%s → body 끝에 "%s" 부착 (자백 대상)', (source, label) => {
      expect(buildAlarmContent(earlyDest, source).body).toBe(`${baseBody} · ${label}`);
    });

    it.each<['positionTrain' | 'routeProgress' | undefined]>([
      ['positionTrain'],
      ['routeProgress'],
      [undefined],
    ])('buildAlarmContent source=%s → 라벨 부착 안 함 (정상 케이스 노이즈 회피)', (source) => {
      expect(buildAlarmContent(earlyDest, source).body).toBe(baseBody);
    });

    it.each([
      ['uncertain' as const, `${baseBody} · 위치 확인 중`],
      ['routeProgress' as const, baseBody],
      [undefined, baseBody],
    ])('buildAlarmContent source=%s → body=%s', (source, expectedBody) => {
      const { body } = buildAlarmContent(earlyDest, source);
      expect(body).toBe(expectedBody);
    });
  });

  describe('buildLiveActivityData 갈아탈 노선 필드 (#3221 PR-5 시안 일치)', () => {
    it('transfer route: nextLineName/nextLineColorHex = toLine 노선', () => {
      const data = buildLiveActivityData(mockStation, 154, mockDestination, transferRoute);
      expect(data.nextLineName).toBe('4호선');
      expect(data.nextLineColorHex).toBe('#00A2D1');
    });

    it('multi-transfer: 첫 환승의 toLine', () => {
      const data = buildLiveActivityData(mockStation, 154, mockDestination, multiTransferRoute);
      expect(data.nextLineName).toBe('2호선');
      expect(data.nextLineColorHex).toBe('#009D3E');
    });

    it('direct route / route 없음: 생략 (다음 역·방면은 앵커 route로 알 수 없어 생략)', () => {
      const direct = buildLiveActivityData(mockStation, 154, mockDestination, directRoute);
      expect(direct.nextLineName).toBeUndefined();
      expect(direct.nextLineColorHex).toBeUndefined();
      expect(direct.nextStationName).toBeUndefined();
      expect(buildLiveActivityData(mockStation, 154).nextLineName).toBeUndefined();
    });
  });

  describe('buildLiveActivityData journeyFields (#3221 — 기기 여정 LA 진행 막대·다음 역)', () => {
    const journeyFields = {
      etaMinutes: 19,
      legStopsTotal: 4,
      nextLegStopsTotal: 2,
      nextLineColorHex: '#009D3E',
      nextStationName: '중곡',
      nextLineName: '2호선',
      nextLineDirection: '성수',
    };

    it('journeyFields를 content에 그대로 싣는다(etaMinutes 제외 필드)', () => {
      const data = buildLiveActivityData(mockStation, 0, mockDestination, directRoute, undefined, false, null, undefined, null, journeyFields);
      expect(data).toEqual(expect.objectContaining({
        legStopsTotal: 4,
        nextLegStopsTotal: 2,
        nextLineColorHex: '#009D3E',
        nextStationName: '중곡',
        nextLineName: '2호선',
        nextLineDirection: '성수',
      }));
    });

    it('etaMinutes 인자가 없으면 journeyFields.etaMinutes로 etaMinutes/etaText를 채운다', () => {
      const data = buildLiveActivityData(mockStation, 0, mockDestination, directRoute, null, false, null, undefined, null, journeyFields);
      expect(data.etaMinutes).toBe(19);
      expect(data.etaText).toBeTruthy();
    });

    it('etaMinutes 인자가 있으면(실시간 ETA) 그것이 이긴다', () => {
      const data = buildLiveActivityData(mockStation, 0, mockDestination, directRoute, 7, false, null, undefined, null, journeyFields);
      expect(data.etaMinutes).toBe(7);
    });

    it('journeyFields 미전달/null: 해당 필드를 만들지 않는다(구 동작)', () => {
      const data = buildLiveActivityData(mockStation, 0, mockDestination, directRoute, null, false, null, undefined, null, null);
      expect(data.legStopsTotal).toBeUndefined();
      expect(data.nextStationName).toBeUndefined();
      expect(data.etaMinutes).toBeUndefined();
    });
  });

  describe('buildLiveActivityData boardingPrompt 필드 (#2434 — LA interactive piece ①)', () => {
    it('boardingPrompt 미전달 시 boarding* 필드가 undefined (기존 동작 그대로)', () => {
      const data = buildLiveActivityData(mockStation, 154);
      expect(data.boardingPhase).toBeUndefined();
      expect(data.boardingPromptTripToken).toBeUndefined();
      expect(data.boardingPromptOriginStation).toBeUndefined();
      expect(data.boardingPromptLine).toBeUndefined();
    });

    it('boardingPrompt=null 전달 시에도 boarding* 필드가 undefined', () => {
      const data = buildLiveActivityData(
        mockStation,
        154,
        null,
        null,
        null,
        false,
        null,
        undefined,
        null,
      );
      expect(data.boardingPhase).toBeUndefined();
      expect(data.boardingPromptTripToken).toBeUndefined();
      expect(data.boardingPromptOriginStation).toBeUndefined();
      expect(data.boardingPromptLine).toBeUndefined();
    });

    it('boardingPrompt 전달 시 4개 필드를 그대로 직렬화한다', () => {
      const data = buildLiveActivityData(
        mockStation,
        154,
        null,
        null,
        null,
        false,
        null,
        undefined,
        {
          phase: 'pre-boarding',
          tripToken: 'trip-abc',
          originStation: '시청',
          line: '1',
        },
      );
      expect(data.boardingPhase).toBe('pre-boarding');
      expect(data.boardingPromptTripToken).toBe('trip-abc');
      expect(data.boardingPromptOriginStation).toBe('시청');
      expect(data.boardingPromptLine).toBe('1');
    });

    it.each(['pre-boarding', 'boarded', 'hop-end', 'arrival'] as const)(
      'phase=%s 단독 전달도 정상 직렬화',
      (phase) => {
        const data = buildLiveActivityData(mockStation, 154, null, null, null, false, null, undefined, {
          phase,
        });
        expect(data.boardingPhase).toBe(phase);
        expect(data.boardingPromptTripToken).toBeUndefined();
      },
    );

    it('기존 호출자(source까지만 전달)는 시그니처가 안 깨진다', () => {
      const data = buildLiveActivityData(mockStation, 154, null, null, null, false, null, 'gpsOnly');
      expect(data.stationName).toBe('시청');
      expect(data.boardingPhase).toBeUndefined();
    });
  });
});
