/**
 * AlarmLocalAuthority (#2067, Phase 2-device) — 로컬 알람 경로(TTS/진동)의 단일 진입점.
 *
 * #3373 (2026-11-26 개정) — 취침 알람은 기기가 직접 울린다: companion 수신 시 로컬 배너+소리 알림을 게시한다
 * (아래 `postCompanionBanner`). 서버 visible alert가 BG에서 표시되지 않은 11/24 실사례 이후 "알람은 기기가 보장"으로 바뀌었다.
 * 아래 "배너 없음" 서술은 #2067 시점의 것이며 이 개정으로 취침 1역 전(N역 전) 알람에 한해 대체됐다.
 *
 * 배경: 알람 배너(visible)는 원격(Phase 2-backend)이 주 채널을 담당하므로, device는 배너를
 * 생성하지 않는다. 남는 로컬 역할은 "앱이 깨어있을 때 TTS/진동으로 소리를 보강"뿐이다
 * (PR #2067 comment — 원격 alarm visible push는 FG에서 `shouldPlaySound`가
 * `identifier === ALARM_NOTIFICATION_ID`일 때만 true라 auto-gen identifier인 원격 push는
 * FG에서 무음. companion 수신 시 TTS+진동으로 소리를 보장한다).
 *
 * 정책 gate: sleepMode가 켜져 있을 때만 동작한다 — 스펙상 알람은 취침모드 전용.
 * dedup: AsyncStorage 기반 persisted ledger (TTL 1h) — silentPushTask의 기존 in-memory Set과
 * 달리 앱 재시작(cold-launch) 후에도 dedup 상태가 살아남는다.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import {
  ALARM_LOCAL_LEDGER_KEY,
  SLEEP_MODE_KEY,
  ALLOW_SPEAKER_KEY,
} from '../../../shared/constants/storageKeys';
import { vibrateAlarm } from './alarmSound';
import { speakAlarm } from './tts';
import { createLogger } from '../../../shared/utils/logger';
import { ALARM_SOUND_FILE } from '../../../shared/constants/alarmSoundFile';
import { ALARM_NOTIFICATION_ID, ALARM_CHANNEL_ID, iosTimeSensitiveOption } from './stationNotification';
import { SLEEP_ALARM_MIN_STOPS_BEFORE } from '../../../shared/constants/sleepAlarm';
import { sleepAlarmSuffix } from '../../../shared/utils/sleepAlarmCells';
import type { CompanionOverlayFields } from './pendingSleepAlarmOverlay';
import {
  scheduleAlarmKitNow,
  stopAllAlarmKitAlarms,
  type CompanionAlarmKitStatus,
} from '../../../shared/infra/alarmKit/alarmKit';

const logger = createLogger('AlarmLocalAuthority');

/** ledger entry TTL — 1시간. trip 하나가 이보다 길게 이어지는 경우는 드물다. */
export const ALARM_LOCAL_LEDGER_TTL_MS = 60 * 60 * 1000;

export type AlarmLocalKind = 'transfer' | 'destination';

/**
 * 결정적 identifier 생성기 — `alarm-<tripToken>-<station>-<kind>[-s<remaining>]`.
 * ledger dedup key로 사용된다. #2089(안전망)의 OS 예약 identifier도 같은 규칙을 재사용한다.
 *
 * #3100 — `remaining`(타깃까지 실제 남은 정거장 수)이 기본 칸(1역 전)이 아니면 `-s{N}` 접미를 붙여
 * 칸마다 별개 id로 만든다(3역 전 → 2역 전 → 1역 전이 서로 dedup되지 않는다). 기본 칸은 기존 id 그대로.
 */
export function buildAlarmLocalId(
  tripToken: string,
  station: string,
  kind: AlarmLocalKind,
  remaining: number = SLEEP_ALARM_MIN_STOPS_BEFORE,
): string {
  const suffix = sleepAlarmSuffix(remaining);
  const base = `alarm-${tripToken}-${station}-${kind}`;
  return suffix ? `${base}-${suffix}` : base;
}

interface AlarmLocalLedgerEntry {
  id: string;
  firedAt: number;
}

async function readLedger(): Promise<AlarmLocalLedgerEntry[]> {
  try {
    const raw = await AsyncStorage.getItem(ALARM_LOCAL_LEDGER_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is AlarmLocalLedgerEntry =>
        typeof e === 'object' &&
        e !== null &&
        typeof (e as AlarmLocalLedgerEntry).id === 'string' &&
        typeof (e as AlarmLocalLedgerEntry).firedAt === 'number',
    );
  } catch {
    return [];
  }
}

