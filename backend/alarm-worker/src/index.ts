/**
 * Cloudflare Worker entrypoint — Hono 라우터 + scheduled 핸들러.
 *
 * Routes:
 *   POST   /trips            트립 등록 (body: Trip 일부)
 *   DELETE /trips/:token     트립 해제
 *   POST   /push/ack         silent push 처리 결과 ACK (#566 P2a)
 *   GET    /health           헬스체크
 *
 * scheduled():
 *   cron every 1 min — 활성 트립 폴링 + 알람 발사
 */

import { Hono, type Context } from 'hono';
import { AUTO_PROMPT_DEDUP_WINDOW_MS } from './autoLock';
// #2655 — 역명 정규화(#1410/#2566 drift 흡수). scheduled.ts의 transfer anchor 비교와 동일 함수를
// 써야 "sync가 stamp한 역명"과 "cron이 advance하는 waypoint 역명"이 조용히 어긋나지 않는다.
import { normalizeStationName } from '../../../src/shared/utils/normalizeStationName';
import { normalizeSleepAlarmConfig } from '../../../src/shared/utils/sleepAlarmCells';
import { findStationById } from '../../../src/shared/utils/stationLookup';
import { isTrainSeenAtAnchor, loadAnchorDepartures, loadTrainPosition } from './anchorDeparturesQuery';
import { planPromotionFastForward } from './anchorDepartures';
import {
  attemptBoardingAnchorResolution,
  buildLockFromKnownTrainCode,
  resolveActiveLegOrigin,
  type BoardingResolveNoneReason,
  type BoardingResolveOutcome,
  type BoardingResolveTier,
} from './boardingAnchorResolver';
import {
  isNearOrigin,
  markPromptFired,
  markPromptSilenced,
  mergeOriginPromptWindow,
  shouldStampOriginProximity,
} from './boardingPrompt';
import {
  recordBoardingPromptOutcome,
  validateBoardingPromptOutcome,
} from './boardingPromptOutcome';
import { stampPushActivity } from './cronIdleGate';
import { stampDeviceContact } from './deviceContact';
import { markTripRegistered } from './activeTripsGate';
import { runFallbackPushes } from './fallback';
import { runRetryPushes } from './retryPushes';
import {
  checkRateLimit,
  feedbackKey,
  generateFeedbackId,
  processDiagnostics,
  storeFeedback,
  storeFeedbackDiagnostics,
  validateFeedback,
  type FeedbackDiagnosticsMeta,
} from './feedback';
import {
  dayStartFromIsoDate,
  FEEDBACK_ENTRY_KEY_PATTERN,
  getFeedbackDetail,
  getFeedbackStats,
  isoDateUtc,
  listFeedback,
  maybeRunDailyFeedbackStats,
  toCsv,
} from './feedbackAdmin';
import { evaluateAndMaybeAlert } from './recallAlerts';
import { maybeRunTripMetricsRegressionScan } from './tripMetricsRegressionScan';
import {
  cleanupTripWithLa,
  type LiveActivityDeps,
  type LiveActivityStats,
} from './liveActivity';
import { ackPending, stampReceived } from './pendingPushes';
import { computePushAckStats } from './pushAckStats';
import { computeAlarmLogStats } from './alarmLogStats';
import { computeBaselineCheck } from './baselineCheck';
import {
  ARCH_FLAG_DEFAULT,
  type ArchFlagValue,
  getArchFlag,
  isArchFlagValue,
  setArchFlag,
} from './archFlag';
import {
  getKillSwitch,
  isKillSwitchKey,
  isKillSwitchValue,
  KILL_SWITCH_DEFAULT,
  setKillSwitch,
} from './killSwitch';
import { getTripDoFlag, TRIP_DO_FLAG_DEFAULT } from './tripDoFlag';
import {
  applyLockResult,
  applyProgressResult,
  CellUnavailableError,
  fetchCells,
  isProgressStage,
  readCellStage,
  runLaOp,
  runLockOp,
  runProgressOp,
  seedCells,
} from './tripDoCells';
import { pickApnsHost, type SendClaim } from './apnsHost';
import { sendSleepAlarmCompanionPush } from './apns';
import { persistProgressStamps } from './cronProgressCell';
import type { StampChange } from './cronLockCell';
import { applyLaCell } from './laCellOps';
import { burstSessionCreatedAt, lockLegKey, type LockOpResult } from './lockOps';
import { appendPositionPoint } from './positionSeries';
import { appendAccelSample, isAccelSummary } from './accelSeries';
import { updateSsotMotion } from './motionState';
import { writeMetric } from './analytics';
import { deleteProgress } from './progress';
import { SeoulArrivalClient } from './seoul';
import { isTransferOrDestination } from './transferDestinationGate';
import {
  advanceBoardingLockWaypoint,
  completeWaypointAdvance,
  createEmptyScheduledStats,
  fireSyncConsumedPrecedingAlarms,
  selectConsumedPrecedingAlarmPairs,
  type SleepAlarmSyncSource,
  fireSyncSkippedStationPasses,
  fireSyncObservedTransferDestination,
  isBoardingLockActive,
  isLockActiveForLeg,
  capLocklessSyncAdvance,
  isLocklessTransferBoundaryObservation,
  isLocklessForSync,
  capLockSyncAdvance,
  maybeFireHopEndPrompt,
  runMidCycleFireOnly,
  runScheduled,
  toSilentPushSsot,
  type MidCycleTripSnapshot,
  type ScheduledDeps,
} from './scheduled';
import {
  MID_CYCLE_MIN_REMAINING_MS,
  MID_CYCLE_OFFSET_MS,
  MID_CYCLE_START_GUARD_MS,
} from './cronConstants';
import {
  createSeoulCaptureRecorder,
  flushSeoulCapture,
  buildSeoulCaptureKey,
  type SeoulCaptureRecorder,
  type SeoulCaptureCycle,
} from './seoulCapture';
import { parseSeoulCaptureRangeQuery, listSeoulCaptureKeys } from './seoulCaptureKeys';
import * as Sentry from '@sentry/cloudflare';
import {
  addValidateRejectBreadcrumb,
  captureBackendException,
  hashTripToken,
  sentryInit,
  sentryOptions,
} from './sentry';
import { recordTripEvent,
  recordLockAttached,
  type LaTokenRegisterOutcome,
  type TripRegisterOutcome,
} from './tripEventLog';
import {
  recordRecallUpload,
  validateRecallUpload,
} from './recallTelemetry';
import {
  MAX_DUMP_ENTRIES,
  readSignalDump,
  storeSignalDump,
  validateSignalDumpUpload,
} from './rawSignalDump';
import {
  storeAlarmLogForward,
  validateAlarmLogForward,
} from './alarmLogForward';
import { MIN_RECALL_RATIO_THRESHOLD, RECALL_THRESHOLD_CRITICAL } from './metrics';
import { RECALL_DATASET, RECALL_OPS_PAGE_URL, RECALL_QUERIES } from './recallQueries';
import {
  recordPrescheduledUpload,
  validatePrescheduledUpload,
} from './prescheduledTelemetry';
import {
  recordServerProgressUpload,
  validateServerProgressUpload,
} from './serverProgressTelemetry';
import {
  recordDeltaVsEstimatorUpload,
  validateDeltaVsEstimatorUpload,
} from './deltaVsEstimatorTelemetry';
import {
  tokenPrefix,
  validateTelemetryUpload,
  writeTelemetryDataPoints,
} from './telemetry';
import {
  KNOWN_REGRESSION_IDS,
  incrementRegressionCounters,
  readRegressionCounters,
  validateRegressionUpload,
  writeRegressionDataPoints,
} from './regressionTelemetry';
import { CRON_READ_CACHE_TTL_SEC, KV_MIN_CACHE_TTL_SEC } from './kvConsistency';
import { deleteSsot, readSsot, reanchorSsotToLock, writeSsot } from './tripPositionSsot';
import { appendUnique } from './advanceTripPosition';
import {
  computeObservabilityMetrics,
  readLastSuccessfulMetrics,
  readObservabilityMetrics,
  tryStoreObservabilityMetrics,
} from './observabilityMetrics';
import {
  accumulateBoardingPromptCounters,
  readBoardingPromptCounters,
} from './boardingPromptCounterAccumulator';
import {
  currentBoardingLegKey,
  getDeviceTripIndex,
  getTrip,
  hasBoardingResponseForCurrentLeg,
  isLegAnchorMatch,
  isRouteProgressRelation,
  putDeviceTripIndex,
  putTrip,
  resetTripStateForNewRoute,
  waypointSignatureKey,
  withTripRegisterLock,
} from './trips';
import {
  preservesIncomingTransfers,
  inferWaypointsFromOriginAndDestination,
  transferWaypointKeys,
} from './dijkstraRoute';
import { checkTripRegisterRateLimit } from './tripRegisterRateLimit';
import {
  REGISTER_COOLDOWN_MS,
  TRIP_STATUS_RETENTION_MS,
  readTripEndedStatus,
  deleteTripEndedStatus,
} from './tripStatus';
import { tryConsumeCooldownBypass } from './cooldownBypass';
import { KvWriteUnavailableError } from './kvWriteUnavailable';
import { REGISTER_KV_UNAVAILABLE_ERROR } from '../../../src/shared/constants/registerContract';
import { randomUnit, runHttpProbe, scheduleCronProbe } from './d1KvLatencyProbe';
import {
  buildPositionKvSampleMeta,
  createPutRecorder,
  recordPositionKvSample,
  shouldSamplePositionKv,
} from './positionKvSample';
import { lineCodeForName, subwayIdForLine } from './lineAlias';
import {
  parseLaCandidate,
  verifyLaCandidate,
  type LaCandidate,
  type LaCandidateDecision,
  type LaCandidateVerdict,
} from './laCandidate';
import { buildLegSegmentStations, SWAP_LOCK_TTL_MS } from './lockSwap';
import { carryBoardingLock, evaluateSameSession, isBoardingLockConsistentWithWaypoints } from './sessionIdentity';

// 순수 함수는 sessionIdentity.ts로 추출(#3300 PR-1) — 기존 import 경로(index.ts) 호환을 위해 재export.
export { SESSION_DRIFT_WINDOW_MS, evaluateSameSession, isBoardingLockConsistentWithWaypoints } from './sessionIdentity';
import {
  LA_BOARDING_START_MODES,
  ORIGIN_FIX_SOURCES,
  type AccelSummary,
  type BoardingLockMeta,
  type Env,
  type LaClientCapability,
  type PositionPoint,
  type PromptDisplay,
  type OriginPromptWindow,
  type PromptGeoContext,
  type Trip,
} from './types';

/**
 * HTTP DELETE 같은 단일 trip 정리 진입점에서 LA dismissal 발사하기 위한 deps.
 * scheduled.ts와 동일 ApnsConfig/hosts를 env에서 재구성한다.
 */
function buildLaDeps(env: Env): LiveActivityDeps {
  return {
    apnsConfig: {
      keyId: env.APNS_KEY_ID,
      teamId: env.APNS_TEAM_ID,
      privateKeyPem: env.APNS_PRIVATE_KEY,
      bundleId: env.APNS_BUNDLE_ID,
    },
    apnsHosts: { production: env.APNS_HOST, sandbox: env.APNS_HOST_SANDBOX },
  };
}

/** scheduled cycle 통계와 분리된, 단일 HTTP 정리용 throwaway stats. */
function makeLaStats(): LiveActivityStats {
  return { laPushSent: 0, laPushFailed: 0, laTokenCleared: 0 };
}

/**
 * #2653 (SonarCloud MINOR "Log Injection via unsanitized user input", 2026-09-15) —
 * `console.log(JSON.stringify({ msg, ...meta }))` 패턴이 이 파일에 4곳 중복돼 있었다(각자
 * 인라인 람다로 재정의). 단일 공용 헬퍼로 추출한다.
 *
 * meta 값 중 문자열(예: 요청 본문 유래 `observedStationName`)에서 개행/캐리지리턴만 제거해
 * log forging(가짜 로그 줄 주입)을 차단한다. `JSON.stringify`가 이미 처리하는 따옴표/이스케이프는
 * 중복 처리하지 않는다 — 여기서는 stringify 이전 원시 문자열의 제어문자만 정규화한다. 역명에
 * 쓰이는 한글/괄호/중점 등 정상 문자는 건드리지 않는다(회귀 테스트로 고정).
 *
 * `extraContext`는 매 호출에 고정 병합할 필드(예: scheduled 핸들러의 archFlag/killSwitch)가
 * 있는 호출부용 — 기존 스프레드 순서(`{ msg, ...meta, ...extraContext }`)를 그대로 보존해
 * 출력 바이트가 기존과 동일하다(호출부 대부분은 extraContext 없이 씀).
 */
export function sanitizeLogMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    sanitized[key] = typeof value === 'string' ? value.replace(/[\r\n]/g, '') : value;
  }
  return sanitized;
}

export function createJsonLogger(
  extraContext?: Record<string, unknown>,
): (msg: string, meta?: Record<string, unknown>) => void {
  return (msg: string, meta?: Record<string, unknown>) => {
    const sanitizedMeta = meta === undefined ? undefined : sanitizeLogMeta(meta);
    console.log(JSON.stringify({ msg, ...sanitizedMeta, ...extraContext }));
  };
}

export const app = new Hono<{ Bindings: Env }>();

/**
 * #3006 D — 모든 라우트의 uncaught 에러를 관측한다. **상태코드는 바꾸지 않는다**(500 유지).
 *
 * 2026-10-15: KV 무료 write 쿼터가 바닥나(프로브로 코드 10048 확인) `POST /position` 500 × 63,
 * `POST /trips` 500 × 9가 2시간 넘게 났는데 `backend_errors` 테이블은 **0행**이었다.
 * `captureBackendException`(Sentry + D1 양쪽 sink)이 이미 9곳에서 쓰이는데 핫패스에는 붙어
 * 있지 않았고 전역 핸들러도 없어서, **장애가 사용자 신고 없이는 발견 불가**였다.
 *
 * 분류 가능한 실패(KV 쓰기)는 각 라우트가 직접 degrade한다 — 이 핸들러는 그 바깥의
 * **분류 불가 에러**를 받아 적재만 하는 backstop이다. 그래서 응답은 기존과 동일한 500이다.
 *
 * 적재는 fire-and-forget(`void`) — 관측이 응답을 지연시키거나 막아선 안 된다.
 */
/**
 * #3006 D — KV 쓰기 장애로 `POST /trips`가 503을 낼 때 device에 알리는 재시도 지연(초).
 *
 * cron 주기(1분)와 정렬한다 — 더 짧으면 쿼터가 바닥난 상태에서 재시도가 장애를 키우고,
 * 더 길면 일시 장애에서 trip 등록이 불필요하게 늦어진다.
 */
const REGISTER_RETRY_AFTER_SEC = 60;

/**
 * #3006 — `POST /trips`의 KV 쓰기 장애를 적재하고 503 + Retry-After 응답으로 바꾼다.
 * 직렬화 락 안/밖 두 호출부가 같은 응답 계약(`REGISTER_KV_UNAVAILABLE_ERROR`)을 쓰도록 단일화.
 */
function registerKvUnavailableResponse(
  c: Context<{ Bindings: Env }>,
  err: KvWriteUnavailableError,
): Response {
  void captureBackendException(c.env, err.cause, {
    path: 'trips',
    stage: err.stage,
  });
  return c.json({ error: REGISTER_KV_UNAVAILABLE_ERROR }, 503, {
    'Retry-After': String(REGISTER_RETRY_AFTER_SEC),
  });
}


app.onError((err, c) => {
  void captureBackendException(c.env, err, { path: c.req.path });
  // #3300 PR-3a — lock/LA 셀(DO) 호출 실패는 재시도하면 복구되는 실패다. 500(영구 실패로 취급)이 아니라
  // 503 + Retry-After. 낡은 시야로 lock을 쓰는 우회(fail-open)는 하지 않는다.
  if (err instanceof CellUnavailableError) {
    return c.json({ error: 'lock_cell_unavailable' }, 503, { 'Retry-After': String(REGISTER_RETRY_AFTER_SEC) });
  }
  return c.json({ error: 'internal_error' }, 500);
});

/**
 * #2283 리뷰 P2-2 — trip_events 기록(핫패스 `/boarding-lock/sync` 내 telemetry)이 응답 latency에
 * 얹히지 않도록 `c.executionCtx.waitUntil`로 응답 반환 이후에 완료시킨다.
 *
 * Workers 런타임은 fetch handler에 항상 ExecutionContext를 제공하지만, 기존 단위 테스트 관례
 * (`app.fetch(req, env)` — executionCtx 3번째 인자 생략, index.test.ts 전역)에서는
 * `c.executionCtx` 접근 자체가 throw한다(Hono context.js). `recordTripEvent`는 내부에서 실패를
 * 이미 swallow하므로, executionCtx 부재 시 fire-and-forget으로 degrade해도 unhandled rejection
 * 위험이 없다 — 프로덕션 동작(waitUntil로 완료 보장)에는 영향 없이 테스트 하위호환만 흡수한다.
 */
function scheduleTripEvent(c: Context<{ Bindings: Env }>, promise: Promise<void>): void {
  try {
    c.executionCtx.waitUntil(promise);
  } catch {
    void promise;
  }
}

/** #3083 — `advance-held` D1 행 중복 억제용 isolate-local 마지막 서명(token 해시 -> `관측역|requested`). */
const ADVANCE_HELD_SIGNATURE_CACHE_MAX = 500;
const advanceHeldSignatures = new Map<string, string>();

/** 직전과 같은 서명이면 false(기록 불필요), 새 서명이면 저장하고 true. */
function markAdvanceHeldRecorded(tokenHash: string, observed: string, requested: number): boolean {
  const signature = `${observed}|${requested}`;
  if (advanceHeldSignatures.get(tokenHash) === signature) return false;
  if (advanceHeldSignatures.size >= ADVANCE_HELD_SIGNATURE_CACHE_MAX) advanceHeldSignatures.clear();
  advanceHeldSignatures.set(tokenHash, signature);
  return true;
}

/**
 * sync 경로(진행 #3157 / 승격 fast-forward #3100 / 혼합 분기 #3100)가 공유하는 소비 구간 알람 catch-up 스케줄러.
 * 칸 선택은 `selectConsumedPrecedingAlarmPairs`(= `readSleepAlarmStops` 단일 출처)가 소유한다 — 호출부 게이트도 같은 함수.
 */
function scheduleSyncConsumedPrecedingAlarms(
  c: Context<{ Bindings: Env }>,
  trip: Trip,
  shiftedCount: number,
  now: number,
  options: { requestedCount?: number; source: SleepAlarmSyncSource; claim?: SendClaim },
): void {
  const log = createJsonLogger();
  scheduleTripEvent(
    c,
    getArchFlag(c.env.TRIPS)
      .catch(() => ARCH_FLAG_DEFAULT)
      .then((archFlag) =>
        fireSyncConsumedPrecedingAlarms(
          c.env,
          trip,
          shiftedCount,
          {
            apnsConfig: {
              keyId: c.env.APNS_KEY_ID,
              teamId: c.env.APNS_TEAM_ID,
              privateKeyPem: c.env.APNS_PRIVATE_KEY,
              bundleId: c.env.APNS_BUNDLE_ID,
            },
            apnsHosts: { production: c.env.APNS_HOST, sandbox: c.env.APNS_HOST_SANDBOX },
            archFlag,
          },
          now,
          log,
          () => crypto.randomUUID(),
          options,
        ),
      )
      .catch((e) => log('boarding-lock/sync: preceding alarm failed', { error: String(e) })),
  );
}

/**
 * 백엔드 realtimePosition trainCode resolver — tap-시점(register) 즉시 시도 (POST /trips 참고).
 * `scheduleTripEvent`로 waitUntil 스케줄되므로 응답 반환 이후 실행된다.
 *
 * `getTrip`으로 최신 trip을 재조회 후 write한다 — waitUntil 실행 시점까지 cron(`scheduled.ts`
 * 의 동일 resolver 재시도)이나 다른 register가 먼저 lock을 승격/변경했을 수 있는 race를
 * 방어한다(이미 lock 있으면 skip — 어느 쪽이 먼저 승격했든 결과는 동일한 정책이라 덮어쓸
 * 필요가 없다).
 *
 * 모든 실패(네트워크/파싱/KV)는 여기서 swallow — register 응답은 이미 반환된 이후이므로
 * 예외가 밖으로 나가도 사용자에게 영향은 없지만, unhandled rejection 로그 노이즈를 막기 위해
 * 명시적으로 처리한다.
 */
async function resolveBoardingAnchorAtRegister(env: Env, trip: Trip): Promise<void> {
  try {
    const seoul = new SeoulArrivalClient({ apiKey: env.SEOUL_API_KEY, host: env.SEOUL_API_HOST });
    // break #2 (#2323 rework) — register-time(POST /trips, 사용자의 실제 탭이 트리거)만 leg 2
    // (currentLegAnchor) 자동 승격을 허용한다. cron(`scheduled.ts`)은 매 사이클 배경 폴링이라
    // 이 옵션 없이 호출해 leg 2를 절대 조용히 승격시키지 않는다 — answer-driven 원칙.
    const anchorLock = await attemptBoardingAnchorResolution(trip, seoul, Date.now(), {
      allowLegTransfer: true,
    });
    if (!anchorLock) return;

    const latest = await getTrip(env, trip.token);
    if (!latest || latest.boardingLock !== undefined) return;

    let resolvedTrip: Trip = {
      ...latest,
      boardingLock: anchorLock,
      consecutiveEtaMissing: 0,
      lastTrackedArrivalEpoch: undefined,
      lastLaPushEpoch: undefined,
      lastLaPushAt: undefined,
    };
    // #3300 PR-3a (§3 #3) — 셀 권위: register 결과 rev를 전제로 한 attachIfNone. 그 사이 cron/사용자가 lock을
    // 바꿨으면 conflict/noop이라 부착하지 않는다(낡은 `latest` 재읽기로 덮지 않음).
    if (await readCellStage(env)) {
      const attached = await runLockOp(
        env,
        trip.token,
        {
          type: 'attachIfNone',
          source: 'register-resolver',
          lock: anchorLock,
          authority: 'auto',
          expectedRev: trip.__lockRev ?? -1,
        },
        Date.now(),
      );
      if (attached.outcome !== 'applied') return;
      resolvedTrip = applyLockResult(resolvedTrip, attached);
      // #3055 PR-4b — progress@N 이상은 부착에 딸린 추적 기준값 리셋도 진행 셀 op로 영속한다(위 메모리 구성은 legacy 값).
      resolvedTrip = await persistProgressStamps(
        env,
        resolvedTrip,
        'register-resolver',
        { clear: ['lastTrackedArrivalEpoch', 'lastLaPushEpoch', 'lastLaPushAt'] },
        Date.now(),
      );
    }
    await putTrip(env.TRIPS, resolvedTrip);
    await recordLockAttached(env.DB, {
      token: trip.token,
      lock: anchorLock,
      path: 'register',
      hasResponseMarker: hasBoardingResponseForCurrentLeg(resolvedTrip),
    });
    console.log(
      JSON.stringify({
        msg: 'boarding-anchor: trainCode resolved at register (tap-time)',
        tokenPrefix: tokenPrefix(trip.token),
        trainCode: anchorLock.trainCode,
      }),
    );
  } catch (e) {
    console.log(
      JSON.stringify({
        msg: 'boarding-anchor: tap-time resolution error (register unaffected)',
        tokenPrefix: tokenPrefix(trip.token),
        error: String(e),
      }),
    );
  }
}

/**
 * #1578 — Sentry init 미들웨어. DSN 미설정 시 graceful no-op (idempotent).
 */
app.use('*', async (c, next) => {
  sentryInit(c.env);
  return next();
});


app.get('/health', (c) => c.json({ ok: true }));

/**
 * 사용자 버그 신고 (#1034, docs/requirements/12-cross-cutting.md).
 *
 * Body: `{ message: string, context?: { appVersion?, platform?, locale?, deviceModel? } }`
 *   - message: 1~2000자 (validateFeedback이 trim 후 길이 검사)
 *   - context: 옵션 — 알려진 필드만 보존, 나머지는 drop (forward compat)
 *
 * Responses:
 *   201 { ok: true, key }       — 적재 성공
 *   400 { error: 'invalid_json' | 'invalid_payload' }
 *   429 { error: 'rate_limited' } — 동일 IP 1분 5회 초과. `Retry-After`(seconds) 포함
 *   503 { error: 'feedback_unavailable' } — FEEDBACK binding 미설정 (운영자 namespace 발급 전)
 *
 * 보관: TTL 30일. 운영자가 `wrangler kv` CLI로 수거.
 *
 * Rate limit: CF-Connecting-IP 기준 분당 5회 (PR #1042 follow-up, 스팸 방지).
 *   - 헤더 부재 시 'unknown' 단일 버킷으로 fallback — 헤더가 없는 환경(테스트/로컬)도 cap 받음.
 */
app.post('/feedback', async (c) => {
  const kv = c.env.FEEDBACK;
  if (!kv) return c.json({ error: 'feedback_unavailable' }, 503);

  const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
  const now = Date.now();
  const rl = await checkRateLimit(kv, ip, now);
  if (!rl.allowed) {
    return c.json(
      { error: 'rate_limited' },
      429,
      { 'Retry-After': String(rl.retryAfterSeconds) },
    );
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const payload = validateFeedback(body);
  if (!payload) return c.json({ error: 'invalid_payload' }, 400);

  const id = generateFeedbackId();
  const entryKey = feedbackKey(now, id);
  // #3366 — diagnostics는 스크럽·truncate 후 별도 키에 먼저 저장(실패해도 entry는 저장, stored:false).
  let diagnosticsMeta: FeedbackDiagnosticsMeta | undefined;
  if (payload.diagnostics !== undefined) {
    const processed = processDiagnostics(payload.diagnostics);
    const stored = await storeFeedbackDiagnostics(kv, entryKey, processed.text);
    diagnosticsMeta = { ...processed.meta, stored };
  }
  const key = await storeFeedback(kv, payload, now, id, diagnosticsMeta);
  return c.json(
    { ok: true, key, ...(diagnosticsMeta ? { diagnosticsStored: diagnosticsMeta.stored } : {}) },
    201,
  );
});

/**
 * 운영자용 feedback 조회 (#1042 follow-up).
 *
 * Auth: `Authorization: Bearer <ADMIN_TOKEN>` 필수. ADMIN_TOKEN secret 미설정 시 503.
 * Query: `?limit=N` (default 50, max 500) / `?before=<epochMs>` (desc 페이지네이션 cursor).
 *
 * Response 200:
 *   { entries: [{ key, receivedAt, message, context? }, ...], nextBefore: number | null }
 *   - entries: 최신 → 오래된 순 정렬.
 *   - nextBefore: 다음 페이지 호출 시 그대로 `?before=`로 전달. 더 없으면 null.
 * Response 401: { error: 'unauthorized' } — 토큰 누락/불일치.
 * Response 503: { error: 'admin_unavailable' | 'feedback_unavailable' } — secret/binding 미설정.
 */
app.get('/admin/feedback', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  const kv = c.env.FEEDBACK;
  if (!kv) return c.json({ error: 'feedback_unavailable' }, 503);

  const limit = parseQueryNumber(c.req.query('limit'));
  const before = parseQueryNumber(c.req.query('before'));
  const result = await listFeedback(kv, { limit, before });
  return c.json(result);
});

/**
 * 운영자용 feedback CSV export (#1042 follow-up).
 * 인증/binding 정책은 `/admin/feedback`과 동일. limit/before 동일하게 적용.
 * 성공 시 `text/csv` + Content-Disposition으로 다운로드 트리거.
 */
app.get('/admin/feedback/export.csv', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  const kv = c.env.FEEDBACK;
  if (!kv) return c.json({ error: 'feedback_unavailable' }, 503);

  const limit = parseQueryNumber(c.req.query('limit'));
  const before = parseQueryNumber(c.req.query('before'));
  const { entries } = await listFeedback(kv, { limit, before });
  const csv = toCsv(entries);
  return new Response(csv, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="feedback.csv"',
    },
  });
});

/**
 * 운영자용 feedback 일일 통계 조회 (#1080 follow-up).
 *
 * 매일 00:05 UTC cron이 어제 entry를 집계해 `stats:YYYY-MM-DD` KV에 365일 TTL로 적재.
 * 본 endpoint는 그 결과를 그대로 반환 — Worker가 즉석에서 집계하지 않는다 (CPU 비용 보호).
 *
 * Auth: `/admin/feedback`과 동일 정책 (Bearer + ADMIN_TOKEN secret).
 * Query: `?date=YYYY-MM-DD` (UTC). 미지정 시 어제 UTC 날짜 default.
 *
 * Response 200: { date, total, byPlatform, byAppVersion, byLocale }
 * Response 400: { error: 'invalid_date' } — date 형식 불일치
 * Response 404: { error: 'stats_not_found' } — 해당 날 집계가 아직 없음 (오늘 또는 미수집)
 * Response 401/503: 인증/binding 정책 동일
 */
app.get('/admin/feedback/stats', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  const kv = c.env.FEEDBACK;
  if (!kv) return c.json({ error: 'feedback_unavailable' }, 503);

  const requested = c.req.query('date');
  const date = requested ?? isoDateUtc(Date.now() - 24 * 60 * 60 * 1000);
  if (!Number.isFinite(dayStartFromIsoDate(date))) {
    return c.json({ error: 'invalid_date' }, 400);
  }

  const stats = await getFeedbackStats(kv, date);
  if (!stats) return c.json({ error: 'stats_not_found' }, 404);
  return c.json(stats);
});

/**
 * 운영자용 제보 1건 상세 (#3366): entry + 스크럽된 diagnostics 본문 + trip 요약.
 * 정적 경로(`export.csv`, `stats`) **뒤에** 등록해야 그 경로가 `:key`로 가로채이지 않는다.
 *
 * Response 200: { key, entry, diagnostics: string | null, trip: { status: 'ok', events } | { status: 'expired' | 'unavailable' } }
 * Response 400: { error: 'invalid_key' } / 404: { error: 'not_found' } / 401·503: `/admin/feedback`과 동일.
 */
app.get('/admin/feedback/:key', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  const kv = c.env.FEEDBACK;
  if (!kv) return c.json({ error: 'feedback_unavailable' }, 503);

  const key = c.req.param('key');
  if (!FEEDBACK_ENTRY_KEY_PATTERN.test(key)) return c.json({ error: 'invalid_key' }, 400);
  const detail = await getFeedbackDetail(kv, c.env.DB, key, Date.now());
  if (!detail) return c.json({ error: 'not_found' }, 404);
  return c.json(detail);
});


/**
 * #1614 Phase D — silent push 도달률 측정 RCA (S4 #1537).
 *
 * `pendingPushes.ts`의 `received:<pushId>` stamp(1h TTL) 와 `pending:<pushId>` (60s TTL) 를
 * scan해 1시간 윈도우 분포 산출. 도달률 = received / sent (sent는 별도 stats catalog에서).
 *
 * Auth: `Authorization: Bearer <ADMIN_TOKEN>` 필수 — admin 공통 정책.
 * Query: `?limit=N` (default 500, KV cost 보호).
 *
 * Response 200: { windowStart, windowEnd, pending, received, receivedByPhase, receivedByStation, receivedByPermissionMode }
 * Response 401/503: 인증/binding 정책은 /admin/feedback과 동일.
 */
app.get('/admin/push-ack-stats', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  // #1700 fix — write 대상(pendingPushes.ts:stampReceived)이 PENDING_PUSHES이므로
  // scan 대상도 동일 namespace여야 한다. 이전엔 TRIPS scan으로 항상 0건 반환.
  const kv = c.env.PENDING_PUSHES;
  if (!kv) return c.json({ error: 'pending_pushes_unavailable' }, 503);
  const limit = parseQueryNumber(c.req.query('limit'));
  // #1928 F-E4 — kv.list / kv.get / JSON parse throw 시 Hono error handler가
  // Cloudflare 1101 HTML response 반환하던 회귀 차단. 503 JSON으로 호출자 graceful
  // 처리 보장. observability/metrics handler(index.ts:1129~) 패턴과 정합.
  try {
    const stats = await computePushAckStats(kv, Date.now(), limit);
    return c.json(stats);
  } catch (err) {
    void captureBackendException(c.env, err, { path: 'admin/push-ack-stats' });
    return c.json({ error: 'push_ack_stats_failed' }, 503);
  }
});

/**
 * #1621 Phase A — Device R2 archive alarmLog 분포 RCA endpoint.
 *
 * `alarmLogForward.ts:storeAlarmLogForward`가 trip 종료 시 archive한 `trip-evidence/`
 * R2 object를 windowHours(default 1, max 24) 윈도우로 scan해 reason/source 분포 산출.
 * 사용자 trip 1건이 종료되면 다음 호출에서 즉시 분포 노출 — baseline 측정 자동화.
 *
 * Auth: `Authorization: Bearer <ADMIN_TOKEN>` — admin 공통 정책.
 * Query:
 *   - `?windowHours=N` (default 1, clamp 1~24)
 *   - `?limit=N` (default 50, max 500 — R2 cost 보호)
 *
 * Response 200: { windowStart, windowEnd, totalEvents, fired, suppressed, received,
 *                 reasons, sources, tripsScanned }
 * Response 401/503: 인증/binding 정책 동일 (TELEMETRY_R2 미바인딩 시 503 graceful).
 */
app.get('/admin/alarm-log-stats', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  const r2 = c.env.TELEMETRY_R2;
  if (!r2) return c.json({ error: 'telemetry_r2_unavailable' }, 503);
  const windowHours = parseQueryNumber(c.req.query('windowHours')) ?? 1;
  const limit = parseQueryNumber(c.req.query('limit')) ?? 50;
  const stats = await computeAlarmLogStats(r2, Date.now(), windowHours, limit);
  return c.json(stats);
});

/**
 * #2592 (Epic #2239 P1 후속) — seoul-capture R2 캡처 key 목록 조회 endpoint.
 *
 * `fixtureFromTrip`(#2586/PR#2588)이 R2 캡처 목록을 얻으려면 지금까지 `aws s3api
 * list-objects` + R2 S3 호환 API 토큰이 필요했다. wrangler에는 `r2 object list`가
 * 없고(4.131 확인) 사용자에게 별도 R2 토큰 발급을 요구하는 건 불필요한 마찰이라, worker
 * 자신의 TELEMETRY_R2 바인딩으로 목록만 읽어 반환한다(객체 본문은 반환하지 않음 —
 * 다운로드는 `wrangler r2 object get --remote` 그대로 유지). 스캔 로직은 `seoulCaptureKeys.ts`
 * (단위테스트도 그쪽에 위치) — 라우트는 위임만 한다.
 *
 * Auth: `Authorization: Bearer <ADMIN_TOKEN>` — admin 공통 정책.
 * Query: `?from=<epochMs>&to=<epochMs>` — 둘 다 선택. 미지정 시 전체 범위.
 *
 * V/X: curl -H "Authorization: Bearer $ADMIN_TOKEN" \
 *   "https://<worker>/admin/seoul-capture/keys?from=1757750000000&to=1757760000000"
 *
 * Response 200: `{ keys: string[], count: number }`
 * Response 400: `{ error: 'invalid_range' }` — from/to가 비숫자(공백 포함)이거나 from > to.
 * Response 400: `{ error: 'range_too_wide' }` — from~to 걸치는 날짜 45일 초과 또는 매칭 key 5000개 초과.
 * Response 401/503: 인증/binding 정책 동일 (TELEMETRY_R2 미바인딩 시 503).
 */
app.get('/admin/seoul-capture/keys', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  const r2 = c.env.TELEMETRY_R2;
  if (!r2) return c.json({ error: 'telemetry_r2_unavailable' }, 503);

  const range = parseSeoulCaptureRangeQuery(c.req.query('from'), c.req.query('to'));
  if ('error' in range) return c.json({ error: range.error }, 400);

  const result = await listSeoulCaptureKeys(r2, range.from, range.to);
  if ('error' in result) return c.json({ error: result.error }, 400);
  return c.json({ keys: result.keys, count: result.keys.length });
});

/**
 * #1621 Phase C — Baseline 작동 verify endpoint.
 *
 * 사용자 framework: 측정 기본 만들어 놓고 측정. 사용자 1 trip 시 즉시 baseline 작동
 * (silent push 발사 + V1 mismatch 0) pass/fail 산출. V1 회복(Stage 1/2/3) 효과를
 * 사용자 trip 1건이면 바로 검증 가능.
 *
 * Auth: `Authorization: Bearer <ADMIN_TOKEN>` — admin 공통 정책.
 * Query: `?tripToken=<X>` — 필수 (활성 trip 신호 source).
 *
 * Response 200: { baseline: 'pass' | 'fail', signals: {
 *   tripActive, silentPushFired, silentPushReceived, v1Mismatch
 * }}
 * Response 400: { error: 'invalid_trip_token' } — tripToken 누락
 * Response 401/503: 인증/binding 정책 동일 (TRIPS 또는 TELEMETRY_R2 미바인딩 시 503).
 */
app.get('/admin/baseline-check', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  const tripToken = c.req.query('tripToken');
  if (!tripToken || tripToken.length === 0) {
    return c.json({ error: 'invalid_trip_token' }, 400);
  }
  const kv = c.env.TRIPS;
  if (!kv) return c.json({ error: 'trips_unavailable' }, 503);
  const r2 = c.env.TELEMETRY_R2;
  if (!r2) return c.json({ error: 'telemetry_r2_unavailable' }, 503);
  const result = await computeBaselineCheck(kv, r2, tripToken, Date.now());
  return c.json(result);
});

/**
 * #1982 (ADR-022 Phase 0) — Arrival API SSOT 아키텍처 Feature Flag 조회 endpoint.
 *
 * Phase 0 시점의 flag 값은 어떤 동작도 바꾸지 않는다(dormant). Phase 1 이후 caller 가
 * 결과 값을 새/구 아키텍처 분기 조건으로 사용한다. 본 endpoint 는 device DebugModal /
 * 운영자 진단에서 현재 KV 상태를 조회하는 read-only 창구.
 *
 * Auth: `Authorization: Bearer <ADMIN_TOKEN>` — admin 공통 정책.
 * Response 200: `{ value: 'on' | 'off' }`
 * Response 401/503: 인증/binding 정책 동일 (TRIPS 미바인딩 시 503).
 */
app.get('/admin/arch-flag', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  const kv = c.env.TRIPS;
  if (!kv) return c.json({ error: 'trips_unavailable' }, 503);
  const value = await getArchFlag(kv);
  return c.json({ value });
});

/**
 * #1982 (ADR-022 Phase 0) — Arrival API SSOT 아키텍처 Feature Flag 설정 endpoint.
 *
 * Rollback 채널: `on` 상태에서 회귀 발견 시 `off` write 만으로 즉시 되돌린다(배포 없음).
 * 유효 값은 `on` / `off` 만. 그 외 body 는 400 으로 거절 — 잘못된 KV 진입 차단.
 *
 * Auth: `Authorization: Bearer <ADMIN_TOKEN>` — admin 공통 정책.
 * Body: `{ value: 'on' | 'off' }`
 * Response 200: `{ value: 'on' | 'off' }`
 * Response 400: `{ error: 'invalid_body' }` — body 파싱 실패 / 유효하지 않은 value.
 * Response 401/503: 인증/binding 정책 동일.
 */
app.post('/admin/arch-flag', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  const kv = c.env.TRIPS;
  if (!kv) return c.json({ error: 'trips_unavailable' }, 503);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_body' }, 400);
  }
  const raw = (body as { value?: unknown } | null)?.value;
  if (!isArchFlagValue(raw)) {
    return c.json({ error: 'invalid_body' }, 400);
  }
  await setArchFlag(kv, raw);
  return c.json({ value: raw });
});

/**
 * #1967 (Ff-1) — 게이트 kill switch 조회 endpoint.
 *
 * 2026-06-28 Wave 1-4 audit: lockless intermediate 게이트가 kill switch 없이 머지돼
 * device 측 false alarm 회귀가 감지돼도 backend deploy(10~30분) 없이는 즉시 차단 수단이
 * 없었다. `archFlag` 와 동일한 KV read/write 어댑터 패턴 — `key` 쿼리로 대상 게이트 선택.
 *
 * Auth: `Authorization: Bearer <ADMIN_TOKEN>` — admin 공통 정책.
 * Query: `key` — `lockless_intermediate`(#1967 Ff-1) | `lockless_advance_legacy`(K5 #2926).
 * Response 200: `{ key, value: 'true' | 'false' }`
 * Response 400: `{ error: 'invalid_key' }` — key 누락/미지원.
 * Response 401/503: 인증/binding 정책 동일 (TRIPS 미바인딩 시 503).
 */
app.get('/admin/kill-switch', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  const key = c.req.query('key');
  if (!isKillSwitchKey(key)) {
    return c.json({ error: 'invalid_key' }, 400);
  }
  const kv = c.env.TRIPS;
  if (!kv) return c.json({ error: 'trips_unavailable' }, 503);
  const value = await getKillSwitch(kv, key);
  return c.json({ key, value });
});

/**
 * #1967 (Ff-1) — 게이트 kill switch 설정 endpoint.
 *
 * Rollback 채널: `true` 상태에서 회귀 대응이 끝나면 `false` write 만으로 즉시 게이트를
 * 되살린다(배포 없음). 유효 값은 `true` / `false` 만. 그 외 body 는 400 으로 거절.
 *
 * Auth: `Authorization: Bearer <ADMIN_TOKEN>` — admin 공통 정책.
 * Query: `key` — `lockless_intermediate` | `lockless_advance_legacy`.
 * Body: `{ value: 'true' | 'false' }`
 * Response 200: `{ key, value: 'true' | 'false' }`
 * Response 400: `{ error: 'invalid_key' }` | `{ error: 'invalid_body' }`
 * Response 401/503: 인증/binding 정책 동일.
 */
app.post('/admin/kill-switch', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  const key = c.req.query('key');
  if (!isKillSwitchKey(key)) {
    return c.json({ error: 'invalid_key' }, 400);
  }
  const kv = c.env.TRIPS;
  if (!kv) return c.json({ error: 'trips_unavailable' }, 503);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_body' }, 400);
  }
  const raw = (body as { value?: unknown } | null)?.value;
  if (!isKillSwitchValue(raw)) {
    return c.json({ error: 'invalid_body' }, 400);
  }
  await setKillSwitch(kv, key, raw);
  return c.json({ key, value: raw });
});

/**
 * #3379 PR-2 — 취침 알람 companion silent push 단발 테스트 발송(AlarmKit 실측용).
 *
 * companion(`kind: 'sleep-alarm-companion'`)만 1회 보낸다 — 원격 alert 는 보내지 않는다(AlarmKit 단독 효과 관측).
 * tripToken 은 호출마다 `admin-test-<uuid>` 로 새로 만들어 기기 ledger dedup 을 피한다.
 *
 * Auth: `Authorization: Bearer <ADMIN_TOKEN>` — `/admin/kill-switch` 와 동일.
 * Body: `{ deviceToken: string, apnsEnv?: 'sandbox' | 'production' }` — apnsEnv 미지정 시 `pickApnsHost` 기본(sandbox).
 * Response 200: APNs 결과(`{ ok, status, reason? }`) / 400: invalid_device_token | invalid_apns_env / 401·503: 인증 정책 동일.
 */
app.post('/admin/test-sleep-alarm', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  let body: { deviceToken?: unknown; apnsEnv?: unknown } | null;
  try {
    body = await c.req.json();
  } catch {
    body = null;
  }
  const { deviceToken, apnsEnv } = body ?? {};
  if (typeof deviceToken !== 'string' || deviceToken === '') {
    return c.json({ error: 'invalid_device_token' }, 400);
  }
  if (apnsEnv !== undefined && apnsEnv !== 'sandbox' && apnsEnv !== 'production') {
    return c.json({ error: 'invalid_apns_env' }, 400);
  }
  const result = await sendSleepAlarmCompanionPush({
    deviceToken,
    pushId: crypto.randomUUID(),
    originStation: '테스트출발',
    targetKind: 'destination',
    nextLine: '2',
    nextStation: '테스트역',
    tripToken: `admin-test-${crypto.randomUUID()}`,
    sentAt: Date.now(),
    config: {
      keyId: c.env.APNS_KEY_ID,
      teamId: c.env.APNS_TEAM_ID,
      privateKeyPem: c.env.APNS_PRIVATE_KEY,
      bundleId: c.env.APNS_BUNDLE_ID,
    },
    host: pickApnsHost(apnsEnv, { production: c.env.APNS_HOST, sandbox: c.env.APNS_HOST_SANDBOX }),
  });
  return c.json(result);
});

interface AdminAuthError {
  code: 'admin_unavailable' | 'unauthorized';
  status: 503 | 401;
}

/**
 * Bearer 토큰 검증. configured token이 없으면 503(설정 누락) — 401과 구분해 운영자가
 * secret put을 잊은 케이스를 즉시 진단할 수 있게 한다.
 */
function checkAdminAuth(
  authHeader: string | undefined,
  configured: string | undefined,
): AdminAuthError | null {
  if (!configured) return { code: 'admin_unavailable', status: 503 };
  if (!authHeader) return { code: 'unauthorized', status: 401 };
  const prefix = 'bearer ';
  if (authHeader.length <= prefix.length) return { code: 'unauthorized', status: 401 };
  if (authHeader.slice(0, prefix.length).toLowerCase() !== prefix) {
    return { code: 'unauthorized', status: 401 };
  }
  const token = authHeader.slice(prefix.length).trimStart();
  if (!token || token !== configured) return { code: 'unauthorized', status: 401 };
  return null;
}

function parseQueryNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * #3300 PR-3a — register(같은 세션 재등록 포함)의 lock/LA 필드를 셀 값으로 확정한다.
 *
 * `registerSession` op가 **셀의 최신 lock**으로 같은 세션 여부를 다시 평가해 carry/drop/교체를 결정하고(index.ts의
 * `carryBoardingLock` 식과 동일), 결합 필드(consecutiveEtaMissing·lockCodeHistory·renumberSuccessor·lockEverAttached)와
 * LA 토큰은 셀 값을 그대로 쓴다 — 60s 캐시의 낡은 `existing` carry가 셀 값을 덮지 못한다(11/03 · 11/04 root).
 * 신규 trip이면 셀에 세션 신원을 먼저 시드(seededEpoch)해 다음 overlay가 낡은 KV로 재시드하지 않게 한다.
 */
async function applyRegisterCells(
  env: Env,
  trip: Trip,
  ctx: { existing: Trip | null; incoming: Trip; routeReset: boolean; isSameSession: boolean },
): Promise<Trip> {
  const { existing, incoming, routeReset, isSameSession } = ctx;
  const flag = await readCellStage(env);
  if (!flag) return trip;
  const now = Date.now();
  // #3055 — existing===null이어도 셀이 같은 burst의 세션이면(낡은 KV 읽기) 신규 trip이 아니다: 재시드·신규 세션 처리 금지.
  const burstCreatedAt =
    existing === null && !routeReset ? burstSessionCreatedAt((await fetchCells(env, incoming.token)).lock, incoming, flag.epoch) : undefined;
  const sameBurst = burstCreatedAt !== undefined;
  if (existing === null && !sameBurst) {
    await seedCells(env, { token: incoming.token, createdAt: incoming.createdAt }, flag, now);
  }
  const knownCreatedAt = existing?.createdAt ?? burstCreatedAt;
  const knownLines = (existing ?? incoming).waypoints.map((w) => w.line);
  const result = await runLockOp(
    env,
    incoming.token,
    {
      type: 'registerSession',
      source: 'register',
      incomingLock: incoming.boardingLock ?? null,
      existing: knownCreatedAt === undefined ? null : { createdAt: knownCreatedAt, waypointLines: knownLines },
      incomingCreatedAt: incoming.createdAt,
      routeReset,
    },
    now,
  );
  const { la } = await fetchCells(env, incoming.token);
  const locked = applyLockResult(trip, result);
  // lock 번호가 셀 결정으로 바뀌었으면(swap/drop) 추적 baseline도 리셋 — 새 head waypoint의 첫 push 보장.
  const lockChanged = locked.boardingLock?.trainCode !== trip.boardingLock?.trainCode;
  const withBaseline = lockChanged ? { ...locked, lastTrackedArrivalEpoch: undefined } : locked;
  const withLa = la ? applyLaCell(withBaseline, la) : withBaseline;
  if (!isProgressStage(flag)) return withLa;
  // #3055 PR-4b — 진행 셀: 새 세션(신규 trip / route reset / 다른 세션)만 incoming으로 초기화하고, 같은 세션 재등록은 진행(waypoints·leg 상태·스탬프)을
  // 쓰지 않는다(ADR-052 "register는 진행을 쓰지 않는다" 유지). 낡은 existing carry가 셀을 되감지 못한다.
  const progress = await runProgressOp(
    env,
    incoming.token,
    {
      type: 'registerProgress',
      source: 'register',
      newSession: routeReset || (existing === null ? !sameBurst : !isSameSession),
      incoming: {
        createdAt: incoming.createdAt,
        waypoints: incoming.waypoints,
        routeWaypoints: trip.routeWaypoints ?? incoming.waypoints,
        promptDisplay: incoming.promptDisplay,
      },
    },
    now,
  );
  const withProgress = applyProgressResult(withLa, progress);
  // lock 번호가 바뀌어 추적 기준값이 리셋된 경우(위 메모리 구성)도 셀에 영속한다.
  return lockChanged
    ? persistProgressStamps(env, withProgress, 'register', { clear: ['lastTrackedArrivalEpoch'] }, now)
    : withProgress;
}

/**
 * `POST /trips` dual-write — TripDO shadow seed (#2264, Epic #2260, ADR-031 Phase 1).
 *
 * flag off(default) 또는 `env.TRIP_DO` 미바인딩(개발/테스트 환경)이면 완전 no-op —
 * 기존 KV write 경로는 이 함수 호출 전에 이미 끝나 있으므로 영향 없음.
 *
 * flag on이면:
 *  1. 기존 DO row를 읽어 신규 `trip`과 다르면(divergence) 로그로 관측 — Phase 1은 cron이
 *     여전히 authoritative이므로 여기서는 관측만 하고 fire/판정에 관여하지 않는다.
 *  2. 신규 `trip`을 DO에 seed(shadow write). cron/KV 경로는 이 결과와 무관하게 그대로 진행.
 *
 * DO 호출 실패(네트워크/eviction 등)는 삼켜서 로그만 남긴다 — trip 등록 응답을 절대 차단하지
 * 않는다(archFlag/killSwitch와 동일 graceful 원칙).
 */
export async function dualWriteTripDo(env: Env, trip: Trip): Promise<void> {
  const flag = await getTripDoFlag(env.TRIPS).catch(() => TRIP_DO_FLAG_DEFAULT);
  // #3300 PR-2: legacy `on`은 off로 정규화됐다. 단계(lock/progress/full)가 켜진 경우에만 shadow seed를 유지한다.
  if (flag.stage === 'off' || !env.TRIP_DO) return;

  try {
    const id = env.TRIP_DO.idFromName(trip.token);
    const stub = env.TRIP_DO.get(id);

    const priorRes = await stub.fetch(new Request('https://trip-do/trip'));
    const prior = (await priorRes.json()) as { trip: Trip | null };
    if (prior.trip !== null && JSON.stringify(prior.trip) !== JSON.stringify(trip)) {
      console.log(
        JSON.stringify({
          msg: 'trip-do: shadow-compare divergence (#2264)',
          tokenPrefix: tokenPrefix(trip.token),
        }),
      );
    }

    await stub.fetch(
      new Request('https://trip-do/trip', {
        method: 'POST',
        body: JSON.stringify(trip),
      }),
    );
  } catch (e) {
    console.log(
      JSON.stringify({
        msg: 'trip-do: dual-write failed (graceful, #2264)',
        tokenPrefix: tokenPrefix(trip.token),
        error: String(e),
      }),
    );
  }
}

/**
 * #3003 — `POST /trips` 결과 1건 적재 helper.
 *
 * 이 라우트의 exit 분기 6개 중 D1에 남는 것이 `cooldown-bypass` 1개뿐이어서 2026-10-15의
 * 400 × 30을 D1으로 판정할 수 없었다(`trip-register` kind 주석 참고). 분기마다 inline으로
 * `recordTripEvent`를 호출하면 `tokenHash`/`kind` 조합이 drift하므로 한 곳으로 좁힌다.
 *
 * `scheduleTripEvent`(waitUntil, ctx 부재 시 fire-and-forget degrade)를 경유한다 — 이 라우트의
 * 기존 telemetry 관례와 같다(#2283 리뷰 P2-2). **await하지 않는 것이 요구사항이다**: 성공 분기에서
 * 응답 직전에 await를 넣으면 `resolveBoardingAnchorAtRegister`(waitUntil 스케줄)가 응답 반환보다
 * 먼저 완료될 수 있어 "register 응답은 지장 없음" 계약이 깨진다(실측: 그 테스트가 red가 됐다).
 */
function recordTripRegisterEvent(
  c: Context<{ Bindings: Env }>,
  token: string,
  outcome: TripRegisterOutcome,
  meta: Record<string, unknown> = {},
): void {
  scheduleTripEvent(
    c,
    recordTripEvent(c.env.DB, {
      tokenHash: hashTripToken(token),
      kind: 'trip-register',
      meta: { outcome, ...meta },
    }),
  );
}

app.post('/trips', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  // #2998 — 거부 사유를 응답에 동봉한다(위 `validateTrip` onReject doc 참고). device 로그가
  // status만 싣던 탓에 30회 연속 400의 원인을 덤프만으로 판정할 수 없었다.
  let rejectReason: string | undefined;
  const incoming = validateTrip(body, (reason) => {
    rejectReason = reason;
  });
  if (!incoming) {
    // #3003 — 오늘(2026-10-15) 이 분기가 30회 났고 D1에 아무 기록이 없어 덤프로만 알 수 있었다.
    // `incoming`이 null이라 신뢰 가능한 token이 없지만, raw body의 `token`이 string이면 그것으로
    // hash해 **어느 기기가** 거부당했는지까지 남긴다(값 자체는 저장하지 않는다 — hash만).
    const rawToken = (body as { token?: unknown } | null)?.token;
    if (typeof rawToken === 'string' && rawToken.length > 0) {
      recordTripRegisterEvent(c, rawToken, 'invalid-trip', {
        reason: rejectReason,
      });
    }
    return c.json({ error: 'invalid_trip', reason: rejectReason }, 400);
  }

  // #1575 (T12, ADR-017 V8 (b)) — per-token rate limit 10 req / 10 min.
  // Device register loop / cold restart 반복 / FG↔BG 빠른 전환 race로 같은 token이 분당
  // 5~10회 POST되는 사례 차단. Cloudflare Worker quota(100K/day) 보호 + dedup state 안정.
  // 정상 사용자(<10 req/10min)는 영향 없음. checkTripRegisterRateLimit은 fixed-window KV
  // counter — best-effort atomic (KV는 strict atomic 없음). cap 근처에서만 race 가능.
  //
  // #2195 (ADR-025 Decision 3) — update 요청은 create budget에서 면제한다. 판정 = 동일
  // deviceToken(incoming.token)의 기존 trip이 이미 존재하는가. #2194가 신원(rotation)을
  // 폐기해 트립 레코드는 항상 같은 key(`trip:<incoming.token>`)에 in-place로 갱신되므로,
  // 직접 조회 한 번으로 "이 POST가 route 변경 재등록(=update)인지" 판정할 수 있다(신규 UUID
  // 발급이 없어 역인덱스 fallback도 불필요 — #2194 이전 rotation 잔재는 #2175 cooldown bypass
  // 경로가 흡수).
  //
  // create 스팸 방어(Worker quota 보호)는 최초 등록(existing=null)에만 적용해 그대로 유지 —
  // update는 스팸이 아니라 같은 device가 route를 갈아타는 정상 흐름이라 카운터를 소진하지
  // 않는다(2026-08-07 tmsi34imn 실탑승 429 chain-death, ADR-025).
  //
  // client-aborted POST 카운터 선점(점검 항목): 증가는 이 시점(첫 create 시도)에만 발생하고
  // 이후 재-POST는 전부 update 판정으로 아래 분기를 건너뛰므로, 하나의 trip 생애주기 동안
  // 카운터를 소진하는 지점은 최초 create 1회로 줄어든다 — evidence의 다중 429는 매 route
  // 변경이 create로 오분류되던 것이 원인이었고 그 경로가 여기서 제거된다.
  const existingForRateLimit = await getTrip(c.env.TRIPS, incoming.token);
  if (existingForRateLimit === null) {
    const rateLimit = await checkTripRegisterRateLimit(
      c.env.TRIPS,
      incoming.token,
      Date.now(),
    );
    if (!rateLimit.allowed) {
      console.log(
        JSON.stringify({
          msg: 'trip-register: rate-limited (#1575 T12)',
          tokenPrefix: tokenPrefix(incoming.token),
          count: rateLimit.count,
          retryAfterSeconds: rateLimit.retryAfterSeconds,
        }),
      );
      // #3003 — 위 console.log는 `wrangler tail` 실시간 전용이라 사후 조회가 불가하다.
      recordTripRegisterEvent(c, incoming.token, 'rate-limited', {
        count: rateLimit.count,
        retryAfterSeconds: rateLimit.retryAfterSeconds,
      });
      return c.json(
        { error: 'rate_limited', retryAfterSeconds: rateLimit.retryAfterSeconds },
        429,
        { 'Retry-After': String(rateLimit.retryAfterSeconds) },
      );
    }
  }

  // #1604 — Route 미설정 trip(legacy collapse: waypoints=[destination only])에 대한 backend
  // Dijkstra 자동 추론. device가 currentStation 없이 trip을 시작하면 `routeToWaypoints`가
  // `[destination]`만 반환해 backend cron이 첫 waypoint=destination을 무한 폴링 → 매역 push 누락
  // → 16분 후 trip auto-end (RCA in issue body).
  //
  // 본 게이트는 `promptDisplay`(originStation + line)와 `destination`(station id) 둘 다 있을 때만
  // 동작 — 두 정보로 Dijkstra가 currentStation → destination 사이 경로를 자동 산출해 device의 정상
  // routeToWaypoints와 동일 시퀀스를 만든다. 산출 실패(미해소/동일역/도달 불가)는 incoming 그대로
  // 유지(backward-compat) — 기존 trip 동작 무변경. S1 #1534(lockSuggestion backend infer)와 같은
  // "backend = decider" 정신.
  //
  // Wire-completion: device-side는 `useApnsTripRegistration` 변경 X — 같은 endpoint로 register
  // 후 다음 cron 사이클부터 정상 waypoints로 추적된다 (revalidate-route-sig-mismatch 0건).
  // #2562 (ADR-038 Phase 2) — 재합성 트리거 확장. 기존엔 `length===1 && kind==='destination'`
  // (device가 목적지만 보낸 케이스)만 재합성했으나, cold-start(currentStation=null) register 시
  // device `routeToWaypoints`의 `intermediateWaypoints`가 [] 반환 → sparse-multi
  // (예: [건대입구(transfer), 뚝섬(destination)], intermediate 0개)로 도착한다. 이 경우 backend
  // `estimateBoardingLockArrival`이 waypoints[0](=건대입구)만 폴링해 중곡/군자/어린이 매역 발사가
  // 구조적으로 불가(#2560 lock 승격돼도 침묵). + boarding-prompt 방면(=waypoints[0])이 다음
  // 물리역 아닌 transfer/destination으로 오표시(2026-09-11 "용마산→뚝섬"). 두 증상 공통 상류.
  // → intermediate가 하나도 없으면(sparse) origin+destination으로 full path를 재합성한다.
  // 재합성 결과가 기존보다 waypoint를 늘렸을 때만 채택(정상 device 전송분 회귀 0).
  const hasIntermediateWaypoint = incoming.waypoints.some((w) => w.kind === 'intermediate');
  const destinationWaypointName =
    incoming.waypoints.find((w) => w.kind === 'destination')?.stationName ??
    incoming.waypoints[incoming.waypoints.length - 1]?.stationName;
  if (
    !hasIntermediateWaypoint &&
    destinationWaypointName !== undefined &&
    incoming.promptDisplay !== undefined
  ) {
    const inferred = inferWaypointsFromOriginAndDestination({
      originName: incoming.promptDisplay.originStation,
      originLine: incoming.promptDisplay.line,
      destinationId: incoming.destination,
      destinationName: destinationWaypointName,
    });
    // #1480 — 기기가 고른 환승 경로(예: 대림)를 서버 min-time(건대입구)이 덮어쓰지 않도록, 재합성은
    // incoming transfer 순서와 같을 때만 채택한다. 다르면 incoming 유지 + D1 거부 기록(KV write 0).
    if (
      inferred !== null &&
      inferred.length > incoming.waypoints.length &&
      !preservesIncomingTransfers(incoming.waypoints, inferred)
    ) {
      scheduleTripEvent(
        c,
        recordTripEvent(c.env.DB, {
          tokenHash: hashTripToken(incoming.token),
          kind: 'waypoint-resynth-rejected',
          meta: {
            reason: 'transfer-mismatch',
            origin: incoming.promptDisplay.originStation,
            originLine: incoming.promptDisplay.line,
            destinationId: incoming.destination,
            incomingTransfers: transferWaypointKeys(incoming.waypoints),
            inferredTransfers: transferWaypointKeys(inferred),
          },
        }),
      );
    } else if (inferred !== null && inferred.length > incoming.waypoints.length) {
      // occurrenceIdx 재stamp — `validateTrip`(types.ts:1723~) 규약과 동일. 중복 stationName
      // (순환선/회차)에 정확한 :n suffix 매칭을 위해 sequence 1-pass로 stamp.
      const occurrenceCount = new Map<string, number>();
      const stamped = inferred.map((wp, idx) => {
        const occIdx = occurrenceCount.get(wp.stationName) ?? 0;
        occurrenceCount.set(wp.stationName, occIdx + 1);
        return { ...wp, occurrenceIdx: occIdx, hopIndex: idx };
      });
      console.log(
        JSON.stringify({
          msg: 'trip-register: backend Dijkstra inferred waypoints (#1604)',
          tokenPrefix: tokenPrefix(incoming.token),
          origin: incoming.promptDisplay.originStation,
          originLine: incoming.promptDisplay.line,
          destinationId: incoming.destination,
          inferredCount: stamped.length,
          transferCount: stamped.filter((w) => w.kind === 'transfer').length,
        }),
      );
      incoming.waypoints = stamped;
    } else {
      console.log(
        JSON.stringify({
          msg: 'trip-register: backend Dijkstra infer skipped (no resolution)',
          tokenPrefix: tokenPrefix(incoming.token),
          origin: incoming.promptDisplay.originStation,
          originLine: incoming.promptDisplay.line,
          destinationId: incoming.destination,
        }),
      );
    }
  }

  // #1366 Layer 3 — incoming boardingLock metadata cross-validation.
  // Frontend가 환승 hop 진입 시 store 업데이트 race로 trainCode/line(새 leg) +
  // segmentStations(이전 leg) 조합의 stale metadata를 전송하면 cron에서
  // "trainCode not found in arrivals" 회귀 → consecutiveEtaMissing 누적 → trip auto-end.
  // waypoint와의 (line, stationName) 일치를 검사해 불일치하면 boardingLock 필드만 drop —
  // trip 본체는 그대로 받아 backend는 기존 anchor waypoint 폴링으로 fallback.
  if (
    incoming.boardingLock &&
    !isBoardingLockConsistentWithWaypoints(incoming.boardingLock, incoming.waypoints)
  ) {
    console.log(
      JSON.stringify({
        msg: 'boarding-lock: rejected (stale metadata, line/segment mismatch)',
        tokenPrefix: tokenPrefix(incoming.token),
        lockTrainCode: incoming.boardingLock.trainCode,
        lockLine: incoming.boardingLock.line,
        lockFirstSegment: incoming.boardingLock.segmentStations[0],
        waypointLines: incoming.waypoints.map((w) => w.line).slice(0, 4),
      }),
    );
    incoming.boardingLock = undefined;
  }

  // #578/#704: 디바이스가 동일 trip을 반복 POST해도(예: GPS update마다 register, 또는 cold restart
  // 후 같은 trip 재등록) backend가 이미 advance한 waypoints / 추적 baseline을 덮어쓰지 않는다.
  //
  // #704 same-session 판별 (createdAt strict 비교 폐기):
  //   1) boardingLock.trainCode가 양쪽 모두 같으면 같은 세션 (cold restart 후 createdAt이 바뀌어도 OK)
  //   2) trainCode가 한쪽이라도 없으면 createdAt drift 5s 이내일 때만 같은 세션 (lock 등록 전 단계)
  //   3) 그 외 (다른 trainCode 또는 큰 drift) → 새 세션, 전면 교체
  // #1425 — trip-ended 쿨다운(REGISTER_COOLDOWN_MS, 1시간) 안에 같은 token 재등록 차단.
  // silent push `trip-ended:eta-missing`(scheduled.ts:878) 후 device가 자동 재시도(또는
  // BG 5h 후 FG 복귀 시 useStateRehydration 보조 trigger)로 같은 token POST하면 기존 코드는
  // `getTrip()` 결과(=null, 이미 삭제됨)만 확인하고 무조건 새 trip으로 처리 → backend auto-revive
  // → dedup state reset → false fire 회귀.
  //
  // 사용자 명시 액션 trip(boardingPrompt 응답 / BoardingTrainList 직접 탭 / 새 목적지)은 client
  // 정책상 새 token으로 생성되므로 영향 없다. 같은 token 재등록 = device race or 자동 재시도 =
  // reject가 정확.
  //
  // `Date.now()` 기준 — device 시계 drift 위험을 피하려면 backend wall clock 사용해야 한다.
  const recentlyEnded = await readTripEndedStatus(c.env.TRIPS, incoming.token);
  if (recentlyEnded && Date.now() - recentlyEnded.endedAt < REGISTER_COOLDOWN_MS) {
    // #1663 — Seoul outage로 강제 종료된 trip은 cooldown 면제. 사용자가 재등록하면 즉시 허용.
    // 원래 #1425 cooldown 목적(device race/자동 재시도 차단)과 충돌 없음 — outage false-end는
    // 사용자 명시 재등록이며, 같은 token의 device race가 아니다.
    //
    // #2196 (ADR-025 cleanup) — 'rotated'/'superseded-by-reregister' 면제 분기는 rotation 폐기
    // (#2194)로 두 사유의 발생부 자체가 사라져 제거했다. 남은 legacy KV 엔트리는
    // `readTripEndedStatus`가 unknown value로 null 반환해 이 cooldown 블록 자체를 타지 않는다
    // (아래 `if (recentlyEnded && ...)` 진입 전에 이미 걸러짐) — 별도 회귀 없이 동등하게 degrade.
    if (recentlyEnded.endReason === 'seoul-outage') {
      console.log(
        JSON.stringify({
          msg: 'trip-recently-ended: bypass cooldown (#1663)',
          tokenPrefix: tokenPrefix(incoming.token),
          endedAt: recentlyEnded.endedAt,
          endReason: recentlyEnded.endReason,
          ageMs: Date.now() - recentlyEnded.endedAt,
        }),
      );
      // cooldown skip — 아래 getTrip / isSameSession 경로로 정상 진행
    } else if (recentlyEnded.endReason === 'destination' && incoming.waypoints.length > 0) {
      // #2912 — destination-recovery 좁은 예외. 10/7 아침 사고(S12, #2907/PR #2911)에서 backend가
      // trip을 destination으로 조기 종료했는데 사용자는 실제로 도달하지 않았던 사례 — payload가
      // 완전히 유효하고(waypoints 남음 = 아직 도달하지 않았다는 device 측 주장) 쿨다운이
      // 무조건 복구를 봉쇄했다. 쿨다운 자체는 제거하지 않는다 — 이 세 조건(①직전 종료 사유가
      // destination ②incoming waypoints 존재 ③아래 쿼터 미소진)을 모두 만족할 때만 우회한다.
      // 그 외 사유(eta-missing/expired/push-unrecoverable)는 기존대로 계속 차단(else 분기).
      // user-delete로 끝난 trip은 `writeTripEndedStatus`가 애초에 호출되지 않아(cleanupTripWithLa의
      // HTTP DELETE 호출부, options.reason 미지정) 이 tripStatus 마커 자체가 존재하지 않는다 —
      // 이 분기에 도달조차 하지 않는다.
      // #3006 PR-0a — 카운터 put 실패는 fail-open 금지(1h 3회 상한 보호, #2912 ⓓ) -> 503.
      let bypass: { allowed: boolean; count: number };
      try {
        bypass = await tryConsumeCooldownBypass(c.env.TRIPS, incoming.token);
      } catch (err) {
        if (!(err instanceof KvWriteUnavailableError)) throw err;
        return registerKvUnavailableResponse(c, err);
      }
      const { allowed, count: bypassCount } = bypass;
      if (allowed) {
        console.log(
          JSON.stringify({
            msg: 'trip-recently-ended: bypass cooldown (#2912 destination-recovery)',
            tokenPrefix: tokenPrefix(incoming.token),
            endedAt: recentlyEnded.endedAt,
            endReason: recentlyEnded.endReason,
            ageMs: Date.now() - recentlyEnded.endedAt,
            waypointsRemaining: incoming.waypoints.length,
            bypassCount,
          }),
        );
        // 관측(금지 사항 2 — 우회 발생 시 D1에 사유 기록, 남용/오작동 사후 판정용).
        await recordTripEvent(c.env.DB, {
          tokenHash: hashTripToken(incoming.token),
          kind: 'cooldown-bypass',
          meta: {
            endReason: recentlyEnded.endReason,
            ageMs: Date.now() - recentlyEnded.endedAt,
            waypointsRemaining: incoming.waypoints.length,
            bypassCount,
          },
        });
        // cooldown skip — 아래 getTrip / isSameSession 경로로 정상 진행
      } else {
        // 쿼터(DESTINATION_COOLDOWN_BYPASS_MAX) 소진 — 같은 token이 짧은 시간에 "destination
        // 종료 → 우회"를 반복(진짜 race/오작동 신호)한 경우 기존 쿨다운 거부로 fall back한다.
        console.log(
          JSON.stringify({
            msg: 'trip-recently-ended: reject re-register (#1425, #2912 bypass quota exhausted)',
            tokenPrefix: tokenPrefix(incoming.token),
            endedAt: recentlyEnded.endedAt,
            endReason: recentlyEnded.endReason,
            ageMs: Date.now() - recentlyEnded.endedAt,
            bypassCount,
          }),
        );
        // #3003 — bypass 쿼터 소진 거부. `cooldown-bypass`(허용분)는 이미 적재되는데 거부분은
        // console.log만 남아 D1에서 "우회가 몇 번 허용되고 언제부터 막혔나"의 뒷절반이 비었다.
        recordTripRegisterEvent(c, incoming.token, 'recently-ended-rejected', {
          endReason: recentlyEnded.endReason,
          ageMs: Date.now() - recentlyEnded.endedAt,
          bypassQuotaExhausted: true,
        });
        return c.json(
          { error: 'trip-recently-ended', reason: recentlyEnded.endReason },
          400,
        );
      }
    } else {
      console.log(
        JSON.stringify({
          msg: 'trip-recently-ended: reject re-register (#1425)',
          tokenPrefix: tokenPrefix(incoming.token),
          endedAt: recentlyEnded.endedAt,
          endReason: recentlyEnded.endReason,
          ageMs: Date.now() - recentlyEnded.endedAt,
        }),
      );
      // #3003 — #1425 쿨다운 거부(비-destination 사유). #2912가 "정당 재등록까지 차단"으로
      // 확정된 분기라 재발 여부를 D1으로 볼 수 있어야 한다.
      recordTripRegisterEvent(c, incoming.token, 'recently-ended-rejected', {
        endReason: recentlyEnded.endReason,
        ageMs: Date.now() - recentlyEnded.endedAt,
      });
      return c.json(
        { error: 'trip-recently-ended', reason: recentlyEnded.endReason },
        400,
      );
    }
  }

  // #2129 — per-token in-flight 직렬화. `getTrip → resetTripStateForNewRoute → putTrip` 사이
  // TOCTOU window에서 같은 token의 동시 POST가 interleave하면 유령 trip이 KV에 중복 생존하는
  // 회귀(2026-08-04 실탑승 evidence)가 발생한다. ADR-025(#2194) 하에서도 신원은 불변이지만
  // 이 구간을 여전히 원본 incoming token 기준으로 직렬화 — 같은 device의 두 요청이 반드시 같은
  // 큐에서 대기해 read-reset-write 사이클이 겹치지 않게 한다.
  const registerLockToken = incoming.token;
  let lockResult: { trip: Trip; isSameSession: boolean };
  try {
    lockResult = await withTripRegisterLock(
    registerLockToken,
    async () => {
      const directExisting = await getTrip(c.env, incoming.token);

      // #2196 (ADR-025 cleanup) — deviceToken 역인덱스 register-time fallback을 제거했다.
      // ADR-025(#2194) 하에서 `incoming.deviceToken`은 항상 `incoming.token`과 같은 값으로
      // 고정되고(`validateTrip`), 역인덱스도 항상 자기 자신(같은 token)을 가리킨다(#2175 describe
      // block, index.test.ts "ADR-025 이후 항상 자기 자신을 가리킴"). 즉 `directExisting===null`이면
      // 역인덱스 조회도 구조적으로 같은 miss만 재확인할 뿐 — 로테이션이 있던 시절(trip.token이
      // UUID로 갈라짐)에만 의미가 있던 트립-단위 소비자였다. 역인덱스 자체(쓰기 + GET/DELETE
      // 핸들러의 legacy 조회)는 APNs token refresh 복구 용도로 그대로 존치한다(ADR-025 Consequences).
      //
      // ADR-025 (#2194) — route 변경 시 in-place reset. trip 신원(`incoming.token`, 트립 수명
      // 동안 불변)은 유지한 채, route sig(`computeRouteSignature`)가 달라지면 구 route의 잔재
      // pending push만 제거(helper 내부 `cleanupPendingPushesForToken`)하고 downstream이
      // `existing=null`로 세션을 새로 취급(dedup/notification state 리셋)하도록 한다.
      //
      // archFlag=off (default): helper 는 `{ existing: directExisting, reset: false }` no-op
      // 반환 → 기존 동작 100% 유지 (Phase 1-3 dormant).
      //
      // ADR-022 B4의 token rotation(`rotateTripTokenForNewRoute`, 새 UUID 발급 + `trip:<oldToken>`
      // delete)은 폐기됐다 — 신원 churn이 rate-limit/역인덱스/dedup 키 전체를 sync 대상으로 만들어
      // 실패 표면을 늘렸다(2026-08-07 실탑승 tmsi34imn RCA, ADR-025). `trip:<incoming.token>`
      // 레코드는 항상 같은 key로 `putTrip`이 그 자리에서 갱신한다.
      //
      // 오늘 evidence(2026-07-03): 사용자 중곡→성수 trip 시작 시 이전 trip(중곡→용마산) 잔재
      // pending push 가 계속 발사돼 `08:37:25 bg fired station-passed 성수` 관측. route reset이
      // helper 의 `cleanupPendingPushesForToken` 을 실제 호출해 잔재 pending 제거.
      const routeReset = await resetTripStateForNewRoute(c.env.TRIPS, incoming, directExisting, {
        db: c.env.DB,
      });
      if (routeReset.reset) {
        console.log(
          JSON.stringify({
            msg: 'trip-register: route reset in-place (ADR-025, #2194)',
            tokenPrefix: tokenPrefix(incoming.token),
          }),
        );
      }
      const existing = routeReset.existing;
      const isSameSession = existing !== null && evaluateSameSession(existing, incoming);
    // #916 follow-up B — auto-prompt dedup 마커 보존. isSameSession=true(같은 trip 재등록)인 경우만
    // window 안이면 보존한다. 사용자가 lock 클리어 후 같은 trip context로 재등록하는 케이스에서
    // 중복 prompt 재발사를 차단 (fired+clear 분기 회복).
    //
    // #1886 RC-2 옵션 D — trip-scoped dedup reset.
    // isSameSession=false(새 trip 등록: 다른 경로/목적지)는 lastAutoPromptedAt을 보존하지 않는다.
    // T1→T2 연속 trip에서 T1의 dedup이 T2로 carry-over하던 회귀 차단.
    // 윈도우 만료/필드 부재면 undefined로 자연 리셋.
    const preservedLastAutoPromptedAt =
      isSameSession &&
      existing?.lastAutoPromptedAt !== undefined &&
      incoming.createdAt - existing.lastAutoPromptedAt < AUTO_PROMPT_DEDUP_WINDOW_MS
        ? existing.lastAutoPromptedAt
        : undefined;
    // #2308 — (#705/#1285의 register progress 적용을 대체) register는 진행 위치(progress)의 작성자가 아니다(R2 규칙). 같은 세션 재등록은 progress를 읽지도, trip.waypoints에
    // 적용하지도, 지우지도 않는다(lock·lockless 모두): device 재등록 waypoints에는 hopIndex가 없어 validateTrip이 배열 위치로 다시
    // 매기므로 hopIndex 적용은 head를 못 찾거나(되돌림) 우연히 다른 역에 맞았다(앞쪽 점프, 11/02). 진행 복구는 다음 cron tick의
    // 맞춤(`reconcileLockTripProgress`)이 내용 키로 한다. 세션 경계(다른 세션/route reset)에서만 지워 옛 headKey가 새 route의 같은 키를
    // 잘못 자르지 않게 한다.
    const sessionBoundary = routeReset.reset || (existing !== null && !isSameSession);
    if (sessionBoundary) {
      // #3006 PR-0a — lock 콜백 안이라 응답을 못 낸다. 전용 에러로 승격하면 바깥 catch가 503으로 바꾼다.
      try {
        await deleteProgress(c.env.TRIPS, incoming.token);
      } catch (err) {
        throw new KvWriteUnavailableError('deleteProgress', err);
      }
    }
    // #2554 (ADR-038 Phase 0) — same-session 재등록 시 보존할 boardingLock 산출(auto/manual 무관).
    // incoming이 있으면 그대로 채택(swap/재송신). 없으면 existing lock을 현재 waypoints와 정합할
    // 때만 보존한다 — 환승 후 stale leg-1 lock이 leg-2 waypoints에 살아남는 회귀를 차단(정합 실패
    // 시 drop → lockMissing → leg-2 프롬프트 정상). new-session 분기는 `...incoming`으로 자연 처리.
    const carriedBoardingLock = carryBoardingLock({
      incomingLock: incoming.boardingLock,
      isSameSession,
      existingLock: existing?.boardingLock,
      existingWaypoints: existing?.waypoints ?? [],
    });
    const baseTrip = isSameSession
      ? {
          ...incoming,
          waypoints: existing.waypoints,
          // #2628 (리뷰 P1-3) — createdAt(세션 시작 시각)을 existing 값으로 고정한다. 이전에는
          // `...incoming` spread가 매 재등록마다 incoming.createdAt(client가 보낸 값)으로
          // 덮어썼다 — device(`resolveTripCreatedAt`, useApnsTripRegistration.ts)는 같은
          // sessionKey 동안 값을 ref에 캐싱해 보통 불변으로 재송신하지만, 그 불변성은 client
          // 구현에 대한 신뢰일 뿐 backend가 직접 보장하지 않았다. `evaluateSameSession`의
          // createdAt-drift 분기(트레인코드 미사용 시 ≤5s 허용)를 통과할 때마다 backend가 그
          // incoming 값을 그대로 영속화하면, client 버그/다른 코드 경로가 매 재등록마다 조금씩
          // 다른 값을 보내는 경우 "진짜 세션 시작"이 수십~수백 회 재등록에 걸쳐 서서히
          // 밀릴 수 있다 — trip_metrics.started_at(D1)과 fired_count 집계 window(`trip.createdAt`
          // ~`endedAt`)의 하한이 이 값을 그대로 쓰므로 window가 진짜 세션 시작보다 늦게 시작해
          // 그 사이 발사된 cron-fire-attempt가 누락될 수 있다. existing.createdAt으로 고정해
          // client 송신값과 무관하게 backend가 직접 불변성을 보장한다.
          createdAt: existing.createdAt,
          // #3135 — 순서가 뒤집혀 늦게 도착한 옛 재등록이 expiresAt을 낮추지 못하게 max로 보존한다
          // (device B 하한 `시작+2h+GRACE`의 근거 "서버 expiresAt은 낮아지지 않는다"를 엄밀화).
          expiresAt: Math.max(existing.expiresAt, incoming.expiresAt),
          lastFiredPhase: existing.lastFiredPhase,
          // #1367 — cross-station dedup marker는 token 단위로 보존돼야 같은 trip 재등록 race에서
          // 윈도우 안 fire가 다시 통과하지 않는다.
          lastFiredStation: existing.lastFiredStation,
          lastEtaSeconds: existing.lastEtaSeconds,
          apnsEnv: existing.apnsEnv ?? incoming.apnsEnv,
          // #2554 (ADR-038 Phase 0) — boardingLock durable화. 재등록 시 device가 lock을 payload에
          // 안 실어도(incoming.boardingLock===undefined) existing lock을 auto/manual 구분 없이 보존한다.
          //
          // 기존(#916 follow-up A)은 backend auto-lock(autoLockedAt 마커)만 보존하고 사용자 수동
          // lock은 "명시 해제"로 오간주해 drop했다. 그러나 device는 GPS update마다 재등록(#578)하고
          // 그때마다 lock을 payload에 안 실을 수 있어, 수동 lock이 소실 → cron이 lockMissing으로
          // 판정 → "탑승하셨나요?" 프롬프트 재발사 회귀(2026-09-09 7→2 라이드 confirmed)의 root였다.
          // 명시 해제는 trip-end(trip 삭제) 또는 다른 trainCode swap(incoming truthy)으로만 일어나고
          // "lock만 풀고 trip 유지"하는 순수 release 경로는 존재하지 않으므로("undefined=release"
          // 채널 폐기 안전). lock은 TTL(LOCK_TTL_REFRESH_MS 30분, /boarding-lock/sync가 활성 중 갱신)로만
          // 자연 만료한다 (option 2, 사용자 결정 2026-09-09).
          //
          // 단, 보존은 lock이 현재 waypoints와 여전히 정합할 때만(carriedBoardingLock 산출 참조) —
          // 환승 후 stale leg-1 lock(line 7)이 leg-2(line 2) waypoints에 살아남아 leg-2 탑승
          // 프롬프트를 억제하는 회귀를 차단한다. inconsistent면 drop → 다음 cycle lockMissing →
          // leg-2 프롬프트 정상 발사. incoming.boardingLock이 truthy면(다른 trainCode 선택 또는 같은
          // lock 재송신) 그대로 채택돼 swap 경로가 동작.
          boardingLock: carriedBoardingLock,
          // 추적 baseline은 같은 lock이 유지될 때만 보존(cron 추적 연속성). swap(다른 trainCode)/
          // drop(inconsistent/부재)이면 리셋 — 새 head waypoint의 첫 push를 보장한다.
          lastTrackedArrivalEpoch:
            (incoming.boardingLock === undefined && carriedBoardingLock !== undefined) ||
            (incoming.boardingLock !== undefined &&
              existing.boardingLock?.trainCode === incoming.boardingLock.trainCode)
              ? existing.lastTrackedArrivalEpoch
              : undefined,
          // #586 C: Live Activity token/state는 별도 endpoint(`/live-activity/register`)로 관리.
          // 디바이스가 trip을 re-POST해도 register/deregister로 채워둔 값을 유지한다.
          activityPushToken: existing.activityPushToken,
          activityState: existing.activityState,
          // #706: 연속 etaMissing 카운터는 backend-only state — 디바이스가 같은 세션으로 re-register해도
          // 누적치를 보존해야 자동 종료가 정상 동작 (re-register마다 0으로 초기화되면 무한 폴링 회귀).
          // #903 (Seam G) — 구 버전은 여기서 지상 복귀(subsurface true→false) 전환 시 카운터를
          // 0으로 리셋했다(지하 인내 임계 10 누적분이 지상 임계 5에 곧장 걸려 즉시 자동 종료되는
          // 회귀 방지 목적). #2644가 `resolveEtaMissingThreshold`의 입력을 trip.subsurface에서
          // waypoint의 stations.json environment로 교체하면서 그 회귀 자체가 성립하지 않게 됐다
          // (threshold는 이제 device register 시점 신호가 아니라 그 cycle의 waypoint 정적 속성으로
          // 결정) — 이 리셋은 더 이상 아무 회귀도 막지 않는 죽은 분기라 제거한다.
          consecutiveEtaMissing: existing.consecutiveEtaMissing,
          // #819: boarding-prompt 발사 카운터는 backend-only state — 디바이스가 같은 세션으로
          // re-register하더라도 trip당 1회 + 5분 silence 정책을 유지해야 한다 (re-register마다
          // reset되면 spam 회귀).
          boardingPromptState: existing.boardingPromptState,
          // #3042 (10/18 race root) — "incoming이 항상 최신이라 그대로 받는다"는 전제가 깨졌다:
          // device register effect의 재실행(cancelled 가드 부재)으로 같은 세션이 1초 내 2연발
          // 등록될 수 있고, "context 있는 발 → context 없는 발" 순서면 100% 소실한다. 다른
          // backend-authoritative 필드와 같은 패턴으로 — incoming에 있으면 incoming 채택(최신
          // 우선 유지), 없으면 existing 보존.
          promptGeoContext: incoming.promptGeoContext ?? existing.promptGeoContext,
          promptDisplay: incoming.promptDisplay ?? existing.promptDisplay,
          // #916 follow-up B — same session에선 같은 trip이므로 그대로 보존.
          lastAutoPromptedAt: existing.lastAutoPromptedAt,
          // #2153 — 신선도 게이트 anchor도 backend-only state. re-register마다 incoming(항상
          // undefined — device가 보내지 않는 필드)으로 덮이면 매 재등록마다 anchor가 사라져
          // createdAt fallback으로 되돌아가는 회귀가 생긴다. same session이면 그대로 보존.
          originProximityAt: existing.originProximityAt,
          // #3158 — vanish-swap 정정 표식은 backend-only state. 재등록이 지우면 시간표 후속 정정이 소실된다.
          renumberSuccessor: existing.renumberSuccessor,
          // #3141 — lock 번호 교체 이력도 backend-only state. 재등록이 지우면 옛 번호로 알린 역이 재발사된다.
          lockCodeHistory: existing.lockCodeHistory,
          // #2547 — leg-2 anchor 계열도 backend-only state(device는 이 필드들을 보내지 않음 →
          // incoming은 항상 undefined). same-session 재등록마다 덮이면 환승 후 stamp된 anchor가
          // walk-gate 경과 전에 소실돼 leg-2 탑승 프롬프트/lock이 영영 발사되지 않는 회귀가 생긴다
          // (originProximityAt #2153과 동일 클래스). legResolveStreak도 함께 보존해야 #2540의
          // K회 연속확증 카운터가 재등록마다 리셋돼 승격이 무력화되지 않는다.
          currentLegAnchor: existing.currentLegAnchor,
          legBoardingEligibleAt: existing.legBoardingEligibleAt,
          legBoardingPromptState: existing.legBoardingPromptState,
          legResolveStreak: existing.legResolveStreak,
          // #2628 — lock 생애 이력 / boarding-prompt 응답 stamp도 backend-only state. same-session
          // 재등록마다 `...incoming`(둘 다 안 보내는 필드)로 덮이면, lock이 이번 요청 시점에 일시
          // 해제돼 있어도(예: disembark 후 GPS update 재등록) putTrip의 자동 stamp(현재 boardingLock
          // 유무만 봄)가 커버 못하는 "과거에 부착됐었다"는 사실이 소실된다. 명시 보존으로 방지.
          lockEverAttached: existing.lockEverAttached,
          // K5 #2926 PR-B — lock 해제 시각(lockless 시한 종료 기준). backend-only라 incoming이 항상 덮는다.
          locklessSince: existing.locklessSince,
          boardingPromptResponded: existing.boardingPromptResponded,
          // #3144 (v8 D3) — boardingResponse: 현재 leg 응답 마커. backend-only state라 device가 보내지 않아
          // `...incoming`이 항상 undefined로 덮는다(위 lockEverAttached/legResolveStreak 계열과 같은 클래스).
          // 소실되면 D3 resolver 게이트가 영구히 닫힌다.
          boardingResponse: existing.boardingResponse,
          // #3007 PR-3 — 정지 질문 상태(질문 시각/[계속] 응답/due 적재 마커)는 backend-only. 재등록이 지우면 질문 후 5분 판정이
          // 소실돼 자동 종료가 영영 안 되거나(shownAt) [계속]이 무시된다(continuedAt). 새 세션 branch는 `...incoming`이라 자연 소거.
          endPromptShownAt: existing.endPromptShownAt,
          endPromptContinuedAt: existing.endPromptContinuedAt,
          endPromptAutoEndDueLoggedFor: existing.endPromptAutoEndDueLoggedFor,
          // #3221 — LA 분리 capability / push-to-start token. device가 재등록에 안 실어도(incoming 부재) 보존,
          // 실으면 incoming 채택(token rotation). putTrip 횟수는 불변(KV +0).
          laClient: incoming.laClient ?? existing.laClient,
          boardingPushToStartToken: incoming.boardingPushToStartToken ?? existing.boardingPushToStartToken,
        }
      : {
          ...incoming,
          // #916 follow-up B — 새 세션(createdAt drift > 5s)으로 판정돼 incoming으로 전면 교체되더라도
          // 같은 token + window 안이면 auto-prompt dedup 마커는 보존. backend가 직전에 auto-lock 시도/
          // 발사한 trip 컨텍스트의 재발사 ping-pong을 차단한다.
          lastAutoPromptedAt: preservedLastAutoPromptedAt,
          // #1370 L1 — corrected apnsEnv 보존. 같은 token = 같은 디바이스 = 같은 APNs env이므로
          // session 경계(환승 후 새 trainCode 등)와 무관하게 self-heal로 정정된 env가 유지돼야 한다.
          // 보존 안 하면 새 session 첫 push마다 mismatch retry가 반복돼 첫 push latency + 일부 drop 위험
          // (#1370 evidence: 환승 후 7호선 매역 silent push 손실).
          // existing 부재(brand-new token) 또는 existing.apnsEnv 부재(legacy trip)면 incoming 값으로 자연 fallback.
          apnsEnv: existing?.apnsEnv ?? incoming.apnsEnv,
        };

    // #2308 — 세션 노선 원본: 새 세션은 검증된 incoming waypoints로 1회 채우고, 같은 세션은 보존한다(구 trip은 existing.waypoints).
    const mergedTrip: Trip = {
      ...baseTrip,
      routeWaypoints: isSameSession ? (existing.routeWaypoints ?? existing.waypoints) : incoming.waypoints,
      // #3036 (O3) — trackingOptIn(목적지만 설정) trip의 출발역 질문 허용 창. 등록 시각(server clock)과 이번 등록의
      // 출발역 거리/fix(타이밍 전용)로 시작 시각을 정하고, 같은 세션 재등록은 "더 가깝다는 증거"만 창을 당긴다.
      // 기존 putTrip에 편승하므로 KV write 추가 0. 의향이 trackingOptIn이 아니면(안내 시작 등) 창은 쓰이지 않는다.
      ...originPromptWindowPatch(isSameSession ? existing.originPromptWindow : undefined, incoming, Date.now()),
    };
    // #3023 — 재등록도 활동성 핸들러. same-session 재등록이 짧은 잔여 TTL로 들어와도
    // 여기서 sliding 연장을 적용한다(대부분은 incoming.expiresAt이 이미 새 값이라 no-op).
    const extendedTrip = extendTripExpiryOnActivity(mergedTrip, Date.now());
    // #3300 PR-3a (§3 #2, §9) — flag on이면 lock 관련 필드(+LA 토큰)는 DO 셀이 권위다. 낡은 existing carry 금지.
    const trip = (await readCellStage(c.env))
      ? await applyRegisterCells(c.env, extendedTrip, { existing, incoming, routeReset: routeReset.reset, isSameSession })
      : extendedTrip;

      // #3006 D — KV 쓰기 실패 시 **503 + Retry-After**. 500이 아닌 이유: 등록이 실제로
      // 실패했으므로 200은 거짓말이지만, 500은 device 재시도 로직(#1960 `scheduleRegisterRetry`)이
      // 영구 실패처럼 다루는 신호다. 쿼터/일시 장애는 **재시도하면 복구되는 실패**이므로
      // 503 + Retry-After로 그 사실을 전달한다(2026-10-15 실측: 이 경로 500 × 9 → trip이
      // backend에 영영 안 생겨 LA 토큰 404 × 12 → LA 영구 부재).
      //
      // `/position`과 달리 degrade(200)가 불가능하다 — trip 레코드가 없으면 cron도 push도
      // 성립하지 않는다. 에러 문자열은 보지 않는다(쿼터 판별 금지, `/position`과 동일 원칙).
      try {
        await putTrip(c.env.TRIPS, trip);
      } catch (err) {
        // 직렬화 콜백 안에서는 응답을 반환할 수 없다(이 콜백의 계약은 `{trip, isSameSession}`).
        // 전용 에러로 승격해 호출부가 503으로 매핑한다 — 그 외 에러는 그대로 전파돼 500을
        // 유지한다(로직 버그를 503으로 가리지 않기 위함).
        throw new KvWriteUnavailableError('putTrip', err);
      }

      // #2452 — cron listTrips() list-quota 게이트 마커. REGISTER 성공(생성/업데이트 공통)
      // 시에만 stamp한다 — POST /position에서는 절대 stamp하지 않는다(#2450 write throttle을
      // 되돌리지 않기 위함). TTL은 trip.expiresAt에 정렬(activeTripsGate.ts 참조). KV write
      // 실패는 graceful하지만 register 응답 차단 없이 관측 가능하도록 로그를 남긴다 — 이 마커가
      // 유실되면 cron이 이 trip을 영영 스캔하지 못할 수 있는 유일한 실패 지점이기 때문
      // (cron 쪽 refreshActiveTripsMarker는 마커가 이미 있을 때만 동작).
      try {
        await markTripRegistered(c.env.TRIPS, trip.expiresAt, Date.now());
      } catch (e) {
        console.log(
          JSON.stringify({
            msg: 'active-trips marker stamp on register failed (#2452)',
            tokenPrefix: tokenPrefix(trip.token),
            error: String(e),
          }),
        );
      }

      // #2175 — deviceToken 역인덱스를 이번에 확정된 trip.token으로 갱신. ADR-025(#2194) 하에서
      // 신원=deviceToken이라 이 값은 항상 trip.token 자기 자신을 가리키지만(#2196), APNs token
      // refresh로 deviceToken 자체가 바뀌는 드문 이벤트를 GET/DELETE 핸들러가 복구할 수 있도록
      // 역인덱스는 그대로 존치·갱신한다. deviceToken이 없는(손상 payload) 경우는 기록하지 않는다.
      if (trip.deviceToken !== undefined) {
        // #3006 PR-0a — trip은 이미 저장된 뒤라 역인덱스 실패로 등록을 실패시키지 않는다(로그만).
        // 역인덱스는 APNs token refresh 복구용 보조 경로다.
        try {
          await putDeviceTripIndex(c.env.TRIPS, trip.deviceToken, trip.token, trip.expiresAt);
        } catch (e) {
          console.log(
            JSON.stringify({
              msg: 'device-trip index put on register failed (#3006)',
              tokenPrefix: tokenPrefix(trip.token),
              error: String(e),
            }),
          );
        }
      }

      return { trip, isSameSession };
    },
    );
  } catch (err) {
    // #3006 D — KV 쓰기 장애만 503으로 매핑한다. 그 외 에러는 재전파 → `app.onError`가 적재하고
    // 기존과 동일한 500을 낸다(로직 버그를 재시도 가능한 실패로 가리지 않는다).
    if (!(err instanceof KvWriteUnavailableError)) throw err;
    return registerKvUnavailableResponse(c, err);
  }
  const { trip, isSameSession } = lockResult;

  // #2144 — register 성공(putTrip 완료) 후 같은 token의 옛 tripStatus 종료 마커를 정리한다.
  // 위 cooldown 판정(#1425 reject / #1663 seoul-outage bypass)이 이미 끝난 뒤라 cooldown 의미는
  // 보존된다. 정리하지 않으면 새 trip이 활성 중에도 옛 endedAt 기록이 TTL까지 KV에 남아
  // 진단 혼선(활성 trip + '종료됨' 기록 공존)을 유발한다. KV delete 실패는 graceful —
  // register 응답을 차단하지 않는다.
  if (recentlyEnded !== null) {
    try {
      await deleteTripEndedStatus(c.env.TRIPS, registerLockToken);
    } catch (e) {
      console.log(
        JSON.stringify({
          msg: 'trip-status delete on register success failed (#2144)',
          tokenPrefix: tokenPrefix(registerLockToken),
          error: String(e),
        }),
      );
    }
  }

  // #1701 — 새 세션 분기에서는 SSoT mirror도 강제 cleanup. cleanupTripWithLa가 이미 4 종료
  // 경로에서 deleteSsot를 호출하지만, 종료 후 KV TTL 자연 만료를 기다리는 동안 같은 token으로
  // 새 trip이 등록되거나, cleanup 호출 자체가 race로 누락된 경우(예: trip TTL 만료 → cron이
  // 그냥 skip → trip + SSoT 둘 다 KV에 남음 → 새 POST /trips가 SSoT 살아있는 상태에서 등록)에
  // 옛 stationName이 device로 forward되는 회귀가 발생한다. 새 세션 판정 시 SSoT 즉시 reset해
  // 후속 lazy-seed가 새 waypoint.stationName으로 정착되도록 강제한다.
  // KV delete 실패 graceful — putTrip 성공이 우선이며 trip 등록을 차단하지 않는다.
  if (!isSameSession) {
    try {
      await deleteSsot(c.env.TRIPS, incoming.token);
    } catch (e) {
      console.log(
        JSON.stringify({
          msg: 'ssot delete on new session failed (#1701)',
          tokenPrefix: tokenPrefix(incoming.token),
          error: String(e),
        }),
      );
    }
  }

  // P0-1 (#1577) — Site 6 of 6: trip-mutation 적재 (V8b /trips rate 검증).
  writeMetric(c.env, {
    eventType: 'trip-mutation',
    tripToken: trip.token,
    reason: trip.boardingLock ? 'lock-active' : 'lockless',
    hopIndex: trip.waypoints[0]?.hopIndex,
  });

  // #2264 (Epic #2260, ADR-031 Phase 1) — TripDO shadow dual-write. flag off(default)면
  // no-op. KV write(putTrip)는 이미 위에서 완료됐으므로 실패해도 trip 등록에 영향 없다.
  await dualWriteTripDo(c.env, trip);

  // 백엔드 realtimePosition trainCode resolver (committed architecture, 2026-09-03) — tap-시점
  // 즉시 시도. 실제 열차는 탑승역에서 ~20-30s 안에 떠난다 — cron(≤60s 주기)만 기다리면 dwell
  // window를 놓쳐 station 정확 일치 매칭이 영구 실패할 위험이 있다(열차가 이미 다음 역으로
  // 넘어가 버림). anchor(promptDisplay + infoModeEnabled=true)가 backend에 처음 도달하는 이
  // 시점 — 즉 탭 직후, 열차가 아직 탑승역에 있을 가능성이 가장 높은 시점 — 에 1회 즉시 시도해
  // 그 창을 잡는다. `scheduleTripEvent`와 동일 waitUntil 패턴으로 register 응답 latency에
  // 얹지 않고, 실패/예외는 전부 swallow — register 자체(위에서 이미 persist 완료)는 절대
  // 실패시키지 않는다. cron(`scheduled.ts`)은 retry로 그대로 유지 — 이 tap-time 시도가
  // 실패해도(dwell window를 못 잡았거나 ambiguous) 다음 cycle이 계속 재평가한다.
  //
  // #3144 (v8 D3-A, ADR-043) — 위 설명의 "탭 직후" 전제는 거짓이었다(device는 GPS update마다
  // 재등록, 173 D1 trip-register 10행+). infoModeEnabled(목록 탭이 켜는 의향)만으로 프롬프트 응답
  // 없이 lock을 붙이던 경로를 닫는다 — 현재 leg에 대한 boarding-prompt 응답 마커(boarding-confirm
  // 'boarded' 핸들러 stamp, same-session carry)가 있을 때만 "응답 후 trainCode 미해소 재시도"로
  // 동작한다. register-time은 #2957 release 로직을 여전히 거치지 않는다(무변경 상속).
  if (
    trip.infoModeEnabled === true &&
    trip.boardingLock === undefined &&
    hasBoardingResponseForCurrentLeg(trip)
  ) {
    scheduleTripEvent(c, resolveBoardingAnchorAtRegister(c.env, trip));
  }

  // #3144 — 구 빌드가 register body로 직접 보낸 boardingLock(b7, #2709 이후 미송신)도 부착 지점이므로
  // 출처를 D1에 남긴다. 같은 열차의 재송신(existing 동일 trainCode)은 신규 부착이 아니라 제외.
  const { boardingLock: incomingLock } = incoming;
  const existingLockTrainCode = existingForRateLimit?.boardingLock?.trainCode;
  if (incomingLock !== undefined && incomingLock.trainCode !== existingLockTrainCode) {
    scheduleTripEvent(
      c,
      recordLockAttached(c.env.DB, {
        token: trip.token,
        lock: incomingLock,
        path: 'register-incoming',
        hasResponseMarker: hasBoardingResponseForCurrentLeg(trip),
      }),
    );
  }

  // #3003 — 성공 1건 적재. 이 이벤트가 **0건이면 등록 경로 자체가 끊긴 것**이고, 있으면
  // 원인은 그 뒤(LA 토큰 등록 / cron 발사)로 좁혀진다 — #2977이 LA 토큰에서 쓴 1차 분기 구조.
  //
  // `existedAtRequestStart`는 `existingForRateLimit`(위에서 이미 읽어둔 값) 기준이라 추가 KV
  // read가 없다. **`isNew`라고 부르지 않는 이유**: 그 값은 요청 **시작 시점** 스냅샷이고,
  // 뒤따르는 per-token 직렬화 구간에서 동시 요청이 trip을 만들면 실제 신규성과 어긋날 수 있다.
  recordTripRegisterEvent(c, trip.token, 'stored', {
    existedAtRequestStart: existingForRateLimit !== null,
  });

  // #1897 (RC-5) — KV에 박힌 권위 apnsEnv 를 device로 echo. device 는 이를 stamp 해 다음
  // register 시 build env 대신 송신 → backend self-heal(envCorrected) 발동을 0에 수렴.
  // existing.apnsEnv 가 corrected 된 경우(#1370 L1) 그 값이 그대로 device 로 전달된다.
  // 구 device는 응답에서 본 필드를 무시 (backward-compatible).
  return c.json({
    ok: true,
    token: trip.token,
    confirmedEnv: trip.apnsEnv ?? 'sandbox',
  });
});

/**
 * silent push 게이트 outcome 텔레메트리 (#498).
 * 클라가 30분 주기로 alarmLog 카운트를 누적 upload한다.
 * Trip 존재 여부는 확인하지 않는다 — 만료된 trip의 텔레메트리도 보존(데이터 완전성).
 */
app.post('/telemetry/silent-push', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const payload = validateTelemetryUpload(body);
  if (!payload) return c.json({ error: 'invalid_payload' }, 400);

  const writer = c.env.TELEMETRY;
  if (writer) {
    writeTelemetryDataPoints(writer, payload);
  }
  console.log(
    JSON.stringify({
      msg: 'telemetry uploaded',
      tokenPrefix: tokenPrefix(payload.token),
      received: payload.received,
      fired: payload.fired,
      skipped: payload.skipped,
      sink: writer ? 'ae' : 'none',
    }),
  );
  return c.json({ ok: true });
});

/**
 * 매역 알림 recall KPI upload (#919, Epic #912 A4).
 *
 * Trip 1건 종료 시 client(`alarmLogTelemetry.computeAndUploadTripRecall`)가 산출한 recall %와
 * 게이트별 차단 분포를 Analytics Engine에 적재한다. 클라가 idempotency 가드를 가지므로 같은
 * tripStart 재호출은 안 옴 — backend는 단순 적재.
 *
 * Trip 존재 여부 확인 안 함 — trip이 이미 만료된 경우에도 telemetry는 보존(데이터 완전성).
 * TELEMETRY binding 미설정 시 graceful no-op (개발 환경 호환, `/telemetry/silent-push`와 동형).
 */
app.post('/telemetry/recall', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const payload = validateRecallUpload(body);
  if (!payload) return c.json({ error: 'invalid_payload' }, 400);

  const writer = c.env.TELEMETRY;
  if (writer) {
    recordRecallUpload(writer, payload);
  }
  console.log(
    JSON.stringify({
      msg: 'recall uploaded',
      tokenPrefix: tokenPrefix(payload.token),
      expectedStops: payload.expectedStops,
      firedStops: payload.firedStops,
      recallPct: payload.recallPct,
      sink: writer ? 'ae' : 'none',
    }),
  );
  return c.json({ ok: true });
});

/**
 * A3 사전 예약 효과 텔레메트리 upload (#918, Epic #912 P1).
 *
 * Trip 1건 종료 시 client(`prescheduledLogTelemetry.computeAndUploadTripPrescheduled`)가 산출한
 * miss rate / station 정확도 / fire delta sample을 Analytics Engine에 적재한다.
 * recall과 동형 — client에 idempotency 가드 (LAST_UPLOADED_PRESCHEDULED_TRIP_START_KEY).
 *
 * Trip 존재 여부 확인 안 함 — trip 만료 케이스에도 telemetry 보존.
 * TELEMETRY binding 미설정 시 graceful no-op.
 */
app.post('/telemetry/prescheduled', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const payload = validatePrescheduledUpload(body);
  if (!payload) return c.json({ error: 'invalid_payload' }, 400);

  const writer = c.env.TELEMETRY;
  if (writer) {
    recordPrescheduledUpload(writer, payload);
  }
  console.log(
    JSON.stringify({
      msg: 'prescheduled uploaded',
      tokenPrefix: tokenPrefix(payload.token),
      scheduledCount: payload.scheduledCount,
      firedCount: payload.firedCount,
      stationAccurateCount: payload.stationAccurateCount,
      deltaSamples: payload.fireDeltaSamplesMs.length,
      sink: writer ? 'ae' : 'none',
      // #986 — miss trip 진단 컨텍스트. 없으면 omit (JSON.stringify가 undefined 자동 제거).
      // Logpush로 사후 root cause 분석 (AE blob에는 미적재 — free-form/PII 회피).
      missContext: payload.missContext,
    }),
  );
  return c.json({ ok: true });
});

/**
 * BFF `/progress` 폴링 수신율 텔레메트리 upload (#1173, Epic #1008 C 단기 B5).
 *
 * Client SeoulBffProgressProvider가 폴링 윈도우 단위로 attempts/received를 집계해 업로드.
 * TELEMETRY binding 미설정 시 graceful no-op (recall/prescheduled 동형).
 *
 * 본 엔드포인트는 catalog SSOT(`serverProgressReceived`)와 짝 — 95% 충족이
 * B5(server progress) optional → required 승격 게이트 측정 신호.
 */
app.post('/telemetry/server-progress', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const payload = validateServerProgressUpload(body);
  if (!payload) return c.json({ error: 'invalid_payload' }, 400);

  const writer = c.env.TELEMETRY;
  if (writer) {
    recordServerProgressUpload(writer, payload);
  }
  console.log(
    JSON.stringify({
      msg: 'server-progress uploaded',
      tokenPrefix: tokenPrefix(payload.token),
      attempts: payload.attempts,
      received: payload.received,
      sink: writer ? 'ae' : 'none',
    }),
  );
  return c.json({ ok: true });
});

/**
 * Shadow Stage 1-3 vs server progress delta 텔레메트리 upload (#1174, Epic #1008 C 단기 B5).
 *
 * Client가 같은 trip tick에서 server `BffProgressResponse.waypointIndex`와 local
 * `stationProgressEstimator` 결과가 모두 살아있을 때 |serverIdx - estimatorIdx|(arc-index hop)을
 * 누적해 폴링 윈도우 단위로 업로드한다. backend는 단순 적재 — TELEMETRY binding 미설정 시
 * graceful no-op (recall/prescheduled/server-progress 동형).
 *
 * 본 엔드포인트는 catalog SSOT(`deltaVsEstimatorIndex`)와 짝 — 1주 baseline P50/P95가
 * B5(server progress) optional → required 승격 시 P95 임계 결정 근거.
 */
app.post('/telemetry/delta-vs-estimator', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const payload = validateDeltaVsEstimatorUpload(body);
  if (!payload) return c.json({ error: 'invalid_payload' }, 400);

  const writer = c.env.TELEMETRY;
  if (writer) {
    recordDeltaVsEstimatorUpload(writer, payload);
  }
  console.log(
    JSON.stringify({
      msg: 'delta-vs-estimator uploaded',
      tokenPrefix: tokenPrefix(payload.token),
      sampleCount: payload.deltaSamples.length,
      sink: writer ? 'ae' : 'none',
    }),
  );
  return c.json({ ok: true });
});

/**
 * 회귀 카운터 텔레메트리 upload (#1261, Epic #1204 그룹 0).
 *
 * 클라이언트가 trip 종료 시 누적된 회귀 8/10/11/12 발생 수를 보고한다.
 * 5분 sliding window + 일별 KV 카운터에 적재 + AE binding 있으면 datapoint write.
 * Trip 존재 여부 확인 안 함 — trip 만료 케이스에도 telemetry 보존(데이터 완전성).
 */
app.post('/telemetry/regression', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const payload = validateRegressionUpload(body);
  if (!payload) return c.json({ error: 'invalid_payload' }, 400);

  await incrementRegressionCounters(c.env.TRIPS, Date.now(), payload.counts);

  const writer = c.env.TELEMETRY;
  if (writer) {
    writeRegressionDataPoints(writer, payload);
  }
  console.log(
    JSON.stringify({
      msg: 'regression uploaded',
      tokenPrefix: tokenPrefix(payload.token),
      counts: payload.counts,
      sink: writer ? 'ae' : 'none',
    }),
  );
  return c.json({ ok: true });
});

/**
 * 회귀 카운트 조회 (#1261, Epic #1204 그룹 0).
 *
 * 운영자가 wrangler tail 없이 5분/일/주 추이 확인. DebugModal Regressions 섹션
 * (그룹 0 PR C)도 동일 endpoint 사용 (앱이 ADMIN_TOKEN 소지하는 운영 빌드 한정).
 * 응답은 알려진 모든 id를 포함 (0이어도 키 유지 — 클라이언트 표 안정성).
 *
 * Auth: `Authorization: Bearer <ADMIN_TOKEN>` — `/admin/feedback`, `/admin/quota`와 동일 정책.
 * 운영 지표 시계열을 비인증 노출하지 않기 위함.
 */
app.get('/admin/telemetry/regressions', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  const counts = await readRegressionCounters(c.env.TRIPS, Date.now());
  return c.json({ ids: KNOWN_REGRESSION_IDS, counts });
});

/**
 * Device raw signal dump upload (#1520, ADR-015 §10 P5 / PR-B).
 *
 * Trip 종료 시 device가 `useFusedNearestStation` ring buffer(capacity 120)을 한 번 보낸다.
 * KV에 `dump:{corrId}` 키로 60일 TTL 적재 — 운영자가 `/admin/signals/export?corrId=`로 조회.
 *
 * Body: { corrId, token, entries[] }
 *   - corrId: `${epoch ms}-${8 hex}` 형식 (device tripCorrId.ts와 정합)
 *   - token: APNs device token (8자 prefix만 KV에 저장 — PII 보호)
 *   - entries: RawSignalEntry[] (1~500개, schema 검증은 device 책임 — forward compat)
 *
 * Response:
 *   200 { ok: true, accepted: N }      — 정상 적재
 *   400 { error: 'invalid_json' | 'invalid_payload' }
 *   503 { error: 'raw_signals_unavailable' } — RAW_SIGNALS binding 미설정 (개발 환경 호환)
 *
 * Idempotency: 같은 corrId 재호출은 덮어쓰기 — device가 outbox flush로 retry해도
 *   server side에서 별도 dedup 불필요 (entries는 동일 trip의 동일 buffer 스냅샷).
 */
app.post('/signals/dump', async (c) => {
  const kv = c.env.RAW_SIGNALS;
  if (!kv) return c.json({ error: 'raw_signals_unavailable' }, 503);

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const payload = validateSignalDumpUpload(body);
  if (!payload) return c.json({ error: 'invalid_payload' }, 400);

  try {
    await storeSignalDump(kv, payload, Date.now());
  } catch (err) {
    void captureBackendException(c.env, err, { path: 'signals/dump', corrId: payload.corrId });
    return c.json({ error: 'store_failed' }, 500);
  }

  console.log(
    JSON.stringify({
      msg: 'signal dump stored',
      tokenPrefix: tokenPrefix(payload.token),
      corrId: payload.corrId,
      entries: payload.entries.length,
      maxEntries: MAX_DUMP_ENTRIES,
    }),
  );
  return c.json({ ok: true, accepted: payload.entries.length });
});

/**
 * Device alarmLog telemetry forward (#1579, Phase 0 epic #1576 P0-3).
 *
 * Trip 종료 시 device가 alarmLog 200 + fusionLog 200 + gpsDrops 100 + backendSsotSnapshot +
 * deviceMetadata를 한 번 forward. R2 `trip-evidence/YYYY/MM/DD/{tokenPrefix}-{tripStartedAt}.ndjson`
 * 키로 90일 보관 (lifecycle 룰은 Cloudflare Dashboard에서 운영자가 수동 설정).
 *
 * Body: { token, tripStartedAt, tripEndedAt, alarmLog[], fusionLog[], gpsDrops[],
 *         backendSsotSnapshot, deviceMetadata: { os, appVersion?, locale? } }
 *
 * Response:
 *   200 { ok: true, key, size }
 *   400 { error: 'invalid_json' | 'invalid_payload' }
 *   503 { error: 'telemetry_r2_unavailable' } — TELEMETRY_R2 미바인딩 (개발 환경 호환)
 *
 * Privacy: token은 8자 prefix만 R2 key/customMetadata에 저장 (원문 미저장).
 */
app.post('/telemetry/alarm-log', async (c) => {
  const r2 = c.env.TELEMETRY_R2;
  if (!r2) return c.json({ error: 'telemetry_r2_unavailable' }, 503);

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const payload = validateAlarmLogForward(body);
  if (!payload) return c.json({ error: 'invalid_payload' }, 400);

  const { key, size } = await storeAlarmLogForward(r2, payload);

  console.log(
    JSON.stringify({
      msg: 'telemetry-forward-success',
      tokenPrefix: tokenPrefix(payload.token),
      key,
      size,
      tripStartedAt: payload.tripStartedAt,
      durationMs: payload.tripEndedAt - payload.tripStartedAt,
      alarmLog: payload.alarmLog.length,
      fusionLog: payload.fusionLog.length,
      // #1706 — 별 ring 채널. 점령 회귀 측정 baseline.
      fusionTierLog: payload.fusionTierLog.length,
      gpsDrops: payload.gpsDrops.length,
    }),
  );
  return c.json({ ok: true, key, size });
});

/**
 * Raw signal dump export (#1520). 운영자가 corrId로 적재된 dump를 조회한다.
 *
 * Auth: `Authorization: Bearer <ADMIN_TOKEN>` — admin endpoint 공통 정책.
 * Query: `?corrId={cid}` — 필수.
 *
 * Response:
 *   200 { corrId, tokenPrefix, entries[], uploadedAt }
 *   400 { error: 'invalid_corrId' }
 *   404 { error: 'not_found' }
 *   401/503: 인증/binding 정책 동일 (`/admin/feedback` 패턴).
 */
app.get('/admin/signals/export', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  const kv = c.env.RAW_SIGNALS;
  if (!kv) return c.json({ error: 'raw_signals_unavailable' }, 503);

  const corrId = c.req.query('corrId');
  if (!corrId) return c.json({ error: 'invalid_corrId' }, 400);

  const stored = await readSignalDump(kv, corrId);
  if (!stored) {
    // invalid pattern과 not-found를 같은 응답으로 구분 — readSignalDump가 pattern 위반 시 null 반환.
    // 호출자(운영자) 입장에서 둘 다 "조회 불가" 동일 의미이므로 404로 정렬.
    return c.json({ error: 'not_found' }, 404);
  }
  return c.json({ corrId, ...stored });
});

/**
 * Recall KPI 집계 query 노출 (#919, Epic #912 A4 후속).
 *
 * 운영 대시보드(Grafana / Notion KPI 카드)가 Cloudflare Analytics Engine SQL HTTP API로
 * 그대로 호출할 수 있는 쿼리 문자열을 SSOT로 반환한다. Worker AE binding은 *write* 전용이라
 * 워커 자체가 SQL을 실행하지 않는다 — 본 엔드포인트는 query catalog + dataset metadata만 노출.
 *
 * `TELEMETRY` binding이 활성화되지 않은 환경에서도 query는 그대로 반환된다(available=false).
 * 대시보드는 available 플래그로 "데이터 미수집 중" 안내 배너를 노출할 수 있다.
 *
 * Privacy: query / dataset 메타만 노출 — 사용자 식별자/원문 미노출.
 */
app.get('/metrics/recall/summary', (c) => {
  return c.json({
    dataset: RECALL_DATASET,
    available: c.env.TELEMETRY !== undefined,
    minRecallRatioThreshold: MIN_RECALL_RATIO_THRESHOLD,
    // #1003 — alert severity 등급 분리. dashboard도 두 임계 모두 노출.
    recallThresholdCritical: RECALL_THRESHOLD_CRITICAL,
    opsPageUrl: RECALL_OPS_PAGE_URL,
    queries: RECALL_QUERIES,
  });
});

/**
 * Observability metrics endpoint (#1752, #1503 M3 Sub 2, #1889 RC-19).
 *
 * DebugModal(Sub 1)이 1h cron이 미리 집계한 4 KPI를 읽어 표시한다.
 * 집계 결과가 없으면(cron 미실행/첫 배포) 실시간으로 계산해 반환하고 KV에 적재.
 *
 * Auth: `Authorization: Bearer <ADMIN_TOKEN>` 필수 — admin 공통 정책.
 * Query: `?window=24h` (현재 24h만 지원 — 추후 확장 가능 구조)
 *
 * Response 200:
 *   { accuracyRatio, silentPushDeliveryRatio, locklessMissRatio, boardableMissRatio, window, timestamp }
 *   stale fallback 시 `X-Stale-Cache: true` + `X-Error: <reason>` header.
 * Response 401/503: 인증/binding 정책 동일 (TELEMETRY_R2 미바인딩 시 503 graceful)
 *
 * #1889 RC-19 — KV day-limit 초과 / compute throw 시 last-success cache로 fail-open.
 *   사용자 dashboard가 "no data" 대신 stale 데이터를 보게 한다. 에러는 Sentry breadcrumb으로
 *   forward되어 silent drop 되지 않는다.
 */
app.get('/v1/observability/metrics', async (c) => {
  const authError = checkAdminAuth(c.req.header('authorization'), c.env.ADMIN_TOKEN);
  if (authError) return c.json({ error: authError.code }, authError.status);
  const r2 = c.env.TELEMETRY_R2;
  if (!r2) return c.json({ error: 'telemetry_r2_unavailable' }, 503);

  const now = Date.now();

  // KV에 최신 1h bucket 집계가 있으면 그대로 반환 — R2 scan + list() 비용 0.
  try {
    const cached = await readObservabilityMetrics(c.env.TRIPS, now);
    if (cached) return c.json(cached);
  } catch (err) {
    // KV read 자체 실패는 day-limit과는 별개. compute로 fallthrough하되 Sentry forward.
    void captureBackendException(c.env, err, { path: 'observability/metrics', stage: 'read-cache' });
  }

  // 첫 요청 또는 KV TTL 만료(1h) 시 실시간 계산 후 KV 적재.
  try {
    const metrics = await computeObservabilityMetrics(
      r2,
      c.env.PENDING_PUSHES,
      now,
      c.env.TRIPS,
      undefined,
      c.env.DB,
    );
    const storeResult = await tryStoreObservabilityMetrics(c.env.TRIPS, metrics, now, {
      onError: (err, key) =>
        void captureBackendException(c.env, err, { path: 'observability/metrics', stage: 'kv-put', key }),
    });
    // storeResult.stored=false라도 metrics 자체는 정상이므로 200 반환. fallback caching만 실패.
    return c.json(metrics, 200, storeResult.stored ? {} : { 'X-Store-Failed': 'true' });
  } catch (err) {
    // compute 실패 (R2 outage / KV list day-limit) → last-success fallback.
    void captureBackendException(c.env, err, { path: 'observability/metrics', stage: 'compute' });
    const fallback = await readLastSuccessfulMetrics(c.env.TRIPS);
    if (fallback) {
      return c.json(fallback, 200, {
        'X-Stale-Cache': 'true',
        'X-Error': err instanceof Error ? err.message : 'compute_failed',
      });
    }
    return c.json({ error: 'metrics_unavailable' }, 503);
  }
});

/**
 * silent push 처리 결과 ACK (#566 P2a).
 * 디바이스가 push를 받고 처리(fired 또는 skipped)하면 pushId + 자신의 device token을 함께 보낸다.
 * 백엔드는 KV에 저장된 pending.token과 비교 후 매칭 시에만 entry를 삭제 — 임의 echo로 인한
 * fallback 무력화 차단.
 *
 * Body: { pushId, token, outcome: 'fired'|'skipped', reason? }
 * Response: { ok: true, deleted: boolean, reason?: 'not-found'|'token-mismatch' }
 *
 * deleted=false는 정상 — push가 이미 만료(60s 초과)되거나 token 매칭 실패. 클라는 재전송 불필요.
 */
app.post('/push/ack', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const ack = validatePushAck(body);
  if (!ack) return c.json({ error: 'invalid_payload' }, 400);

  // #1370 L5 — `received` outcome은 도달률 측정용 stamp만 적재. pending entry는 보존해
  //   후속 fired/skipped ack가 P2c fallback을 정상 차단할 수 있게 한다.
  if (ack.outcome === 'received') {
    const stampResult = await stampReceived(
      c.env.PENDING_PUSHES,
      ack.pushId,
      ack.token,
      Date.now(),
      ack.permissionMode,
      // #1772 — latencyMs / batteryState forward. legacy device 미전송 시 undefined (graceful).
      ack.latencyMs,
      ack.batteryState,
    );
    return c.json({ ok: true, ...stampResult });
  }

  const result = await ackPending(c.env.PENDING_PUSHES, ack.pushId, ack.token);
  return c.json({ ok: true, ...result });
});

/**
 * 클라이언트 위치 sample 송신 (#819 Phase 1).
 * BG/FG에서 backgroundLocationTask가 fix마다 호출. backend가 device token별 series를 KV에
 * 누적해 cron 사이클마다 9단 boarding-prompt 게이트 평가에 사용한다.
 *
 * Body: { token, lat, lng, accuracy, ts, motion }
 * Trip 존재 확인하지 않는다 — boarding-prompt가 켜지지 않은 디바이스라도 series는 보관해도 무해
 * (TTL 1h로 자연 폐기).
 */
app.post('/position', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const payload = validatePositionPayload(body);
  if (!payload) return c.json({ error: 'invalid_payload' }, 400);

  // #3006 PR-0 — KV put 샘플 계측. 당첨(1/20)일 때만 put key prefix 기록 래퍼를 씌운다(미당첨은 원본 KV).
  // 래퍼는 get/delete/list를 건드리지 않고 put을 그대로 위임한다 — KV 접근 추가 0.
  const putRecorder = shouldSamplePositionKv(randomUnit()) ? createPutRecorder(c.env.TRIPS) : null;
  const kv = putRecorder?.kv ?? c.env.TRIPS;

  // #3006 D — KV 쓰기 실패가 트립을 죽이지 않게 한다.
  //
  // 이 핸들러의 쓰기는 모두 **보강 신호**다(series/accel/proximity/motion). 반면 응답에 실리는
  // `lockSuggestion`/`originStationId`는 #1534가 지정한 **primary transport**다 — silent push가
  // OS suspend/kill로 도달하지 못해도 device는 이 응답으로 lock을 인계받는다. 쓰기 실패로 500을
  // 내면 **그 대안 경로까지 함께 죽는다**(2026-10-15 실측: 500 × 63, 2시간 회복 0).
  //
  // 그래서 쓰기 실패는 흡수하고 `degraded: true`로 알린다. 읽기(`readSsot`)는 그대로 진행한다 —
  // KV read quota는 write의 100배라 쓰기만 막힌 상태가 정상적인 실패 모드다.
  //
  // **에러 문자열을 보지 않는다**: 쿼터 에러의 Worker 런타임 메시지 형태를 확정할 수 없으므로
  // "쿼터인지"를 판별하지 않고 쓰기 실패 자체를 degrade 신호로 쓴다.
  let degraded = false;
  const degradeOnKvFailure = async (
    stage: string,
    write: () => Promise<unknown>,
  ): Promise<void> => {
    try {
      await write();
    } catch (err) {
      degraded = true;
      void captureBackendException(c.env, err, { path: 'position', stage });
    }
  };

  await degradeOnKvFailure('appendPositionPoint', () =>
    appendPositionPoint(kv, payload.token, payload.point),
  );
  // #3006 PR-3 — W2(`deviceContact:` stamp) 제거. 소비자(`fallback.ts` implicit ACK)는 putPending
  // production 호출부 0(#3148)이라 도달 불가고, 남은 소비자는 만료 진단 meta뿐이다. stamp 원천은
  // `/boarding-lock/sync`만 유지한다(`putPendingNoCallerGuard.test.ts`가 전제를 고정).
  // #3006 PR-1 — trip을 **한 번만** 읽어(캐시 30s) 아래 세 write(근접 stamp / TTL 연장 /
  // SSOT motion)가 같은 객체를 기준으로 판단한다. 종전엔 각자 trip을 따로 읽고 SSOT는 trip
  // 존재를 확인하지 않은 채 TTL 없이 써서, trip 키가 소멸한 뒤에도 /position이 TTL 없는 ssot
  // 키를 되살렸다. trip이 없으면(null) 또는 읽기 실패('unknown', 이미 degraded)면 세 write를
  // 모두 건너뛴다 — W1(pos 시리즈)은 trip과 무관하게 위에서 이미 썼다.
  let trip: Trip | null | 'unknown' = 'unknown';
  try {
    trip = await getTrip(c.env, payload.token, { cacheTtl: CRON_READ_CACHE_TTL_SEC, lockView: 'skip' });
  } catch (err) {
    degraded = true;
    void captureBackendException(c.env, err, { path: 'position', stage: 'getTrip' });
  }
  let tripAfter: Trip | null = null;
  if (trip !== 'unknown' && trip !== null) {
    // #2153 (리뷰 P1) — boarding-prompt 신선도 게이트 anchor(`originProximityAt`)의 실시간 입력.
    // `trip.promptGeoContext.originDistanceM/originAccuracyM`는 POST /trips 재등록 시에만 갱신되는
    // 정적 스냅샷이라 재등록 트리거가 안 오면 anchor stamp 기회가 영영 안 올 수 있다(#2153 RCA).
    // 이 10초 주기 /position 채널은 매 cycle 신선한 GPS 기준 근접 신호를 흘려 stamp 기회를 보강한다.
    // #3047 — BG-only 라이드의 유일한 채널이라 잔여 TTL<임계일 때 TTL도 연장한다.
    const { originDistanceM, originAccuracyM } = parseOriginProximityFields(body);
    const updated = applyPositionTripUpdates(
      trip,
      originDistanceM,
      originAccuracyM,
      Date.now(),
    );
    tripAfter = updated;
    if (updated !== trip) {
      await degradeOnKvFailure('putTripViaPosition', () => putTrip(kv, updated));
    }
  }
  // #823 Phase 3 E1 — 가속도 옵션 필드. 부재 또는 invalid 시 skip (positionSeries는 이미 적재됨).
  if (payload.accelSummary) {
    const accelSummary = payload.accelSummary;
    await degradeOnKvFailure('appendAccelSample', () =>
      appendAccelSample(kv, payload.token, accelSummary),
    );
  }
  // #1556 (T3) — SSOT.motionState 갱신. SSOT 부재(trip 미등록) 시 graceful no-op.
  // T2 advanceTripPosition 게이트 #2가 본 motionState='stationary'를 차단 입력으로 사용한다.
  if (tripAfter !== null) {
    const tripForSsot = tripAfter;
    const ssotNow = Date.now();
    await degradeOnKvFailure('updateSsotMotion', () =>
      updateSsotMotion(kv, payload.token, payload.point, ssotNow, tripForSsot, {
        // #3006 PR-6 — LOCK이면 W6 90s 스로틀 (§1-0: cron lockMissing과 같은 판정)
        lockActive: isBoardingLockActive(tripForSsot, ssotNow),
        onTransition: (from, to) => {
          // P0-1 (#1577) — Site 5 of 6: motion-transition 적재.
          writeMetric(c.env, {
            eventType: 'motion-transition',
            tripToken: payload.token,
            reason: `${from}->${to}`,
          });
        },
      }),
    );
  }
  // #3350 PR-2 — BG 경로: lockless trip이 `currentStationName`으로 환승 경계를 관측하면 sync와 같은 소비·anchor stamp.
  if (tripAfter !== null && payload.point.currentStationName !== undefined) {
    await maybeConsumePositionTransferBoundary(c, tripAfter, payload.point.currentStationName, payload.point, () => {
      degraded = true;
    });
  }
  // P0-1 (#1577) — Site 6 of 6: position-upload 적재 (V8a /position rate 검증).
  writeMetric(c.env, {
    eventType: 'position-upload',
    tripToken: payload.token,
    reason: payload.point.motion,
  });

  // #1534 (S1, T9b, ADR-016) — primary transport: POST /position response에 lockSuggestion +
  // originStationId 회신. silent push가 비활성 OS suspend / kill / 저전력 분기에 도달 못해도
  // device가 cycle마다 호출하는 /position 응답으로 즉시 lockSuggestion 인계. silent push payload는
  // secondary transport (`toSilentPushSsot`).
  //
  // SSOT 부재 시(trip 미등록) lockSuggestion / originStationId 누락 — graceful, device는
  // 기존 9-AND gate fallback. SSOT cacheTtl 30s 명시(KV 최소 제약 + cron 사이클 정합).
  const ssot = await readSsot(kv, payload.token, {
    cacheTtl: CRON_READ_CACHE_TTL_SEC,
  });
  // #3168 — D1/KV 지연 실측 샘플(1/20, 일 100건 cap, 관측 전용). 응답 이후 waitUntil, 실패 흡수.
  // 약 3일 데이터 수집 후 제거.
  const { colo } = (c.req.raw as { cf?: { colo?: string } }).cf ?? {};
  scheduleTripEvent(
    c,
    runHttpProbe(c.env, colo ?? 'unknown', Date.now(), randomUnit()),
  );
  // #3006 PR-0 — 응답 이후 샘플 행 적재.
  if (putRecorder) {
    const { point, appState, accelSummary } = payload;
    scheduleTripEvent(
      c,
      (async () => {
        const now = Date.now();
        const meta = buildPositionKvSampleMeta({
          stages: putRecorder.stages(),
          trip,
          appState,
          hasAccel: accelSummary !== undefined,
          pointTs: point.ts,
          now,
        });
        await recordPositionKvSample(c.env.DB, hashTripToken(payload.token), meta, now);
      })(),
    );
  }
  return c.json({
    ok: true,
    // #3006 D — KV 쓰기가 실패했음을 device에 알린다. 정상 경로에서는 **필드 자체가 없다**
    // (응답 계약 불변 — 기존 소비자 무영향). device 노출 문구는 별 건(#2997 S4-b 표면).
    ...(degraded ? { degraded: true } : {}),
    // currentStationId가 빈 문자열이 아닐 때만 forward — 빈 stationId는 device 측에서
    // "추론 미정착" 신호로 다뤄야 하므로 명시 누락 (graceful).
    ...(ssot?.currentStationId
      ? { originStationId: ssot.currentStationId }
      : {}),
    ...(ssot?.lockSuggestion ? { lockSuggestion: ssot.lockSuggestion } : {}),
    // #2261 (ADR-031 Phase 0) — full SSoT additive forward. 기존 originStationId/lockSuggestion
    // 필드는 legacy 호환을 위해 유지, 본 필드는 device가 motionState/lastAdvanceAt/passedStations/
    // alarmEvents/currentStationLine까지 mirror에 채택할 수 있게 하는 신규 채널이다. silent push
    // payload와 동일 `toSilentPushSsot` 축소를 재사용해 두 transport가 같은 wire 형태를 공유한다
    // (device backendSsotMirror는 어느 채널에서 와도 동일 schema).
    ...(ssot ? { ssot: toSilentPushSsot(ssot) } : {}),
  });
});

/**
 * #3350 PR-2 (리뷰 F2) — BG `POST /position`의 lockless 환승 경계 관측 소비. 취침 모드는 화면 잠금이 기본이라 `/boarding-lock/sync`(FG 전용) 없이
 * 이 업로드만 도착한다. 판정은 sync와 같은 `computeLockSyncAdvance` + `isLocklessTransferBoundaryObservation`, 소비·anchor stamp는 같은 본체
 * (`handleBoardingLockSync`)를 재사용한다. 소비 0 유지: 환승이 끝이 아닌 관측(intermediate/destination), 활성 lock trip, 관측역 미동봉(호출부 가드).
 *
 * `/position`의 trip은 `lockView:'skip'`(권위 없는 lock)이라 lockless 판정에 쓸 수 없다 — 환승 waypoint 일치일 때만(드묾) 전체 view로 다시 읽는다.
 * 실패는 흡수한다: 이 응답은 lockSuggestion primary transport라 부가 소비 실패로 죽으면 안 된다(#3006 D) -> `onFailure`로 degraded 표시.
 */
async function maybeConsumePositionTransferBoundary(
  c: Context<{ Bindings: Env }>,
  trip: Trip,
  observedStationName: string,
  point: { accuracy: number; ts: number },
  onFailure: () => void,
): Promise<void> {
  const advance = computeLockSyncAdvance(trip.waypoints, observedStationName);
  const { shiftedCount } = advance;
  if (shiftedCount <= 0 || trip.waypoints[shiftedCount - 1]?.kind !== 'transfer') return;
  try {
    const full = await getTrip(c.env, trip.token);
    if (!full || !isLocklessTransferBoundaryObservation(computeLockSyncAdvance(full.waypoints, observedStationName), full, Date.now())) return;
    await handleBoardingLockSync(c, {
      token: trip.token,
      observedStationName,
      observedAtMs: point.ts,
      accuracy: point.accuracy,
    });
  } catch (err) {
    onFailure();
    void captureBackendException(c.env, err, { path: 'position', stage: 'transferBoundaryConsume' });
  }
}

/**
 * #2153 — POST /position body에서 origin 근접 필드(distance/accuracy)만 별도로 뽑는다.
 * `parsePromptGeoContext`(POST /trips)의 originDistanceM/originAccuracyM 파싱과 동일 규칙
 * (finite number만 허용, 둘 중 하나라도 무효면 둘 다 생략) — 두 경로가 같은 개념을 다른 채널로
 * 보내므로 검증 규칙을 분기하지 않는다. 이 값은 position series(`PositionPoint`)에는 적재되지
 * 않는다 — anchor stamp 판단에만 쓰이는 휘발성 입력이다.
 */
export function parseOriginProximityFields(input: unknown): {
  originDistanceM?: number;
  originAccuracyM?: number;
} {
  if (!input || typeof input !== 'object') return {};
  const o = input as Record<string, unknown>;
  const originDistanceM =
    typeof o.originDistanceM === 'number' && Number.isFinite(o.originDistanceM)
      ? o.originDistanceM
      : undefined;
  const originAccuracyM =
    typeof o.originAccuracyM === 'number' && Number.isFinite(o.originAccuracyM)
      ? o.originAccuracyM
      : undefined;
  if (originDistanceM === undefined || originAccuracyM === undefined) return {};
  return { originDistanceM, originAccuracyM };
}

/**
 * #2153/#2358/#3047/#3006 PR-1 — `/position` 채널이 이미 읽은 trip에 적용하는 두 조건부 변경.
 *
 * 1. **근접 anchor stamp**(#2153, #2358): `originProximityAt`(boarding-prompt 신선도 게이트
 *    anchor). 근접 관측(`isNearOrigin`)이고 `shouldStampOriginProximity`(5분 스로틀)일 때만.
 * 2. **sliding TTL 연장**(#3047): BG-only 라이드(화면 꺼짐)의 유일한 device→backend 채널이라
 *    잔여 TTL이 `TRIP_ACTIVITY_MIN_REMAINING_MS` 미달일 때만 `extendTripExpiryOnActivity`.
 *
 * 두 조건은 **같은 trip 객체에 합성**돼 호출자가 `putTrip` 1회로 쓴다(종전엔 각자 getTrip +
 * putTrip → 겹치면 2회). 변경이 없으면 입력 trip을 그대로 반환한다(참조 동일 = write 불필요).
 *
 * **쿼터 산술**(#2450/#3006/#2073): 연장 1회당 최소 1.5h 간격(`EXTENSION - MIN_REMAINING`)이라
 * 10초 주기 증폭이 없다. #2450이 금지한 건 **마커류** 무조건 stamp이고 이건 **수명** 연장이라
 * 조건부(잔여 TTL<임계)다 — `docs/agents/invariants.md` backend 섹션 참고.
 */
export function applyPositionTripUpdates(
  trip: Trip,
  originDistanceM: number | undefined,
  originAccuracyM: number | undefined,
  now: number,
): Trip {
  let next = trip;
  // #3006 PR-5 — LOCK 활성 또는 leg-2(currentLegAnchor) trip은 anchor stamp를 건너뛴다. 유일한
  // reader(`maybeFireOriginBoardingPromptGpsFree`)가 leg-2는 `currentLegAnchor` 가드, lock은
  // `boardingLock !== undefined` 가드로 anchor를 읽기 전에 return하므로 쓰이지 않는 write다.
  const skipOriginStamp = isBoardingLockActive(trip, now) || trip.currentLegAnchor !== undefined;
  if (
    !skipOriginStamp &&
    isNearOrigin(originDistanceM, originAccuracyM) &&
    shouldStampOriginProximity(next.originProximityAt, now)
  ) {
    next = { ...next, originProximityAt: now };
  }
  return extendTripExpiryOnActivity(next, now);
}

interface PositionUploadPayload {
  token: string;
  point: PositionPoint;
  accelSummary?: AccelSummary;
  /**
   * #2617 (코드리뷰 반영) — FG 폴링(`useFgPositionUpload`) vs BG location task
   * (`backgroundLocationTask`) 판별 계약. `/position`은 두 채널이 같은 ~10초 주기로 호출하므로
   * 이 필드 없이는 "엔드포인트 도달" 자체가 FG를 증명하지 못한다 — fallback implicit ACK
   * (`stampDeviceContact`)는 `appState==='fg'`일 때만 채택한다. 구버전 클라(필드 미전송)는
   * undefined로 파싱돼 BG로 보수 취급. #3006 PR-3 이후 /position은 stamp하지 않으며 이 필드는
   * 계측(`position-kv-sample`)의 appState 라벨로만 쓰인다.
   */
  appState?: 'fg' | 'bg';
}

export function validatePositionPayload(input: unknown): PositionUploadPayload | null {
  if (!input || typeof input !== 'object') return null;
  const obj = input as Record<string, unknown>;
  if (typeof obj.token !== 'string' || obj.token.length === 0) return null;
  if (typeof obj.lat !== 'number' || !Number.isFinite(obj.lat)) return null;
  if (typeof obj.lng !== 'number' || !Number.isFinite(obj.lng)) return null;
  if (typeof obj.accuracy !== 'number' || !Number.isFinite(obj.accuracy) || obj.accuracy < 0) {
    return null;
  }
  if (typeof obj.ts !== 'number' || !Number.isFinite(obj.ts)) return null;
  const motion = obj.motion;
  if (
    motion !== 'stationary' &&
    motion !== 'walking' &&
    motion !== 'automotive' &&
    motion !== 'unknown'
  ) {
    return null;
  }
  // #823 — accelSummary는 옵션. 부재 또는 invalid 형식은 graceful skip (전체 payload 거부 X).
  //   E1 단계는 기존 #819 게이트와 정합. 가속도 부재는 게이트 동작에 영향 0.
  const accelSummary = isAccelSummary(obj.accelSummary) ? obj.accelSummary : undefined;
  // #828 — map matching 필드는 옵션. 짝(line+arcM)이 함께 와야 series에 적재.
  // 한쪽만 보낸 페이로드는 구버전/잘못된 클라로 간주해 두 필드를 모두 무시 (graceful).
  const mapMatchedLine =
    typeof obj.mapMatchedLine === 'string' && obj.mapMatchedLine.length > 0
      ? obj.mapMatchedLine
      : undefined;
  const mapMatchedArcM =
    typeof obj.mapMatchedArcM === 'number' && Number.isFinite(obj.mapMatchedArcM)
      ? obj.mapMatchedArcM
      : undefined;
  const hasPair = mapMatchedLine !== undefined && mapMatchedArcM !== undefined;
  // #825 — Phase 3 E3 입력. 클라가 stations.json haversine 산출해 stamp (#834에서 wire).
  // 음수/NaN/Infinity는 graceful skip (전체 payload 거부 X — 기존 mapMatched 정책과 정합).
  const nearestStationDistanceM =
    typeof obj.nearestStationDistanceM === 'number' &&
    Number.isFinite(obj.nearestStationDistanceM) &&
    obj.nearestStationDistanceM >= 0
      ? obj.nearestStationDistanceM
      : undefined;
  // #1363 — diag log 이원화. 클라가 산출한 사용자 현재역 이름. log 라벨링 전용(게이트 입력 X).
  // 빈 문자열은 omit으로 강등 (graceful).
  const currentStationName =
    typeof obj.currentStationName === 'string' && obj.currentStationName.length > 0
      ? obj.currentStationName
      : undefined;
  // #1543 (S10) — CTRadioAccessTechnology 환경 vote. iOS만 송신. 정의된 enum 외 값은 graceful drop.
  const cellularEnvironmentVote =
    obj.cellularEnvironmentVote === 'surface' ||
    obj.cellularEnvironmentVote === 'underground' ||
    obj.cellularEnvironmentVote === 'unknown'
      ? obj.cellularEnvironmentVote
      : undefined;
  // #1667 (ADR-015 strongDB) — WiFi SSID 매핑 역명. 디바이스가 lookupStationBySsid 결과를 forward.
  // 빈 문자열은 "매칭 없음"과 동일 → graceful omit.
  // #2765 (게이트 전수감사 A) — 이 값을 소비하던 consensusGate strongDB(`wifiSsidMatch`)는
  // 생산자 0건이 감사로 확정돼 제거됐다. 현재 intake-only(types.ts:747 참조) — 저장만 되고
  // backend 게이트 판정에는 쓰이지 않는다.
  const wifiSsidStationName =
    typeof obj.wifiSsidStationName === 'string' && obj.wifiSsidStationName.length > 0
      ? obj.wifiSsidStationName
      : undefined;
  // #2617 — FG/BG 판별 계약. 정의된 값 외(구버전 클라 미전송 포함)는 undefined로 강등해
  // implicit ACK 판정 쪽에서 보수적으로 BG 취급하게 한다.
  const appState =
    obj.appState === 'fg' || obj.appState === 'bg' ? obj.appState : undefined;
  return {
    token: obj.token,
    point: {
      lat: obj.lat,
      lng: obj.lng,
      accuracy: obj.accuracy,
      ts: obj.ts,
      motion,
      ...(hasPair ? { mapMatchedLine, mapMatchedArcM } : {}),
      ...(nearestStationDistanceM !== undefined ? { nearestStationDistanceM } : {}),
      ...(currentStationName !== undefined ? { currentStationName } : {}),
      ...(cellularEnvironmentVote !== undefined ? { cellularEnvironmentVote } : {}),
      ...(wifiSsidStationName !== undefined ? { wifiSsidStationName } : {}),
    },
    accelSummary,
    ...(appState !== undefined ? { appState } : {}),
  };
}

/**
 * #3007 PR-2 — 종료 질문("안내를 종료할까요? 5분 뒤 자동으로 종료돼요")의 [계속] 응답 채널.
 *
 * 그 전까지 LA [계속] 버튼은 네트워크 호출이 없어 backend가 모르는 채로 5분 뒤 자동 종료(PR-3)가 [계속]을 무시했을 것이다.
 * `trip.endPromptContinuedAt = now`를 기록하면 `evaluateEndPromptAutoEnd`가 'none'(`>= endPromptShownAt`)을 돌려준다.
 * 질문(`endPromptShownAt`)이 없거나 이전 질문 것이어도 그대로 기록한다(멱등·무해 — 판정은 `>= shownAt` 비교가 한다).
 *
 * Body: `{ action: 'continue' }`
 * Response 200: `{ ok: true }` / 404 `{ error: 'trip_not_found' }` / 400 `{ error: 'invalid_json' | 'invalid_payload' | 'missing_token' }`
 */
const END_PROMPT_RESPONSE_ACTIONS = ['continue'] as const;

app.post('/trips/:token/end-prompt-response', async (c) => {
  const token = c.req.param('token');
  if (!token) return c.json({ error: 'missing_token' }, 400);

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const action = body && typeof body === 'object' ? (body as Record<string, unknown>).action : undefined;
  if (!END_PROMPT_RESPONSE_ACTIONS.some((a) => a === action)) return c.json({ error: 'invalid_payload' }, 400);

  const existing = await getTrip(c.env, token);
  if (!existing) return c.json({ error: 'trip_not_found' }, 404);

  const now = Date.now();
  // 사용자 응답은 활동성 핸들러 — sliding TTL 연장(#3023, dismiss 경로와 동일).
  await putTrip(c.env.TRIPS, extendTripExpiryOnActivity({ ...existing, endPromptContinuedAt: now }, now));
  await recordTripEvent(c.env.DB, {
    tokenHash: hashTripToken(token),
    kind: 'end-prompt-continue',
    meta: { shownAt: existing.endPromptShownAt ?? null },
  });
  return c.json({ ok: true });
});

/**
 * boarding-prompt 사용자 [미탑승]/dismiss 신호 (#819 게이트 #9).
 * 클라이언트가 사용자 응답을 받아 호출한다. silencedUntil을 set해 5분간 재발사 차단.
 *
 * `POST /trips/:token/boarding-confirm`의 action='not-boarded'와 완전히 동일한 의미(구/병행
 * 클라가 쓰는 경로) — #2628(리뷰 P1-2) `markBoardingPromptResponded` 공용 헬퍼로 동일하게
 * boarding_prompt_responded를 stamp한다. 두 경로 중 하나만 stamp하면 그 경로만 쓰는 클라의
 * trip은 계속 0으로 남는다.
 *
 * Body: { token }
 * Trip 부재 시 idempotent — 200 deleted:false.
 */
app.post('/boarding-prompt/dismiss', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const payload = validateDismissPayload(body);
  if (!payload) return c.json({ error: 'invalid_payload' }, 400);

  const existing = await getTrip(c.env, payload.token);
  if (!existing) return c.json({ ok: true, applied: false });

  // #3023 — 사용자 응답(dismiss)도 활동성 핸들러. sliding TTL 연장 적용.
  const updated: Trip = extendTripExpiryOnActivity(
    markBoardingPromptResponded({
      ...existing,
      boardingPromptState: markPromptSilenced(existing.boardingPromptState, Date.now()),
    }),
    Date.now(),
  );
  await putTrip(c.env.TRIPS, updated);
  return c.json({ ok: true, applied: true });
});

interface DismissPayload {
  token: string;
}

export function validateDismissPayload(input: unknown): DismissPayload | null {
  if (!input || typeof input !== 'object') return null;
  const obj = input as Record<string, unknown>;
  if (typeof obj.token !== 'string' || obj.token.length === 0) return null;
  return { token: obj.token };
}

/**
 * #2628 (리뷰 P1-2) — boarding-prompt 응답 stamp 공용 헬퍼. `POST
 * /trips/:token/boarding-confirm`(action 무관)과 `POST /boarding-prompt/dismiss`(구/병행
 * 클라가 쓰는 'not-boarded'의 동의어 경로) 둘 다 사용자가 boarding-prompt에 응답했다는 동일
 * ground truth를 나른다 — 한쪽만 stamp하면 그 경로를 쓰는 클라의 trip은
 * `trip_metrics.boarding_prompt_responded`가 계속 0으로 남는다.
 */
function markBoardingPromptResponded(trip: Trip): Trip {
  return { ...trip, boardingPromptResponded: true };
}

/**
 * #2527 — LA 인터랙티브 버튼(App Intent)이 앱을 열지 않고(BG) 직접 호출해 leg 락 체인을
 * 완결하는 엔드포인트. 기존 device 흐름(`useBoardingPromptResponder.handleResponse`/
 * `tryAutoLock`, `handleHopEndResponse`)을 서버-사이드로 재현한다 — 새 정책을 만들지 않는다.
 *
 * Body: `{ action: 'boarded' | 'disembarked' | 'not-boarded', station: string, line: string }`
 *
 * #2739 (정정 — 이전 버전은 아래 내용이 틀렸다) — station/line은 더 이상 진단 echo로만 쓰이지
 * 않는다. `attemptBoardingAnchorResolution`에 `tapAnchor`로 전달되어, trip 자신의
 * `currentLegAnchor`(도보 게이트 통과)/`promptDisplay`가 **둘 다 없을 때만** 1순위 fallback
 * anchor로 쓰인다 — 이미 있는 backend anchor(및 그 게이트)는 그대로 우선하며 절대 우회되지
 * 않는다. route(waypoints/originStationName)와 정합하지 않는 station/line은 거부되고 사유가
 * D1(`outcome:'invalid-route'`)에 남는다. 근거: 탭은 사용자가 승차역·노선을 직접 실어 보내는
 * 가장 강한 명시 의향이고(ADR-010), backend anchor가 아직 없는 상태에서 그 정보를 버리는 것은
 * 판정 근거 자체가 없는 것과 같다(#2739).
 *
 * 의미 매핑(#2527 이슈 본문):
 *   - `boarded` — register-time resolver(`index.ts` `resolveBoardingAnchorAtRegister`)와 같은
 *     `attemptBoardingAnchorResolution(trip, seoul, now, { allowLegTransfer: true, tapAnchor })`를
 *     재사용하되, `tapAnchor` 존재로 #3056 `assertionMode`(탑승 표명 = 회고 시제)가 켜져 앵커 정위치
 *     fresh DEPARTED를 최후 tier로 추가 수용한다 — register-time(전향 시제)과 **동일하지 않다**
 *     (수용 시 D1 meta `resolveTier:'assertion-departed'`). 이미 `boardingLock`이 있으면 재평가하지 않는다(#1729 active lock 재평가 금지와
 *     동일 원칙, POST /trips register-time 가드 재현). 정확히 1개 resolve되면 lock 승격 + 해당
 *     leg의 prompt state를 `markPromptFired`로 갱신(재발사 dedup 목적 — 새 필드 없이 기존 함수
 *     재사용). ambiguous/none/invalid-route면 락 생성 금지(#1729) — `infoModeEnabled=true`
 *     stamp만 반영.
 *   - `disembarked` — 환승 하차 확정(#2278 "사용자 명시 [하차함] 응답 = ground truth"와 동일
 *     신뢰 수준). `trip.boardingLock`을 해제한다. waypoint/currentLegAnchor는 건드리지 않는다 —
 *     그 advance는 cron(`scheduled.ts` transfer 블록, arvlCd 기반)의 책임 그대로이며, 이미
 *     advance됐다면(currentLegAnchor 존재) 본 분기는 boardingLock을 건드리지 않는다. #2628
 *     (리뷰 P1-1) — lock 유무와 무관하게 이 요청 자체가 boarding-prompt 응답이라 핸들러 끝
 *     공통 경로에서 항상 1회 putTrip한다(더 이상 lock 보유 시에만 쓰는 no-op이 아니다).
 *   - `not-boarded` — `POST /boarding-prompt/dismiss`와 완전히 동일한 의미(재현) —
 *     `boardingPromptState`를 `markPromptSilenced`로 갱신해 5분 재발사를 차단한다. 락 생성 없음.
 *
 * Response 200: `{ ok: true, lockState: 'leg1' | 'leg2' | 'released' | 'none',
 *   resolvedTrainCode?: string, resolveTier?: 'assertion-departed' }` — 후자 둘은 #3055
 *   (`buildBoardingConfirmResolution` 주석이 포함 조건·`resolveTier` 부재 계약을 정의).
 * Response 404: `{ error: 'trip_not_found' }`
 * Response 400: `{ error: 'invalid_json' | 'invalid_payload' | 'missing_token' }`
 */
app.post('/trips/:token/boarding-confirm', async (c) => {
  const token = c.req.param('token');
  if (!token) return c.json({ error: 'missing_token' }, 400);

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const payload = validateBoardingConfirmPayload(body);
  if (!payload) return c.json({ error: 'invalid_payload' }, 400);

  const existing = await getTrip(c.env, token);
  if (!existing) return c.json({ error: 'trip_not_found' }, 404);

  const now = Date.now();
  let lockState: 'leg1' | 'leg2' | 'released' | 'none' = 'none';
  let resolveOutcome: BoardingResolveOutcome | undefined;
  // #2893 — outcome:'none'이 3개 독립 원인(후보0/subwayId 매핑 실패/legSegment 산출 실패)을
  // 한 값으로 뭉개 D1만으로 원인 구분이 불가했다(PR #2890 재현 시 수작업 코드 추적 필요).
  let resolveNoneReason: BoardingResolveNoneReason | undefined;
  // #3056 — assertion-departed tier 수용 건 D1 구분(오수용률 backfill 측정용).
  let resolveTier: BoardingResolveTier | undefined;
  // #2739 요구사항 4 — anchor 출처(D1 meta용). activeOrigin(currentLegAnchor/promptDisplay)이
  // 있으면 그 출처, 없고 walk-gate도 아니면 탭이 시도된 것 — resolve 성공 여부와 무관하게
  // "무엇을 근거로 시도했는지"를 남긴다(invalid-route 거부도 anchorSource:'tap'으로 남는다).
  let anchorSource: 'tap' | 'currentLegAnchor' | 'promptDisplay' | undefined;
  // #2961 — Wire-completion #2(V/X dashboard) 요구사항: stamp 직접 승격 시 그 trainCode의 출처가
  // body(device가 탭한 알림)인지 stamp(backend 마지막 발사 기록)인지 D1 meta에 남긴다. 둘 다
  // 일어나지 않은 경로(live 재해소/이미 active lock/disembarked 등)는 undefined로 생략.
  let trainCodeSource: 'body' | 'stamp' | undefined;
  // #3301 — boarded live 재해소가 예외로 끝났는가(D1 meta용). 'none'+outcome 부재가 not-boarded인지
  // 해소 예외인지 구분하기 위한 관측 전용 플래그. 에러 메시지는 남기지 않는다(아래 S5145 주석).
  let resolveError = false;
  // #3055 B — 기존 lock을 release하지 않고 유지한 판정 사유(`decideLegLockReleaseForBoardedTap`).
  // 응답에 기존 lock의 trainCode를 실어도 되는지(`buildBoardingConfirmResolution`) 가르는 입력이다.
  // lock이 없었거나 이번 요청이 release했으면 undefined.
  let keptLockReason: LegLockReleaseReason | undefined;
  // #3221 PR-3b — LA 버튼 `laCandidate` 판정 결과(D1 meta·resolveTier 생략 판단). laCandidate 없는 요청은 전부 undefined.
  let laCandidateDecision: LaCandidateDecision | undefined;
  let laCandidateAgrees: boolean | undefined;
  let working: Trip = existing;
  // #3055 PR-4b — 탭 전진(waypoints/anchor)과 부착 스탬프는 메모리로 판정한 뒤 progress@N 이상에서 진행 셀 op로 확정한다(`commitConfirmProgress`).
  let tapAdvanceApplied: { waypoints: Trip['waypoints']; boardingStation: string; line: string } | undefined;
  let attachProgressStamps: ConfirmProgressStamps | undefined;
  // #3300 PR-3a — 셀 권위 단계(lock@N 이상)면 아래 lock 변경은 메모리 판정 후 **op 한 번**으로 영속한다.
  const lockStage = await readCellStage(c.env);
  // #2957 W2 — boarded 탭이 leg 전환으로 기존 lock을 release했는지(op `userBoarded.releaseFirst`의 입력).
  let releasedForLegSwitch = false;
  // #2920 — destinationConfirmPendingSince 유예 trip의 즉시 종료 분기(아래 'disembarked')가
  // completeWaypointAdvance로 trip을 이미 KV에서 삭제했을 때 true. 공통 경로의 putTrip이
  // 삭제된 trip을 재생성하지 않도록 가드한다.
  let tripFinalized = false;

  if (payload.action === 'boarded') {
    if (working.infoModeEnabled !== true) {
      working = { ...working, infoModeEnabled: true };
    }
    // #2957 (W2) — leg-1 lock 잔존이 leg-2 응답을 봉쇄하던 회귀(10/9 실측) 수리. active lock이
    // 있어도 `decideLegLockReleaseForBoardedTap`이 release:true면 먼저 release(undefined)한다 —
    // 아래 `#1729` 가드(`working.boardingLock === undefined`)는 삭제하지 않고 그대로 둔 채, 그
    // 가드를 자연히 통과시켜 기존 생성 경로를 재사용한다(사전조사 선례 4개와 동일 release→
    // 재생성 패턴, 신규 "직접 attach" 경로 없음).
    if (working.boardingLock !== undefined) {
      const releaseDecision = decideLegLockReleaseForBoardedTap(working, now);
      // V/X — wrangler tail에서 release 판정 사유를 바로 확인(Wire-completion #2 요구사항).
      console.log(
        JSON.stringify({
          msg: 'boarding-confirm: leg-lock release decision',
          release: releaseDecision.release,
          reason: releaseDecision.reason,
        }),
      );
      if (releaseDecision.release) {
        working = { ...working, boardingLock: undefined, lockCodeHistory: undefined };
        releasedForLegSwitch = true;
      } else {
        keptLockReason = releaseDecision.reason;
      }
    }
    // #1729 — 이미 active lock이 있으면 재평가하지 않는다(register-time과 동일 가드). #2957이
    // 바로 위에서 release한 경우에만 이 가드를 통과한다 — register-time 경로(:5088 테스트)는
    // 이 release 로직을 전혀 거치지 않으므로 무변경.
    if (working.boardingLock === undefined) {
      // #2957 (plan E1 완결, 코디네이터 지시) — release가 유효한 stamp 때문이었고(stamp-valid)
      // 그 stamp가 trainCode를 담고 있으면, 아래 live Seoul 재조회(attemptBoardingAnchorResolution,
      // POSITIONS 엔드포인트) 없이 그 trainCode로 즉시 lock을 합성한다. 10/9 실측
      // (gunja_20261009_1137_arrivals.json)이 보여준 정확한 실패 지점: 탭 시점에 정방향 열차가
      // 아직 앵커 역에 물리적으로 도착하지 않아(positions `freshCandidatesAtAnchor` 0건) live
      // 재해소가 none으로 끝난다 — "다시 묻는 것"이 실패 지점이므로 stamp를 신뢰한다(근거는
      // `promoteStampedTrainCode` doc 참고). `releasedForLegSwitch`가 false면(원래부터
      // boardingLock이 undefined였던 기존 3개 호출 경로) 이 분기에 진입하지 않는다 — 그 경로는
      // stamp 유무와 무관하게 100% 무변경.
      // #2961 — body의 trainCode(device가 탭한 알림, #2819 embed 값)가 stamp보다 우선이다.
      // `resolveBodyTrainCodeLock`이 검증까지 전부 수행 — 통과하면 stamp는 전혀 평가되지 않는다
      // (R-5). 거부(null)면 releasedForLegSwitch 게이트 그대로 stamp 경로로 fallback(R-1~R-4).
      //
      // #2975 — body 경로는 `releasedForLegSwitch` 게이트에서 **분리한다**. 그 게이트는
      // "이미 lock이 있어 release된 경우"(= 환승 leg-2)만 true이므로, 첫 탑승(leg-1)에서는
      // device가 보낸 trainCode를 열어보지도 않고 버렸다 — 2026-10-13 06:27:45 실측:
      // device는 로컬 autolock에 성공했는데 backend는 `{lockState:'none',
      // noneReason:'position-resolve-none'}`을 남기고, lock은 15분 47초 뒤 backend 자체
      // streak으로만 생겼다. lock이 없으면 `runTrainCodeTracking`(매역 push 경로)에 진입하지
      // 못해(`boardingAnchorResolver.ts:713`) 중곡·군자 매역 알림이 침묵했다.
      //
      // stamp 경로는 게이트를 **유지**한다(아래) — stamp는 "backend의 마지막 발사 기록"이라
      // leg 전환 근거가 필요하지만, body는 "사용자가 탭한 **그 알림**"이라 조건이 없다. 이
      // 비대칭이 의도다: 둘을 같이 열면 #2824가 막은 "backend가 한 번도 제시한 적 없는
      // trainCode 승격"으로 되돌아간다. body의 안전성은 `resolveBodyTrainCodeLock` 내부
      // 검증(`isPromotionCorroborated` + waypoint 정합성)이 이미 담보한다 — leg-agnostic이고
      // `currentLegAnchor` 부재를 정상 통과한다.
      const bodyTrainCodeLock =
        payload.trainCode !== undefined
          ? resolveBodyTrainCodeLock(working, payload.trainCode, payload.line, payload.station, now)
          : null;
      // #3221 PR-3b — LA 버튼 `laCandidate`(LA에 보이는 열차)는 prompt_fires 최신 발사 + 도착확정 + leg + 진행도로 검증한다.
      // trip 레코드 stamp는 재등록·KV 되돌림으로 소실되므로 laCandidate 요청에서는 stamp 직접 승격을 건너뛴다.
      // body trainCode(알림)가 이미 통과했으면 후보는 평가하지 않는다.
      const laCandidate = bodyTrainCodeLock === null ? payload.laCandidate : undefined;
      const laVerdict =
        laCandidate !== undefined
          ? await verifyLaCandidate({
              candidate: laCandidate,
              tokenHash: hashTripToken(token),
              station: payload.station,
              line: payload.line,
              now,
              fallbackTtlMs: RECENT_PROMPT_CANDIDATES_TTL_MS,
              db: c.env.DB,
              kv: c.env.TRIPS,
              buildLock: (candidateTrainCode) =>
                buildAnchoredTrainCodeLock(working, candidateTrainCode, payload.line, payload.station, now),
            })
          : undefined;
      laCandidateDecision = laVerdict && decisionOfVerdict(laVerdict);
      const trustedLock = laVerdict?.kind === 'trusted' ? laVerdict.lock : null;
      const stampedLock =
        bodyTrainCodeLock ??
        trustedLock ??
        (releasedForLegSwitch && payload.laCandidate === undefined ? promoteStampedTrainCode(working, now) : null);
      if (stampedLock) {
        trainCodeSource = bodyTrainCodeLock ? 'body' : trustedLock ? undefined : 'stamp';
        // V/X — wrangler tail에서 stamp/body 직접 승격 여부와 출처를 바로 확인(Wire-completion #2).
        console.log(
          JSON.stringify({
            msg: 'boarding-confirm: stamp trainCode promoted directly (no live resolve)',
            trainCode: stampedLock.trainCode,
            trainCodeSource,
          }),
        );
        // #2975 — leg-1 승격이 가능해졌으므로 anchor 출처를 고정값으로 쓰지 않는다.
        // `currentLegAnchor`가 없으면 근거는 promptDisplay anchor다(10/13 D1 레코드가
        // `anchorSource:'promptDisplay'`였던 그 경로). 고정하면 측정이 거짓이 된다.
        anchorSource = working.currentLegAnchor !== undefined ? 'currentLegAnchor' : 'promptDisplay';
        // release→즉시 재생성(waypoint 전진 없음, tapAdvance 자체가 없음)인 경우에만 LA push
        // 게이트 리셋을 skip한다 — §4-2와 동일 근거.
        //
        // #2975 — leg-1 신규 lock은 release가 없었으므로 **리셋한다**(`releasedForLegSwitch`
        // false). lockless 구간에서 이미 쌓인 `lastLaPushEpoch`/`lastLaPushAt`을 남겨두면
        // 새 lock의 첫 LA 갱신이 최대 heartbeat 주기만큼 밀린다.
        const attached = attachBoardedLock(working, stampedLock, now, releasedForLegSwitch);
        working = attached.working;
        lockState = attached.lockState;
        attachProgressStamps = attached.progressStamps;
      } else {
      try {
        const seoul = new SeoulArrivalClient({
          apiKey: c.env.SEOUL_API_KEY,
          host: c.env.SEOUL_API_HOST,
        });
        // #2739 — 기존 backend anchor(currentLegAnchor 게이트 통과 / promptDisplay)가 있는지
        // 미리 확인해 anchorSource를 정한다. activeOrigin이 있으면 탭 fallback 분기 자체에
        // 진입하지 않으므로(resolver 내부 동일 판정) 회귀 없음 — 요구사항 2.
        // #2957 — releasedForLegSwitch(release가 유효한 stamp/anchor 근거로 일어났을 때만
        // true)면 bypassWalkGate를 전달해 W-1(walk-gate 미개방 지각 탭)을 해소한다. 원래부터
        // boardingLock이 undefined였던 기존 3개 호출 패턴(이 분기 자체 포함, register-time/cron)
        // 은 bypassWalkGate 미전달과 동일하게 동작 — release가 일어나지 않았으면 false.
        //
        // #3300 — 탭은 lock 유무와 무관하게 도보 게이트를 우회한다. 하차 응답이 lock을 먼저 풀어
        // releasedForLegSwitch=false인 채 탭이 오면 11/03 실측처럼 walk-gated로 거부됐다(#2957 편측).
        // 명시적 [탑승함] 탭은 가장 강한 의향 신호라 게이트가 보호하려는 대상(배경 오매칭)과 무관하다.
        const activeOrigin = resolveActiveLegOrigin(working, now, {
          allowLegTransfer: true,
          bypassWalkGate: true,
        });
        if (activeOrigin) {
          anchorSource = working.currentLegAnchor !== undefined ? 'currentLegAnchor' : 'promptDisplay';
        } else {
          anchorSource = 'tap';
        }

        let tapAdvance: { waypoints: Trip['waypoints']; boardingStation: string; line: string } | undefined;
        const anchorLock = await attemptBoardingAnchorResolution(
          working,
          seoul,
          now,
          {
            allowLegTransfer: true,
            tapAnchor: { boardingStation: payload.station, line: payload.line },
            bypassWalkGate: true,
          },
          // ADR-037 D2b (#2535, 진단 계측 only) — resolve outcome 관측. lock 판정/생성 자체는
          // anchorLock 반환값 그대로 사용 — 이 콜백은 D1 append 용 부가 관측이다.
          // #2893 — outcome==='none'일 때만 detail.noneReason이 채워진다(세부 사유 D1 관측).
          (outcome, detail) => {
            resolveOutcome = outcome;
            resolveNoneReason = detail?.noneReason;
            resolveTier = detail?.resolveTier;
          },
          // #2739 — 탭이 leg 2+(환승 지점) 경유로 채택되면 waypoints가 그 leg부터 다시 시작하도록
          // advance 정보를 받는다. 아래에서 lock과 함께 반영해야 다음 cron이 올바른 정거장
          // (환승 직후 waypoint)을 추적한다.
          (advance) => {
            tapAdvance = advance;
          },
        );
        if (anchorLock) {
          if (tapAdvance) {
            // #2739 — 탭 = 사용자가 이미 물리적으로 그 환승 지점에 있었다는 명시 확인이므로
            // 도보 게이트는 즉시 통과된 것으로 stamp한다(#2515 게이트 자체는 currentLegAnchor가
            // 아직 없을 때만 이 분기에 온다 — 기존 게이트 우회가 아니라 새 anchor 최초 생성).
            working = {
              ...working,
              waypoints: tapAdvance.waypoints,
              currentLegAnchor: { boardingStation: tapAdvance.boardingStation, line: tapAdvance.line },
              legBoardingEligibleAt: now,
              legBoardingPromptState: undefined,
              legResolveStreak: undefined,
            };
            tapAdvanceApplied = tapAdvance;
          }
          // #2957 — `isLegTwoActive`(walk-gate 포함 판정)를 그대로 쓰면 W-1(walk-gate 미개방 +
          // 유효한 stamp로 release된 경우) 새로 부착한 leg-2 lock이 'leg1'로 오표기된다 —
          // `legBoardingEligibleAt`이 아직 미래라 walk-gate 통과 여부가 false이기 때문이다.
          // `anchorLock`이 존재하는 이 분기에 도달했다는 것 자체가(기존 3개 호출 경로 포함)
          // "currentLegAnchor가 있으면 이미 walk-gate를 통과했거나(release 없이 도달) 방금
          // tapAdvance로 stamp됐거나(legBoardingEligibleAt=now로 직전에 set) bypass됐다"는
          // 뜻이므로, `working.currentLegAnchor` 존재 여부만으로 leg2/leg1을 판정해도 기존 3개
          // 호출 경로와 100% 동일한 결과를 내면서 W-1 오표기를 바로잡는다.
          // #2957 — 생략 없음(`working.currentLegAnchor !== undefined`만으로 leg2/leg1 판정) —
          // `attachBoardedLock`이 이 판정과 §4-2 LA 게이트 skip 조건(waypoint 전진 없음)을
          // stamp 직접 승격 분기와 동일하게 적용한다(DRY, 위 stampedLock 분기와 정합 보장).
          const skipLaPushReset = releasedForLegSwitch && !tapAdvance;
          const attached = attachBoardedLock(working, anchorLock, now, skipLaPushReset);
          working = attached.working;
          lockState = attached.lockState;
          attachProgressStamps = attached.progressStamps;
        }
      } catch {
        // SonarCloud S5145 — tokenPrefix(token)도 token(URL param)이 user-controlled라
        // 신규코드 게이트에서 taint로 잡힌다. 정적 msg만 남기고 error 내용도 로깅하지 않는다
        // (Error 메시지에 요청 파생 문자열이 섞일 수 있어 안전하지 않음).
        console.log(JSON.stringify({ msg: 'boarding-confirm: boarded resolution error' }));
        resolveError = true;
      }
      // #3221 PR-3b — 3분 초과 후보: live가 먼저, live가 lock을 못 만들었으면(none/ambiguous/오류) 검증된 후보로 fallback.
      if (laVerdict?.kind === 'fallback' && laCandidate !== undefined) {
        const { boardingLock: liveLock } = working;
        if (liveLock === undefined) {
          const attached = attachBoardedLock(working, laVerdict.lock, now, releasedForLegSwitch);
          working = attached.working;
          lockState = attached.lockState;
          attachProgressStamps = attached.progressStamps;
          laCandidateDecision = 'window-expired-candidate';
        } else {
          laCandidateDecision = 'window-expired-live';
          laCandidateAgrees = liveLock.trainCode === laCandidate.trainCode;
        }
      }
      }
    } else {
      lockState = isLegTwoActive(working, now) ? 'leg2' : 'leg1';
      // #3221 PR-3b — 먼저 들어온 사용자 행동(기존 lock 유지)이 우선. laCandidate는 평가하지 않는다.
      if (payload.laCandidate !== undefined) laCandidateDecision = 'existing-lock';
    }
    // #3144 (v8 D3-A, ADR-043) — 응답 마커 writer 1/2(다른 하나는 /boarding-lock/sync 승격 = 수동 목록 탭). lock 해소 성공 여부와 무관하게 "[탑승] 응답이
    // 있었다"를 현재 leg(해소 후 최종 상태 기준, tapAdvance 반영)에 기록한다 — 해소 실패 시 이후
    // register/cron resolver가 이 마커를 근거로 재시도한다(10/13형 15분 뒤 해소 보존).
    working = { ...working, boardingResponse: { legKey: currentBoardingLegKey(working), at: now } };
  } else if (payload.action === 'disembarked') {
    // #2920 — destinationConfirmPendingSince(#2900 증거 없는 목적지 유예) 중인 trip의 [하차함]
    // 응답은 "탑승 증거 없이 시작된 유예"의 사용자 확인 자체가 ground truth다. 남은
    // DESTINATION_CONFIRM_TIMEOUT_MS(7분)을 기다리지 않고 A2e(cron 타임아웃)와 동일한 종료
    // 경로(`completeWaypointAdvance`)로 즉시 완결한다 — 새 종료 경로 신설 없음, 호출 시점만
    // 앞당긴다. 이 trip은 lock이 없으므로(그래서 유예 분기를 탔다) 아래 일반 lock 해제
    // 분기와는 상호 배타.
    if (existing.destinationConfirmPendingSince !== undefined) {
      const destinationWaypoint = existing.waypoints[0];
      if (destinationWaypoint) {
        const archFlag = await getArchFlag(c.env.TRIPS).catch(() => ARCH_FLAG_DEFAULT);
        await completeWaypointAdvance(
          existing,
          destinationWaypoint,
          c.env,
          buildSyncScheduledDeps(c.env, archFlag),
          createEmptyScheduledStats(now),
          now,
          createJsonLogger(),
          () => crypto.randomUUID(),
          'http-destination-disembark-confirmed',
        );
      }
      tripFinalized = true;
      lockState = 'released';
    } else {
      if (existing.boardingLock !== undefined) {
        working = { ...existing, boardingLock: undefined, consecutiveEtaMissing: 0 };
        // flag on이면 deleteProgress는 `userDisembarked`가 applied일 때만(아래) — 해제에 딸린 부수효과 규칙.
        if (!lockStage) await deleteProgress(c.env.TRIPS, token);
      }
      lockState = 'released';
    }
  } else {
    // 'not-boarded' — POST /boarding-prompt/dismiss와 동일 의미(재현).
    working = {
      ...existing,
      boardingPromptState: markPromptSilenced(existing.boardingPromptState, now),
    };
    lockState = 'none';
  }

  // #2628 (리뷰 P1-1) — 이 endpoint가 boarding-prompt 응답 채널. action/분기 결과(락 보유 여부
  // 포함) 무관하게 "요청 자체가 응답"이므로 분기 공통 경로에서 1회만 stamp + write한다. 이전
  // 버전은 stamp가 분기별 putTrip 안에 있어 disembarked인데 existing.boardingLock===undefined인
  // 케이스(lock이 이미 해제/만료된 상태에서 응답)가 putTrip 자체를 타지 않아 responded=0으로
  // 남았다(이 PR이 수리하려던 하드코딩 0 갭이 그 분기에서 재발) — 공통 경로로 올려 근본 차단.
  // #2920 — tripFinalized(위 destinationConfirmPendingSince 즉시종료 분기)가 true면
  // completeWaypointAdvance가 이미 trip을 KV에서 삭제했다. 여기서 putTrip을 또 호출하면
  // 삭제된 trip을 그대로 재생성하는 회귀가 되므로 이 경로에서만 stamp write를 skip한다.
  if (!tripFinalized) {
    // #3300 PR-3a (§3 #4~#6) — lock 변경을 셀 op로 확정한다. 사용자 의향(탭)은 낡은 시야의 통째 쓰기로 사라지지 않고,
    // 낡은 시야로 기존 lock을 지우지도 않는다(conflict-kept: 셀 lock 유지, 응답 lockState도 셀 기준).
    let lockCommit: LockOpResult | undefined;
    if (lockStage) {
      lockCommit = await commitConfirmLockOp(c.env, token, payload.action, existing, working, releasedForLegSwitch, now);
      if (lockCommit) {
        working = applyLockResult(working, lockCommit);
        if (lockCommit.outcome === 'conflict-kept' || lockCommit.outcome === 'conflict') lockState = isLegTwoActive(working, now) ? 'leg2' : 'leg1';
        if (lockCommit.outcome === 'applied' && payload.action === 'disembarked') {
          await deleteProgress(c.env.TRIPS, token);
        }
      }
    }
    working = await commitConfirmProgress(
      c.env,
      working,
      {
        tap: tapAdvanceApplied,
        stamps: attachProgressStamps,
        attachApplied: lockCommit === undefined || lockCommit.outcome === 'applied',
      },
      now,
    );
    // #3023 — 탑승 응답(탭)도 활동성 핸들러. sliding TTL 연장 적용.
    await putTrip(
      c.env.TRIPS,
      extendTripExpiryOnActivity(markBoardingPromptResponded(working), now),
    );
    // #3144 — 이 요청이 새 lock 객체를 붙였을 때(기존 lock 유지·release-only 제외) 부착 출처를 D1에 남긴다.
    const { boardingLock: attachedLock } = working;
    const lockAttachedHere = lockCommit === undefined || lockCommit.outcome === 'applied';
    if (
      payload.action === 'boarded' &&
      lockAttachedHere &&
      attachedLock !== undefined &&
      attachedLock !== existing.boardingLock
    ) {
      await recordLockAttached(c.env.DB, {
        token,
        lock: attachedLock,
        path: 'confirm',
        hasResponseMarker: hasBoardingResponseForCurrentLeg(working),
      });
      // #3319 PR-b — lock 탑승역으로 SSoT 재앵커(환승 직후 이전 노선 역 고착 해소). attachBoardedLock 3경로 공통 지점.
      await reanchorSsotToLock(c.env.TRIPS, token, attachedLock, { expiresAt: working.expiresAt });
    }
  }

  // SonarCloud S5145 — token(URL param)/station/line/action은 전부 요청에서 유래한
  // user-controlled 값이라 신규코드 게이트에서 taint로 잡힌다(tokenPrefix로 마스킹해도
  // 원본이 user-controlled라는 taint 자체는 남는다). lockState는 서버 resolver가 계산한
  // enum('leg1'|'leg2'|'released'|'none')뿐이라 안전 — 이것만 남긴다. token 상관관계는
  // 기존 resolver 로그('boarding-anchor: trainCode resolved')와 D1 trip_metrics(token_hash)가
  // 이미 커버한다.
  console.log(JSON.stringify({ msg: 'boarding-confirm', lockState }));
  // ADR-037 D2b (#2535, 진단 계측 only) — 탭 처리 1건당 정확히 1회 D1 append. HTTP 요청 단위라
  // #2073 quota throttle 불필요(매 tick 반복 호출이 아니다). push/advance/lock 동작 무변경 —
  // 위에서 이미 확정된 lockState/resolveOutcome을 관측만 한다.
  // #3221 PR-3b — 후보가 최종 lock이면 resolveTier는 구조상 이미 없다(3분 창 내는 live 미실행, fallback은 live가 'resolved'가
  // 아니어서 tier 없음) — "최종 lock이 live인 행만 resolveTier" 계약 유지. 시도한 live 결과는 outcome이 아니라
  // liveOutcome/liveNoneReason으로 분리한다(outcome = 최종 lock의 출처).
  const liveWasAttempted = laCandidateDecision === 'window-expired-candidate';
  await recordTripEvent(c.env.DB, {
    tokenHash: hashTripToken(token),
    kind: 'boarding-confirm-result',
    meta: buildBoardingConfirmEventMeta(
      lockState,
      liveWasAttempted ? undefined : resolveOutcome,
      anchorSource,
      liveWasAttempted ? undefined : resolveNoneReason,
      trainCodeSource,
      resolveTier,
      {
        source: payload.source,
        laCandidatePresent: payload.laCandidatePresent,
        action: payload.action,
        ...(resolveError ? { resolveError } : {}),
      },
      laCandidateDecision !== undefined
        ? {
            decision: laCandidateDecision,
            agrees: laCandidateAgrees,
            ...(liveWasAttempted ? { liveOutcome: resolveOutcome, liveNoneReason: resolveNoneReason } : {}),
          }
        : undefined,
    ),
  });
  return c.json({
    ok: true,
    lockState,
    ...buildBoardingConfirmResolution(
      payload.action,
      working.boardingLock,
      keptLockReason,
      resolveTier,
      payload.line,
    ),
  });
});

/**
 * #3300 PR-3a — boarding-confirm의 메모리 판정 결과(existing -> working)를 lock 셀 op 하나로 번역한다.
 *  - boarded: 새 lock을 붙였거나(attach) leg 전환 release가 있었으면 `userBoarded`. 변화가 없으면 op 없음.
 *  - disembarked: lock이 있었는데 해제됐으면 `userDisembarked`(expectedLegKey = 기존 lock의 leg).
 * op가 없는 경우 undefined.
 */
async function commitConfirmLockOp(
  env: Env,
  token: string,
  action: 'boarded' | 'disembarked' | 'not-boarded',
  existing: Trip,
  working: Trip,
  releasedForLegSwitch: boolean,
  now: number,
): Promise<LockOpResult | undefined> {
  const { boardingLock: before } = existing;
  const { boardingLock: after } = working;
  if (action === 'boarded') {
    const attachedNew = after !== undefined && after !== before;
    if (!attachedNew && !releasedForLegSwitch) return undefined;
    return runLockOp(
      env,
      token,
      {
        type: 'userBoarded',
        source: 'confirm',
        expectedRev: existing.__lockRev ?? -1,
        releaseFirst: releasedForLegSwitch,
        lock: attachedNew ? after : undefined,
      },
      now,
    );
  }
  if (action === 'disembarked' && before !== undefined && after === undefined) {
    return runLockOp(env, token, { type: 'userDisembarked', source: 'confirm', expectedLegKey: lockLegKey(before) }, now);
  }
  return undefined;
}

/**
 * 기존 lock을 release하지 않고 응답하는 경우, 그 lock의 trainCode를 echo해도 되는 사유 전수 매핑.
 * `Record<LegLockReleaseReason, boolean>`이라 **새 reason이 추가되면 컴파일 에러**(fail-closed —
 * 허용 목록 누락 시 조용히 echo되는 일이 없다).
 *  - `no-anchor`(leg-1 컨텍스트)·`already-correct-leg`(현재 leg에 정확히 부착됨): 이번 탭의 leg 것 -> 허용.
 *  - `route-changed`·`stale-leg-stamp`: 이전 leg의 stale lock일 수 있다 -> 거부.
 *  - release 판정 사유(`no-stamp-trust-anchor`·`stamp-valid`)는 kept 상태가 될 수 없지만 fail-closed로 false.
 */
const KEPT_LOCK_ECHO_ALLOWED: Record<LegLockReleaseReason, boolean> = {
  'no-anchor': true,
  'already-correct-leg': true,
  'no-stamp-trust-anchor': false,
  'route-changed': false,
  'stale-leg-stamp': false,
  'stamp-valid': false,
};

/**
 * #3055 B — boarding-confirm 응답의 해소 결과 필드(`resolvedTrainCode`, `resolveTier`).
 *
 * device가 자신의 탑승 표명에 대한 **권위적 회신**으로 소비해 PENDING lock을 실 열차로 교체한다
 * (invariants: lockSuggestion 채널은 관찰 유래·polling, 이 응답은 표명 유래 — 별개 채널).
 *
 * `resolvedTrainCode` 포함 조건 = action이 'boarded' AND 응답 시점 lock이 존재 AND 그 lock이
 * 이번 탭의 leg 것임이 보장될 때:
 *   - 이번 요청이 만든 lock(live resolve · body/stamp 승격): `keptLockReason`이 undefined — 구성상 현재 leg.
 *   - 기존 lock 유지: `KEPT_LOCK_ECHO_ALLOWED[keptLockReason]`가 true이고 lock.line이 탭의
 *     line과 같을 때만.
 *     (stale일 수 있는 lock을 실어 보내면 device가 이전 leg 열차로 PENDING을 오승격한다 — 동결이 안전.)
 * lock이 끝내 없으면(none/ambiguous/release 후 미재생성) 두 필드 모두 생략.
 *
 * `resolveTier` 계약: **부재 = 일반 tier**(ARRIVED/APPROACHING 등 기존 tier). 유일한 값은
 * `'assertion-departed'`(`boardingAnchorResolver.ts` `BoardingResolveTier`). tier는 live resolve
 * 응답에만 실린다 — body/stamp 승격·기존-lock 분기 응답에는 해소 tier 개념이 없어 생략된다
 * (D1 오수용 감시가 live resolve 건에만 해당하는 이유). #3221 PR-3b: LA `laCandidate`가 최종 lock이면
 * (3분 창 내 채택 / 창 밖 live none 후 fallback) live를 실행하지 않았거나 결과를 쓰지 않았으므로 마찬가지로 생략한다.
 */
function buildBoardingConfirmResolution(
  action: 'boarded' | 'disembarked' | 'not-boarded',
  lock: Trip['boardingLock'],
  keptLockReason: LegLockReleaseReason | undefined,
  resolveTier: BoardingResolveTier | undefined,
  tapLine: string,
): { resolvedTrainCode?: string; resolveTier?: BoardingResolveTier } {
  if (action !== 'boarded' || lock === undefined) return {};
  if (keptLockReason !== undefined) {
    if (!KEPT_LOCK_ECHO_ALLOWED[keptLockReason]) return {};
    // 기존 lock은 이번 탭 산물이 아닐 수 있다(register-time/cron/이전 POST — 10/9 반대방향 lock
    // 부류). 탭의 노선과 다른 노선의 lock이면 echo하지 않는다(device PENDING 동결).
    if (lock.line !== tapLine) return {};
  }
  const { trainCode } = lock;
  return {
    resolvedTrainCode: trainCode,
    ...(resolveTier !== undefined ? { resolveTier } : {}),
  };
}

/**
 * ADR-037 D2b (#2535, 진단 계측 only) — `boarding-confirm-result` D1 이벤트 meta 빌더(순수 함수,
 * 테스트 용이). `resolveOutcome`은 `action==='boarded'`이고 신규 resolve를 실제로 시도했을 때만
 * 존재 — 그 외(이미 lock 활성/disembarked/not-boarded)는 undefined라 meta에서 생략한다.
 *
 * #2739 요구사항 4 — `anchorSource`(`'tap' | 'currentLegAnchor' | 'promptDisplay'`)도 같은 규칙
 * (undefined면 생략)으로 남긴다. resolve를 시도조차 안 한 경로(이미 lock 활성/disembarked/
 * not-boarded/walk-gated)는 anchorSource도 undefined다.
 *
 * #2893 — `noneReason`은 `resolveOutcome==='none'`일 때만 meta에 싣는다(다른 outcome에 섞여
 * 들어오면 무시 — 호출자 실수 방어). outcome:'none'의 3개 독립 원인(후보0/subwayId 매핑 실패/
 * legSegment 산출 실패)을 D1만으로 구분하기 위한 계측 전용 필드.
 *
 * #2961 (측정 plan) — `trainCodeSource`(`'body' | 'stamp'`)는 stamp 직접 승격이 실제로 일어났을
 * 때만 채워진다(live 재해소/이미 active lock 등은 undefined로 생략). 배포 후 D1에서
 * `trainCodeSource='body'` 비율 > 0을 확인해 device→backend 열차 식별 신호가 실제로 쓰이는지
 * 검증한다.
 */
export function buildBoardingConfirmEventMeta(
  lockState: 'leg1' | 'leg2' | 'released' | 'none',
  resolveOutcome: BoardingResolveOutcome | undefined,
  anchorSource: 'tap' | 'currentLegAnchor' | 'promptDisplay' | undefined,
  noneReason?: BoardingResolveNoneReason,
  trainCodeSource?: 'body' | 'stamp',
  resolveTier?: BoardingResolveTier,
  requestOrigin?: {
    source?: BoardingConfirmSource;
    laCandidatePresent: boolean;
    /** #3301 — 검증된 enum(`validateBoardingConfirmPayload` 통과값)만. 요청 원문 아님. */
    action?: BoardingConfirmPayload['action'];
    /** #3301 — boarded live 해소 예외 여부. true일 때만 전달(생략=정상/미시도). */
    resolveError?: boolean;
  },
  laCandidate?: {
    decision: LaCandidateDecision;
    agrees?: boolean;
    /** 후보가 최종 lock일 때 그 앞에서 시도한 live 해소의 결과(최종 lock의 출처가 아니라 별도 키). */
    liveOutcome?: BoardingResolveOutcome;
    liveNoneReason?: BoardingResolveNoneReason;
  },
): {
  lockState: 'leg1' | 'leg2' | 'released' | 'none';
  outcome?: BoardingResolveOutcome;
  anchorSource?: 'tap' | 'currentLegAnchor' | 'promptDisplay';
  noneReason?: BoardingResolveNoneReason;
  trainCodeSource?: 'body' | 'stamp';
  resolveTier?: BoardingResolveTier;
  source?: BoardingConfirmSource;
  laCandidatePresent?: boolean;
  action?: BoardingConfirmPayload['action'];
  resolveError?: boolean;
  laCandidateDecision?: LaCandidateDecision;
  laCandidateAgrees?: boolean;
  liveOutcome?: BoardingResolveOutcome;
  liveNoneReason?: BoardingResolveNoneReason;
} {
  return {
    lockState,
    ...(resolveOutcome !== undefined ? { outcome: resolveOutcome } : {}),
    ...(resolveOutcome === 'none' && noneReason !== undefined ? { noneReason } : {}),
    ...(anchorSource !== undefined ? { anchorSource } : {}),
    ...(trainCodeSource !== undefined ? { trainCodeSource } : {}),
    // #3056 — resolved일 때만. assertion-departed(탑승 표명 최후 tier) 수용 건 구분자.
    ...(resolveOutcome === 'resolved' && resolveTier !== undefined ? { resolveTier } : {}),
    // #3055 PR-0 — 요청 출처 계측(LA 버튼 경로를 D1만으로 구분).
    ...(requestOrigin?.source !== undefined ? { source: requestOrigin.source } : {}),
    ...(requestOrigin !== undefined ? { laCandidatePresent: requestOrigin.laCandidatePresent } : {}),
    // #3301 — lockState='none' + outcome 부재의 원인 구분(not-boarded 탭 vs boarded 해소 예외).
    ...(requestOrigin?.action !== undefined ? { action: requestOrigin.action } : {}),
    ...(requestOrigin?.resolveError === true ? { resolveError: true } : {}),
    // #3221 PR-3b — LA 버튼 후보 판정 결과(분포·창 길이 재검토 신호 `window-expired-live && laCandidateAgrees=false`).
    ...(laCandidate !== undefined ? { laCandidateDecision: laCandidate.decision } : {}),
    ...(laCandidate?.agrees !== undefined ? { laCandidateAgrees: laCandidate.agrees } : {}),
    ...(laCandidate?.liveOutcome !== undefined ? { liveOutcome: laCandidate.liveOutcome } : {}),
    ...(laCandidate?.liveNoneReason !== undefined ? { liveNoneReason: laCandidate.liveNoneReason } : {}),
  };
}

interface BoardingConfirmPayload {
  action: 'boarded' | 'disembarked' | 'not-boarded';
  station: string;
  line: string;
  /**
   * #2961 — device가 **탭한 알림의 trainCode**(#2819 push payload embed 값). 2회 발사(27분차·
   * 30분차) 시 backend는 마지막 stamp(`legBoardingFireStamp`)만 신뢰해 사용자가 먼저 발사된
   * 알림을 탭해도 다른 열차가 lock됐다(10/9 실측, #2696 계보). optional — 미전송이면 기존 stamp
   * 경로 그대로(R-1 하위호환, LA 버튼/구 클라는 이 필드를 보내지 않는다).
   */
  trainCode?: string;
  /** #3055 PR-0 — 요청 출처(계측 전용). 형식 불량은 400이 아니라 무시(undefined). */
  source?: BoardingConfirmSource;
  /** #3055 PR-0 — body에 `laCandidate` 객체가 실렸는가(계측). 형식 불량이어도 true일 수 있다(`laCandidate`와 별개). */
  laCandidatePresent: boolean;
  /**
   * #3221 PR-3b — LA 버튼이 보낸 "LA에 보이는 열차"(`prompt_fires` 검증 대상). 형식 불량은 400이 아니라 undefined(무시) ->
   * 현행 100% 경로. 'boarded' 외 action에서는 소비하지 않는다.
   */
  laCandidate?: LaCandidate;
}

/** #3055 PR-0 — boarding-confirm 요청 출처 허용값. 데이터 주도: 새 출처는 여기에만 추가. */
const BOARDING_CONFIRM_SOURCES = ['la-native', 'la-bridge', 'notification'] as const;
type BoardingConfirmSource = (typeof BOARDING_CONFIRM_SOURCES)[number];

function parseBoardingConfirmSource(value: unknown): BoardingConfirmSource | undefined {
  return BOARDING_CONFIRM_SOURCES.find((candidate) => candidate === value);
}

export function validateBoardingConfirmPayload(input: unknown): BoardingConfirmPayload | null {
  if (!input || typeof input !== 'object') return null;
  const obj = input as Record<string, unknown>;
  if (
    obj.action !== 'boarded' &&
    obj.action !== 'disembarked' &&
    obj.action !== 'not-boarded'
  ) {
    return null;
  }
  if (typeof obj.station !== 'string' || obj.station.length === 0) return null;
  if (typeof obj.line !== 'string' || obj.line.length === 0) return null;
  // #2961 — trainCode는 optional이지만 전송됐다면 타입이 맞아야 한다(빈 문자열은 미지정과 동일
  // 취급 — #2819 device 파서 `extractBoardingPromptPayload`와 동일 규약).
  let trainCode: string | undefined;
  if (obj.trainCode !== undefined) {
    if (typeof obj.trainCode !== 'string' || obj.trainCode.length === 0) return null;
    trainCode = obj.trainCode;
  }
  // #3055 — 탑승 LA 버튼은 정식 노선명('7호선')을 보낸다. 이후 전 경로가 코드 기준이므로 진입에서 환원.
  return {
    action: obj.action,
    station: obj.station,
    line: lineCodeForName(obj.line),
    trainCode,
    source: parseBoardingConfirmSource(obj.source),
    laCandidatePresent: typeof obj.laCandidate === 'object' && obj.laCandidate !== null,
    laCandidate: parseLaCandidate(obj.laCandidate),
  };
}

/**
 * `resolveActiveLegOrigin`이 `currentLegAnchor` 분기를 선택하는 조건(#2515 도보시간 게이트)과
 * 동일 판정을 boolean으로 노출 — leg1/leg2 lockState 라벨링에만 쓰는 얕은 미러(순환 import
 * 회피, `lockSwap.ts`/`boardingAnchorResolver.ts`가 이미 쓰는 것과 동일 선례).
 */
function isLegTwoActive(trip: Trip, now: number): boolean {
  return (
    trip.currentLegAnchor !== undefined &&
    trip.legBoardingEligibleAt !== undefined &&
    now >= trip.legBoardingEligibleAt
  );
}

/**
 * #2957 (W2) — leg-1 lock 잔존이 leg-2 boarding-confirm 응답을 봉쇄하는 회귀(10/9 실측) 수리.
 *
 * `boarding-confirm`의 'boarded' 분기가 `working.boardingLock !== undefined`(active lock 존재)일
 * 때 이 함수로 "먼저 release해도 되는가"를 판정한다. **가드(`:2240` `if
 * (working.boardingLock === undefined)`)는 삭제하지 않는다** — release:true면 호출부가
 * `boardingLock = undefined`로 release한 뒤 그 가드를 자연히 통과시켜 **기존 생성 경로를 그대로
 * 재사용**한다(사전조사 선례 4개와 동일 패턴: `advanceBoardingLockWaypoint`/`/boarding-lock/sync`
 * 승격/`lockSwap.ts`/device `createTransferLock`). 신규 "직접 attach" 경로를 만들지 않는다.
 *
 * 거부 케이스 9종 표(이슈 본문)와의 매핑:
 *   - W-2/W-3 (anchor 없음=leg-1 주행 중 또는 anchor 부재) → `'no-anchor'`, release:false.
 *     `currentLegAnchor`가 없으면 애초에 leg-2 컨텍스트가 아니므로 기존 leg-1 lock을 건드릴
 *     이유가 없다 — 오배치 금지.
 *   - §4-1 (lock이 이미 **현재** leg에 정확히 부착됨, `isLockActiveForLeg` 재사용 — #2939와 동일
 *     leg-scoped 판정) → `'already-correct-leg'`, release:false. stamp 유무/일치와 무관하게
 *     no-op — release하면 LA push 게이트(§4-2, `index.ts:2298-2300`)가 불필요하게 리셋되고
 *     device는 `lock-create-skip-immutable`로 무시해 backend/device 상태가 갈린다(코디네이터
 *     정정 — `boardedAt`은 backend에 존재하지 않는 필드라 그 근거는 적용되지 않는다). 발사 게이트
 *     (`isLockActiveForLeg`가 `maybeFireLegBoardingPrompt`의 'lock-already-attached' 차단과 동일)
 *     상 이 leg의 stamp가 다른 trainCode로 덮어써질 수 없으므로 "leg 일치 ⇒ trainCode도 일치"가
 *     생성 시점부터 보장된다.
 *   - W-5 (stamp 없음 — 프롬프트 미발사 상태의 탭) → `'no-stamp-trust-anchor'`, release:true.
 *     stamp가 없어도 `currentLegAnchor` 자체는 backend가 이미 확정한 SSoT이므로 그대로 신뢰한다
 *     — "stamp 부재가 실패가 되면 안 된다".
 *   - W-6 (진짜 route 변경, 최대 리스크) → `'route-changed'`, release:false. leg 동일성 비교보다
 *     먼저 검사한다 — route 자체가 달라졌다면 leg 비교는 의미가 없다. **W-6 스펙 정정(코디네이터,
 *     2026-10-12)** — 최초 설계는 `computeRouteSignature` 문자열 엄격 동등이었으나,
 *     `scheduled.ts`의 backend 자기 진행(`waypoints.shift()`, kill switch와 무관하게 항상
 *     실행, `scheduled.ts:680`)만으로도 해시가 바뀌어 탭이 한 waypoint만 늦어도 거부되는
 *     오판이었다(10/9 회귀 재발 경로, 사용자가 "빨리 안 누르면 못 쓴다"로 명시 지적). 지금은
 *     `isRouteProgressRelation`(`trips.ts`, #2723이 `resetTripStateForNewRoute`를 위해 만든
 *     동일 primitive — 사본 금지)로 "stamp 시점 route"와 "현재 route"가 **진행 관계**(한쪽이
 *     다른 쪽의 suffix-정렬 부분열)인지만 본다 — destination이 다르거나 진행 관계가 아닐 때만
 *     거부한다.
 *   - W-4 (route는 진행 관계이나 stamp의 leg ≠ 현재 `currentLegAnchor` — 그 사이 환승이 한 번
 *     더 진행된 지연 응답) → `'stale-leg-stamp'`, release:false. "신선도"는 시간 임계값이 아니라
 *     leg 식별자 자체를 쓴다 — leg가 이미 넘어갔다면 그 자체가 stamp 무효화 신호다(임의의 분
 *     단위 타이머를 새로 만들지 않는다 — 코디네이터 지시, "빨리 눌러야 한다"를 다시 만들지
 *     않기 위함).
 *   - W-1 (walk-gate 미개방 상태의 지각 탭) → `'stamp-valid'`, release:true. 이 함수는
 *     `legBoardingEligibleAt`을 전혀 평가하지 않는다(P2-b 해소) — walk-gate는 호출부가
 *     `attemptBoardingAnchorResolution`에 `bypassWalkGate: true`를 넘길지 여부로만 다뤄진다.
 */
export function decideLegLockReleaseForBoardedTap(
  trip: Trip,
  now: number,
): { release: boolean; reason: LegLockReleaseReason } {
  const { currentLegAnchor } = trip;
  if (currentLegAnchor === undefined) {
    return { release: false, reason: 'no-anchor' };
  }
  if (isLockActiveForLeg(trip, currentLegAnchor.line, currentLegAnchor.boardingStation, now)) {
    return { release: false, reason: 'already-correct-leg' };
  }
  const stamp = trip.legBoardingFireStamp;
  if (stamp === undefined) {
    return { release: true, reason: 'no-stamp-trust-anchor' };
  }
  // #2957 (W-6 스펙 정정, 코디네이터) — 엄격 동등(해시 비교) 대신 `isRouteProgressRelation`
  // (trips.ts, #2723 공유 primitive)로 "stamp 시점 route"와 "현재 route"가 진행 관계인지
  // 본다. backend 자기 진행(waypoints.shift(), scheduled.ts:680 "kill switch와 무관하게 항상
  // 실행")만으로는 거부되지 않고, destination이 다르거나 진행 관계가 아닌 시퀀스일 때만
  // 진짜 route 변경으로 거부한다 — 탭이 한두 waypoint 늦어도 더 이상 막히지 않는다.
  if (
    !isRouteProgressRelation(
      { destination: stamp.destination, waypointKeys: stamp.waypointKeys },
      { destination: trip.destination, waypointKeys: trip.waypoints.map(waypointSignatureKey) },
    )
  ) {
    return { release: false, reason: 'route-changed' };
  }
  // #2962 follow-up — isLegAnchorMatch(trips.ts)로 추출된 공유 primitive. 사본 금지(L21).
  if (!isLegAnchorMatch(stamp, currentLegAnchor)) {
    return { release: false, reason: 'stale-leg-stamp' };
  }
  return { release: true, reason: 'stamp-valid' };
}

type LegLockReleaseReason =
  | 'no-anchor'
  | 'already-correct-leg'
  | 'no-stamp-trust-anchor'
  | 'route-changed'
  | 'stale-leg-stamp'
  | 'stamp-valid';

/**
 * #2957 (plan E1 완결, 코디네이터 지시) — stamp(`legBoardingFireStamp`)가 trainCode를 담고
 * 있으면 live Seoul 재조회(`attemptBoardingAnchorResolution`, POSITIONS 엔드포인트) 없이 그
 * trainCode로 직접 `BoardingLockMeta`를 합성한다.
 *
 * **왜 안전한가**: stamp의 trainCode는 발사 시점에 `pickAutoTrainCode`
 * (`boardingPrompt.ts:460`)가 방향 필터를 통과시켜 고른 단일 열차다. `pickAutoTrainCode`는
 * `direction`이 null(추론 불가)이면 후보를 전혀 내지 않고(#2944 H-6, fail-closed), ambiguity
 * (같은 우선순위 후보 2개+)면 null을 반환한다 — 즉 stamp에 `trainCode`가 **존재한다는 사실
 * 자체**가 "방향 검증을 통과했고 단일하게 특정된 열차"라는 보장이다. 탭 시점에 Seoul을 다시
 * 묻는 것은 오히려 위험하다 — 10/9 실측(`gunja_20261009_1137_arrivals.json`, 군자→광화문
 * 5호선)에서 정방향 열차 2건(5554/5066)이 탭 시점(11:37:39)엔 아직 앵커 역(군자)에 물리적으로
 * 도착하지 않아(barvlDt 180s/600s) positions `freshCandidatesAtAnchor`(`boardingAnchorResolver.ts:
 * 222-231`, station 정확 일치 요구)가 0건을 반환해 재해소가 none으로 끝난다 — "다시 묻는 것"
 * 자체가 10/9의 실패 지점이었다(PR #2958 §(f) 실측 확인).
 *
 * **왜 `attachTrainCodeForLeg`(lockSwap.ts)를 재사용하지 않는가**: 그 함수는 trainCode를
 * **받는** 함수가 아니라 `resolveTrainCodeWithFallback`으로 **재해소**하는 함수다(지금 실패하는
 * 그 경로와 동일 성격 — Seoul arrivals/positions를 다시 묻는다). 대신 그 함수가 쓰는 선례
 * 라인만 가져온다:
 *   - `subwayIdForLine(line)` — `lockSwap.ts:123`.
 *   - `buildLegSegmentStations(waypoints, line)` + 빈 배열이면 승격 포기 — `lockSwap.ts:54,128-129`.
 *   - `expiresAt: now + SWAP_LOCK_TTL_MS` 컨벤션 — `lockSwap.ts:171`.
 *
 * **`selectedDepartureTime` 선택 근거(확인 완료)**: 레포 전체에서 이 필드를 **읽는** 소비처는
 * 0건이다(`grep -rn '\.selectedDepartureTime' src/*.ts` — `index.ts`의 파서(`parseBoardingLock`
 * 부근)가 device가 보낸 값을 echo만 하고 계산엔 전혀 쓰지 않는다). 기존 lock 생성 3개 call site
 * (`boardingAnchorResolver.ts:681,701`, `lockSwap.ts:169`) 전부 `now`(합성 시각)를 쓰는
 * 컨벤션이므로, 소비처가 없어 `stamp.firedAt` 근사의 이점(오염 방지)이 성립하지 않는 이 상황에선
 * 그 기존 컨벤션을 그대로 따른다 — 새 임계값/근사를 만들지 않는다.
 *
 * null 반환(승격 포기, 호출부가 기존 live 재해소 경로로 fallback) — **거부 케이스 "stamp
 * trainCode 없음"**:
 *   - `stamp === undefined` 또는 `stamp.trainCode === undefined`(ambiguity 발사, 또는 아직
 *     한 번도 발사되지 않은 trip) — release 판정 자체는 trainCode를 안 읽으므로(§4-1/W-1/W-5
 *     전부 leg/routeSignature만 본다) release는 유지된 채 fallback만 일어난다. live 재해소가
 *     또 none으로 끝나도 release가 되돌려지지 않는다(거부 케이스 ③, trip이 막히지 않는다).
 *   - `subwayIdForLine` 매핑 실패(미지원 line).
 *   - `buildLegSegmentStations` 빈 배열(`trip.waypoints`가 이미 이 line을 벗어남 — route 불일치).
 */
function promoteStampedTrainCode(trip: Trip, now: number): BoardingLockMeta | null {
  const stamp = trip.legBoardingFireStamp;
  if (!stamp || stamp.trainCode === undefined) return null;
  const subwayId = subwayIdForLine(stamp.line);
  if (!subwayId) return null;
  const segmentStations = buildLegSegmentStations(trip.waypoints, stamp.line);
  if (segmentStations.length === 0) return null;
  return {
    trainCode: stamp.trainCode,
    line: stamp.line,
    subwayId,
    selectedDepartureTime: now,
    segmentStations,
    expiresAt: now + SWAP_LOCK_TTL_MS,
  };
}

/**
 * #2961 — device가 **탭한 알림의 trainCode**(body `trainCode`, #2819 push payload embed 값)를
 * stamp(`legBoardingFireStamp`)보다 **우선** 사용한다.
 *
 * 왜 필요한가: `legBoardingFireStamp`는 단일 객체라 2회 발사(27분차→30분차) 시 마지막 값만
 * 남는다(`#2957`이 이 stamp 직접 승격 자체는 고쳤지만 "어느 알림이었는지"는 몰랐다). 사용자가
 * 먼저 발사된 알림(27분차)을 늦게 탭해도 stamp는 이미 30분차로 덮여 있어 backend가 틀린 열차를
 * lock한다(10/9 실측 `boarding-confirm-result` 2건, #2696 계보).
 *
 * 왜 새 검증 로직을 만들지 않는가: `/boarding-lock/sync`(#2824, `:3133` 부근)가 device가 보낸
 * trainCode를 신뢰하기 전 거치는 검증 3종을 **그대로** 재사용한다 — 사본을 늘리면 같은 버그가
 * 복제된다(lessons L21):
 *   - `isPromotionCorroborated`(`:3345`) — backend가 발사 시점 제시(`recentPromptCandidates`,
 *     15분 창)했거나 cron이 관측(`legResolveStreak`)한 적 있는 열차인지. 둘 다 부재(한 번도
 *     stamp 안 됨)면 backward-safe `true`.
 *   - `buildLockFromKnownTrainCode`(`boardingAnchorResolver.ts`) — subwayId 매핑 + leg segment
 *     합성.
 *   - `isBoardingLockConsistentWithWaypoints` — lock.line이 waypoints 어딘가에 등장하는지.
 *
 * 추가 게이트(confirm 경로 고유, sync엔 없음) — R-4: `currentLegAnchor`가 있으면(leg-2 진행 중)
 * 보내온 (station, line)이 **그 leg와 정확히 일치**해야 한다. `decideLegLockReleaseForBoardedTap`
 * 의 'stale-leg-stamp' 판정(`:2593-2595`)과 동일 기준 — 다른 leg의 trainCode가 corroborate돼도
 * 거부한다(leg 오배치 방지).
 *
 * null 반환(거부, 전부 R-2/R-3/R-4 커버) — 호출부가 기존 stamp 경로(`promoteStampedTrainCode`)로
 * fallback한다.
 */
function resolveBodyTrainCodeLock(
  trip: Trip,
  trainCode: string,
  boardingLine: string,
  boardingStation: string,
  now: number,
): BoardingLockMeta | null {
  if (!isPromotionCorroborated(trainCode, trip, now)) return null;
  return buildAnchoredTrainCodeLock(trip, trainCode, boardingLine, boardingStation, now);
}

/**
 * 탭 (station, line)이 현재 leg anchor와 정합할 때만 trainCode로 lock을 합성한다 — `resolveBodyTrainCodeLock`의
 * corroboration 이후 단계(R-4 leg 게이트 + 합성 + waypoint 정합)를 #3221 PR-3b `laCandidate` 검증과 공유한다(사본 금지).
 */
function buildAnchoredTrainCodeLock(
  trip: Trip,
  trainCode: string,
  boardingLine: string,
  boardingStation: string,
  now: number,
): BoardingLockMeta | null {
  const { currentLegAnchor } = trip;
  if (
    currentLegAnchor !== undefined &&
    (currentLegAnchor.boardingStation !== boardingStation || currentLegAnchor.line !== boardingLine)
  ) {
    return null;
  }
  const lock = buildLockFromKnownTrainCode(trip.waypoints, trainCode, boardingLine, boardingStation, now);
  if (!lock) return null;
  if (!isBoardingLockConsistentWithWaypoints(lock, trip.waypoints)) return null;
  return lock;
}

/**
 * #2957 — boarding-confirm 'boarded' 분기의 lock 부착 공통 경로(DRY). stamp 직접 승격
 * (`promoteStampedTrainCode`)과 live 재해소(`attemptBoardingAnchorResolution`) 둘 다 이 함수로
 * 귀결시켜 leg2/leg1 판정(`currentLegAnchor` 존재 기준, W-1 오표기 수정분)과 §4-2 LA push
 * 게이트 skip 조건을 한 곳에서만 유지한다.
 */
function attachBoardedLock(
  working: Trip,
  lock: BoardingLockMeta,
  now: number,
  skipLaPushReset: boolean,
): { working: Trip; lockState: 'leg1' | 'leg2'; progressStamps: ConfirmProgressStamps } {
  const isLeg2 = working.currentLegAnchor !== undefined;
  const nextWorking: Trip = {
    ...working,
    boardingLock: lock,
    consecutiveEtaMissing: 0,
    lastTrackedArrivalEpoch: undefined,
    ...(skipLaPushReset ? {} : { lastLaPushEpoch: undefined, lastLaPushAt: undefined }),
    ...(isLeg2
      ? { legBoardingPromptState: markPromptFired(now, working.legBoardingPromptState, lock.trainCode) }
      : { boardingPromptState: markPromptFired(now, working.boardingPromptState, lock.trainCode) }),
  };
  // 위 메모리 구성 중 진행 필드 몫 — progress@N 이상은 이 값을 진행 셀 `stampProgress` op로 영속한다(`commitConfirmProgress`).
  const progressStamps: ConfirmProgressStamps = {
    clear: ['lastTrackedArrivalEpoch', ...(skipLaPushReset ? [] : (['lastLaPushEpoch', 'lastLaPushAt'] as const))],
    ...(isLeg2 ? { set: { legBoardingPromptState: nextWorking.legBoardingPromptState } } : {}),
  };
  return { working: nextWorking, lockState: isLeg2 ? 'leg2' : 'leg1', progressStamps };
}

/**
 * #3155 — sync 수동 목록 탭 승격의 fast-forward 계획(열차 위치 읽기 + `planPromotionFastForward`). 진행 셀 단계는 lock 부착 **전에** 호출해
 * `attachWithFastForward`의 `skip`으로 쓴다. `preSliceWaypoints`는 계획 시점(전진 전)의 노선 — 알람 catch-up(#3100)이 slice 이전 노선을 요구한다.
 */
async function planSyncPromotionFastForward(
  env: Env,
  waypoints: Trip['waypoints'],
  trainCode: string,
  boardingLine: string,
  promoted: BoardingLockMeta,
  now: number,
): Promise<ReturnType<typeof planPromotionFastForward> & { preSliceWaypoints: Trip['waypoints'] }> {
  const { position: trainPosition, passedAnchor } = await loadTrainPosition(env.TRIPS, trainCode, boardingLine, promoted.segmentStations, now);
  return {
    ...planPromotionFastForward(waypoints, promoted.segmentStations, trainPosition, passedAnchor),
    preSliceWaypoints: waypoints,
  };
}

/** boarding-confirm의 부착이 진행 필드에 남기는 스탬프 변경(`attachBoardedLock` 결과) — 진행 셀 단계에서 op로 영속한다. */
type ConfirmProgressStamps = Omit<StampChange, 'expectedHeadKey'>;

/**
 * #3055 PR-4b — boarding-confirm의 진행 변경(탭 전진 + 부착 스탬프)을 진행 셀 op로 확정한다. 탭 전진은 **앞으로만**(`userTapAdvance`) — 낡은 base로 셀을 되감지
 * 않는다(셀이 이미 앞이면 noop이고 그 값이 trip에 반영된다). 부착 스탬프는 lock 부착이 실제 적용됐을 때만(`attachApplied`) 영속한다.
 * progress@N 미만이면 trip을 그대로 돌려준다(위 메모리 구성이 legacy 값).
 */
async function commitConfirmProgress(
  env: Env,
  trip: Trip,
  ctx: { tap: { waypoints: Trip['waypoints']; boardingStation: string; line: string } | undefined; stamps: ConfirmProgressStamps | undefined; attachApplied: boolean },
  now: number,
): Promise<Trip> {
  if (!isProgressStage(await readCellStage(env))) return trip;
  let next = trip;
  const [tapHead] = ctx.tap?.waypoints ?? [];
  if (ctx.tap !== undefined && tapHead !== undefined) {
    const { boardingStation, line } = ctx.tap;
    next = applyProgressResult(
      next,
      await runProgressOp(
        env,
        trip.token,
        { type: 'userTapAdvance', source: 'confirm', toHeadKey: waypointSignatureKey(tapHead), anchor: { boardingStation, line } },
        now,
      ),
    );
  }
  if (ctx.stamps !== undefined && ctx.attachApplied) {
    next = await persistProgressStamps(env, next, 'confirm', ctx.stamps, now);
  }
  return next;
}

/** #3221 PR-3b — 검증 결과의 1차 D1 라벨. fallback(3분 초과)은 live 결과에 따라 호출부가 최종 라벨을 확정한다. */
function decisionOfVerdict(verdict: LaCandidateVerdict): LaCandidateDecision | undefined {
  if (verdict.kind === 'trusted') return 'accepted-trusted';
  if (verdict.kind === 'rejected') return verdict.reason;
  return undefined;
}

/**
 * boarding-prompt 응답 측정 (#827).
 *
 * 클라이언트가 "탑승했냐?" 푸시 응답을 받아 결과(boarded/dismissed)를 보고한다.
 * `/boarding-prompt/dismiss`는 trip의 silencedUntil 갱신용이고 본 endpoint는 측정 only —
 * 같은 dismiss 응답이라도 두 endpoint를 별개로 호출해야 false positive 분모/분자가 정확해진다.
 *
 * TELEMETRY binding 부재 시 graceful no-op (개발 환경 호환).
 */
app.post('/metrics/boarding-prompt', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const payload = validateBoardingPromptOutcome(body);
  if (!payload) return c.json({ error: 'invalid_payload' }, 400);

  const writer = c.env.TELEMETRY;
  if (writer) {
    recordBoardingPromptOutcome(writer, payload);
  }
  return c.json({ ok: true });
});

/**
 * Seam E (#901) — 지상 BoardingLock 정정 채널.
 *
 * 클라가 좋은 GPS fix(accuracy ≤ 50m)로 현재 정거장을 확정했을 때 호출. backend는 관측 역이
 * 진행 방향 ±1 hop 이내면 waypoints를 advance해 lock의 currentWaypoint를 사용자 실제 위치와
 * 정렬한다. cron의 Seoul 도착 폴링이 stale일 때(터널/긴 지연) silent push 누락 회귀(#622) 흡수.
 *
 * 지하 구간은 정의상 GPS 부재 → 클라가 호출하지 않는다. 호출 트리거는 클라 책임:
 *   1) accuracy ≤ 50m + 새 currentStation 확정 (debounce 5s, useBoardingLockSync)
 *   2) 지하→지상 경계 (subsurface=false 전환, Seam G barometer)
 *   3) trip 등록 직후 1회
 *
 * Body: { token, observedStationName, observedAtMs, accuracy, subsurface? }
 * Response 200:
 *   { ok, advanced, currentWaypoint, nextStation }
 *   - advanced: 이번 sync로 waypoints가 shift됐는지 (1+ hop)
 *   - currentWaypoint: 정정 후 first waypoint stationName (없으면 null — destination 도착)
 *   - nextStation: 정정 후 first waypoint = 다음 알람 대상 (currentWaypoint와 동일, 의미상 alias)
 *   - #2352 — `autoLockCandidate` 필드는 삭제됐다(구 #916 A1). 사용자가 직접 탭하지 않은
 *     trainCode를 client가 무탭으로 hydrate하는 채널은 사용자 "무탭 오토락 전량 삭제" 결정(#2342)의
 *     backend-driven 잔존분이었다 — client가 이미 lock을 갖고 있으면 no-op이지만, client local
 *     store가 비어 있는데 backend Trip에 boardingLock이 남아있는 edge case(재설치/storage race
 *     등)에서 사용자 명시 없이 lock을 재생성했다. 명시 탭(createLockFromTrain) / boardingPrompt
 *     응답 lock 경로는 이 endpoint와 무관하게 그대로 유지된다.
 * Response 404: { error: 'trip_not_found' } — 클라는 다음 fix에서 자연 retry
 *
 * Trip 부재 시 lock 재생성 책임은 본 endpoint가 지지 않음 — 클라가 useApnsTripRegistration으로
 * POST /trips를 호출하면 같은 경로로 lock이 들어온다 (분리된 lock store가 없는 현 backend 구조).
 */
/**
 * #2672 — `/boarding-lock/sync` 안에서 `scheduled.ts` 함수(`maybeFireHopEndPrompt` /
 * `advanceBoardingLockWaypoint`)를 부를 때 쓰는 `ScheduledDeps` 조립. 두 호출부가 같은 구성을
 * 손으로 두 번 쓰면 한쪽만 바뀌는 drift가 생기므로 단일 지점으로 모은다.
 */
function buildSyncScheduledDeps(env: Env, archFlag: ArchFlagValue): ScheduledDeps {
  return {
    seoul: new SeoulArrivalClient({ apiKey: env.SEOUL_API_KEY, host: env.SEOUL_API_HOST }),
    apnsConfig: {
      keyId: env.APNS_KEY_ID,
      teamId: env.APNS_TEAM_ID,
      privateKeyPem: env.APNS_PRIVATE_KEY,
      bundleId: env.APNS_BUNDLE_ID,
    },
    apnsHosts: { production: env.APNS_HOST, sandbox: env.APNS_HOST_SANDBOX },
    archFlag,
    db: env.DB,
  };
}

app.post('/boarding-lock/sync', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const payload = validateBoardingLockSync(body);
  if (!payload) return c.json({ error: 'invalid_payload' }, 400);
  return handleBoardingLockSync(c, payload);
});

/**
 * `/boarding-lock/sync` 본체. #3350 PR-2 — BG `POST /position`의 lockless 환승 경계 관측도 같은 소비·anchor stamp를 쓰도록
 * 핸들러에서 분리했다(중복 구현 금지). 호출부는 `/boarding-lock/sync` 라우트와 `/position`(`maybeConsumePositionTransferBoundary`) 둘이다.
 */
async function handleBoardingLockSync(c: Context<{ Bindings: Env }>, payload: BoardingLockSyncPayload) {
  const existing = await getTrip(c.env, payload.token);
  if (!existing) return c.json({ error: 'trip_not_found' }, 404);

  const now = Date.now();
  // #2283 — D1 append-only 관측. KV trip 객체와 독립적으로 sync 도달을 보존한다(user-delete 시
  // KV가 사라져도 사후 재구성 가능해야 함). DB 미바인딩/실패는 recordTripEvent 내부 graceful no-op.
  // #2283 리뷰 P2-2 — 핫패스 응답 latency에 얹지 않도록 waitUntil로 스케줄(scheduleTripEvent 참고).
  const tokenHash = hashTripToken(payload.token);
  // #2617 (코드리뷰 반영) — fallback implicit ACK 입력. `/boarding-lock/sync`는 FG 전용
  // 액션이다 — 발신 훅(`useBoardingLockSync`)이 React `useEffect`로만 트리거되고 BG location
  // task(`backgroundLocationTask`, headless JS 콜백)는 이 API를 호출하지 않는다(`/position`과
  // 달리 BG/FG 공유 채널이 아님) — 그래서 `/position`과 달리 별도 appState 게이트 없이 항상
  // stamp한다. 핫패스 응답 latency에 얹지 않도록 waitUntil로 스케줄(#2283 관례).
  scheduleTripEvent(c, stampDeviceContact(c.env.TRIPS, tokenHash, now));
  scheduleTripEvent(
    c,
    recordTripEvent(c.env.DB, {
      tokenHash,
      kind: 'sync-received',
      station: payload.observedStationName,
    }),
  );
  const requestedAdvance = computeLockSyncAdvance(existing.waypoints, payload.observedStationName);
  // #3083 — (PR-2) lockless면 첫 transfer/destination까지만(없으면 0), (PR-1) 환승 체류(anchor ∧ 활성 lock 없음 ∧ 창 안)면
  // leg-2 waypoint 소비를 막는다. `advance` 객체 자체를 cap해 아래 소비자 전부(분기 진입/skipped 발사/slice/mirror/
  // catch-up)가 같은 값을 본다. 두 cap은 상한이라 합성 순서와 무관하게 더 작은 쪽이 이긴다.
  // K5 #2926 PR-A — lockless sync는 0. 예외: 열차 확정(trainCode+boardingLine)을 실은 sync = 수동 목록 탭(사용자 행동 3경로),
  // 또는 kill switch `lockless_advance_legacy` 롤백. KV read는 lockless ∧ 관측만 ∧ 전진 요청이 있을 때만(핫패스 비용 0).
  const explicitTap = payload.trainCode !== undefined && payload.boardingLine !== undefined;
  const locklessAdvanceLegacy =
    !explicitTap && requestedAdvance.shiftedCount > 0 && isLocklessForSync(existing, now)
      ? await getKillSwitch(c.env.TRIPS, 'lockless_advance_legacy').then((v) => v === 'true', () => false)
      : false;
  // #3350 — lockless 환승 경계 관측(마지막 소비 waypoint가 transfer)은 lockless cap을 우회한다(관측된 transfer까지 소비).
  const locklessCapped = isLocklessTransferBoundaryObservation(requestedAdvance, existing, now)
    ? requestedAdvance
    : capLocklessSyncAdvance(requestedAdvance, existing, now, explicitTap || locklessAdvanceLegacy);
  const advance = capLockSyncAdvance(
    locklessCapped,
    existing,
    now,
  );
  if (advance.shiftedCount < requestedAdvance.shiftedCount) {
    createJsonLogger()('boarding-lock/sync: advance held', {
      token: existing.token.slice(0, 8),
      observed: payload.observedStationName,
      requested: requestedAdvance.shiftedCount,
      cappedTo: advance.shiftedCount,
    });
    // 같은 (관측역, requested) 재관측은 D1 행을 다시 쓰지 않는다 — isolate 메모리 dedup(KV 쓰기 0, best-effort).
    if (markAdvanceHeldRecorded(tokenHash, payload.observedStationName, requestedAdvance.shiftedCount)) {
      scheduleTripEvent(
        c,
        recordTripEvent(c.env.DB, {
          tokenHash,
          kind: 'advance-held',
          station: payload.observedStationName,
          meta: { requested: requestedAdvance.shiftedCount, cappedTo: advance.shiftedCount },
        }),
      );
    }
  }
  // #2655 — 사용자가 환승역에 **도착한 시각**을 backend advance 타이밍과 분리해 기록한다.
  // device sync는 accuracy≤50m 게이트를 통과한 확정 관측이라(`useBoardingLockSync`) "지금 이 역에
  // 있다"의 ground truth로 다룬다(#2645가 하차 확정에 쓰는 것과 동일 근거). 아래 transfer stamp
  // (`advanceBoardingLockWaypoint`)가 이 값을 도보 게이트 기준점으로 쓴다 — cron이 지하 침묵으로
  // 수 분 늦게 advance해도 도보 시계는 실제 도착 시각부터 흐른다.
  //
  // advance 여부와 무관하게 stamp한다: 정작 문제가 된 케이스는 sync가 waypoint를 소비하지 못한
  // (drift 가드/유예) 채 cron이 한참 뒤에 advance하는 조합이다. 같은 역은 **최초 관측만** 유지해
  // 재보고로 시계가 뒤로 밀리지 않게 한다.
  // 코드리뷰 P2-2 — 이름만으로 배열 전체를 뒤지면 순환선 재방문/동명 역 라우팅에서 **훨씬 뒤에 올**
  // transfer가 먼저 stamp될 수 있다. 남은 waypoint 중 **가장 앞선** transfer(=진짜 다음 환승)만
  // 대상으로 한다.
  const nextTransfer = existing.waypoints.find((wp) => wp.kind === 'transfer');
  const upcomingTransfer =
    nextTransfer &&
    normalizeStationName(nextTransfer.stationName) ===
      normalizeStationName(payload.observedStationName)
      ? nextTransfer
      : undefined;
  if (
    upcomingTransfer &&
    normalizeStationName(existing.transferObservedAt?.stationName ?? '') !==
      normalizeStationName(upcomingTransfer.stationName)
  ) {
    existing.transferObservedAt = {
      stationName: upcomingTransfer.stationName,
      line: upcomingTransfer.line,
      atMs: now,
    };
    // #3055 PR-4b — progress@N 이상은 도착 관측을 진행 셀에 영속한다(forward-only stamp: 더 오래된 관측으로 덮지 않음). 최신 셀 값을 `existing`에 반영해
    // 이후 도보 게이트 판정이 같은 시야를 본다.
    Object.assign(
      existing,
      await persistProgressStamps(c.env, existing, 'sync-observed', { set: { transferObservedAt: existing.transferObservedAt } }, now),
    );
    // #2672 — "하차하셨나요?" 프롬프트도 이 관측 시점에 발사한다.
    //
    // 기존에는 `advanceBoardingLockWaypoint`(= backend가 환승 waypoint를 실제로 소비하는 순간)
    // 에서만 발사됐다. lock 활성 구간에서 그 소비는 cron이 잠긴 trainCode를 환승역에서 확증해야
    // 일어나는데 지하에서 그 신호가 침묵한다 — 2026-09-16 실측: 사용자는 06:34:59에 건대입구에
    // 도착했는데 프롬프트는 **06:41:10**(+6분)에 떴고, 그 사이 도착한 중간역 알림들보다 뒤에
    // 깔려 순서까지 뒤집혔다("하차하셨나요?"가 이미 지나간 역 알림 뒤에).
    //
    // device sync 관측은 accuracy≤50m 게이트를 통과한 "사용자가 지금 이 역에 있다"는 확증이라
    // 열차 위치 확증보다 늦을 이유가 없다. 중복 발사는 기존 leg-key dedup
    // (`hopEndPromptState` + `evaluateHopEndPromptGates`)이 그대로 흡수한다 — 뒤이어 cron이
    // advance하며 같은 프롬프트를 시도해도 silenced로 떨어진다(새 dedup 채널 없음).
    //
    // `nextWaypointOverride`: 이 시점엔 아직 waypoint를 소비하지 않았을 수 있어 `waypoints[0]`이
    // 환승역 자신일 수 있다. 안내 문구의 "다음 역"이 틀리지 않도록 배열에서 환승역 **다음** 항목을
    // 명시 전달한다(없으면 null — 문구에서 다음역 부분만 생략, 기존 graceful 계약과 동일).
    const transferIdx = existing.waypoints.indexOf(upcomingTransfer);
    const nextLegWaypoint = existing.waypoints[transferIdx + 1] ?? null;
    const syncLog = createJsonLogger();
    try {
      await maybeFireHopEndPrompt({
        trip: existing,
        transferWaypoint: upcomingTransfer,
        deps: buildSyncScheduledDeps(
          c.env,
          await getArchFlag(c.env.TRIPS).catch(() => ARCH_FLAG_DEFAULT),
        ),
        stats: createEmptyScheduledStats(now),
        now,
        log: syncLog,
        generatePushId: () => crypto.randomUUID(),
        env: c.env,
        nextWaypointOverride: nextLegWaypoint,
        lockActive: existing.boardingLock !== undefined,
      });
    } catch (e) {
      // 프롬프트 발사 실패가 이 엔드포인트 전체를 500으로 만들면 안 된다 — `/boarding-lock/sync`는
      // waypoint advance / lock 승격 / SSoT 동기화까지 싣고 있는 주 채널이라, 부가 알림 하나 때문에
      // 그 전부가 죽는 쪽이 훨씬 큰 손실이다(APNs 설정 오류·키 만료가 곧장 추적 중단으로 번진다).
      syncLog('boarding-lock/sync: hop-end prompt on observation failed (swallowed)', {
        token: existing.token.slice(0, 8),
        station: upcomingTransfer.stationName,
        error: String(e),
      });
    }
  }

  let working: Trip = existing;
  // #3300 PR-3a — 셀 권위 단계(lock@N 이상)면 이 요청의 lock 변경(해제/승격/TTL 갱신)은 op로만 영속한다.
  // `syncRev`는 op 응답으로 갱신되는 같은 요청 안의 rev(spread/clone으로 trip 객체가 바뀌어도 잃지 않는다).
  const syncStage = await readCellStage(c.env);
  // #3055 PR-5 — 이 요청이 진행 셀 claim(`advanceHead`)으로 확정한 소비의 발사는 전송 실패 시 같은 요청 안에서 1회 재전송한다(`sendWithClaimRetry`). legacy 단계는 현행.
  const syncClaim: SendClaim = isProgressStage(syncStage) ? 'applied' : 'legacy';
  let syncRev = existing.__lockRev ?? -1;
  // #2645 PR 코드리뷰 (코드리뷰 HIGH-1/HIGH-2/MEDIUM-3/LOW-5, 2026-09-15) — 실제로 적용된 hop 수.
  // `advance.shiftedCount`(요청/관측값)와 다를 수 있다 — drift 가드, 관측역-intermediate defer,
  // `advanceBoardingLockWaypoint`의 gps-far 유예 등으로 루프가 조기 중단되면 적용치가 더 작다.
  // 아래 D1 관측 / SSoT write / HTTP 응답 모두 요청값이 아니라 이 실제 적용값을 SSoT로 삼는다.
  let appliedShiftedCount = 0;
  if (advance.shiftedCount > 0) {
    const consumedWaypoints = existing.waypoints.slice(0, advance.shiftedCount);
    // #2645 — consumed 범위(관측역 자신 포함) 안에 transfer/destination waypoint가 있으면 전용
    // 경로(아래)로 처리한다. 열차가 이미 환승역을 떠나 arvlCd/positions를 못 잡는 상황에서도
    // "사용자가 그 역에 있었다"는 이 sync 관측 자체가 독립 확증이기 때문 — cron의
    // `estimateBoardingLockArrival`이 구조적으로 못 잡는 걸 여기서 잡는다(이슈 #2645 근본 fix).
    // 그 외(순수 intermediate 소비)는 기존 bulk-slice 경로를 그대로 유지한다.
    const transferOrDestConsumed = consumedWaypoints.filter(isTransferOrDestination);

    if (transferOrDestConsumed.length > 0) {
      const apnsConfig = {
        keyId: c.env.APNS_KEY_ID,
        teamId: c.env.APNS_TEAM_ID,
        privateKeyPem: c.env.APNS_PRIVATE_KEY,
        bundleId: c.env.APNS_BUNDLE_ID,
      };
      const apnsHosts = { production: c.env.APNS_HOST, sandbox: c.env.APNS_HOST_SANDBOX };
      const log = createJsonLogger();
      const archFlag = await getArchFlag(c.env.TRIPS).catch(() => ARCH_FLAG_DEFAULT);

      // #2625 — 관측역 이전에 건너뛴 intermediate station-passed waypoint는 기존 경로로 발사.
      // 이 분기에서는 아래 advanceBoardingLockWaypoint 루프가 trip.waypoints를 순차 전진시키므로
      // (그 결과에 의존해 이어지는 lock 승격/TTL/SSoT 로직을 진행해야 함) fire-and-forget
      // (waitUntil)이 아니라 inline으로 await한다 — transfer/destination이 섞이지 않은 순수
      // intermediate 소비(아래 else 분기)는 기존과 동일하게 waitUntil을 유지.
      const skippedStationPassed =
        advance.shiftedCount > 1 ? existing.waypoints.slice(0, advance.shiftedCount - 1) : [];
      if (skippedStationPassed.length > 0 && isBoardingLockActive(existing, now)) {
        await fireSyncSkippedStationPasses(
          c.env,
          existing,
          skippedStationPassed,
          existing.boardingLock,
          { apnsConfig, apnsHosts, archFlag },
          now,
          log,
          () => crypto.randomUUID(),
        );
      }

      // #2645 — transfer/destination waypoint를 `advanceBoardingLockWaypoint`(scheduled.ts)로
      // 순차 처리한다. cron의 arvlCd-확증 transfer advance와 **동일한 함수** — 환승 silent push
      // (transfer-release, 기기 상태 전환용 — 사용자 visible 알림이 아니다) / 하차 프롬프트(hop-end) /
      // lock 해제(isRealLineChange) / sleep·prepare 알람 / waypoints 전진을 전부 그 안에서 기존 로직
      // 그대로 재사용한다. visible 환승/도착 알림은 소비가 확정된 뒤 `fireSyncObservedTransferDestination`
      // (매역 공용 발송 헬퍼 + 공용 dedup 키, lock 활성 한정)이 따로 발사한다.
      // evidence를 넘기지 않아(undefined) `advanceTripPosition`의 6단 게이트를 건너뛴다 — 이
      // sync 관측 자체가 device GPS/WiFi 확증(ground truth)이므로 cron 전용 motion/environment
      // 합의 게이트를 다시 통과시킬 필요가 없다(기존 legacy-caller 계약과 동일 패턴).
      // 중간에 끼인 intermediate waypoint(관측역이 아닌 것)는 Phase 1에서 이미 발사됐으므로 여기서는
      // 재발사 없이 배열에서만 제거한다. 관측역 자신이 intermediate이면(즉 transfer/destination이
      // 그보다 앞에 있었던 드문 catch-up 케이스) 기존 정책대로 cron에 위임 — 건드리지 않고 멈춘다.
      // #2672 (코드리뷰 P2-1) — 이 핸들러의 두 호출부가 같은 조립을 각자 쓰지 않도록 헬퍼 공유.
      const scheduledDeps: ScheduledDeps = buildSyncScheduledDeps(c.env, archFlag);
      // #2645 PR 코드리뷰 HIGH-1 (코드리뷰 확정) — waypoints 배열을 독립 스냅샷으로 clone한다.
      // `completeWaypointAdvance`(scheduled.ts)는 `trip.waypoints = trip.waypoints.slice(1)`로
      // 인자를 in-place mutate한다. cursor가 `existing`과 객체 참조를 공유하면(과거 `cursor =
      // existing`) 이 mutate가 `existing.waypoints`까지 잘라내 이후 SSoT write 블록의
      // `existing.waypoints[...]` 인덱싱이 밀린 원소(예: 다음 leg의 다른 노선)를 잡는 회귀가
      // 있었다 — 건대입구(7호선) 환승에서 성수(2호선)로 currentStationLine이 잘못 찍히거나,
      // 배열이 짧아지면 undefined 인덱싱으로 500까지 가능했다.
      let cursor: Trip = { ...existing, waypoints: [...existing.waypoints] };
      let tripEnded = false;
      try {
        for (let i = 0; i < consumedWaypoints.length; i++) {
          const wp = consumedWaypoints[i];
          const isObserved = i === consumedWaypoints.length - 1;
          if (cursor.waypoints[0]?.stationName !== wp.stationName) {
            // 방어적 drift 가드 — KV last-write-wins 하에서 동시 요청이 먼저 이 waypoint를
            // 처리했을 가능성. 남은 항목은 다음 sync/cron cycle 재평가에 맡기고 멈춘다.
            break;
          }
          if (!isTransferOrDestination(wp)) {
            if (isObserved) break; // 관측역 자신이 intermediate — 기존 정책대로 cron에 위임.
            if (isProgressStage(syncStage)) {
              // #3055 PR-4b — 진행 셀: 건너뛴 intermediate도 head 키 선점으로만 소비한다. 이미 소비됐거나 시야가 어긋나면(noop/conflict) 멈춘다.
              const step = await runProgressOp(
                c.env,
                payload.token,
                { type: 'advanceHead', source: 'sync-mixed', expectedHeadKey: waypointSignatureKey(wp), count: 1 },
                now,
              );
              cursor = applyProgressResult(cursor, step);
              if (step.outcome !== 'applied') break;
            } else {
              cursor = { ...cursor, waypoints: cursor.waypoints.slice(1) };
            }
            appliedShiftedCount += 1;
            continue;
          }
          const stats = createEmptyScheduledStats(now);
          // #2645 PR-3 — 소비 직전 시점의 lock(환승 소비가 lock을 해제하므로 advance 전에 잡는다). lockless면 undefined.
          const lockBeforeAdvance = isBoardingLockActive(cursor, now) ? cursor.boardingLock : undefined;
          // #2645 PR 코드리뷰 HIGH-2 (코드리뷰 확정) — putTrip 직후 같은 요청 안에서 getTrip으로 재읽기하지
          // 않는다. 기본 cacheTtl(60s)에 이 요청 앞부분(2336 read)이 이미 colo 캐시를 옛 값으로
          // 덥혀놨을 수 있어, 재읽기가 stale을 반환하면 이 함수 끝의 무조건 `putTrip(working)`이
          // 방금 적용한 advance를 되돌리고 이미 release한 lock을 되살린다(push는 이미 나간 뒤라
          // 사용자는 "해제됐다가 되살아난 옛 trainCode lock"을 갖게 됨, #864 실패 모드).
          // `advanceBoardingLockWaypoint`는 넘겨받은 trip 객체(cursor)를 in-place mutate하고
          // 결과를 반환값으로 알려주므로 그 mutate된 cursor 자체를 계속 신뢰한다.
          // destination은 종료 안내(cleanup)보다 도착 alert가 먼저여야 해서 소비 확정 직전 훅으로, transfer는 소비 확정 뒤에 발사한다.
          const fireObserved = () =>
            fireSyncObservedTransferDestination(
              c.env,
              existing, // 원본을 넘겨야 남은 정거장 계산이 보존된다.
              wp,
              lockBeforeAdvance,
              { apnsConfig, apnsHosts, archFlag },
              now,
              log,
              () => crypto.randomUUID(),
              syncClaim,
            );
          const isDestinationWp = wp.kind === 'destination';
          const result = await advanceBoardingLockWaypoint(
            cursor,
            wp,
            c.env,
            scheduledDeps,
            stats,
            now,
            log,
            undefined,
            () => crypto.randomUUID(),
            isDestinationWp ? fireObserved : undefined,
            // #2308 b2 — sync-mixed는 progress를 쓰지 않는다(작성자는 cron 경로 하나).
            { mirrorProgress: false },
          );
          if (!result.consumed) break; // gps-far 유예 등 — trip 보존, 더 진행하지 않는다.
          appliedShiftedCount += 1;
          // #2645 PR-3 — 소비가 확정된 transfer의 visible 알림(destination은 위 훅에서 이미 발사).
          if (!isDestinationWp) await fireObserved();
          if (result.tripEnded) {
            tripEnded = true;
            break;
          }
        }
      } catch (e) {
        // #2645 PR 코드리뷰 MEDIUM-4 (코드리뷰 확정) — 루프 중 실패해도 이미 나간 push(환승 alert/하차
        // 프롬프트)는 되돌릴 수 없다. 여기서 그대로 throw하면 이후 persist/verify/SSoT 단계를
        // 전부 건너뛰어 "push는 나갔는데 trip 상태는 진행 전"인 반쪽 상태로 500이 된다 — 지금까지
        // 실제로 적용된 진행분(appliedShiftedCount, cursor)을 그대로 들고 persist 단계로 넘어간다.
        log('boarding-lock/sync: transfer/destination advance loop error (partial progress persisted)', {
          token: existing.token.slice(0, 8),
          error: String(e),
          appliedShiftedCount,
        });
      }

      if (tripEnded) {
        if (appliedShiftedCount > 0) {
          scheduleTripEvent(
            c,
            recordTripEvent(c.env.DB, {
              tokenHash,
              kind: 'advance',
              station: undefined,
              meta: { shiftedCount: appliedShiftedCount },
            }),
          );
        }
        // destination 도착으로 trip이 종료됨(advanceBoardingLockWaypoint 내부 cleanup) — 이후
        // lock 승격/TTL refresh/putTrip/SSoT sync-write는 대상 trip이 없어 전부 moot.
        return c.json({
          ok: true,
          advanced: appliedShiftedCount > 0,
          currentWaypoint: null,
          nextStation: null,
        });
      }
      working = cursor;
      // progress@N 이상: 전진 op가 lock 해제를 함께 적용했으면 그 최신 rev를 이어받는다(이후 승격·TTL op의 전제).
      if (isProgressStage(syncStage)) syncRev = cursor.__lockRev ?? syncRev;
      // #3100 — 환승 뒤 leg에서 슬라이스된 intermediate의 칸은 cron이 다시 볼 수 없다(관측역만 cron 위임).
      // 순수 분기와 같은 catch-up을 루프 뒤 한 번 호출한다. lock 게이트는 환승 처리 후의 cursor lock(환승으로
      // 해제됐으면 0, 같은 호선 오라벨로 유지됐으면 발사). `requestedCount`는 중단 경로(drift/유예/throw)에서
      // 요청 구간 안의 타깃을 "곧 도착" 오알람으로 만들지 않기 위한 값이다.
      const mixedTrip: Trip = { ...cursor, waypoints: existing.waypoints };
      if (
        selectConsumedPrecedingAlarmPairs(mixedTrip, appliedShiftedCount, consumedWaypoints.length).length > 0
      ) {
        scheduleSyncConsumedPrecedingAlarms(c, mixedTrip, appliedShiftedCount, now, {
          requestedCount: consumedWaypoints.length,
          source: 'sync-mixed',
          claim: syncClaim,
        });
      }
    } else {
      // 기존 경로 — 순수 intermediate 소비(transfer/destination 없음). #2308: progress mirror는 제거(b2) — sync는 trip.waypoints만
      // 전진시키고 progress는 cron 경로만 쓴다(그 외 동작 변경 없음). 이 분기는
      // 드리프트/유예 없이 위 cap(`advance`, #3083 lockless hold·체류 hold)이 허용한 만큼을 적용한다.
      // #3055 PR-4b — 진행 셀: claim-then-fire. 이 구간을 셀에서 먼저 선점(`advanceHead{count}`)하고 applied일 때만 아래 건너뛴 역 알림·취침 알람을 낸다.
      // 이미 소비됐거나(noop) 시야가 어긋나면(conflict) 전진도 발사도 하지 않는다. legacy(flag off / lock@N)는 현행 그대로.
      let pureClaimed = true;
      if (isProgressStage(syncStage)) {
        const claim = await runProgressOp(
          c.env,
          payload.token,
          {
            type: 'advanceHead',
            source: 'sync-advance',
            expectedHeadKey: waypointSignatureKey(existing.waypoints[0]),
            count: advance.shiftedCount,
          },
          now,
        );
        pureClaimed = claim.outcome === 'applied';
        working = applyProgressResult(working, claim);
      }
      appliedShiftedCount = pureClaimed ? advance.shiftedCount : 0;
      //
      // #2625 코드리뷰 P1-1 — sync 관측역 자신(`existing.waypoints[advance.shiftedCount - 1]`)은
      // 제외하고, 그 *이전에* 건너뛴 station-passed waypoint만 보존한다. `/boarding-lock/sync`는
      // GPS 반경 근접 + 5s 디바운스로도 트리거되는 약한 신호라, 관측역 자신까지 여기서 쏘면
      // 단일 hop(shiftedCount===1)마다 조기 도착 오탐이 나가고 그 dedup stamp가 뒤이은 정확한
      // arvlCd 확증 cron 발사를 억제해버린다(정확한 발사를 부정확한 발사로 대체). 관측역 자신은
      // 기존 cron 경로에 맡긴다 — `shiftedCount > 1`(즉 이전에 건너뛴 waypoint가 1개 이상)일
      // 때만 대상이 존재한다. 발사 대상 waypoint는 슬라이스 *이전* `existing.waypoints`에서
      // 뽑아야 원래 인덱스가 보존돼 `buildStationNotifContent`의 남은 정거장 계산이 정확하다
      // (코드리뷰 P1-3 — 슬라이스 후 배열을 넘기면 indexOf가 -1이 돼 환승 대신 목적지를 가리킴).
      const skippedStationPassed =
        advance.shiftedCount > 1 ? existing.waypoints.slice(0, advance.shiftedCount - 1) : [];
      const remaining = working.waypoints.slice(advance.shiftedCount);
      if (!isProgressStage(syncStage)) {
        working = {
          ...working,
          waypoints: remaining,
          // 새 waypoint의 첫 push를 보장하기 위해 baseline reset (advanceBoardingLockWaypoint와 동형).
          lastTrackedArrivalEpoch: undefined,
          lastLaPushEpoch: undefined,
          // #900 Seam D — heartbeat 기준점도 함께 reset (baseline 동형).
          lastLaPushAt: undefined,
        };
      }
      // #2625 — 관측역 이전에 건너뛴 station-passed waypoint를 발사+계측. 코드리뷰 P1-4 —
      // `existing.boardingLock` 존재만으로 판단하지 않고 다른 모든 발사 경로와 동일하게
      // `isBoardingLockActive`(만료 검사 포함)를 강제한다 — 만료된 lock의 stale trainCode로
      // 발사되는 것을 막는다. lock 비활성(lockless 포함)이면 매역 알림 발사 자체가 이 backend
      // 아키텍처 밖(#2506 이후 committed architecture, lock 기반)이라 대상이 없다 —
      // 전제는 lock 기반 발사 하나다.
      if (pureClaimed && skippedStationPassed.length > 0 && isBoardingLockActive(existing, now)) {
        const lock = existing.boardingLock;
        const apnsConfig = {
          keyId: c.env.APNS_KEY_ID,
          teamId: c.env.APNS_TEAM_ID,
          privateKeyPem: c.env.APNS_PRIVATE_KEY,
          bundleId: c.env.APNS_BUNDLE_ID,
        };
        const apnsHosts = { production: c.env.APNS_HOST, sandbox: c.env.APNS_HOST_SANDBOX };
        const log = createJsonLogger();
        // #2283 리뷰 P2-2 관례 — archFlag read + push 발사 모두 응답 latency에 얹지 않도록
        // waitUntil 체인 안에서 수행한다. 코드리뷰 P1-6 — 다른 발사 경로와 동일하게 archFlag를
        // forward해야 archFlag='on' 시 `boardingLine`이 undefined로 실려 device lockless
        // opt-out 게이트를 우회하지 않는다.
        scheduleTripEvent(
          c,
          getArchFlag(c.env.TRIPS)
            .catch(() => ARCH_FLAG_DEFAULT)
            .then((archFlag) =>
              fireSyncSkippedStationPasses(
                c.env,
                // 코드리뷰 P1-3 — 슬라이스 이전(pre-slice) trip 스냅샷을 넘긴다. `waypoints`가
                // 원본 순서를 그대로 유지해야 `buildStationNotifContent`가 건너뛴 waypoint의
                // 올바른 위치에서 남은 정거장/환승 여부를 계산한다.
                existing,
                skippedStationPassed,
                lock,
                { apnsConfig, apnsHosts, archFlag },
                now,
                log,
                () => crypto.randomUUID(),
                { claim: syncClaim },
              ),
            )
            .then(() => undefined),
        );
      }
      // #3157 — 위 slice가 소비한 intermediate가 아직 도달하지 않은 transfer/destination의 직전역이면
      // 그 취침/준비 알람은 cron이 다시 볼 수 없다(트립 171 성수 소비 -> "곧 뚝섬" 유실). 관측역은
      // cron에 맡긴다는 위 #2625 전제는 관측역이 trip에 남을 때만 성립하는데 이 분기는 관측역까지
      // 잘라낸다. lockless = 알림 없음(#3140)은 maybeFire*의 isBoardingLockActive 게이트가 소유한다
      // (cron 경로와 동일 단일 게이트). dedup은 기존 (token, target) 키.
      // 혼합 분기(transfer/destination 소비)의 같은 catch-up은 그 분기 루프 뒤에서 한 번 호출한다(#3100).
      if (pureClaimed && selectConsumedPrecedingAlarmPairs(existing, advance.shiftedCount).length > 0) {
        scheduleSyncConsumedPrecedingAlarms(c, existing, advance.shiftedCount, now, { source: 'sync-advance', claim: syncClaim });
      }
    }

    // #2645 PR 코드리뷰 LOW-5 (코드리뷰 확정) — D1 'advance' 이벤트를 요청값이 아니라 실제 적용값으로
    // 기록한다(위 두 분기 공통 지점). 조기 종료(드리프트 가드/관측역-intermediate defer/gps-far
    // 유예)로 `appliedShiftedCount < advance.shiftedCount`면 이 시점의 `working.waypoints[0]`이
    // 실제 도달한 head다.
    if (appliedShiftedCount > 0) {
      const advancedHead = working.waypoints[0];
      scheduleTripEvent(
        c,
        recordTripEvent(c.env.DB, {
          tokenHash,
          kind: 'advance',
          station: advancedHead ? advancedHead.stationName : undefined,
          meta: { shiftedCount: appliedShiftedCount },
        }),
      );
    }
  }

  // #2560 (ADR-038 Phase 2, ROOT fix) — lock 승격. backend가 active boardingLock이 없는데 device가
  // 확정 trainCode(D4 #1210)를 sync로 보냈으면(사용자 탭 = ground truth), 그 trainCode로 lock을 합성해
  // 부착한다. POST /trips 경로가 lock을 못 실었거나(레이스) infoModeEnabled lockless로 흘러
  // runTrainCodeTracking에 못 들어가 leg-1 매역 발사가 전멸하던 회귀(2026-09-10/11 실측, cron-fire-attempt=0)
  // 를 sync 채널로 확실히 복구한다. line이 waypoints와 정합할 때만 부착(stale trainCode drop). 부착 시
  // baseline reset으로 다음 cron이 이 lock으로 즉시 추적 시작.
  //
  // #2824 (#2780 형제, sync 경로) — 2026-09-28 D1 확정: 위 line 일치 검증만으로는 backend가 한 번도
  // 제시/관측한 적 없는 trainCode도 그대로 승격됐다(용마산7 leg-2에서 2018을 승격했으나 backend
  // live resolver는 3056만 봄, legResolveStreak 비어있음). `isPromotionCorroborated`가
  // trip.recentPromptCandidates(boarding-prompt 발사 시 제시한 후보, TTL 내)/trip.legResolveStreak
  // (cron 자동 resolve streak) 중 하나라도 그 trainCode를 뒷받침할 때만 승격을 허용한다. 두 신호가
  // 모두 부재(한 번도 stamp된 적 없음)면 검증 불가 상태이므로 backward-safe로 기존대로 승격한다
  // (#2820 프롬프트 embed 열차 = candidateTrains 소속 → 항상 통과, 정당 반복열차도 후보에 있어 통과).
  //
  // #3144 (ADR-043) — 이 승격은 사용자 행위 3경로(LA 버튼 / 알림 프롬프트 탭 = boarding-confirm, 수동 목록
  // 탭 = 이 sync) 중 하나다. 승격 성공 시 boarding-confirm과 같은 응답 마커를 세워 세 경로가 자동 resolver
  // 게이트(D3)에서 동급이 되게 한다. corroboration 규칙 자체는 변경 없음(dev 그대로).
  // #3300 PR-3a (§3 #18 sync 경유) — 위 advance(환승 소비)가 메모리에서 lock을 풀었으면 셀도 `releaseAuto`로 푼다.
  // 해제가 아니라 "낡은 시야로 풀었는데 셀은 이미 다른 lock"이면 conflict라 셀 lock이 남는다(applyLockResult).
  // progress@N 이상이면 환승 전진 op(`advanceHead.releaseLock`)가 이미 lock 셀을 풀었다 — 같은 해제를 낡은 rev로 다시 보내지 않는다.
  if (syncStage && !isProgressStage(syncStage) && existing.boardingLock !== undefined && working.boardingLock === undefined) {
    const released = await runLockOp(
      c.env,
      payload.token,
      { type: 'releaseAuto', source: 'sync-transfer', expectedRev: syncRev, reason: 'transfer' },
      now,
    );
    working = applyLockResult(working, released);
    syncRev = released.cell.rev;
  }
  let promotedLockForSsot: BoardingLockMeta | undefined;
  if (
    working.boardingLock === undefined &&
    payload.trainCode !== undefined &&
    payload.boardingLine !== undefined
  ) {
    const promoted = buildLockFromKnownTrainCode(
      working.waypoints,
      payload.trainCode,
      payload.boardingLine,
      payload.observedStationName,
      now,
    );
    if (promoted && isBoardingLockConsistentWithWaypoints(promoted, working.waypoints)) {
      // #3155 — 수동 목록 탭은 "화면에 보이는 열차 = 탭한 열차". 프롬프트에 제시된 적 없어도 backend가
      // 앵커역에서 직접 본 코드(접근 중/정차/10분 내 출발)면 corroborated. 한 번도 못 본 코드는 계속 거부.
      const corroborated =
        isPromotionCorroborated(payload.trainCode, working, now) ||
        (await isTrainSeenAtAnchor(
          c.env.TRIPS,
          payload.trainCode,
          payload.boardingLine,
          promoted.segmentStations,
          now,
        ));
      // #3300 PR-3a (§3 #7) — 수동 목록 탭 승격은 사용자 의향(`authority:user`, lock 부재만 요구하는 attachIfNone).
      // applied일 때만 fast-forward slice 등 승격 부수효과를 진행한다(셀이 이미 lock을 가졌으면 그 lock이 이긴다).
      let promotionAttached: LockOpResult | undefined;
      // #3055 PR-4b — 진행 셀: fast-forward 계획(열차 위치 읽기)을 lock 부착보다 **먼저** 세우고, 부착과 전진을 `attachWithFastForward` 한 op로 확정한다
      // (lock 부착이 applied일 때만 건너뛴 구간을 전진 — 셀이 이미 가진 lock이 이긴다). legacy(flag off / lock@N)는 현행 순서(부착 -> 계획 -> 메모리 slice).
      const progressPromotion = corroborated && isProgressStage(syncStage);
      const plannedFastForward = progressPromotion
        ? await planSyncPromotionFastForward(c.env, working.waypoints, payload.trainCode, payload.boardingLine, promoted, now)
        : undefined;
      if (progressPromotion && plannedFastForward !== undefined) {
        const promotion = await runProgressOp(
          c.env,
          payload.token,
          {
            type: 'attachWithFastForward',
            source: 'sync-promote',
            lock: promoted,
            expectedLockRev: syncRev,
            expectedHeadKey: waypointSignatureKey(working.waypoints[0]),
            skip: plannedFastForward.skip,
          },
          now,
        );
        promotionAttached = promotion.lock;
        working = applyProgressResult(working, promotion);
        syncRev = working.__lockRev ?? syncRev;
      } else if (corroborated && syncStage) {
        promotionAttached = await runLockOp(
          c.env,
          payload.token,
          { type: 'attachIfNone', source: 'sync-promote', lock: promoted, authority: 'user', expectedRev: syncRev },
          now,
        );
        working = applyLockResult(working, promotionAttached);
        syncRev = promotionAttached.cell.rev;
      }
      if (corroborated && (promotionAttached === undefined || promotionAttached.outcome === 'applied')) {
        // #3155 — 열차가 이미 앵커를 지나 몇 역 앞에 있으면 지난 중간역 waypoint를 건너뛴다(늦은 매역 push
        // 방지). 지난 역에 환승/도착이 있으면 건너뛰지 않고 보고만 한다.
        const fastForward =
          plannedFastForward ??
          (await planSyncPromotionFastForward(c.env, working.waypoints, payload.trainCode, payload.boardingLine, promoted, now));
        // progress@N 이상이면 셀 op가 이미 전진했다 — 계획 시점의 slice 이전 waypoints를 알람 catch-up에 쓴다.
        const preSliceWaypoints = plannedFastForward === undefined ? working.waypoints : plannedFastForward.preSliceWaypoints;
        if (plannedFastForward === undefined) {
          working = {
            ...working,
            waypoints: working.waypoints.slice(fastForward.skip),
            boardingLock: promoted,
            lastTrackedArrivalEpoch: undefined,
            lastLaPushEpoch: undefined,
            lastLaPushAt: undefined,
            consecutiveEtaMissing: 0,
          };
        }
        promotedLockForSsot = promoted;
        working = { ...working, boardingResponse: { legKey: currentBoardingLegKey(working), at: now } };
        if (fastForward.skip > 0 || fastForward.blockedAt !== undefined) {
          scheduleTripEvent(
            c,
            recordTripEvent(c.env.DB, {
              tokenHash,
              kind: 'promotion-fastforward',
              station: working.waypoints[0]?.stationName,
              meta: {
                trainCode: promoted.trainCode,
                skipped: fastForward.skip,
                ...(fastForward.blockedAt !== undefined ? { blockedAt: fastForward.blockedAt } : {}),
              },
            }),
          );
        }
        // #3100 — fast-forward로 skip된 구간이 지나간 칸(타깃 직전역 이전 포함)의 알람은 cron이 다시 볼 수 없다
        // (head가 타깃뿐이거나 칸이 이미 지났다). 진행 sync(#3157)와 같은 catch-up을 재사용한다: 칸 선택
        // (`readSleepAlarmStops` 단일 출처, 타깃 미소비 쌍만)·lock 게이트·(token, target, remaining) dedup 키 그대로.
        // blockedAt(skip=0)이면 skip>0 조건으로 자연 제외된다.
        // slice 이전 waypoints + 방금 부착한 lock 스냅샷 — `buildStationNotifContent` 남은 정거장 계산과 lock 게이트용.
        const fastForwardTrip: Trip = { ...working, waypoints: preSliceWaypoints };
        if (
          fastForward.skip > 0 &&
          selectConsumedPrecedingAlarmPairs(fastForwardTrip, fastForward.skip).length > 0
        ) {
          scheduleSyncConsumedPrecedingAlarms(c, fastForwardTrip, fastForward.skip, now, { source: 'sync-ff' });
        }
        scheduleTripEvent(
          c,
          recordTripEvent(c.env.DB, {
            tokenHash,
            kind: 'sync-received',
            station: promoted.segmentStations[0],
            meta: { promotedLock: true, trainCode: promoted.trainCode, line: promoted.line },
          }),
        );
        scheduleTripEvent(
          c,
          recordLockAttached(c.env.DB, {
            token: working.token,
            lock: promoted,
            path: 'sync',
            hasResponseMarker: hasBoardingResponseForCurrentLeg(working),
          }),
        );
      } else if (!corroborated) {
        scheduleTripEvent(
          c,
          recordTripEvent(c.env.DB, {
            tokenHash,
            kind: 'promotion-rejected-uncorroborated',
            station: promoted.segmentStations[0],
            meta: { trainCode: promoted.trainCode, line: promoted.line },
          }),
        );
      }
    }
  }

  // lock TTL refresh — 사용자가 지상에서 lock을 활성 유지 중임을 confirm.
  if (working.boardingLock) {
    if (syncStage) {
      // #3300 PR-3a (§3 #8) — 셀 권위: `refreshExpiry`(expiresAt max, rev 불변). rev가 어긋났거나 이미 충분하면 noop이고
      // 셀 lock이 그대로 쓰인다(낡은 시야의 TTL로 셀을 덮지 않음).
      const refreshed = await runLockOp(
        c.env,
        payload.token,
        { type: 'refreshExpiry', source: 'sync-ttl', expectedRev: syncRev, until: now + LOCK_TTL_REFRESH_MS },
        now,
      );
      working = applyLockResult(working, refreshed);
      syncRev = refreshed.cell.rev;
    } else {
      working = {
        ...working,
        boardingLock: {
          ...working.boardingLock,
          expiresAt: Math.max(working.boardingLock.expiresAt, now + LOCK_TTL_REFRESH_MS),
        },
      };
    }
  }

  // #3023 — sync도 활동성 핸들러(spec 예시). sliding TTL 연장 적용. 아래 read-after-write
  // retry(3486 인근)는 같은 `working` 객체를 재사용하므로 연장이 중복 적용되지 않는다.
  working = extendTripExpiryOnActivity(working, now);
  await putTrip(c.env.TRIPS, working);

  // #1364 — read-after-write verification. Workers KV는 region간 eventually consistent —
  // PUT 직후 다른 region replica가 옛 값을 반환하면 다음 cron(43~60s 후)이 stale
  // `boardingLock.expiresAt`을 읽어 false-negative "lock missing or expired"가 발생한다(#765 회귀).
  // #1423 — cacheTtl은 KV 런타임 floor(30s) 사용. "origin 조회 강제"를 위해 cacheTtl=0을 쓰면
  // Cloudflare KV가 `Invalid cache_ttl of 0` 400 throw로 sync handler 전체 실패한다(#1364
  // 회귀, #1383 cron path fix가 본 read-after-write 경로를 cover 못 함). 1회 retry 후에도
  // propagation 확인 실패 시 5xx 반환 — client가 다음 fix에서 재시도해 데이터 정합성 회복 기회를 확보한다.
  // #3300 PR-3a (§3 #9) — 셀 권위 단계에서는 lock 비교를 생략한다(op 응답 자체가 lock 영속의 확인이다).
  const verifyOk = await verifyBoardingLockPersisted(c.env.TRIPS, working, { checkLock: !syncStage });
  if (!verifyOk) {
    await putTrip(c.env.TRIPS, working);
    const retryOk = await verifyBoardingLockPersisted(c.env.TRIPS, working, { checkLock: !syncStage });
    if (!retryOk) {
      return c.json({ ok: false, reason: 'sync-verification-failed' }, 503);
    }
  }

  // #2624 — advance 이원화 fix. sync 기반 waypoint advance(위)가 tripPositionSsot을 건드리지
  // 않아 mirror/LA가 죽은 SSoT를 따라가는 회귀(2026-09-15 실 라이드 b00dd879)를 막는다. 사용자
  // 접점(device sync 관측)은 ground truth이므로 advanceTripPosition의 합의 게이트는 미적용
  // (#2623 소관 유지) — 단조성 가드만 적용: cron(advanceTripPosition)이 이미 이 waypoint
  // 프레임 상 더 앞선 station으로 SSoT를 전진시켰다면 후퇴시키지 않는다.
  //
  // 코드리뷰 반영(P2-5) — trip persist(putTrip + read-after-write verify) 성공 이후로 이동.
  // verify가 실패해 503을 반환하는 경로에서는 waypoint/SSoT 둘 다 미전진 상태로 남는다
  // (이전엔 SSoT가 putTrip보다 먼저 확정돼 waypoint/SSoT가 서로 다른 실패 시맨틱을 가졌다).
  //
  // 코드리뷰 반영(P1-1/P1-2) — read를 이 지점까지 최대한 늦춰 "다른 요청(cron
  // advanceTripPosition / POST /position)이 이 read와 write 사이에 alarmEvents/motionEvidence/
  // legConsensus/lockSuggestion을 갱신했는데 우리가 stale 전체를 덮어써 되돌리는" race 창을
  // 구조적으로 좁힌다. KV는 CAS가 없어 read-modify-write가 원자적이지 않다는 한계는
  // advanceTripPosition.ts 상단 주석("last write wins" 허용)과 동일하게 이 PR 스코프에서도
  // 유지한다 — 완전 원자화(Durable Object 등)는 별도 이슈로 분리 검토.
  // cacheTtl은 KV 런타임 floor(CRON_READ_CACHE_TTL_SEC=30s) 명시 — assertKvCacheTtl 규약 준수.
  //
  // #2645 PR 코드리뷰 MEDIUM-3 (코드리뷰 확정) — `advance.shiftedCount`(요청값)이 아니라 `appliedShiftedCount`
  // (실제 적용값)로 게이트한다. destination sync가 series stale로 advance가 중단됐는데(trip은
  // 보존) SSoT만 목적지로 점프하던 발산(#2624가 고친 것과 동형 회귀)을 차단한다.
  if (appliedShiftedCount > 0) {
    const freshSsot = await readSsot(c.env.TRIPS, payload.token, {
      cacheTtl: CRON_READ_CACHE_TTL_SEC,
    });
    // #2645 PR 코드리뷰 HIGH-1 (코드리뷰 확정) — `existing.waypoints`는 위 루프에서 더 이상 mutate되지
    // 않는다(cursor가 독립 clone) — 여기서 그대로 원본 순서로 인덱싱해도 안전하다.
    // advance.shiftedCount = idx+1이므로 observedStationName은 existing.waypoints[idx]와
    // 항상 일치(computeLockSyncAdvance가 findIndex로 idx를 산출했으므로 배열 범위 내 보장,
    // Waypoint.line은 required 필드) — 단, `appliedShiftedCount`가 요청값보다 작을 수 있으므로
    // (조기 중단) 실제로 도달한 마지막 waypoint는 `appliedShiftedCount - 1` 인덱스다.
    const matchedWaypoint = existing.waypoints[appliedShiftedCount - 1];
    if (freshSsot && matchedWaypoint && freshSsot.currentStationId !== matchedWaypoint.stationName) {
      if (
        isSsotSyncAdvanceMonotonic(
          existing.waypoints,
          freshSsot.currentStationId,
          matchedWaypoint.stationName,
        )
      ) {
        // 코드리뷰 반영(P1-3) — advanceTripPosition.ts:564와 동형: advance 시 "이전"
        // currentStationId를 passedStations에 stamp. catch-up(appliedShiftedCount>1) 시에는 그
        // 사이 건너뛴 중간 waypoint(index 0..appliedShiftedCount-2)도 함께 passed로 확정한다 —
        // ssotFireGate의 gate-station-already-passed / trip_metrics origin 소비부가 스킵된
        // 중간역을 놓치지 않도록.
        const skippedIntermediate = existing.waypoints
          .slice(0, appliedShiftedCount - 1)
          .map((w) => w.stationName);
        let passedStations = freshSsot.passedStations;
        for (const stationName of [freshSsot.currentStationId, ...skippedIntermediate]) {
          passedStations = appendUnique(passedStations, stationName);
        }
        await writeSsot(
          c.env.TRIPS,
          {
            ...freshSsot,
            // #2645 PR 코드리뷰 MEDIUM-3 — 요청 payload의 observedStationName이 아니라 실제로 적용된
            // matchedWaypoint.stationName을 SSoT에 기록한다. 전체 적용(appliedShiftedCount ===
            // advance.shiftedCount) 시에는 둘이 항상 동일(computeLockSyncAdvance가 매칭한 바로
            // 그 station)하지만, 조기 중단 시에는 관측값과 실제 도달점이 달라질 수 있다.
            currentStationId: matchedWaypoint.stationName,
            currentStationLine: matchedWaypoint.line,
            passedStations,
            // 코드리뷰 반영(P1-4a) — device 관측 시각(payload.observedAtMs)은 클록 skew에
            // 노출돼 과거로 이동할 수 있고, scheduled.ts의 stale-fire 3분 가드가 이를 오판해
            // 매역 발사를 막을 수 있다. 서버 수신 시각(`now`)을 stamp한다 — 다른 서버측
            // evidence(advanceTripPosition.ts:566 evidence.ts, 그러나 그쪽은 caller가 이미
            // 신뢰된 서버측 fetch 시각을 forward)와 동일하게 서버 시계를 SSoT.
            lastAdvanceAt: now,
            // 신규 어휘 — device sync 채널로 advance됐음을 구분(cron advanceTripPosition
            // evidence와 혼동 방지). device 측 소비부(`backendSsotMirror.ts`/`DebugModal.tsx`)는
            // lastAdvanceEvidence를 임의 string으로만 다뤄 분기하지 않는다(확인 완료) — 신규
            // 값 추가가 안전하다.
            lastAdvanceEvidence: 'device-sync',
            // 코드리뷰 반영(P2-7) — 직접 FG device 접촉(이 endpoint 자체가 FG 전용, 상단 #2617
            // 주석 참고)이므로 isDeviceSyncStale 판정 갱신 — suspend 후 재개 시 false staleness로
            // motion 게이트 오판을 막는다(motionState.ts:215 updateSsotMotion과 동일 정책).
            lastDeviceSyncAt: now,
          },
          { expiresAt: working.expiresAt },
        );
      }
    }
  }

  // #3319 PR-b — sync 승격(수동 목록 탭)으로 붙은 lock의 탑승역으로 SSoT 재앵커. 위 advance 쓰기 뒤에 둔다(fresh read라 그 결과 위에서
  // 판정 — 구간 뒤쪽으로 이미 전진했으면 되감지 않는다).
  if (promotedLockForSsot !== undefined) {
    await reanchorSsotToLock(c.env.TRIPS, payload.token, promotedLockForSsot, { expiresAt: working.expiresAt });
  }

  const head = working.waypoints[0];
  // #2352 — 구 hydrate-issued D1 관측(#2283/#2308)은 autoLockCandidate 응답 필드 노출을 전제로
  // 한 계측이었다. 필드 삭제로 "hydrate 받을 수 있는 응답이 나갔다"는 사실 자체가 더 이상 발생하지
  // 않으므로 함께 제거 — 없는 채널을 있다고 관측하는 오탐 신호를 막는다.
  return c.json({
    ok: true,
    // #2645 PR 코드리뷰 MEDIUM-3 — 요청값(advance.shiftedCount)이 아니라 실제 적용값.
    advanced: appliedShiftedCount > 0,
    currentWaypoint: head ? head.stationName : null,
    nextStation: head ? head.stationName : null,
  });
}

/**
 * #1364 — KV `putTrip` 직후 boardingLock이 실제로 propagation됐는지 확인.
 *
 * cacheTtl은 Cloudflare KV 런타임 최소값(`KV_MIN_CACHE_TTL_SEC` = 30)을 사용한다.
 * #1423 — 과거 댓글이 "cacheTtl=0으로 origin 조회 강제"라 명시했지만, Cloudflare KV runtime은
 * read 경로 종류와 무관하게 `cacheTtl < 30`을 거절(`Invalid cache_ttl of 0` 400). 본 함수에
 * cacheTtl=0을 넣으면 sync handler 전체가 실패해 device가 lock sync 못 함(#1423 evidence).
 *
 * 30s cacheTtl 하에서도 propagation race는 충분히 흡수된다 — sync handler가 putTrip을 호출한
 * 같은 region replica는 즉시 fresh 값을 반환하고, 다른 region이라도 30s window 안에 새 값으로
 * 정렬된다. 1회 retry로 propagation 완료를 한 번 더 확인한 뒤 실패 시 503으로 client에 retry
 * 신호를 보낸다.
 *
 * 다음 두 조건이 모두 만족할 때 true:
 *   1) 저장한 trip이 read되어야 함 (lock 없는 trip은 lock 검증 생략)
 *   2) `boardingLock.expiresAt`이 기대치 이상(propagation 완료)
 *
 * lock이 없는 trip의 경우 verification은 "trip 자체가 read 가능한가"만 본다.
 */
export async function verifyBoardingLockPersisted(
  kv: KVNamespace,
  expected: Trip,
  options: { checkLock?: boolean } = {},
): Promise<boolean> {
  // #1423 — cacheTtl=KV_MIN_CACHE_TTL_SEC (30). 0/<30은 CF KV가 400 throw.
  const verified = await getTrip(kv, expected.token, { cacheTtl: KV_MIN_CACHE_TTL_SEC });
  if (!verified) return false;
  // #3300 PR-3a — 셀 권위 단계(checkLock:false)에서는 lock 비교를 생략한다. lock의 영속은 DO op 응답이 확인한다.
  if (options.checkLock === false) return true;
  if (!expected.boardingLock) return true;
  if (!verified.boardingLock) return false;
  return verified.boardingLock.expiresAt >= expected.boardingLock.expiresAt;
}

/** Seam E 정정으로 lock TTL을 연장하는 길이. cron 주기 60s × 30 cycles 마진. */
export const LOCK_TTL_REFRESH_MS = 30 * 60 * 1000;

/**
 * #3023 — 활동성 trip TTL sliding extension 임계값.
 *
 * 2026-10-15 실측(`alarmBackend.ts:429-432`): 14:04:17 등록 → 16:04(등록 2h 후) TTL 만료 →
 * 16:25~16:43 재등록 400×30. `trip.expiresAt`은 등록 시점 device가 보낸 값(#2998)으로
 * 고정되고, 그 뒤 sync 등 활동이 계속 들어와도 연장되지 않아 라이드 중간에 KV가 그대로
 * 만료됐다. 이 임계(잔여 TTL) 미달이면 활동성 핸들러가 `extendTripExpiryOnActivity`로
 * expiresAt을 올린다.
 */
export const TRIP_ACTIVITY_MIN_REMAINING_MS = 30 * 60 * 1000;

/**
 * 연장 길이 — device 등록 기본 TTL(`DEFAULT_TRIP_TTL_MS`=2h,
 * `src/features/alarm/api/alarmBackend.ts:237`)과 동일하게 맞춰 "활동이 있으면 등록
 * 시점과 동등한 수명을 되돌려받는다"는 sliding window 불변식을 만든다. 상한은 별도로
 * 두지 않는다 — lifecycle 9h force-end(`tripLifecyclePhase`, scheduled.ts)가 이미 무한
 * 연장을 막는다.
 */
export const TRIP_ACTIVITY_EXTENSION_MS = 2 * 60 * 60 * 1000;

/**
 * putTrip 직전 piggyback 호출 전용 헬퍼 — **새 KV write를 만들지 않는다**(#2450/#3006
 * 쿼터 불변식). 잔여 TTL이 `TRIP_ACTIVITY_MIN_REMAINING_MS` 미만일 때만 expiresAt을
 * `now + TRIP_ACTIVITY_EXTENSION_MS`로 올리고, 그 외는 trip을 그대로 반환한다(불필요
 * 연장 금지).
 *
 * 호출부는 반드시 "device 활동이 실제로 이 요청을 트리거한" 핸들러로 한정한다 — cron
 * (`scheduled.ts`)의 매 tick putTrip은 호출부에 포함하지 않는다. cron은 활성 trip이면
 * 매 tick 실행되므로, 거기서 이 헬퍼를 타면 TTL이 "죽은 trip 정리" 목적을 잃고
 * 무한정 연장돼버린다.
 *
 * `POST /position`은 **기존 putTrip에 piggyback하는 호출부 목록에는** 포함하지 않는다 —
 * 그 경로는 10초 주기 최고빈도 채널이라(#2450/#2073) 매 호출 putTrip은 쓰기 증폭 위험이
 * 가장 크다. 대신 #3047이 전용 조건부 1회 write 경로(`extendTripExpiryViaPosition`, 바로
 * 위 `stampOriginProximityIfNeeded` 다음 정의)를 분리해 BG-only 라이드(화면 꺼짐, 이
 * 채널이 유일한 device→backend 접촉)도 sliding TTL 연장을 받게 한다 — "매 호출 write"가
 * 아니라 "잔여 TTL<임계일 때만 write"이므로 여기서 막는 쓰기 증폭 패턴과는 다르다.
 */
export function extendTripExpiryOnActivity(trip: Trip, now: number): Trip {
  const remainingMs = trip.expiresAt - now;
  if (remainingMs >= TRIP_ACTIVITY_MIN_REMAINING_MS) return trip;
  return { ...trip, expiresAt: now + TRIP_ACTIVITY_EXTENSION_MS };
}

/**
 * #2824 — sync-promotion corroboration 게이트. `trip.recentPromptCandidates`(boarding-prompt
 * 발사 시 제시한 candidateTrains, `evaluateAndMaybeFireBoardingPrompt` in scheduled.ts)의
 * 유효 기간. 이 창을 넘긴 후보 목록은 corroboration 근거로 쓰지 않는다(#2824 TTL 요구사항).
 */
export const RECENT_PROMPT_CANDIDATES_TTL_MS = 15 * 60 * 1000;

/**
 * #2824 (#2780 형제, sync 경로) — device가 `/boarding-lock/sync`로 보낸 `trainCode`가 backend가
 * 실제로 제시/관측한 적 있는 열차인지 검증한다.
 *
 * 통과 조건(OR):
 * - `trip.recentPromptCandidates.trainCodes`에 포함 && `now - firedAt <= RECENT_PROMPT_CANDIDATES_TTL_MS`
 * - `trip.legResolveStreak?.trainCode === trainCode`
 *
 * 두 신호가 모두 `undefined`(한 번도 stamp된 적 없음)면 검증 불가 상태이므로 backward-safe로
 * `true`(기존대로 승격)를 반환한다 — false-reject 0 보장(#2820 프롬프트 embed 열차/정당 반복열차
 * 무회귀). 신호가 하나라도 존재하는데 그 trainCode와 일치하지 않으면(완전 외래 값) `false`.
 */
export function isPromotionCorroborated(trainCode: string, working: Trip, now: number): boolean {
  const { recentPromptCandidates, legResolveStreak } = working;
  if (recentPromptCandidates === undefined && legResolveStreak === undefined) {
    return true;
  }
  const withinCandidateWindow =
    recentPromptCandidates !== undefined &&
    now - recentPromptCandidates.firedAt <= RECENT_PROMPT_CANDIDATES_TTL_MS &&
    recentPromptCandidates.trainCodes.includes(trainCode);
  const streakMatch = legResolveStreak?.trainCode === trainCode;
  return withinCandidateWindow || streakMatch;
}

interface BoardingLockSyncPayload {
  token: string;
  observedStationName: string;
  observedAtMs: number;
  accuracy: number;
  subsurface?: boolean;
  /**
   * D4 (#1210) — 클라가 직전 fix 시점에 활성으로 보고 있는 boarding lock trainCode.
   * KV `trip.boardingLock.trainCode`와 다르면 backend가 환승 leg 진입으로 해석해 lock을 갱신하고
   * `consecutiveEtaMissing`을 0으로 reset한다 (자동 종료 차단). 구버전 클라/lock 없는 trip은 미전송.
   */
  trainCode?: string;
  /**
   * D4 (#1210) — `trainCode`와 페어. 환승 leg의 새 노선(`BoardingLockMeta.line`)을 갱신한다.
   * trainCode 없이 단독 전송은 무시 (trainCode가 primary key).
   */
  boardingLine?: string;
}

export function validateBoardingLockSync(input: unknown): BoardingLockSyncPayload | null {
  if (!input || typeof input !== 'object') return null;
  const obj = input as Record<string, unknown>;
  if (typeof obj.token !== 'string' || obj.token.length === 0) return null;
  if (typeof obj.observedStationName !== 'string' || obj.observedStationName.length === 0) {
    return null;
  }
  if (typeof obj.observedAtMs !== 'number' || !Number.isFinite(obj.observedAtMs)) return null;
  if (typeof obj.accuracy !== 'number' || !Number.isFinite(obj.accuracy) || obj.accuracy < 0) {
    return null;
  }
  const result: BoardingLockSyncPayload = {
    token: obj.token,
    observedStationName: obj.observedStationName,
    observedAtMs: obj.observedAtMs,
    accuracy: obj.accuracy,
  };
  if (typeof obj.subsurface === 'boolean') result.subsurface = obj.subsurface;
  // D4 (#1210) — trainCode/boardingLine은 optional. 빈 문자열은 누락과 동일 (보호 차원).
  if (typeof obj.trainCode === 'string' && obj.trainCode.length > 0) {
    result.trainCode = obj.trainCode;
  }
  if (typeof obj.boardingLine === 'string' && obj.boardingLine.length > 0) {
    result.boardingLine = lineCodeForName(obj.boardingLine); // #3055 형제 경로 — 같은 탭 유래 line 정규화
  }
  return result;
}

/**
 * Seam E 진행 판단 — 관측 역이 waypoints 시퀀스 안 어디인지 찾고 shift 개수를 산출.
 *
 * 정책:
 *   - waypoints[0] 일치: 현재 다음 hop 도달 → 1 hop advance
 *   - waypoints[1] 일치: 1 hop 앞서감 (cron이 한 사이클 늦었음) → 2 hop catch-up advance
 *   - waypoints[k≥2] 일치: k hop catch-up advance (긴 음영 후 재진입 케이스)
 *   - 미일치: 사용자가 진행 방향 뒤에 있거나 다른 트립 → no-op (lock 보존)
 *
 * "사용자 뒤 1 hop은 grace 1 cycle 후 advance"는 Seam E가 아닌 cron의 자연 추적이 담당 —
 * 본 endpoint는 GPS-확신 신호만 받아 진행 정정에 집중 (역방향 advance 안 함).
 */
export function computeLockSyncAdvance(
  waypoints: Trip['waypoints'],
  observedStationName: string,
): { shiftedCount: number } {
  const idx = waypoints.findIndex((w) => w.stationName === observedStationName);
  if (idx < 0) return { shiftedCount: 0 };
  return { shiftedCount: idx + 1 };
}

/**
 * #2624 — sync 기반 SSoT advance의 단조성 가드.
 *
 * `waypoints`(sync 도달 시점의 pre-slice 잔여 경로)를 프레임으로 삼아, SSoT.currentStationId와
 * candidate(sync 관측역)의 상대 순서를 비교한다.
 *
 *   - SSoT.currentStationId가 이 waypoints 프레임에 없으면(이미 지나간 역이거나 이 경로 프레임보다
 *     뒤에 있는 경우) 후퇴 우려가 없어 허용(true).
 *   - candidate가 이 waypoints 프레임에 없으면(호출부가 항상 findIndex-matched 역만 넘기므로
 *     실질 발생 X, defense-in-depth) 허용(true).
 *   - 둘 다 프레임 내에 있고 candidate가 SSoT보다 앞선 index(더 이른 순번)면 후퇴 — 차단(false).
 *     cron(`advanceTripPosition`)이 이미 이 sync보다 앞서 SSoT를 전진시킨 경우가 여기 해당.
 */
export function isSsotSyncAdvanceMonotonic(
  waypoints: Trip['waypoints'],
  ssotCurrentStationId: string,
  candidateStationName: string,
): boolean {
  const ssotIdx = waypoints.findIndex((w) => w.stationName === ssotCurrentStationId);
  if (ssotIdx < 0) return true;
  const candidateIdx = waypoints.findIndex((w) => w.stationName === candidateStationName);
  if (candidateIdx < 0) return true;
  return candidateIdx >= ssotIdx;
}

interface PushAckPayload {
  pushId: string;
  token: string;
  // #1370 L5 — `received`는 도달률 stamp 전용. fired/skipped는 outcome 분리 후 pending entry 삭제.
  outcome: 'received' | 'fired' | 'skipped';
  reason?: string;
  // #1768 — 권한별 도달률 집계. legacy device 미전송 시 undefined (backward compat).
  permissionMode?: 'always' | 'whileInUse' | 'denied';
  // #1772 — silent push latency (device 계산: receivedAt - sentAt). legacy 누락 시 undefined.
  latencyMs?: number;
  // #1772 — battery state. legacy device 미전송 시 undefined (backward compat).
  batteryState?: 'normal' | 'lowPowerMode' | 'unknown';
}

export function validatePushAck(input: unknown): PushAckPayload | null {
  if (!input || typeof input !== 'object') return null;
  const obj = input as Record<string, unknown>;
  if (typeof obj.pushId !== 'string' || obj.pushId.length === 0) return null;
  if (typeof obj.token !== 'string' || obj.token.length === 0) return null;
  if (obj.outcome !== 'received' && obj.outcome !== 'fired' && obj.outcome !== 'skipped') {
    return null;
  }
  const out: PushAckPayload = { pushId: obj.pushId, token: obj.token, outcome: obj.outcome };
  if (typeof obj.reason === 'string') out.reason = obj.reason;
  if (
    obj.permissionMode === 'always' ||
    obj.permissionMode === 'whileInUse' ||
    obj.permissionMode === 'denied'
  ) {
    out.permissionMode = obj.permissionMode;
  }
  // #1772 — latencyMs: 양의 finite number만 허용. 음수/Infinity는 측정 오류.
  if (typeof obj.latencyMs === 'number' && obj.latencyMs >= 0 && Number.isFinite(obj.latencyMs)) {
    out.latencyMs = obj.latencyMs;
  }
  if (
    obj.batteryState === 'normal' ||
    obj.batteryState === 'lowPowerMode' ||
    obj.batteryState === 'unknown'
  ) {
    out.batteryState = obj.batteryState;
  }
  return out;
}

/**
 * Live Activity push token 등록 (#586 C).
 * 디바이스가 ActivityKit로 Live Activity를 시작하고 update token을 발급받으면 호출.
 *
 * Body: { tripToken, activityPushToken }
 * Responses:
 *   200 { ok: true } — 등록 성공
 *   400 { error: 'invalid_json' | 'invalid_payload' }
 *   404 { error: 'trip_not_found' } — 디바이스가 trip 등록 없이 호출
 */
app.post('/live-activity/register', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }
  const payload = validateLiveActivityRegister(body);
  if (!payload) return c.json({ error: 'invalid_payload' }, 400);

  // #2977 — 이 라우트에 계측이 0건이어서 `laPushDelivery=0/0`이 #2667 fix 이후에도 재발했을 때
  // (2026-10-13 실측) "토큰이 등록된 적 있는가"를 D1으로 물을 수 없었다. outcome 2종을 적재해
  // "등록 경로가 끊김"과 "등록은 됐는데 push가 안 나감"을 구별 가능하게 만든다. 정책 변경 없음 —
  // 응답 코드/저장 동작은 그대로다. `invalid_payload`는 적재하지 않는다: 해시할 tripToken이
  // 바로 그 무효 입력이라 token_hash를 만들 수 없다.
  const existing = await getTrip(c.env, payload.tripToken);
  if (!existing) {
    await recordTripEvent(c.env.DB, {
      tokenHash: hashTripToken(payload.tripToken),
      kind: 'la-token-register',
      meta: { outcome: 'trip_not_found' satisfies LaTokenRegisterOutcome },
    });
    return c.json({ error: 'trip_not_found' }, 404);
  }

  // #3300 PR-3a (§10) — 셀 권위 단계면 토큰/상태는 `registerLaToken` op가 확정한다. 낡은 KV 시야의 재등록 통째 쓰기가
  // 셀 토큰을 지우지 못하고(11/04 root), 이 요청의 토큰은 셀에 먼저 들어간다.
  let registered: Trip = { ...existing, activityPushToken: payload.activityPushToken, activityState: 'live' };
  if (await readCellStage(c.env)) {
    const laResult = await runLaOp(
      c.env,
      payload.tripToken,
      { type: 'registerLaToken', source: 'la-register', token: payload.activityPushToken },
      Date.now(),
    );
    registered = applyLaCell(existing, laResult.cell);
  }
  // #3023 — LA 토큰 등록도 활동성 핸들러(spec 예시 la-token-register). sliding TTL 연장 적용.
  const updated: Trip = extendTripExpiryOnActivity(registered, Date.now());
  await putTrip(c.env.TRIPS, updated);
  await recordTripEvent(c.env.DB, {
    tokenHash: hashTripToken(payload.tripToken),
    kind: 'la-token-register',
    meta: {
      outcome: 'stored' satisfies LaTokenRegisterOutcome,
      // 이전 상태 — 재등록(rotation)인지 최초 등록인지 구별. #1899 token rotation race 계보.
      hadToken: existing.activityPushToken !== undefined,
      prevState: existing.activityState,
    },
  });
  return c.json({ ok: true });
});

/**
 * Live Activity 종료 — push token clear (#586 C).
 * 디바이스가 Live Activity를 end하거나 사용자가 dismiss하면 호출.
 * activityPushToken은 비우고 activityState='ended'를 남겨 D PR에서 dismissal push 재발사 dedup에 사용.
 * 없는 trip은 idempotent — 200 deleted:false.
 */
app.delete('/live-activity/:tripToken', async (c) => {
  const tripToken = c.req.param('tripToken');
  if (!tripToken) return c.json({ error: 'missing_token' }, 400);
  const existing = await getTrip(c.env, tripToken);
  if (!existing) return c.json({ ok: true, deleted: false });

  let updated: Trip = {
    ...existing,
    activityPushToken: undefined,
    activityState: 'ended',
  };
  // #3300 PR-3a (§10) — 셀 권위 단계면 `clearLaToken`이 토큰을 지운다(셀 값이 최종).
  if (await readCellStage(c.env)) {
    const laResult = await runLaOp(
      c.env,
      tripToken,
      { type: 'clearLaToken', source: 'la-delete', reason: 'device-end' },
      Date.now(),
    );
    updated = applyLaCell(existing, laResult.cell);
  }
  await putTrip(c.env.TRIPS, updated);
  return c.json({ ok: true, deleted: true });
});

interface LiveActivityRegisterPayload {
  tripToken: string;
  activityPushToken: string;
}

export function validateLiveActivityRegister(
  input: unknown,
): LiveActivityRegisterPayload | null {
  if (!input || typeof input !== 'object') return null;
  const obj = input as Record<string, unknown>;
  if (typeof obj.tripToken !== 'string' || obj.tripToken.length === 0) return null;
  if (typeof obj.activityPushToken !== 'string' || obj.activityPushToken.length === 0) {
    return null;
  }
  return { tripToken: obj.tripToken, activityPushToken: obj.activityPushToken };
}

/**
 * Trip status — killed-app launch reconciliation (#1339, Epic #1204).
 *
 * 디바이스가 다음 launch에서 trip 상태를 backend에 질의 → ended 응답이면 alert/sentinel 누락
 * 백스톱으로 stale route/destination/lock state를 자체 cleanup한다.
 *
 * 응답 모델:
 *   200 active     — KV에 trip이 살아 있음 (+ hasLiveActivityToken: 이 trip의 LA push 토큰 보유 여부, #3164)
 *   200 ended      — trip은 사라졌지만 종료 마커가 있고 retention(`TRIP_STATUS_RETENTION_MS`) 내
 *   404            — trip도 마커도 없음 (등록된 적 없거나 KV TTL 자연 폐기)
 *   410            — 마커는 있으나 retention 만료(expired-retention) — body로 사유 명시
 *
 * Privacy: tripToken은 디바이스가 자신의 token을 echo하는 케이스라 인증 없이 노출 가능 — 다른
 * 디바이스의 token을 추측 brute-force할 risk는 사실상 0(UUID 공간).
 */
/**
 * #3164 — backend LA push 발사 조건(scheduled.ts `trip.activityPushToken && activityState === 'live'`)과
 * 동일한 판정. APNs 410/종료 dismissal/DELETE /live-activity가 토큰을 조용히 비우면 false가 되어
 * device가 재등록할 수 있다(device는 필드 부재를 허용한다 — 구 backend 호환).
 */
function tripHasLiveActivityToken(trip: Trip): boolean {
  return Boolean(trip.activityPushToken) && trip.activityState === 'live';
}

app.get('/trips/:tripToken/status', async (c) => {
  const tripToken = c.req.param('tripToken');
  if (!tripToken) return c.json({ error: 'missing_token' }, 400);

  const now = Date.now();
  const trip = await getTrip(c.env.TRIPS, tripToken);
  if (trip) {
    return c.json({
      tripToken,
      status: 'active' as const,
      endedAt: null,
      endReason: null,
      hasLiveActivityToken: tripHasLiveActivityToken(trip),
    });
  }

  // #2175 — device는 항상 실 deviceToken(=최초 등록 시 token)으로 조회한다(#2174 comment 1).
  // #2196(ADR-025 cleanup) 이후 이 fallback은 legacy(로테이션 시절 UUID 신원) trip 잔재 흡수 +
  // APNs token refresh로 deviceToken 자체가 바뀌는 드문 이벤트 복구 용도로만 존치한다.
  // deviceToken 역인덱스가 "현재 실제 trip.token"을 추적하므로 그 값으로 재조회해 active/ended를
  // 정확히 해소한다(#2174 comment 2 escape hatch, PR #2184 P1 완결 지점).
  const indexedToken = await getDeviceTripIndex(c.env.TRIPS, tripToken);
  if (indexedToken !== null && indexedToken !== tripToken) {
    const indexedTrip = await getTrip(c.env.TRIPS, indexedToken);
    if (indexedTrip) {
      return c.json({
        tripToken,
        status: 'active' as const,
        endedAt: null,
        endReason: null,
        hasLiveActivityToken: tripHasLiveActivityToken(indexedTrip),
      });
    }
    const indexedEnded = await readTripEndedStatus(c.env.TRIPS, indexedToken);
    if (indexedEnded && now - indexedEnded.endedAt <= TRIP_STATUS_RETENTION_MS) {
      return c.json({
        tripToken,
        status: 'ended' as const,
        endedAt: indexedEnded.endedAt,
        endReason: indexedEnded.endReason,
        ...(indexedEnded.corrId ? { corrId: indexedEnded.corrId } : {}),
      });
    }
  }

  const ended = await readTripEndedStatus(c.env.TRIPS, tripToken);
  if (!ended) {
    return c.json({ error: 'trip_not_found' }, 404);
  }

  if (now - ended.endedAt > TRIP_STATUS_RETENTION_MS) {
    return c.json({ tripToken, status: 'expired-retention' as const }, 410);
  }

  return c.json({
    tripToken,
    status: 'ended' as const,
    endedAt: ended.endedAt,
    endReason: ended.endReason,
    ...(ended.corrId ? { corrId: ended.corrId } : {}),
  });
});

/**
 * #3155 — 탑승 열차 목록의 "이미 출발" 섹션 데이터. 현재 leg 앵커역을 최근 10분 내 출발한 같은 방향 열차를
 * 최근 출발 순으로 반환한다(출발 시각 + 지금 있는 역). 읽기 전용(KV read만, write 0).
 *
 * 200 `{ ok, station, line, departed[] }` — 앵커/방향/stamp를 모르면 `{ ok, departed: [] }`.
 * 404 — trip 없음(`/status`와 동일하게 deviceToken 역인덱스도 조회). 소비자는 어떤 실패에서도 섹션을 그리지 않는다.
 */
app.get('/trips/:tripToken/anchor-departures', async (c) => {
  const tripToken = c.req.param('tripToken');
  if (!tripToken) return c.json({ error: 'missing_token' }, 400);
  const now = Date.now();
  let trip = await getTrip(c.env.TRIPS, tripToken);
  if (!trip) {
    const indexedToken = await getDeviceTripIndex(c.env.TRIPS, tripToken);
    trip = indexedToken !== null ? await getTrip(c.env.TRIPS, indexedToken) : null;
  }
  if (!trip) return c.json({ error: 'trip_not_found' }, 404);
  const view = await loadAnchorDepartures(c.env.TRIPS, trip, now);
  return c.json(view ? { ok: true, ...view } : { ok: true, departed: [] });
});

app.delete('/trips/:token', async (c) => {
  const token = c.req.param('token');
  if (!token) return c.json({ error: 'missing_token' }, 400);
  const directExisting = await getTrip(c.env.TRIPS, token);

  // 리뷰 P1 (#2186) — deviceToken 역인덱스 fallback. #2196(ADR-025 cleanup) 이후 이 fallback은
  // legacy(로테이션 시절 UUID 신원) trip 잔재 흡수 + APNs token refresh 복구 용도로만 존치한다
  // (GET /trips/:token/status와 동일한 패턴, #2175 comment). 직접 키 조회가 miss일 때만
  // 역인덱스로 재발견 — 직접 조회가 성공하면(대부분) 역인덱스 조회를 건너뛴다. 재발견 못하면
  // (역인덱스도 없거나 이미 정리됨) 기존대로 idempotent 200 deleted:false.
  const existing =
    directExisting ??
    (await (async () => {
      const indexedToken = await getDeviceTripIndex(c.env.TRIPS, token);
      if (indexedToken === null || indexedToken === token) return null;
      return getTrip(c.env.TRIPS, indexedToken);
    })());
  if (!existing) return c.json({ ok: true, deleted: false });
  // #3005 PR-A-be — compare-and-delete. 운영 trip 토큰은 기기 APNs 토큰이라 trip마다 같아, 종료 정리가
  // 늦게 도착하면 같은 token의 "새 trip"을 지운다(10-18 실측: 등록 3.4초 뒤 destination-switch 삭제).
  // device가 종료하려는 trip의 corrId를 ?corrId=로 보내면 저장된 trip의 corrId와 다를 때 삭제하지 않는다.
  // 파라미터가 없는 구버전 요청, 또는 저장된 trip에 corrId가 없는 구버전 등록은 기존 동작(삭제) 그대로.
  const expectedCorrId = c.req.query('corrId')?.trim();
  if (expectedCorrId && existing.corrId && existing.corrId !== expectedCorrId) {
    return c.json({ ok: true, deleted: false });
  }
  // #2268 — device가 실제 종료 사유(예: lockless-trip-end, 사용자 탭)를 알고 있으면 optional
  // ?reason= 쿼리로 전달, D1 trip_metrics의 end_reason에 그대로 적재한다(6번째 인자
  // metricsReason, cleanupTripWithLa 참고). 기존 alert-push 게이팅용 reason(5번째 인자)은 그대로
  // undefined 유지 — DELETE 경로는 여전히 push를 새로 트리거하지 않는다(회귀 금지).
  // 길이 제한(64자)은 자유 문자열이 D1 컬럼을 오염시키는 걸 막는 최소 방어 — 값 자체 검증(allowlist)은
  // 하지 않는다(telemetry only, 분기 로직 없음).
  const metricsReason = c.req.query('reason')?.trim().slice(0, 64) || undefined;
  // 활성 LA가 있으면 dismissal push 발사 후 KV 삭제. cleanupTripWithLa가 두 동작을 묶는다
  // (deviceToken 역인덱스 정리도 그 안에서 함께 처리된다, 리뷰 P1).
  // logger는 worker console.log로 직결 — HTTP-driven cleanup의 dismissal 실패가 silent loss로
  // 사라지지 않게 운영 가시성 확보.
  await cleanupTripWithLa(
    existing,
    c.env,
    buildLaDeps(c.env),
    makeLaStats(),
    Date.now(),
    createJsonLogger(),
    // #2893 — 호출처 식별자. 이 엔드포인트가 유일한 HTTP DELETE 경로라 고정 상수로 정확하다.
    { metricsReason, endPath: 'http-delete' },
  );
  return c.json({ ok: true, deleted: true });
});


/** #1480 PR-E — device가 한 환승 waypoint에 stamp하는 시간표 다음 출발 개수 상한(payload 무한 증가 방지). device K=6의 2배. */
const MAX_NEXT_LEG_DEPARTURES = 12;

const isNonNegativeFinite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** #1480 PR-E — 재선택 재료 3종 검증. 전부 유효하면 그대로, 아니면 `{}`(묶음 제거). */
function validReselectFields(raw: {
  nextLegDeparturesEpochSec: unknown;
  transferWalkSec: unknown;
  rideSecToDest: unknown;
}): Pick<Trip['waypoints'][number], 'nextLegDeparturesEpochSec' | 'transferWalkSec' | 'rideSecToDest'> {
  const { nextLegDeparturesEpochSec, transferWalkSec, rideSecToDest } = raw;
  const departuresValid =
    Array.isArray(nextLegDeparturesEpochSec) &&
    nextLegDeparturesEpochSec.length > 0 &&
    nextLegDeparturesEpochSec.length <= MAX_NEXT_LEG_DEPARTURES &&
    nextLegDeparturesEpochSec.every(isNonNegativeFinite);
  if (!departuresValid || !isNonNegativeFinite(transferWalkSec) || !isNonNegativeFinite(rideSecToDest)) return {};
  return { nextLegDeparturesEpochSec: nextLegDeparturesEpochSec as number[], transferWalkSec, rideSecToDest };
}

/**
 * #3177 PR-9a — device가 waypoint에 실은 stationId(실제 하차 승강장의 stations.json id)를 검증한다.
 * 서버(배포 시점)와 앱(빌드 시점)의 stations.json 버전이 어긋날 수 있으므로 **트립을 거부하지 않는다**:
 * 문자열이 아님 / 서버 stations.json에 없음 / 노선이 wp.line과 다름이면 그 waypoint의 stationId만 지우고
 * 관측(console.warn + Sentry breadcrumb)한다. 부재(구 device)는 조용히 `{}`.
 */
function validWaypointStationId(
  raw: unknown,
  wp: { stationName: string; line: string },
  tokenPrefix: string,
): { stationId: string } | Record<string, never> {
  if (raw === undefined) return {};
  const { stationName, line } = wp;
  const station = typeof raw === 'string' ? findStationById(raw) : null;
  if (station !== null && String(station.line) === line) return { stationId: station.id };
  const cause = typeof raw !== 'string' ? 'not-string' : station === null ? 'unknown-id' : 'line-mismatch';
  console.warn(
    `validateTrip waypoint-station-id-dropped: ${cause}`,
    JSON.stringify({ cause, stationName, line, tokenPrefix }),
  );
  addValidateRejectBreadcrumb('waypoint-station-id-dropped', { cause, stationName, line, tokenPrefix });
  return {};
}

export function validateTrip(
  input: unknown,
  // #2998 — 거부 사유 관측 훅. 종전에는 `console.warn` + Sentry breadcrumb만 남아
  // **사후 판정이 불가능**했다: 2026-10-15 실측에서 `/trips`가 30회 연속 400이었는데 덤프에는
  // status만 찍혀(사유 없음) 원인 특정에 코드 역추적 + 재현 테스트가 필요했다. 호출부가 이
  // 콜백으로 사유를 받아 **400 응답 body에 실으면** device 로그/덤프가 그걸 싣는다 — D1 행
  // 적재(#2073 quota 전례) 없이 같은 사고가 즉시 판정된다.
  //
  // optional — 기존 호출자(테스트 다수)는 미전달로 100% 무변경.
  onReject?: (reason: string) => void,
): Trip | null {
  // #1731 — reject helper: console.warn + Sentry breadcrumb (DSN 미설정 시 no-op).
  // sanitizedPayload: token은 앞 8자만 노출 (PII mask).
  function reject(reason: string, tokenRaw?: string): null {
    const tokenPrefix = typeof tokenRaw === 'string' ? tokenRaw.slice(0, 8) : undefined;
    console.warn(`validateTrip reject: ${reason}`, JSON.stringify({ reason, tokenPrefix }));
    addValidateRejectBreadcrumb(reason, { tokenPrefix });
    onReject?.(reason);
    return null;
  }

  if (!input || typeof input !== 'object') return reject('non-object');
  const obj = input as Record<string, unknown>;

  const tokenRaw = typeof obj.token === 'string' ? obj.token : undefined;
  if (!tokenRaw || tokenRaw.length === 0) return reject('missing-token');
  if (typeof obj.destination !== 'string') return reject('missing-destination', tokenRaw);
  if (!obj.route || typeof obj.route !== 'object') return reject('missing-route', tokenRaw);
  if (!Array.isArray(obj.waypoints) || obj.waypoints.length === 0) return reject('empty-waypoints', tokenRaw);
  if (typeof obj.expiresAt !== 'number' || obj.expiresAt <= Date.now()) return reject('invalid-expiresAt', tokenRaw);
  if (typeof obj.alarmAtEpochMs !== 'number') return reject('missing-alarmAtEpochMs', tokenRaw);

  // #1324 — degenerate trip 방어: 출발역 == 목적지면 client(stationRoute.findRoutes)가
  // `{ type: 'direct', stops: 0 }` 경로를 만든다 — 진행할 hop이 없어 방향 null/빈 탑승목록/
  // skip-cycle로 이어진다(사가정 trip 사고). frontend 경계가 1차 차단하지만, 0-stop direct
  // 경로는 backend도 거부해 어떤 client에서도 이런 trip이 등록되지 않게 한다.
  const route = obj.route as Record<string, unknown>;
  if (route.type === 'direct' && route.stops === 0) return reject('zero-stop-direct-route', tokenRaw);

  // waypoints 검증
  for (const w of obj.waypoints) {
    if (!w || typeof w !== 'object') return reject('invalid-waypoint-non-object', tokenRaw);
    const wp = w as Record<string, unknown>;
    if (typeof wp.stationName !== 'string') return reject('invalid-waypoint-stationName', tokenRaw);
    if (typeof wp.line !== 'string') return reject('invalid-waypoint-line', tokenRaw);
    if (wp.kind !== 'transfer' && wp.kind !== 'destination' && wp.kind !== 'intermediate') return reject('invalid-waypoint-kind', tokenRaw);
  }

  // #1193 — incoming waypoints 전체에 대해 occurrenceIdx를 1-pass로 stamp.
  // 같은 stationName이 중복 등장(순환선/회차)할 때 클라이언트의 `:n` suffix identifier 규약과 일치하도록
  // 0-based 인덱스를 부여. waypoint shift 진행 후에도 값은 불변 — reschedule push 시점까지 일관.
  // 클라이언트가 이미 occurrenceIdx를 보내준 경우는 그대로 신뢰 (round-trip 안정).
  // Epic #1204 그룹 2 D3 (#1273) — hopIndex는 시퀀스 0-based 위치. occurrenceIdx와 같은 1-pass에서
  // 계산하지만 별개 카운터(시퀀스 절대 위치 ≠ stationName 등장 횟수). 클라가 명시 송신한 값은 그대로 신뢰.
  const occurrenceCount = new Map<string, number>();
  const stampedWaypoints = (obj.waypoints as Array<Record<string, unknown>>).map((wp, idx) => {
    const stationName = wp.stationName as string;
    const occIdx = occurrenceCount.get(stationName) ?? 0;
    occurrenceCount.set(stationName, occIdx + 1);
    const existingOcc =
      typeof wp.occurrenceIdx === 'number' &&
      Number.isInteger(wp.occurrenceIdx) &&
      wp.occurrenceIdx >= 0
        ? wp.occurrenceIdx
        : occIdx;
    const existingHop =
      typeof wp.hopIndex === 'number' && Number.isInteger(wp.hopIndex) && wp.hopIndex >= 0
        ? wp.hopIndex
        : idx;
    // #2747 PR-6 — device가 stamp한 "목적지까지 남은 초". 유한 비음수 숫자만 채택하고 그 외는 제거한다
    // (등록 자체는 거부하지 않는다 — LA etaMinutes만 생략되는 graceful degrade).
    const { remainingSecToDest, ...rest } = wp;
    const validRemaining =
      typeof remainingSecToDest === 'number' && Number.isFinite(remainingSecToDest) && remainingSecToDest >= 0
        ? { remainingSecToDest }
        : {};
    // #1480 PR-E (B2) — 환승 대기 재선택 재료(등록 put에 얹힘, KV 쓰기 +0). 셋이 모두 유효할 때만 채택하고
    // 하나라도 잘못되면 묶음째 제거한다(반쪽 재선택 금지; 등록은 거부하지 않음 — 구 동작으로 graceful degrade).
    const { nextLegDeparturesEpochSec, transferWalkSec, rideSecToDest, ...restWithoutReselect } = rest;
    // #3177 PR-9a — 하차 승강장 stationId. 무효면 이 필드만 제거(트립 거부 0건).
    const { stationId, ...restWithoutStationId } = restWithoutReselect;
    return {
      ...restWithoutStationId,
      ...validWaypointStationId(
        stationId,
        { stationName: restWithoutStationId.stationName as string, line: restWithoutStationId.line as string },
        tokenRaw.slice(0, 8),
      ),
      occurrenceIdx: existingOcc,
      hopIndex: existingHop,
      ...validRemaining,
      ...validReselectFields({ nextLegDeparturesEpochSec, transferWalkSec, rideSecToDest }),
    } as Trip['waypoints'][number];
  });

  return {
    token: tokenRaw,
    // #2174 — 등록 시점의 실 device token을 고정. ADR-025(#2194) 하에서 `incoming.token`은
    // 트립 수명 동안 불변(이 값과 항상 동일)이지만, 레이어 명확성(신원 vs push 주소)을 위해
    // 필드 분리는 유지한다. baseTrip이 `...incoming` spread로 그대로 carry한다 (POST /trips
    // 핸들러 참고).
    deviceToken: tokenRaw,
    route: obj.route as Trip['route'],
    destination: obj.destination as string,
    waypoints: stampedWaypoints,
    expiresAt: obj.expiresAt as number,
    createdAt: typeof obj.createdAt === 'number' ? obj.createdAt : Date.now(),
    alarmAtEpochMs: obj.alarmAtEpochMs as number,
    lastFiredPhase: obj.lastFiredPhase === 'early' || obj.lastFiredPhase === 'imminent'
      ? obj.lastFiredPhase
      : undefined,
    // #1367 — cross-station dedup marker 복원. 두 필드가 모두 valid해야 채택 (KV 직렬화 신뢰).
    lastFiredStation: parseLastFiredStation(obj.lastFiredStation),
    lastEtaSeconds: typeof obj.lastEtaSeconds === 'number' ? obj.lastEtaSeconds : undefined,
    apnsEnv: obj.apnsEnv === 'sandbox' || obj.apnsEnv === 'production' ? obj.apnsEnv : undefined,
    boardingLock: parseBoardingLock(obj.boardingLock),
    lastTrackedArrivalEpoch:
      typeof obj.lastTrackedArrivalEpoch === 'number' ? obj.lastTrackedArrivalEpoch : undefined,
    // #706: 디바이스는 이 필드를 보내지 않지만 기존 trip에서 같은 세션으로 re-register 될 때
    // POST /trips merge 단계에서 existing 값을 보존한다 (consecutiveEtaMissing 누적이 유지되어야 자동 종료가 정상 동작).
    consecutiveEtaMissing:
      typeof obj.consecutiveEtaMissing === 'number' ? obj.consecutiveEtaMissing : undefined,
    // #816 C: 사용자 명시 opt-in 토글값. 미송신 또는 boolean 아니면 undefined (default OFF).
    // #1669 backward-compat: 구 device는 locklessStationPassed, 신 device는 infoModeEnabled 송신.
    // 둘 다 accept하고 infoModeEnabled 우선.
    infoModeEnabled:
      typeof obj.infoModeEnabled === 'boolean'
        ? obj.infoModeEnabled
        : typeof obj.locklessStationPassed === 'boolean'
          ? obj.locklessStationPassed
          : undefined,
    // #2651 — boarding-prompt opt-in 시그널(useNavigationStore.navigationActive forward).
    // 미송신/비boolean이면 undefined(default false, 기존 gate-less 발사 동작 보존 X — 신규 게이트
    // 자체가 opt-in 없으면 완전 침묵으로 바뀌는 것이 이번 이슈의 목적).
    promptOptIn: typeof obj.promptOptIn === 'boolean' ? obj.promptOptIn : undefined,
    // #2997 (S3 v2) — trackingOptIn(목적지만 설정) 시그널. 미송신/비boolean이면 undefined
    // (default false, 기존 동작 보존).
    trackingOptIn: typeof obj.trackingOptIn === 'boolean' ? obj.trackingOptIn : undefined,
    // #2524 — 탑승 커밋(PENDING lock) 시그널. 미송신/비boolean이면 undefined(default false, 기존
    // lockless "통과" 동작 보존).
    boardingCommitted:
      typeof obj.boardingCommitted === 'boolean' ? obj.boardingCommitted : undefined,
    // #819: boarding-prompt 평가용 컨텍스트. 좌표/표시 명시 부재 시 백엔드는 lockMissing 분기에서
    // 자연 skip — 좌표 없는 평가는 게이트 #4/#5 정확도 0이라 의미 없음.
    promptGeoContext: parsePromptGeoContext(obj.promptGeoContext),
    promptDisplay: parsePromptDisplay(obj.promptDisplay),
    // #903 (Seam G): 클라이언트 기압계가 보고한 지하 진입 신호. 미송신/비boolean이면 undefined(default OFF).
    // scheduled.ts가 이 값으로 consecutiveEtaMissing threshold(5 vs 10)를 분기한다.
    subsurface: typeof obj.subsurface === 'boolean' ? obj.subsurface : undefined,
    // #1895: device locale (ko/en/ja/zh). boarding-prompt push 본문 생성에 사용.
    // 미지원/undefined는 t() 호출 시점에 ko fallback (default).
    locale:
      obj.locale === 'ko' || obj.locale === 'en' || obj.locale === 'ja' || obj.locale === 'zh'
        ? obj.locale
        : undefined,
    // #2032 (Issue D): device 취침모드 상태 저장. 매역 push 경로는 이 값으로 분기하지 않는다(ADR-023).
    // 취침 알람(`maybeFireSleepAlarm`) 발사 게이트는 이 값을 읽는다(types.ts sleepModeEnabled 주석).
    // Legacy client (필드 미송신) 또는 비boolean은 undefined로 graceful — 기존 동작 완전 보존.
    sleepModeEnabled:
      typeof obj.sleepModeEnabled === 'boolean' ? obj.sleepModeEnabled : undefined,
    // #3100 — 취침 알람 "N역 전부터" 설정. 범위 밖/잘못된 값/기본값과 같은 설정은 undefined(= 필드 없음 = 기본 동작).
    // 같은 세션 재등록(`...incoming`)에서 incoming이 이긴다 — 기본값으로 되돌리면 필드가 사라진다.
    sleepAlarm: normalizeSleepAlarmConfig(obj.sleepAlarm),
    // #2280 — trip 등록 시점 SSOT 출발역명. 비어있지 않은 string만 채택 — 그 외(구 client
    // 미송신 등)는 undefined로 graceful, d1TripMetrics가 기존 passedStations fallback을 사용한다.
    originStationName:
      typeof obj.originStationName === 'string' && obj.originStationName.length > 0
        ? obj.originStationName
        : undefined,
    // #2120 — device trip 인스턴스 corrId. 재등록마다 incoming 값으로 교체(다음 POST /trips
    // 핸들러가 baseTrip을 `{...incoming, ...}`로 spread하며 corrId를 별도 보존하지 않으므로
    // 자연스럽게 최신 값으로 갱신). 미송신/비string이면 undefined — trip-ended payload에서
    // 필드 생략으로 이어져 구버전 client 호환 유지.
    corrId: typeof obj.corrId === 'string' && obj.corrId.length > 0 ? obj.corrId : undefined,
    // #3221 — LA 2개 분리 capability. 잘못된 값은 제거(등록 거부 아님) -> 구 클라이언트 현행 동작.
    laClient: parseLaClient(obj.laClient),
    boardingPushToStartToken:
      typeof obj.boardingPushToStartToken === 'string' && obj.boardingPushToStartToken.length > 0
        ? obj.boardingPushToStartToken
        : undefined,
  };
}

function parseLaClient(raw: unknown): LaClientCapability | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { split, boardingStart } = raw as Record<string, unknown>;
  if (split !== true) return undefined;
  const mode = LA_BOARDING_START_MODES.find((m) => m === boardingStart);
  if (mode === undefined) return undefined;
  const capability: LaClientCapability = { split: true, boardingStart: mode };
  if ((raw as Record<string, unknown>).endPromptAutoEnd === true) capability.endPromptAutoEnd = true;
  return capability;
}

/** #3036 (O3) — 등록 시 `originPromptWindow` 병합 결과. trackingOptIn이 아니면 기존 창만 유지(없으면 필드 생략). */
function originPromptWindowPatch(
  existingWindow: OriginPromptWindow | undefined,
  incoming: Trip,
  registeredAt: number,
): { originPromptWindow?: OriginPromptWindow } {
  const next =
    incoming.trackingOptIn === true
      ? mergeOriginPromptWindow(existingWindow, registeredAt, incoming.promptGeoContext)
      : existingWindow;
  return next === undefined ? {} : { originPromptWindow: next };
}

function parsePromptGeoContext(raw: unknown): PromptGeoContext | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const origin = o.origin;
  const next = o.nextStation;
  if (!origin || typeof origin !== 'object') return undefined;
  if (!next || typeof next !== 'object') return undefined;
  const oc = origin as Record<string, unknown>;
  const nc = next as Record<string, unknown>;
  if (typeof oc.lat !== 'number' || !Number.isFinite(oc.lat)) return undefined;
  if (typeof oc.lng !== 'number' || !Number.isFinite(oc.lng)) return undefined;
  if (typeof nc.lat !== 'number' || !Number.isFinite(nc.lat)) return undefined;
  if (typeof nc.lng !== 'number' || !Number.isFinite(nc.lng)) return undefined;
  const direction = o.direction;
  const dir = direction === 'up' || direction === 'down' ? direction : null;
  // #2130 (Part B-be-1) — device가 heal 시점 GPS fix로 계산해 동봉하는 근접 게이트 입력.
  // fix가 없으면(지하 등) 필드 자체가 생략되어 undefined → backend 근접 게이트는 관대 허용.
  const originDistanceM =
    typeof o.originDistanceM === 'number' && Number.isFinite(o.originDistanceM)
      ? o.originDistanceM
      : undefined;
  const originAccuracyM =
    typeof o.originAccuracyM === 'number' && Number.isFinite(o.originAccuracyM)
      ? o.originAccuracyM
      : undefined;
  // #3036 (O3) — fix 나이/출처. 둘 다 부재(구 클라)면 backend는 "나이 모름"으로 보고 도보 지연을 적용하지 않는다.
  const originFixAgeMs =
    typeof o.originFixAgeMs === 'number' && Number.isFinite(o.originFixAgeMs) && o.originFixAgeMs >= 0
      ? o.originFixAgeMs
      : undefined;
  const originFixSource = ORIGIN_FIX_SOURCES.find((source) => source === o.originFixSource);
  return {
    origin: { lat: oc.lat, lng: oc.lng },
    nextStation: { lat: nc.lat, lng: nc.lng },
    direction: dir,
    ...(originDistanceM !== undefined ? { originDistanceM } : {}),
    ...(originAccuracyM !== undefined ? { originAccuracyM } : {}),
    ...(originFixAgeMs !== undefined ? { originFixAgeMs } : {}),
    ...(originFixSource !== undefined ? { originFixSource } : {}),
  };
}

function parsePromptDisplay(raw: unknown): PromptDisplay | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.originStation !== 'string' || o.originStation.length === 0) return undefined;
  if (typeof o.line !== 'string' || o.line.length === 0) return undefined;
  return { originStation: o.originStation, line: o.line };
}

/**
 * #1367 — lastFiredStation marker 파싱. KV 직렬화 신뢰. 두 필드 모두 valid 시에만 채택.
 */
function parseLastFiredStation(raw: unknown): { stationName: string; epochMs: number } | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.stationName !== 'string') return undefined;
  if (typeof o.epochMs !== 'number') return undefined;
  return { stationName: o.stationName, epochMs: o.epochMs };
}

/**
 * BoardingLock metadata 파싱 (#585).
 * 한 필드라도 어긋나면 boardingLock만 drop하고 trip은 살린다 — backend는 기존 anchor 폴링으로
 * graceful fallback. 디바이스 schema 불일치로 trip 자체를 reject하면 알람이 통째로 죽으므로.
 */
function parseBoardingLock(raw: unknown): BoardingLockMeta | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.trainCode !== 'string' || o.trainCode.length === 0) return undefined;
  if (typeof o.line !== 'string' || o.line.length === 0) return undefined;
  if (typeof o.subwayId !== 'string' || o.subwayId.length === 0) return undefined;
  if (typeof o.selectedDepartureTime !== 'number') return undefined;
  if (!Array.isArray(o.segmentStations) || o.segmentStations.length === 0) return undefined;
  if (!o.segmentStations.every((s) => typeof s === 'string' && s.length > 0)) return undefined;
  if (typeof o.expiresAt !== 'number') return undefined;
  return {
    trainCode: o.trainCode,
    line: o.line,
    subwayId: o.subwayId,
    selectedDepartureTime: o.selectedDepartureTime,
    segmentStations: o.segmentStations as string[],
    expiresAt: o.expiresAt,
    // #916 follow-up A: server-set 마커. client는 절대 송신하지 않지만 incoming 본문에 어떤 이유로
    // 같이 echo돼도 보존한다 (drop하면 서버 set lock 표시가 사라져 보존 분기가 무력화됨).
    ...(typeof o.autoLockedAt === 'number' ? { autoLockedAt: o.autoLockedAt } : {}),
  };
}

/**
 * #2579 (Epic #2239 P0-a, 리뷰 반영) — seoul-capture recorder를 R2로 flush할지 판정 + 스케줄.
 * `handler.scheduled`의 정상 완료 경로/throw 경로 양쪽에서 호출된다 — runScheduled가
 * throw해도 그 cycle의 recorder.entries(RCA에 가장 필요한 실패 cycle)가 유실되지 않도록.
 *
 * - `scanned`가 확보된(정상 완료) 경우: `scanned > 0` 게이트로 idle cycle write 0 유지.
 * - `scanned`가 없는(throw) 경우: 게이트를 `entries.length > 0`만으로 완화 — stats 자체를
 *   구할 수 없었던 실패 cycle이므로 scanned 게이트를 적용할 수 없다.
 * - active cycle(scanned>0)인데 entries가 0건이면 캡처 자체가 죽은 blackout 신호이므로
 *   flush 없이도 관측 가능하도록 로그 1줄을 남긴다.
 */
function scheduleSeoulCaptureFlush(
  env: Env,
  ctx: ExecutionContext,
  log: (msg: string, meta?: Record<string, unknown>) => void,
  cycleStartMs: number,
  recorder: SeoulCaptureRecorder,
  scanned: number | undefined,
): void {
  if (!env.TELEMETRY_R2) return;

  if (recorder.entries.length === 0) {
    if (scanned !== undefined && scanned > 0) {
      log('seoul-capture empty on active cycle', { scanned });
    }
    return;
  }

  // 정상 완료 경로인데 idle(scanned=0)이면 write 0 게이트 유지 (#2073 lesson).
  if (scanned !== undefined && scanned <= 0) return;

  const cycle: SeoulCaptureCycle = {
    schemaVersion: 1,
    cycleStartMs,
    // throw 경로는 runScheduled stats를 구하지 못해 실 scanned 값을 모른다 — -1 sentinel로
    // "cycle 실패로 scanned 미확보"를 표시(0과 구분, RCA에서 실패 cycle 식별용).
    scanned: scanned ?? -1,
    seoulCalls: recorder.entries.length,
    entries: recorder.entries,
    ...(recorder.droppedEntries > 0 ? { droppedEntries: recorder.droppedEntries } : {}),
  };
  const r2 = env.TELEMETRY_R2;
  const key = buildSeoulCaptureKey(cycleStartMs);
  const bytes = recorder.totalBodyBytes;
  ctx.waitUntil(
    flushSeoulCapture(r2, cycle)
      .then(() => log('seoul-capture flushed', { key, entries: cycle.entries.length, bytes }))
      .catch((err) => void captureBackendException(env, err, { path: 'scheduled/seoulCapture' })),
  );
}

/**
 * #2615 (재설계, 코드리뷰 F5/F7) — 순수 함수로 분리한 mid-cycle 시작 가드. `elapsedMs`(pass가
 * 실제로 시작하려는 시각 - cron cycle 시작 시각)가 `MID_CYCLE_START_GUARD_MS`를 넘으면 다음
 * cron tick(t+60)과 겹칠 위험이 있어 true(guarded=skip)를 반환한다. 대기(setTimeout) 이후
 * 최종 확인용 — F5 드리프트 보정 후에도 극단적으로 콜백 실행 자체가 지연된 경우의 이중 안전판.
 */
export function isMidCycleStartGuarded(elapsedMs: number): boolean {
  return elapsedMs >= MID_CYCLE_START_GUARD_MS;
}

/**
 * #2615 (재설계, 코드리뷰 10건 판정 — denylist runScheduled 재진입 → allowlist in-memory
 * 연속) — 1차 `runScheduled`가 반환한 `stats.midCycleSnapshot`(lock-active인데 이번 tick에
 * 미확증인 trip 목록)을 클로저로 들고 있다가 `MID_CYCLE_OFFSET_MS`(30s) 뒤 `runMidCycleFireOnly`
 * (fire-only, KV/SSoT 상태 변형 0)로 넘긴다. `runScheduled`를 재진입하지 않는다.
 *
 * F5 — t+30 anchor 드리프트 보정: 1차 pass 자체가 처리에 걸린 시간(`elapsedSoFar`)만큼
 * 대기 시간에서 빼 `cycleStartMs + MID_CYCLE_OFFSET_MS`에 최대한 가깝게 착지시킨다. 보정
 * 후 남은 대기가 `MID_CYCLE_MIN_REMAINING_MS`(10s) 미만이면(이미 늦었거나 거의 안 남았으면)
 * 스케줄 자체를 스킵한다 — 짧은 대기 뒤 곧바로 다음 cron과 경합할 실익이 없다.
 * F7 — 가드 상수(`MID_CYCLE_START_GUARD_MS`)는 `CRON_INTERVAL_MS - 10_000`으로 파생해
 * cron 주기가 바뀌어도 magic number 재조정 없이 따라오게 한다.
 *
 * 리스크 관리(이슈 본문 + 리뷰 반영):
 *   1. double-fire — mid pass는 KV dedup GET을 하지 않고 in-memory로만 이번 pass 내 중복을
 *      막는다(`runMidCycleFireOnly`). cross-cycle 중복은 device의 동일 collapse-id가 1개로
 *      교체 — D1엔 `midCycle:true` meta로 구분되는 중복 fire-attempt가 남을 수 있음(트레이드오프).
 *   2. quota — `polled > 0`(lock-active trip 존재) 게이트로 idle cycle 추가 호출 0. mid pass는
 *      스냅샷의 trip만 재조회(광역 self-poll 없음) + KV는 발사 성공 시 best-effort 1 put만.
 *   3. 겹침 — 위 F5 사전 보정 + `isMidCycleStartGuarded` 사후 확인의 이중 가드.
 *
 * fresh `SeoulArrivalClient`를 사용해 1차 pass의 15s in-memory 캐시와 분리한다.
 */
function scheduleMidCyclePass(
  env: Env,
  ctx: ExecutionContext,
  cycleStartMs: number,
  polled: number,
  snapshot: readonly MidCycleTripSnapshot[],
  archFlag: ArchFlagValue,
  log: (msg: string, meta?: Record<string, unknown>) => void,
): void {
  if (!(polled > 0) || !snapshot || snapshot.length === 0) return;

  const elapsedSoFar = Date.now() - cycleStartMs;
  const remainingMs = MID_CYCLE_OFFSET_MS - elapsedSoFar;
  if (remainingMs < MID_CYCLE_MIN_REMAINING_MS) {
    log('mid-cycle: skip (insufficient remaining time before t+30 anchor)', {
      elapsedSoFar,
      remainingMs,
    });
    return;
  }

  ctx.waitUntil(
    new Promise<void>((resolve) => setTimeout(resolve, remainingMs)).then(async () => {
      const elapsedMs = Date.now() - cycleStartMs;
      if (isMidCycleStartGuarded(elapsedMs)) {
        log('mid-cycle: skip (start guard, would overlap next cron)', { elapsedMs });
        return;
      }
      const seoul = new SeoulArrivalClient({ apiKey: env.SEOUL_API_KEY, host: env.SEOUL_API_HOST });
      const apnsConfig = {
        keyId: env.APNS_KEY_ID,
        teamId: env.APNS_TEAM_ID,
        privateKeyPem: env.APNS_PRIVATE_KEY,
        bundleId: env.APNS_BUNDLE_ID,
      };
      const apnsHosts = { production: env.APNS_HOST, sandbox: env.APNS_HOST_SANDBOX };
      try {
        const midStats = await runMidCycleFireOnly(
          env,
          snapshot,
          { seoul, apnsConfig, apnsHosts, archFlag },
          Date.now(),
          log,
          () => crypto.randomUUID(),
        );
        log('mid-cycle pass complete', { ...midStats });
      } catch (err) {
        void captureBackendException(env, err, { path: 'scheduled/midCyclePass' });
      }
    }),
  );
}

// #2073 — named export(테스트 전용). default export는 Sentry.withSentry HOC로 감싸져 있어
// `handler.scheduled`를 직접 단위 테스트하려면 HOC를 우회할 진입점이 필요하다.
export const handler = {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    sentryInit(env);
    // #3168 — D1/KV 지연 실측 프로브(시간당 1회, 관측 전용). runScheduled 앞에 스케줄만 하고
    // 실제 측정은 waitUntil에서 돈다 — cron 본 흐름 불변. 약 3일 데이터 수집 후 제거.
    scheduleCronProbe(env, ctx, controller.scheduledTime);
    // #2579 (Epic #2239 P0-a) — cron cycle 동안의 Seoul API raw 요청/응답을 fetchImpl
    // 레벨에서 캡처한다. 파싱 로직(seoul.ts)은 그대로, recorder는 순수 관찰자.
    const cycleStartMs = Date.now();
    const seoulCaptureRecorder = createSeoulCaptureRecorder(env.SEOUL_API_KEY);
    const seoul = new SeoulArrivalClient({
      apiKey: env.SEOUL_API_KEY,
      host: env.SEOUL_API_HOST,
      fetchImpl: seoulCaptureRecorder.fetchImpl,
    });
    const apnsConfig = {
      keyId: env.APNS_KEY_ID,
      teamId: env.APNS_TEAM_ID,
      privateKeyPem: env.APNS_PRIVATE_KEY,
      bundleId: env.APNS_BUNDLE_ID,
    };
    const apnsHosts = { production: env.APNS_HOST, sandbox: env.APNS_HOST_SANDBOX };
    // #1982 (ADR-022 Phase 0) — 매 cron cycle log 에 archFlag on/off 를 포함한다.
    // KV 미바인딩 / 미설정 케이스는 `getArchFlag` 가 default 로 fallback (dormant).
    // meta 에 우연히 같은 키가 실려 있어도 archFlag SSOT 가 이기도록 spread 순서를 뒤로 둔다.
    const archFlag = await getArchFlag(env.TRIPS).catch(() => ARCH_FLAG_DEFAULT);
    // #1967 (Ff-1) — 매 cron cycle kill switch KV 상태를 read해 log + runScheduled deps로
    // forward. KV 미바인딩/미설정/read 실패는 모두 default(false, dormant)로 fallback —
    // 게이트 판정 자체가 실패해 정상 push가 막히는 회귀를 방지한다.
    const killSwitchLocklessIntermediate = await getKillSwitch(env.TRIPS, 'lockless_intermediate')
      .then((value) => value === 'true')
      .catch(() => KILL_SWITCH_DEFAULT === 'true');
    // K5 #2926 PR-A — lockless 전진 구 동작 복구 스위치. 미설정/read 실패는 default(false = hold).
    const killSwitchLocklessAdvanceLegacy = await getKillSwitch(env.TRIPS, 'lockless_advance_legacy')
      .then((value) => value === 'true')
      .catch(() => KILL_SWITCH_DEFAULT === 'true');
    const log = createJsonLogger({ archFlag, killSwitchLocklessIntermediate, killSwitchLocklessAdvanceLegacy });

    let scheduledStats: Awaited<ReturnType<typeof runScheduled>>;
    try {
      // #1995 (ADR-022 Phase 1-2) — archFlag 를 runScheduled deps 로 forward.
      // 각 caller (arvlcd / vanish / transfer-release / lockless) 가 putPending / enqueueRetryIfTransient
      // 호출 시 이 값을 전달해 flag=on 시 destination 이외 kind 는 skip.
      // #1967 (Ff-1) — killSwitchLocklessIntermediate 를 runScheduled deps 로 forward. true 시
      // lockless intermediate 게이트 평가를 즉시 건너뛴다(backend deploy 없는 emergency 채널).
      scheduledStats = await runScheduled(env, {
        seoul,
        apnsConfig,
        apnsHosts,
        log,
        archFlag,
        killSwitchLocklessIntermediate,
        killSwitchLocklessAdvanceLegacy,
        db: env.DB,
      });
    } catch (err) {
      void captureBackendException(env, err, { path: 'scheduled/runScheduled' });
      // #2579 리뷰 — runScheduled가 throw해도 이번 cycle의 seoul-capture entries(RCA에
      // 가장 필요한 실패 cycle)를 유실하지 않도록 rethrow 전에 flush 스케줄.
      // scanned를 구하지 못했으므로 scanned 게이트 없이 entries>0이면 flush(함수 내부 처리).
      scheduleSeoulCaptureFlush(env, ctx, log, cycleStartMs, seoulCaptureRecorder, undefined);
      throw err;
    }
    // #2615 (서비스체인① 1단계, 재설계) — 1차 pass가 만든 mid-cycle 스냅샷(lock-active인데
    // 이번 tick에 미확증인 trip)을 t+30 경량 fire-only pass로 넘긴다. runScheduled가 throw한
    // cycle(위 catch → throw)은 scheduledStats를 구하지 못하므로 이 라인에 도달하지 않는다 —
    // 2차 pass도 자연히 skip(보수적).
    scheduleMidCyclePass(
      env,
      ctx,
      cycleStartMs,
      scheduledStats.polled,
      scheduledStats.midCycleSnapshot,
      archFlag,
      log,
    );
    // #2579 (Epic #2239 P0-a) — active trip이 있던 cycle(scanned>0)에 한해 캡처를 R2로
    // flush. idle cycle write 0 게이트(#2073 lesson 재발 금지). flush 실패는 cron 본
    // 흐름에 영향을 주면 안 되므로 waitUntil + swallow (함수 내부 처리).
    scheduleSeoulCaptureFlush(env, ctx, log, cycleStartMs, seoulCaptureRecorder, scheduledStats.scanned);
    // #2160 (follow-up of #2151) — boardingPrompt counter를 이번 tick의 delta로 누적 KV 키에
    // read-modify-write. delta 전부 0이면 accumulate 함수 내부에서 KV read/write 자체를 skip
    // 한다 — obs-metrics 1h 갱신 게이트와 독립적으로 매분 호출해야 tick 간 delta 유실이 없다
    // (scheduledStats는 tick마다 새로 생성되는 로컬 객체).
    //
    // write 조건 정확한 서술: "활성 trip 0" 이 아니라 "lock 미형성 trip이 활성 tick에 존재".
    // lockless 구간(C 토글=infoMode ON 등)이 유지되는 trip은 그 30~60분 내내 매분 write가
    // 정상 케이스. X11(persistent lockless 회귀)이 발생하면 이 write도 함께 폭증하므로
    // write 급증 자체가 X11 조기 탐지 신호가 될 수 있다(boardingPromptCounterAccumulator.ts
    // 상단 doc-comment 참고). 단독 사용자 기준 최악 케이스도 하루 120~180 write 수준으로
    // 무료 quota(1000 writes/day) 내 안전.
    try {
      await accumulateBoardingPromptCounters(
        env.TRIPS,
        {
          evaluated: scheduledStats.boardingPromptEvaluated,
          fired: scheduledStats.boardingPromptFired,
          blocked: scheduledStats.boardingPromptBlocked,
          skippedNoContext: scheduledStats.boardingPromptSkippedNoContext,
          skippedStale: scheduledStats.boardingPromptSkippedStale,
          skippedTooFar: scheduledStats.boardingPromptSkippedTooFar,
          skippedEmpty: scheduledStats.boardingPromptSkippedEmpty,
          skippedTrainDuplicate: scheduledStats.boardingPromptSkippedTrainDuplicate,
          // #2651 (PR #2772 전체 리뷰, 항목 6a) — opt-in 게이트 skip도 forward해야 1주 측정
          // plan이 "무의향 trip이 실제로 차단되는지"를 obs-metrics에서 관측할 수 있다.
          skippedNoOptIn: scheduledStats.boardingPromptSkippedNoOptIn,
        },
        Date.now(),
      );
    } catch (err) {
      // KV read/put 실패 — swallow + Sentry forward. cron 자체는 throw 없이 다음 minute에 재시도.
      void captureBackendException(env, err, { path: 'scheduled/boardingPromptCounterAccumulate' });
    }
    // #2073 (Issue A) — 진짜 idle tick(활성 trip 0 + 직전 tick 근방 fire/retry 기록 없음)엔
    // pending/retry push가 존재할 수 없으므로 listPending/listRetryPushes KV list 호출 자체를
    // skip한다(2026-07-29 quota audit: KV list 720%/write 144% 초과, idle-skip이 로그만
    // 억제하던 회귀). scanned>0(실제 entry 발견)이면 marker를 재stamp해 backoff가 긴 retry도
    // 다음 tick들이 계속 idle-skip 대상에서 제외되도록 한다.
    if (scheduledStats.pendingActivityPossible) {
      // #572 P2c — silent push 60s 미ACK entry를 alert로 fallback (#1894 30s→60s 완화). 같은 cron 사이클에서 실행.
      const fallbackStats = await runFallbackPushes(env, { apnsConfig, apnsHosts, log });
      // #1721 — silent push 발사 실패(429 / 5xx) 영구 lost 차단. retry-push: prefix entry 를 backoff 만기
      // 시 재발사. KV binding 부재 시 graceful no-op (개발/테스트 환경 호환).
      // #1995 (ADR-022 Phase 1-2) — runRetryPushes 자체 재 enqueue 도 flag=on 시 destination 만 유지.
      const retryStats = await runRetryPushes(env, { apnsConfig, apnsHosts, log, archFlag });
      if (fallbackStats.scanned > 0 || retryStats.scanned > 0) {
        await stampPushActivity(env.TRIPS, Date.now());
      }
    }
    // #972 — low-recall trip ratio 임계 위반 시 운영 webhook 발사. dedup KV(1h)로 spam 차단.
    // binding/secret 미설정 환경에서는 graceful no-op이라 회귀 없음.
    await evaluateAndMaybeAlert(env, { fetchImpl: fetch, now: () => Date.now(), log });
    // #1080 follow-up — feedback 일일 통계 집계. 매분 cron이지만 함수가 자체적으로
    // 00:05 UTC 1분 윈도우만 동작 + 같은 날짜 키 존재 시 skip(idempotent). FEEDBACK binding
    // 부재 시 graceful no-op.
    if (env.FEEDBACK) {
      const result = await maybeRunDailyFeedbackStats(env.FEEDBACK, Date.now());
      if (result.ran) {
        log('feedback daily stats aggregated', { date: result.date });
      }
    }
    // #2795 — trip_metrics 회귀 자동 감시. 명시 의향(lock_attached=1 또는
    // boarding_prompt_responded=1) 트립이 fired_count=0으로 완료된 회귀를 하루 내 탐지한다
    // (2026-09-23 매역 알림 전멸 회귀 #2794의 재발 감시). 발사 로직과 완전히 독립된
    // branch — `maybeRunTripMetricsRegressionScan` 자체가 내부에서 모든 실패를 swallow하고
    // (throw하지 않고 `{ran:false}` 반환 + 내부에서 captureBackendException으로 승격,
    // `tripMetricsRegressionScan.ts` 참고) 절대 throw하지 않으므로, 여기 바깥에 별도
    // try/catch를 두면 영구히 도달 불가한 죽은 코드가 된다(코드리뷰 PR #2797 F4) — 직접
    // 호출한다. 매분 호출되지만 함수가 자체적으로 00:10 UTC 1분 윈도우 + 같은 날짜 KV 키로
    // idempotent 게이트한다(#1080 feedback daily stats와 동일 패턴).
    const regressionResult = await maybeRunTripMetricsRegressionScan(env, Date.now());
    if (regressionResult.ran) {
      log('trip_metrics regression scan completed', {
        date: regressionResult.date,
        regressionCount: regressionResult.regressions?.length ?? 0,
        reconsumeCount: regressionResult.reconsumes?.length ?? 0,
        leg2MissCount: regressionResult.leg2Misses?.length ?? 0,
      });
    }
    // #1752 — observability metrics 1h 주기 집계. cron이 매분 실행되지만 1h bucket 키가
    // 이미 KV에 있으면 readObservabilityMetrics가 null을 반환하지 않으므로 computeAndStore는
    // 실행되지 않음. TELEMETRY_R2 미바인딩 시 graceful no-op.
    //
    // #1889 RC-19 — KV day-limit 초과 / compute throw 시 swallow + Sentry forward.
    //   cron 자체는 throw 없이 다음 minute에 재시도. endpoint는 last-success fallback으로 200.
    if (env.TELEMETRY_R2) {
      const now = Date.now();
      try {
        const existing = await readObservabilityMetrics(env.TRIPS, now);
        if (!existing) {
          // #2160 (follow-up of #2151) — 별도 누적 KV 키(`boardingPromptCounterAccumulator`)에서
          // 최신 누적치를 읽어 obs-metrics 응답에 노출한다. 이전(#2151/#2156)엔 같은 tick의
          // scheduledStats 스냅샷을 그대로 실었으나, 그 tick에 우연히 활성 trip이 없으면 0으로
          // 덮여써 누적이 유실되는 문제가 있었다 — 누적은 위 accumulateBoardingPromptCounters
          // 호출이 전담하고, 여기선 read-only로 최신 값을 가져온다.
          const boardingPromptCounters = await readBoardingPromptCounters(env.TRIPS);
          const metrics = await computeObservabilityMetrics(
            env.TELEMETRY_R2,
            env.PENDING_PUSHES,
            now,
            env.TRIPS,
            boardingPromptCounters ?? undefined,
            env.DB,
          );
          const storeResult = await tryStoreObservabilityMetrics(env.TRIPS, metrics, now, {
            onError: (err, key) =>
              void captureBackendException(env, err, { path: 'scheduled/observabilityMetrics', stage: 'kv-put', key }),
          });
          log('observability metrics aggregated', {
            window: '24h',
            timestamp: now,
            stored: storeResult.stored,
          });
        }
      } catch (err) {
        // compute / read throw — swallow. cron이 매분 재시도하므로 transient 실패는 다음에 회복.
        void captureBackendException(env, err, { path: 'scheduled/observabilityMetrics', stage: 'compute' });
      }
    }
  },
};

/**
 * #1829 — withSentry HOC bind.
 * DSN 미설정(sentryOptions가 undefined 반환) 시 HOC no-op — production 동작 그대로.
 * SENTRY_DSN secret 등록 즉시 자동 활성 (redeploy 필요 없음 — wrangler secret은 실시간 반영).
 */
export default Sentry.withSentry(sentryOptions, handler);

/**
 * #2264 (Epic #2260, ADR-031 Phase 1) — `TripDO` class export. wrangler는 `main`
 * module(본 파일)에서 `wrangler.toml`의 `durable_objects.bindings.class_name = "TripDO"`와
 * 이름이 일치하는 top-level export를 찾는다. 재-export만 — 구현은 `tripDO.ts` 참조.
 */
export { TripDO } from './tripDO';