async function writeLedger(entries: AlarmLocalLedgerEntry[]): Promise<void> {
  try {
    await AsyncStorage.setItem(ALARM_LOCAL_LEDGER_KEY, JSON.stringify(entries));
  } catch (e) {
    logger.error('ledger write 실패:', e);
  }
}

function pruneExpired(
  entries: AlarmLocalLedgerEntry[],
  now: number,
): AlarmLocalLedgerEntry[] {
  return entries.filter((e) => now - e.firedAt < ALARM_LOCAL_LEDGER_TTL_MS);
}

/** ledger에 id가 이미 존재하는지(만료되지 않은 항목만) 확인. */
export async function hasFiredLocally(id: string, now: number = Date.now()): Promise<boolean> {
  const entries = pruneExpired(await readLedger(), now);
  return entries.some((e) => e.id === id);
}

async function markFiredLocally(id: string, now: number = Date.now()): Promise<void> {
  const entries = pruneExpired(await readLedger(), now);
  entries.push({ id, firedAt: now });
  await writeLedger(entries);
}

/**
 * sleepMode 값을 storage에서 직접 읽는다(Zustand hydration 무관 — BG task 컨텍스트에서도
 * 안전). #2089 리뷰 P1-1 — `silentPushTask.applyReschedule`도 동일 정책 게이트가 필요해
 * export.
 */
export async function readSleepMode(): Promise<boolean> {
  try {
    const raw = await AsyncStorage.getItem(SLEEP_MODE_KEY);
    if (!raw) return false;
    return JSON.parse(raw) === true;
  } catch {
    return false;
  }
}

/**
 * 사용자 설정(허용 스피커) 값 읽기. 저장값 부재/파싱 실패는 true(허용)로 보수적 fallback —
 * 기존 sendAlarmNotification의 `allowSpeaker = true` 기본값과 동일 semantics를 보존한다.
 */
async function readAllowSpeaker(): Promise<boolean> {
  try {
    const raw = await AsyncStorage.getItem(ALLOW_SPEAKER_KEY);
    if (!raw) return true;
    return JSON.parse(raw) === true;
  } catch {
    return true;
  }
}

export interface FireCompanionAlarmParams {
  tripToken: string;
  station: string;
  kind: AlarmLocalKind;
  /** #3373 — 로컬 배너 title(payload title, 없으면 호출자가 buildAlarmContent fallback). */
  title: string;
  /** TTS로 읽을 본문이자 로컬 배너 body. */
  body: string;
  /** #3100 — 타깃까지 실제 남은 정거장 수. 미지정 = 기본 칸(1역 전). 원장 키에 칸으로 들어간다. */
  remaining?: number;
  /** #3377 — 로컬 배너 `content.data`로 실을 오버레이 재구성 정보(저장 이벤트가 없을 때 탭으로 알람 화면을 재생). */
  overlay?: CompanionOverlayFields;
  /**
   * #3379 — 수신 시점 AppState가 active인가. FG면 AlarmKit 호출 0회(기존 오버레이+소리가 이미 있다).
   * BG/잠금이면 AlarmKit 즉시 등록을 시도한다.
   */
  isForeground: boolean;
}

export type FireCompanionAlarmSkipReason = 'not-sleep-mode' | 'dedup';

export interface FireCompanionAlarmResult {
  fired: boolean;
  reason?: FireCompanionAlarmSkipReason;
  /** #3373 — fired일 때만: 로컬 배너 게시 성공 여부(관측 — alarmLog/ack). */
  bannerPosted?: boolean;
  /** #3379 — fired일 때만: AlarmKit 상태(관측 — alarmLog reason `alarmkit-<status>`). */
  alarmKit?: CompanionAlarmKitStatus;
}

/**
 * #3373 — 취침 알람 로컬 배너를 즉시 게시한다. identifier=`ALARM_NOTIFICATION_ID`라 FG 핸들러가 `isAlarm`으로 판정해 소리를 재생하고
 * 이전 로컬 알람을 교체한다(동시 1건). 게시 직후, 서버가 같은 `sleepAlarmContent`로 보낸 원격 alert(title·body 동일)가 이미 표시돼 있으면
 * 중복을 dismiss한다. 원격이 아직 도착 전이면 2건 표시 가능 — 허용(miss보다 중복이 낫다, ADR-010). 게시 실패는 삼키고 false를 돌려준다
 * (진동/TTS와 원격 alert가 남아 있다). #3379 — AlarmKit이 울리는 경우 `withSound=false`: 배너는 유지(탭→오버레이 재생 #3378)하되 소리는 AlarmKit이 낸다.
 */
async function postCompanionBanner(
  title: string,
  body: string,
  overlay: CompanionOverlayFields | undefined,
  withSound: boolean,
): Promise<boolean> {
  try {
    await Notifications.scheduleNotificationAsync({
      identifier: ALARM_NOTIFICATION_ID,
      content: {
        title,
        body,
        ...(withSound && { sound: ALARM_SOUND_FILE }),
        ...(overlay && { data: { ...overlay } }),
        ...(Platform.OS === 'android' && {
          channelId: ALARM_CHANNEL_ID,
          priority: Notifications.AndroidNotificationPriority.MAX,
        }),
        ...iosTimeSensitiveOption(),
      },
      trigger: null,
    });
  } catch (e) {
    logger.error('companion 로컬 배너 게시 실패:', e);
    return false;
  }
  try {
    const presented = await Notifications.getPresentedNotificationsAsync();
    const duplicates = presented.filter(({ request }) => {
      const { identifier, content } = request;
      return identifier !== ALARM_NOTIFICATION_ID && content.title === title && content.body === body;
    });
    await Promise.allSettled(duplicates.map(({ request }) => Notifications.dismissNotificationAsync(request.identifier)));
  } catch (e) {
    logger.warn('companion 원격 중복 dismiss 실패(무시):', e);
  }
  return true;
}

/**
 * #3379 — BG/잠금이면 앞 칸 AlarmKit 알람을 끄고(동시 최대 1개) 지금+1초 알람을 등록한다. FG는 호출 0회.
 * 칸마다 ledger가 따로 통과하므로 stop→schedule이 칸마다 1쌍 일어난다.
 */
async function tryAlarmKit(title: string, isForeground: boolean): Promise<CompanionAlarmKitStatus> {
  if (isForeground) return 'foreground-skip';
  await stopAllAlarmKitAlarms();
  return scheduleAlarmKitNow(title);
}

/**
 * companion silent push(kind `sleep-alarm-companion`) 수신 시 호출되는 단일 진입점.
 *
 * 절차:
 *   1. sleepMode gate — off면 skip (일반 모드는 로컬 알람 0건 정책).
 *   2. ledger dedup — 이미 발사된 id면 skip (backend retry 등으로 인한 중복 방지).
 *   3. ledger 등록 → vibrateAlarm(repeat, 항상) + speakAlarm(사용자 allowSpeaker 설정 반영) +
 *      로컬 배너+소리 게시(#3373, `postCompanionBanner`).
 *      #3379 — BG/잠금에서 AlarmKit 등록이 성공('scheduled')하면 진동·TTS·배너 소리는 생략(AlarmKit이 울린다).
 *
 * speakAlarm은 `sleepMode: false`로 호출한다 — tts.ts의 게이트 의미가 "실제 기기 취침 여부"가
 * 아니라 "이 경로가 TTS를 원하는가"이기 때문(sendAlarmNotification 관례: sleepMode=true일 때
 * 원래는 loud alarm.wav가 대신 소리를 낸다). companion 경로는 배너/사운드가 없으므로 TTS가
 * 유일한 음성 신호이며, `allowSpeaker`(사용자 설정)만 그대로 반영한다 — 진동은 allowSpeaker
 * 무관하게 항상 발생(#2067 리뷰 P1: 하드코딩된 true로 인해 사용자가 스피커를 껐어도 TTS가
 * 계속 나가던 dead toggle 회귀 차단).
 */
export async function fireCompanionAlarm(
  params: FireCompanionAlarmParams,
): Promise<FireCompanionAlarmResult> {
  const sleepMode = await readSleepMode();
  if (!sleepMode) {
    return { fired: false, reason: 'not-sleep-mode' };
  }

  const id = buildAlarmLocalId(params.tripToken, params.station, params.kind, params.remaining);
  if (await hasFiredLocally(id)) {
    return { fired: false, reason: 'dedup' };
  }

  await markFiredLocally(id);
  const alarmKit = await tryAlarmKit(params.title, params.isForeground);
  const alarmKitRinging = alarmKit === 'scheduled';
  if (!alarmKitRinging) {
    const allowSpeaker = await readAllowSpeaker();
    vibrateAlarm(true);
    speakAlarm(params.body, { sleepMode: false, allowSpeaker });
  }
  const bannerPosted = await postCompanionBanner(params.title, params.body, params.overlay, !alarmKitRinging);
  logger.info(`companion alarm fired: id=${id} bannerPosted=${bannerPosted} alarmKit=${alarmKit}`);
  return { fired: true, bannerPosted, alarmKit };
}

/** 테스트 전용 — ledger를 비운다. production 코드에서는 호출하지 않는다. */
export async function __resetAlarmLocalLedgerForTest(): Promise<void> {
  await AsyncStorage.removeItem(ALARM_LOCAL_LEDGER_KEY);
}
