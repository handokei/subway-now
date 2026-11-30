import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, type AppStateStatus } from 'react-native';
import {
  ALARM_LOG_KEY,
  FIRED_ALARM_LOG_KEY,
  BG_TASK_LAST_HEARTBEAT_KEY,
} from '../../../shared/constants/storageKeys';
import { addDomainBreadcrumb } from '../../../shared/infra/monitoring/breadcrumb';
import { captureXEvent } from '../../../shared/infra/monitoring/captureXEvent';
import { createLogger } from '../../../shared/utils/logger';
import { findLineByStationName } from '../../../shared/utils/stationLookup';
// #2861 (T2) — write 시점에 일별 영속 카운터를 같이 stamp. ring(alarmLog) 재집계만으로는
// cap=200 회전으로 지난 일자 displayed/responded/boarded/dismissed가 증발한다.
import { recordBoardingPromptDailyCount } from './boardingPromptDailyCounters';
import type { LiveActivityData } from 'live-activity';
import type { AlarmEvent } from './stationAlarm';
import type { AlarmPhaseId } from './alarmPhases';
import type { Station } from '../../../shared/types/station';
import type { StationWaypointKind } from '../../../shared/types/pushContract';
import type { CompanionAlarmKitStatus } from '../../../shared/infra/alarmKit/alarmKit';

// 알람 발사/억제 이벤트를 AsyncStorage ring buffer로 적재한다.
// false alarm 인지(B2) 및 차후 임계값 측정 기반 재조정(A)·GPS+Arrival fusion(C)의
// 측정 인프라. 정책 변경 없이 관찰만 한다.
//
// Buffer 크기는 ALARM_LOG_BUFFER_SIZE 상수로 분리 — 늘리려면 한 곳만 수정.
export const ALARM_LOG_BUFFER_SIZE = 200;

/**
 * #2231 — `pushKindRaw` non-station discriminator 리터럴. 생산자(`logSilentPushRescheduleReceived`/
 * `logSilentPushTripEndedReceived`)와 소비자(`countSilentPushKindBreakdown`)가 이 상수를 공유해,
 * 한쪽만 문자열을 바꾸면 조용히 `unknown`(계약 스큐) 버킷으로 오분류되는 회귀를 차단한다.
 */
const PUSH_KIND_RAW = {
  RESCHEDULE: 'reschedule',
  TRIP_ENDED: 'trip-ended',
} as const;

// #735 — appendAlarmLog 배치 정책.
// 기존: 매 호출마다 AsyncStorage RMW(get → parse → push → stringify → set) → JS thread 점유 (10-50ms × N).
// 변경: in-memory pending에 push 후 debounce + max-delay로 1회 RMW 일괄 처리.
//
// FLUSH_DEBOUNCE_MS: 마지막 push로부터 이 시간 동안 추가 push가 없으면 flush.
// FLUSH_MAX_DELAY_MS: 가장 오래된 pending이 이 시간에 도달하면 즉시 flush — 정상 종료가 아닌
//   경로(앱 강제종료, BG task 만료)에서 손실 cap.
//
// AppState 'background'/'inactive' 진입 시 즉시 flush — OS suspend 전 적재 보장.
// silentPushTask는 종료 직전 명시적으로 await flushAlarmLog() 호출 (BG task 시간 제약).
export const FLUSH_DEBOUNCE_MS = 1_000;
export const FLUSH_MAX_DELAY_MS = 5_000;

// 'fg' / 'bg'는 v1 (FG GPS 평가 / BG location task gate). 'fg-evaluated' / 'bg-scheduled'는
// v2 (#372)로 의미 명확화. 두 값 모두 union에 유지해 과거 저장 데이터를 손실 없이 읽는다.
// 'silent-push-received'는 #478 측정 인프라 — silent push 도달 시점 기록.
// 'silent-push-fired'/'silent-push-skipped'는 #478 PR 1-2 — 위치 게이트 통과/실패 발사.
// 'alert-fallback-fired'는 #564 — 채널 2 alert fallback 도달률 측정용.
// (채널 3 Region Monitoring 슬롯은 #593/ADR-007 폐기 → #618에서 제거)
export type AlarmLogSource =
  | 'fg'
  | 'bg'
  | 'fg-evaluated'
  | 'bg-scheduled'
  | 'silent-push-received'
  | 'silent-push-fired'
  | 'silent-push-skipped'
  | 'alert-fallback-fired'
  // #580: useStationAlarm 하이드레이션 1회당 1엔트리. destinationId + 복원된 fired set 크기 기록.
  // 두 번째 fire 직전에 ref가 비워졌는지 직접 관찰 — race 가설 확인용.
  | 'fg-hydrate'
  // #917 A2 follow-up — FG fast path: lock.trainCode arvlCd∈{0,1} 신호로 매역 알림 발사한 케이스.
  // 일반 GPS 기반 fg와 구분해 backend cron silent push 대비 fast path 도달률·정확도 측정.
  | 'fg-arvlcd'
  // #580 M4: firedAlarmsRefDestIdRef vs destination.id mismatch 감지 stamp.
  // ETA/API/FG arvlCd effect 진입 시 refDestId가 destination.id와 다르면 1건 기록.
  // 같은 destinationId에서 mismatch가 반복되면 hydration 완료 전에 effect가 재실행되는 race 정황.
  | 'fg-ref-mismatch'
  // #1021: boardingPrompt 발사 빈도 측정.
  | 'boarding-prompt'
  // #1573 (T10) — 6h/9h trip lifecycle backstop이 적재하는 silence/force-end 엔트리 출처.
  // FG/BG 어느 경로에서도 동일 source로 적재 — 단계 진입 시점·발생 빈도 분포 측정.
  | 'lifecycle-backstop'
  // #1628 — fusion candidate distance hard gate(R12-a, #1616)가 reject한 1건의 alarmLog mirror.
  // 기존 pushFusionDebugEntry(fusionLog kind)만 적재되던 reject 신호를 alarmLog kind에도
  // 적재해 `/admin/alarm-log-stats` (kind='alarmLog' 만 카운트) 응답에서 R12-a 효과 측정 가능.
  | 'fusion-candidate-reject'
  // #1628 — R11 cross-trip mirror skip(PR #1613) 차단 3 site 출처. site별로 source 구분해
  // 분포 측정 — 어느 race(register/mismatch/launch)가 가장 자주 차단하는지 RCA.
  //   'cross-trip-mirror-register' : R11-a (useApnsTripRegistration.ts:361, POST /trips 직전 clear)
  //   'cross-trip-mirror-mismatch' : R11-b (silentPushTask.ts:779, token mismatch 시 write skip)
  //   'cross-trip-mirror-launch'   : R11-c (useLaunchTripReconciliation.ts:89, active trip 없을 때 clear)
  | 'cross-trip-mirror-register'
  | 'cross-trip-mirror-mismatch'
  | 'cross-trip-mirror-launch'
  // #1769 — accelerometer pattern 관찰 stamp. automotive/walking/stationary/unknown 4 pattern.
  // 1s dedup으로 같은 pattern 연속 시 1건만 적재 — 폴링 cycle마다 중복 log spam 방지.
  | 'accel-pattern-observed'
  // #1887 (RC-14 paradigm 4) — 환승역 도달 + motion stationary 30s + grace 충족 시 transfer
  // 분기 자동 lock release 발생을 stamp. device-side self-contained evidence — push notification
  // fire는 backend cascade(RC-13/RC-16) 의존이라 본 PR 범위 외. 7일 production 측정에서 detect
  // 빈도(`leg_swap_prompt_fired` count)와 paradigm 1 회귀 점검(`autoLock_fired_count = 0`)을 같이 본다.
  | 'leg-transition'
  // #1503 (M3 Sub C wire) — boardable train ETA timetable lookup 결과 stamp.
  // journeyTimeline 엔진(calculateStaticETA 위임, stationPipeline이 onBoardableLookup으로 연결)이
  // 환승 leg마다 시간표를 조회한 결과를 status에 따라 outcome='received'(ok) 또는 outcome='suppressed'(miss) 적재. backend
  // alarmLogStats가 source='boardable-lookup' + outcome로 boardableMissRatio 산출.
  | 'boardable-lookup'
  // #1957 (#1503 잔여 1/3) — M2 사용자 정답지 응답 stamp. useTripGroundTruthStore.respond()가
  // 호출 후 outcome 분기로 적재:
  //   'accurate'   → outcome='fired'      (yes 정답)
  //   'inaccurate' → outcome='suppressed' (no 오답)
  //   'unanswered' → outcome='received'   (pending 회피/dismiss/자동 만료)
  // backend alarmLogStats가 source='ground-truth-response' + outcome로 groundTruthCounts 누적,
  // observabilityMetrics.algorithmAccuracyRatio = yes / (yes + no) 산출.
  | 'ground-truth-response'
  // #1972 (#1503 잔여 3/3) — lockless trip 종료 stamp. boarding-lock 미활성 trip 종료 시
  // `triggerTripEndRecall`이 alarmLog ring fireCount + userIntentDeclared 분기로 1건 적재:
  //   fireCount >= 1                              → outcome='fired'      (정상 동작)
  //   fireCount == 0 && userIntentDeclared=true   → outcome='suppressed' (진짜 miss)
  //   fireCount == 0 && userIntentDeclared=false  → outcome='received'   (paradigm intent)
  // backend alarmLogStats가 source='lockless-trip-end' + outcome로 locklessTripCounts 누적,
  // observabilityMetrics.locklessTripMissRatio = miss / (miss + fired) 산출.
  // lesson_silent_push_zero_is_paradigm_intent: fire 0건이 본질적 의도(paradigm)인지 miss인지 구분.
  | 'lockless-trip-end'
  // #2036 (Issue I γ) → #2067 (Phase 2-device, D3)에서 companion으로 전환. backend가 취침 무관
  // 발사한 sleep-alarm-companion silent push를 device silentPushTask가 sleepMode=true 확인 후
  // AlarmLocalAuthority 경유로 TTS/진동만 부가(알림 생성 없음) — 그 시점 1건 적재. fireCount
  // 분모에 포함(실제 사용자에게 노출되는 알람). ADR-023 정합 — backend 필터 없이 device 결정.
  | 'companion'
  // #2243 (ADR-029 Phase 1) — push 계약 런타임 경계 위반(unknown-kind skew / semantic value
  // drift) 관측 전용 source. 기존 silent-push-received/-skipped 분포와 분리해 A2("silent
  // drop 대신 명시적 skew 로그") 달성 여부를 독립적으로 측정할 수 있게 한다.
  | 'push-contract-skew'
  // #2284 (P1 wire matrix gap) — 막차 임박 알람(lastTrainAlarm.ts fireLastTrainAlarm) 즉시
  // 발사 stamp. `expo-notifications`에 `trigger: null`로 예약하므로 스케줄 호출 자체가 곧
  // 사용자 노출 확정 시점 — bg-scheduled(OS DATE trigger, 취소 가능한 미래 예약)와 달리
  // "예약≠발사" 갭이 없는 확정 발사다.
  | 'last-train-alarm'
  // #2398 — boardingPrompt 버튼 미표시 근본 계측. UNNotificationCategory 등록 성공/실패 stamp.
  // `setup*Category`(notificationCategory.ts) 4종이 앱 부팅 시 이 source로 outcome='fired'
  // (등록 성공, id+버튼 개수/타이틀 기록) 또는 outcome='suppressed'(등록 실패, catch 삼킨 에러
  // 가시화)를 적재한다. 순수 진단 — 등록 로직/graceful catch는 무변경.
  | 'category-registration'
  // #2398 — boardingPrompt 알림 수신 시 실제 categoryIdentifier 값 계측. #2627 이후
  // `useBoardingPromptDisplayLogger`의 FG `addNotificationReceivedListener` 콜백(`logFgCategoryReceived`)
  // 경로에서만 적재한다 — BG drain(`drainPresentedBoardingPrompts`)이 트레이 전체(도착 알림 등
  // 비프롬프트 알림 포함)를 mount/AppState active마다 재적재해 가짜 "backend 재발사"로 오진되던
  // 회귀를 차단(2026-09-15 덤프). identifier(또는 identifier 부재 시 categoryIdentifier) 기준
  // burst dedup(`isBurstDuplicate`, 기본 DEDUP_LOG_WINDOW_MS)을 적용 — 같은 identifier가 창
  // 밖에서 재수신되면(진짜 backend 재발사 가능성) 다시 적재된다.
  | 'boarding-prompt-category-received'
  // #2687 — LA fallback 알림(iOS LA 비활성/예외 시 expo-notifications로 대체 발사되는
  // NOTIFICATION_ID 경로) 발사/억제 stamp. 기존에는 이 경로가 alarmLog에 전혀 적재되지
  // 않아 "Notifications fired" 집계에 안 잡혀 실사용자 체감(동일 내용 30회+ 배너)과
  // 덤프 로그(9건)의 갭이 생겼다. outcome='fired'는 content dedup 통과 후 실제 재예약,
  // outcome='suppressed'(reason='dedup-la-fallback-content')는 직전과 동일 (title, body)라
  // 재예약을 건너뛴 경우.
  | 'la-fallback-notification'
  // #2686 — backend SSoT mirror가 경로를 거스르는 표시(되감김)를 시도해 거부된 1건.
  // `isBackendSsotRouteRegression`(#2669 확장, backendSsotRegressionGuard.ts) 판정 결과를
  // 관측 채널로 적재 — 현재는 아무 계측도 없어 재발해도 추적 불가했다.
  | 'backend-ssot-route-regression'
  // #3177 — 저장 경로(ROUTE_KEY) 구버전 JSON의 stationId 마이그레이션(readStoredRoute) 실패 1건.
  | 'stored-route-migration'
  // #3177 — 하차문 좌/우 판정에 쓸 유효 stationId가 이벤트에 없어 안내를 생략한 1건.
  | 'exit-side'
  // #2686 — 실제 native `LiveActivity.updateLiveActivity()` 호출 1건. 사용자 체감("30번 이상
  // 반복 표시")과 push 수신 로그(9건)의 갭이 push가 아니라 LA 갱신 빈도일 가능성이 있다는
  // RCA 추정을 다음 라이드에서 확정하기 위한 순수 계측 — 정책 변경 없음.
  | 'live-activity-updated'
  // #2709 — lock 신원(trainCode/boardingLine) → backend 전달 경로 통합 계측. 과거
  // POST /trips의 boardingLockMeta 경로(#622)가 isLockConsistentWithRoute 불일치로 통째로
  // 드롭되고 /boarding-lock/sync는 GPS 정확도 게이트로 0회 발사되는 이중 실패가 2026-09-18
  // 라이드에서 13분간 lock 미전달로 이어졌다(#2709 evidence). 이제 유일한 경로인
  // useBoardingLockSync의 lock-identity effect가 시도/성공/차단을 이 source로 적재한다:
  //   outcome='received'   — POST 시도(attempt)
  //   outcome='fired'      — backend 200 응답(성공). delaySeconds = (성공 시각 - lock.boardedAt)/1000
  //   outcome='suppressed' — 시도 자체가 불가능(관측 station 앵커 없음, reason='lock-sync-blocked-no-anchor')
  | 'lock-sync-delivery'
  // #2735 — LA 권위(device 쓰기 / backend 등록 대기 / backend 활성) 상태 전이 계측. 기존
  // `liveActivityLogger.info`는 덤프에 안 남아 "권위가 언제 backend로 넘어갔는지/못 넘어갔는지"를
  // 사후 확인할 수 없었다(2026-09-18 28분 freeze 실측 당시 근거 부재). 상태가 바뀔 때만 1건
  // 적재(호출자가 dedup) — `summarizeAlarmLogBySource`가 source별 카운트를 그대로 dump에 노출한다.
  //   'live-activity-authority-device-write'   — device GPS 추정치로 LA를 쓰는 중.
  //   'live-activity-authority-backend-pending' — trip은 있지만 backend 등록 미확인/stale.
  //   'live-activity-authority-backend-active'  — backend가 이 trip의 LA push 채널을 확인 등록함.
  | 'live-activity-authority-device-write'
  | 'live-activity-authority-backend-pending'
  | 'live-activity-authority-backend-active'
  // #2977 — ambient LA push token 등록 결과. `laPushDelivery=0/0`(backend LA push 시도 0건)이
  // #2667 fix 이후에도 재발했는데(2026-10-13 실측) 등록 결과가 `log.info`/`log.warn`에만 남아
  // 덤프로 보이지 않았다 — 등록 경로가 끊긴 것인지 push 단계가 끊긴 것인지 구별 불가.
  // reason 슬롯에 outcome(registered / no-active-trip / not-ok / exhausted / cancelled)을 싣는다.
  | 'live-activity-token-register'
  // #3107 — LA 라이프사이클 관측 stamp. sentinel(la-mirror-skip-dismissed)이 3개 독립 트립에서 LA 갱신을
  // 막았지만 "누가 sentinel을 썼는가"(swipe / backend end push / iOS 8h)와 토큰 미등록 원인(세션 취소 vs
  // adopt 토큰 부재)이 덤프로 구별되지 않았다. reason 슬롯에 la-end-observed / la-sentinel-written /
  // la-session-teardown / la-register-cancelled / la-adopt-token-state를 싣고 detail은 stationName 슬롯에
  // 인코딩한다(`live-activity-token-register`와 동형). 관측 전용 — 정책 변경 없음.
  | 'live-activity-lifecycle'
  // PR-3a(#3126) — 조용한 자동 종료 경로의 종료 알림 표시 stamp(`notifyTripEnded`). reason 슬롯은
  // 'trip-end-notice', 종료 사유(TripEndedReason)는 stationName 슬롯에 `reason=<값>`로 싣는다.
  // 표시 도달(OS가 실제 보여줌)은 관측 불가 — 이 행은 "예약 호출 성공"까지다(#2822).
  | 'trip-end-notice'
  // #2768 (게이트 전수감사 C, ⑤) — LA mirror 갱신 skip 사유. 기존 콘솔 전용
  // logger.info(liveActivityMirrorSync.ts)를 대체하지 않고 alarmLog에도 적재한다.
  // mirror sync는 5s 폴링 경로라 매 tick 적재 시 ring(200-cap)을 점령한다 — 호출자가
  // 아니라 이 helper 자신이 모듈 레벨 tracker로 직전 reason과 비교해 상태 전이 시에만 적재한다
  // (logLiveActivityMirrorSkip 주석 참고).
  | 'live-activity-mirror-skip'
  // #2735 PR-1 — LA content 쓰기 1건(writer D1~D8, source, 역, etaMinutes, stopsRemaining, 권위 상태).
  // 연속 동일값은 helper(logLaWrite)가 dedup. 관측 전용 — 정책 변경 없음.
  | 'la-write'
  // #2735 PR-1 — `refreshLiveActivityFromBackgroundContext` 반환 지점별 결정 1건(wake당 1행).
  // "SSoT 없는 wake에서 gps-bg가 썼는지 / skip했는지"를 가르는 빠진 관측(plan B1·B9).
  | 'la-refresh-decision'
  // #2768 — backend SSoT mirror 단조성 가드(persistBackendSsotMirror) stale-skip. 기존
  // logger.info만 있던 두 분기(lastAdvanceAt 역행 / sentAt tie-break 역행)를 적재.
  | 'backend-ssot-mirror-stale-skip'
  // #2768 — useArrivalAutoClear가 trip을 자동 종료시키는 부수효과(onClear) 발동 stamp.
  | 'arrival-auto-clear-fired'
  // #2699 — subsurface(기압계 지하 판정)가 flap-quarantine 게이트(SUBSURFACE_FLAP_QUARANTINE_MS,
  // 20s)를 통과해 backend register(POST /trips) 트리거/payload로 실제 승격된 시점 1건. 기존에는
  // 이 전환을 관측할 방법이 없어 "어느 dep이 몇 번 변했는지"를 덤프 교차 대조로만 추정했다(RCA
  // 9/21 코멘트) — 다음 라이드에서 이 로그와 실제 POST /trips CALL 횟수를 1:1 대조해 완전
  // 확정한다. outcome은 항상 'received'(비알람 진단 stamp) — hasActiveTrip은 stationName
  // 슬롯에 인코딩(logSubsurfaceRegisterTransition 참고, 리뷰 2라운드 항목 4).
  | 'subsurface-register-confirmed'
  // #2927 (ADR-040 2단계) — 로컬 FG 보조 발사(station-passed)를 유예 타이머 뒤로 미뤘다가, 유예
  // 만료 시점까지도 backend push가 표시되지 않았을 때(hasRecentLocalStationFire=false 유지)
  // 실제로 발사한 1건. 'fg'(즉시 발사, flag OFF)와 구분해 #2905 전달률/지연 분포 측정에서
  // "대리 발사가 실제로 발생한 비율"을 독립적으로 집계할 수 있게 한다. fireFgAuxStationPassedNotification이
  // 내부 마커 재확인(#2902)으로 스킵(false 반환)한 케이스는 이 source로 적재되지 않는다
  // (스킵=미발사를 발사로 오집계하지 않기 위해).
  | 'device-proxy-fired'
  // #3006 PR-1 — POST /trips를 보내지 않고 건너뛴 억제 skip 1건(reason='rate-limited' 429 /
  // 'backend-degraded' 503 kv_unavailable). 억제 구간 동안 어떤 경로가 몇 번 막혔는지를 덤프에서
  // 직접 센다(과거엔 429 응답을 흉내 낸 결과로만 표현돼 로그에 흔적이 없었다).
  | 'register-suppressed';
  // #2403 — BG 지하 실시간성 계측으로 도입됐던 'bg-task-heartbeat'는 #2618에서 alarmLog ring
  // 적재를 폐지하고 AsyncStorage 단일 키(BG_TASK_LAST_HEARTBEAT_KEY)로 전환했다 — 매 tick(~2s
  // 간격) 62건/24분이 RCA 유효 이벤트를 밀어내는 회귀 발생. `logBgTaskHeartbeat` 참고.
export type AlarmLogOutcome = 'fired' | 'suppressed' | 'received';
// 'dedup-alarm'(#580): evaluateAlarmPhase의 firedAlarms 적중. destination/transfer phase alarm dedup
// 발생 관찰. station-passed는 별도 메커니즘(lastNotifiedStationId)이라 'dedup-station' 사용.
// 'gate-unknown-station' / 'gate-no-location' / 'gate-stale-location' / 'gate-out-of-range'는
// #478 PR 1-2 silent push 위치 게이트 skip 사유.
// 'payload-missing-kind'는 구 백엔드 payload에 kind 필드가 없어 발사 본문 결정 불가 → skip.
// 'lock-line-mismatch'는 BoardingLock 활성 시 nextWaypoint가 lock.boardingLine에 정차하지
// 않는 다른 leg/노선의 silent push로 판정돼 차단된 케이스 (#707).
/**
 * #2735 PR-1 — device LA writer ID(plan §3-1). 새 writer가 생기면 이 표에 먼저 추가한다.
 *   D1 updateStationNotification(GPS 파이프라인) / D2 BG refresh mirror 분기 / D3 BG refresh gps-bg 분기
 *   D4 FG mirror poll / D5 pre-boarding 시작·갱신 / D6 auto-locked pre-boarding
 *   D7 LA 부재 시 FG 시작 / D8 채널 세션 start·adopt
 *   (D6은 #3221 PR-4에서 폐기 — 과거 덤프 해석용으로 타입만 남긴다.)
 *
 * #3221 PR-4 — 탑승여부 LA writer(여정 LA와 별도 타입, ADR-049 게이트 밖):
 *   B1 FG 시작(17.0~17.1) / B2 LA 버튼 intent 응답 후 종료 / B3 lock 생성·응답 handler 종료 / B4 trip 종료 cleanup 종료
 */
export type LaWriterId = 'D1' | 'D2' | 'D3' | 'D4' | 'D5' | 'D6' | 'D7' | 'D8' | 'B1' | 'B2' | 'B3' | 'B4';

/** #2735 PR-1 — `refreshLiveActivityFromBackgroundContext` 반환 지점 + mirror-advance dedup. */
export type LaRefreshDecision =
  | 'la-disabled'
  | 'dismissed'
  | 'dest-absent-active-trip'
  | 'dest-absent-end'
  | 'mirror-write'
  | 'mirror-skip'
  | 'backend-authority-skip'
  | 'no-source'
  | 'no-active-la'
  | 'stale-bg'
  | 'gps-bg-write'
  | 'error'
  | 'mirror-advance-dedup';

/** #2735 PR-1 — 쓰기 시점 권위 상태. 판정 자체를 하지 않는 writer는 'unknown'/'n/a'. */
export type LaWriteAuthority = 'backend-active' | 'not-active' | 'unknown' | 'n/a';

export type AlarmLogReason =
  // #3379 — companion 발사 시 AlarmKit 상태(source='companion'). DebugModal + /admin/alarm-log-stats reasons로 관측.
  | 'alarmkit-scheduled'
  | 'alarmkit-unauthorized'
  | 'alarmkit-unsupported'
  | 'alarmkit-error'
  | 'alarmkit-foreground-skip'
  // #2977 — ambient LA push token 등록 결과. detail(status 등)은 stationName 슬롯에 싣는다
  // (`accel-pattern-observed`가 pattern을 같은 슬롯에 인코딩하는 선례와 동형).
  | 'la-token-registered'
  | 'la-token-no-active-trip'
  | 'la-token-not-ok'
  | 'la-token-exhausted'
  | 'la-token-cancelled'
  // #3107 — LA 라이프사이클 관측(source='live-activity-lifecycle').
  //   la-end-observed       : native가 Activity .ended/.dismissed를 관측(state, expectingSystemEnd, id)
  //   la-sentinel-written   : dismiss sentinel(markLaDismissed) 쓰기 완료(at=native dismissedAt)
  //   la-session-teardown   : ambient 등록 세션 cancel/teardown(heldToken=대기 중 토큰 유무)
  //   la-register-cancelled : 취소된 세션이 무음 반환한 지점(attempt=N)
  //   la-adopt-token-state  : native adoptExistingActivityIfNeeded 시점의 id/state/pushToken 유무
  | 'la-end-observed'
  | 'la-sentinel-written'
  | 'la-session-teardown'
  | 'la-register-cancelled'
  | 'la-adopt-token-state'
  //   la-token-recreate     : #3162 토큰을 얻을 수 없는 LA를 FG에서 끝내고 같은 trip으로 재생성(missingForMs)
  | 'la-token-recreate'
  // #3006 PR-1 — source='register-suppressed' 행의 reason.
  | 'rate-limited'
  | 'backend-degraded'
  // PR-3a(#3126) — source='trip-end-notice' 행의 reason. 종료 사유는 stationName에 `reason=<값>`.
  | 'trip-end-notice'
  // #2398 — UNNotificationCategory 등록 실패(setNotificationCategoryAsync reject/throw) stamp.
  | 'category-registration-failed'
  | 'dedup-station'
  | 'dedup-alarm'
  // #1515 — station-level cross-category dedup. firedAlarms(phase) + lastNotifiedStationId(station-passed)
  // 분리된 두 dedup 위에 얹은 station 단위 윈도우 dedup. 같은 (destinationId, stationName)이
  // CROSS_CATEGORY_DEDUP_WINDOW_MS 안에 fire되면 후속 카테고리 발사 차단(2026-06-19 성수 회귀).
  | 'dedup-station-unified'
  | 'gate-age'
  | 'gate-accuracy'
  | 'gate-jump'
  // #1291 — BG 알람 경로에서 motionStationary=true(주머니 정지) 확정 시 오발사 차단.
  | 'gate-motion-stationary'
  | 'gate-unknown-station'
  | 'gate-no-location'
  | 'gate-stale-location'
  | 'gate-out-of-range'
  // #1365 — backend `occupiedLine`과 device `estimatorLine` mismatch로 차단된 발사.
  // 환승역(같은 hop index에 line 다른 stop) misfire 차단.
  | 'gate-line-mismatch'
  | 'lock-line-mismatch'
  | 'payload-missing-kind'
  // #727 — 정적 misfire 가드(movementGate.ts)가 차단한 발사.
  // #733 — 'movement-static-position'은 speed 미측정 시 위치 이력(usePositionStability) 기반 정적 차단.
  // #728 — 'movement-motion-stationary'는 CMMotionActivity(iOS) motion=stationary 신호 기반.
  // #1013 — 'movement-motion-warmup'은 fg-hydrate 직후 warmup window 동안 신호 부재 차단.
  | 'movement-no-location'
  | 'movement-stale-timestamp'
  | 'movement-low-accuracy'
  | 'movement-static-speed'
  | 'movement-static-position'
  | 'movement-motion-stationary'
  | 'movement-motion-warmup'
  // #2204 — 직전 샘플 대비 비현실적 순간 속도 점프(예: 22.1m/s 단일 스파이크) 단독으로는
  // "이동 확정" license를 주지 않는다. prevSpeedMps를 전달하는 호출자(FG)에서만 평가.
  | 'movement-implausible-speed-spike'
  // #750 — 공통 sleep 룰 게이트(shouldSuppressBySleepRule)가 차단한 발사.
  // scheduler/FG/BG 3개 path 어디서든 같은 reason으로 적재 — 정책 단일 출처.
  | 'sleep-first-transfer'
  // #1236 (Epic #1204 D8 wire) — 같은 게이트가 station-passed 카테고리에서 차단한 발사.
  // transfer 차단(sleep-first-transfer)과 reason을 분리해 D8 station-passed 누수 회귀(2026-06-12 22:11:56 사가정)
  // 차단 횟수를 독립 집계.
  | 'sleep-first-station-passed'
  // #816 C — lockless 분기에서 client 추가 가드가 차단한 발사.
  //   'lockless-non-intermediate': lock 없는 trip에 transfer/destination push 도달 (backend race).
  //   'lockless-opt-out': 사용자 토글 OFF 상태에서 lockless intermediate push 도달.
  | 'lockless-non-intermediate'
  | 'lockless-opt-out'
  // #746 — 사용자가 알람을 dismiss한 직후 5분 또는 200m 이내 동안 모든 카테고리 차단.
  | 'dismiss-silence'
  | 'gate-phase-accuracy'
  | 'gate-phase-warmup'
  // #1817 — 시간 적분 estimator(lockless-route-hop / default-hop / reanchored-hop) 활성 시
  // fusion station이 GPS station과 mismatch될 수 있어 destination/transfer early fire 차단.
  | 'gate-phase-time-integration'
  // #1010 — station-passed effect가 lock hydrate 직후 30s warmup window 동안 차단된 발사.
  | 'gate-station-passed-warmup'
  // #1208 (Epic #1204 D2) — station-passed가 trip 진행도 hop window 밖이라 차단된 발사.
  // currentHopIndex ± windowSize 범위 밖 candidate station을 fire 차단 — 사가정/성수 회귀 evidence.
  // 'gate-hop-window-no-source'는 hop SSOT(estimator/lock/firedAlarms)가 모두 없어 게이트 미적용 graceful skip 적재.
  | 'gate-hop-window'
  | 'gate-hop-window-no-source'
  // #1514 — lockless trip의 출발역 자기 자신(arc[0])에서 currentHopIndex=0일 때 차단된 발사.
  // 2026-06-19 용마산 evidence: lockless 또는 lock fetch 부재 상태에서 origin hop window가
  // candidate=0을 허용해 "출발역 도착" false fire 발생. lock 활성 trip은 본 가드 미적용
  // (boardingStationId 기준 startStation 진행 알림은 정당 — ADR-014 §4 동급 보장).
  | 'gate-origin-hop-lockless'
  // #1599 — boardingLock active 상태에서 candidate stationId가 lock.boardingStationId와 일치할 때
  // 차단된 station-passed 발사. 2026-06-20 용마산 evidence: lock 활성 1초 후 lock origin
  // 자체에 station-passed 발사 → 사용자는 출발도 안 했는데 "용마산 통과" 알람 (X1 wrong-station-alarm).
  // 본 가드는 #1596(autoLock multi-signal consensus)이 머지될 때까지 band-aid — origin = 출발역,
  // 출발역에서 출발하면 첫 station-passed 대상은 "다음 역"이지 origin 자체가 아님. lock 없는 trip
  // (lockless)에는 영향 X — 그 케이스는 'gate-origin-hop-lockless'가 담당.
  | 'gate-passed-event-on-lock-origin'
  // #1012 (H5) — useStationAlarm hydration state machine 각 phase 진입 stamp.
  // pre-hydrate → hydrating → storage-synced → ready 4단계. 'ready' 전 phase에서는
  // 모든 phase 알람 발사가 보류된다. transition 한 번에 1엔트리 적재 — 운영에서 phase
  // 도달 시점·체류 시간 분포 측정.
  | 'hydration-pre-hydrate'
  | 'hydration-hydrating'
  | 'hydration-storage-synced'
  | 'hydration-ready'
  // #918 A3 PR2 (#729 흡수) → #2089 — safety-net(구 3종 통합) 사전 예약 알람 fire-time 재검증 실패.
  //   'revalidate-no-trip': tripStart 미존재(이미 종료된 trip의 잔여 발화).
  //   'revalidate-trip-token-mismatch' (#2089): 예약 시점 tripToken과 현재 ACTIVE_TRIP_KEY 불일치
  //     (구 'revalidate-route-sig-mismatch'의 대체 — route-sig staleness 하드닝은 폐기되고
  //     tripToken 직접 비교로 대체됨. 2026-07-31 매트릭스 "route-sig staleness: trip 재등록 시
  //     재예약으로 대체 가능").
  //   'revalidate-route-missing' (#2089 리뷰 P3(2)): route/destination storage 파싱 실패
  //     (trip-token-mismatch와 원인이 다름 — trip 자체는 맞는데 route 정보가 없는 케이스라
  //     별도 라벨로 분리해 진단 가능성 확보).
  //   'revalidate-waypoint-mismatch': 파싱된 stationName이 현재 route waypoint에 없음.
  //   'revalidate-position-mismatch' (#1704): fire 대상 stationName이 사용자 currentStation보다
  //     N hop(POSITION_MISMATCH_HOP_THRESHOLD=5) 이상 미래라 fire 시점이 도래하지 않은 잔여 발화.
  //     2026-06-23 사용자 trip evidence: 14:04 신촌(2-018) trip 중 종로3가/합정/충정로 3건 BG misfire,
  //     14:18 합정 trip 등록 직후 공덕/군자 2건 BG misfire — 모두 routeSig/waypoint pass인데 사용자
  //     위치가 fire 대상보다 한참 뒤. 기존 게이트가 사용자 위치를 검사하지 않아 OS DATE trigger
  //     도달 시 그냥 fire. backend SSoT mirror + sticky station fallback으로 위치 결정.
  | 'revalidate-no-trip'
  | 'revalidate-trip-token-mismatch'
  | 'revalidate-route-missing'
  | 'revalidate-waypoint-mismatch'
  | 'revalidate-position-mismatch'
  // #918 — stationPrescheduler(OS 사전예약 "매역" 채널) fire-time 재검증 전용 reason.
  // sleepMode가 그 사이 켜지면 safetyNetScheduler 전담으로 정책이 넘어가므로 잔여 발화 suppress.
  | 'revalidate-sleep-mode-on'
  // #1167 — boardingPrompt [탑승] 응답 → arvlCd 우선순위 autoLock 결과.
  //   'autolock-success': arvlCd 우선순위로 1대 확정 → createLock 성공.
  //   'autolock-no-trip': destinationId null (사용자 trip 종료 후 늦은 탭).
  //   'autolock-arrivals-empty': fetchArrivalsForStation null/no candidates.
  //   'autolock-ambiguity': 같은 priority 후보 2+ → manual fallback.
  //   'autolock-station-lookup': originStation/line 매칭 실패.
  //   'autolock-lock-failed': createLock 예외 (저장/네트워크 등) → manual fallback.
  //   'autolock-fallback-pending': #2407 root fix — train 확정 실패해도 pending trainCode로 lock 생성.
  //   'fallback-skipped-position-contradiction': #2408 위험1 guard — fresh BG_LAST_STATION이
  //     payload.line과 모순(다른 노선에 위치)돼 stale prompt로 판단, pending fallback lock을 skip.
  //   'autolock-direction-unresolved': #2696 — payload.destinationDirection 미해결(undefined).
  //     isBoardableCandidate가 후보 전체를 무효화해 항상 pending fallback으로 이어진다
  //     (2026-09-17 8387 반대방향 오채택 재발 방지 — 양방향 병합 대신 명시적 실패 신호).
  | 'autolock-success'
  | 'autolock-no-trip'
  | 'autolock-arrivals-empty'
  | 'autolock-ambiguity'
  | 'autolock-fallback-pending'
  | 'fallback-skipped-position-contradiction'
  | 'autolock-station-lookup'
  | 'autolock-lock-failed'
  | 'autolock-direction-unresolved'
  // #1170 — boarding-prompt 사용자 응답 측정. 9단 게이트 통과 후 발사된 prompt에 대한 응답.
  //   'response-boarded': [탑승] 또는 default 탭 액션.
  //   'response-dismissed': [미탑승] 또는 dismiss.
  | 'response-boarded'
  | 'response-dismissed'
  // #1357 (S1) — preschedule 진입 시 motion=stationary 확정으로 사전예약 schedule을 skip한 경우.
  // boardingLock/lockless 양쪽 path 공통. OS scheduleNotificationAsync 0회로 정적 trip 시작의
  // 첫 banner 발사를 차단한다. share dump에서 'schedule-skipped-motion-stationary' 카운트로 추적.
  | 'schedule-skipped-motion-stationary'
  // #1399 — backend가 push에 stamp한 tripToken이 device ACTIVE_TRIP_KEY와 mismatch.
  // 좀비 알림 cleanup: trip 종료 후 늦게 도착한 stale silent push 발사 차단(S8 14:19 회귀).
  | 'trip-token-mismatch'
  // #1573 (T10) — SSoT mirror staleness 게이트(realtime.ts BACKEND_SSOT_STALE_BLOCK_*).
  //   'gate-stale-alarm-blocked' : mirror.lastAdvanceAt가 5분+ 지난 채 알람 fire 시도.
  //   'gate-stale-notify-blocked': 30분+ stale에서 banner/LA/widget notify 시도.
  | 'gate-stale-alarm-blocked'
  | 'gate-stale-notify-blocked'
  // #1573 (T10) — trip lifecycle 단계적 backstop.
  //   'trip-lifecycle-silence'        : 6h~9h 잔존 trip의 alarm/notify silence 진입.
  //   'trip-lifecycle-force-ended'    : 9h+ 잔존 trip 강제 종료 (runTripBoundCleanups + sentinel).
  | 'trip-lifecycle-silence'
  | 'trip-lifecycle-force-ended'
  // #2043 (β 옵션) — device self-contained 자동종료 3-signal fusion 발화 stamp.
  // silent push miss + 9h+ 만 유일 backup이던 기존 backstop을 device 신호로 확장.
  //   'trip-device-self-end-fusion-destination': fusion nearestStation === destination + 강 confidence 30s 지속.
  //   'trip-device-self-end-arc-completion'   : routeProgress arc ≥ 0.95 + stationary 60s 지속.
  //   'trip-device-self-end-eta-backstop'     : elapsed > expectedEta × 2 + stationary 5분 지속.
  // source='lifecycle-backstop'로 적재해 FIRED_ALARM_SOURCES에서 자동으로 fire 분모 제외
  // (측정/진단 stamp이지 사용자 노출 알람 아님). backend timeout signal은 4-way 편집 충돌
  // 회피 위해 후속 이슈로 분리 — 초기 스코프 3-signal.
  | 'trip-device-self-end-fusion-destination'
  | 'trip-device-self-end-arc-completion'
  | 'trip-device-self-end-eta-backstop'
  // #1572 (T9, ADR-017) — device fire path SSoT 게이트 차단 사유.
  //   'gate-alarm-already-decided' : backend mirror.alarmEvents에 같은 alarmId가 이미 있어 fire 차단(X2).
  //   'gate-station-already-passed': backend mirror.passedStations/alarmEvents에 같은 stationId가
  //                                  이미 station-passed/imminent로 결정돼 fire 차단(X1/X6).
  // 두 사유 모두 5 fire path(A~E) 어디서든 같은 reason으로 적재 — DebugModal Counters section에서
  // 단일 분포로 시각화.
  | 'gate-alarm-already-decided'
  | 'gate-station-already-passed'
  // #1616 (R8a) — lockless trip + route 활성 시 trackTrainProgress가 estimateArcStationsFromRoute로
  // 추정된 arcStations에 의해 backward jump candidate를 reject한 경우. boardingLock 없으면 forward-only
  // 가드가 OFF였던 기존 동작과 다르게 보수적 안전망 — R2 lockless time-integration cascade(backward
  // jump 허용) 차단. 1주 production 측정: false reject 빈도 + 사용자 trip V1 회복 evidence.
  | 'lockless-forward-only-block'
  // #1621 (Phase B) — V1 자동 측정 신호: UI currentStation(useFusedNearestStation.result.station.id)이
  // backend SSoT mirror(currentStationId)와 일치하지 않을 때 적재. mismatch는 lockless 회복 path
  // (Stage 1/2/3 누적) 효과를 직접 측정 — 1주 production 카운트 ≪ baseline trip 수면 V1 회복 신호.
  // dedup 1분 윈도우 + (ui, ssot) 쌍 키 — 같은 mismatch가 폴링 cycle마다 반복 적재되는 회귀 차단.
  | 'v1-mismatch'
  // #1628/#1902 — fusion candidate distance/line reject의 alarmLog mirror('candidate-distance-reject'
  // / 'candidate-line-reject')는 #2618에서 삭제됐다. candidateRejectBuffer(표시 전담, 별도 ring)만
  // 유지 — DebugModal 'reject:candidate-*' 표시는 그쪽으로 단일화.
  // #1628 — R11 cross-trip mirror skip(PR #1613) 차단 1건. 같은 site에서 burst 발사하는 race 케이스를
  // 차단하기 위해 5s 윈도우 burst dedup 적용.
  | 'cross-trip-mirror-skip'
  // #1643 — trip-scoped cross-category recent fire 윈도우(TRIP_SCOPED_CROSS_CATEGORY_WINDOW_MS=5s)
  // 안에서 phase ↔ station-passed가 다른 station에 즉시 cascade로 발사되는 회귀 차단(2026-06-19
  // 15:37 이수-사당, 2026-06-20 12:31 어대-군자-성수). 기존 'dedup-station-unified'(같은 station 30s
  // 윈도우)와 분리해 trip-scoped cross-station cascade를 독립 카운트.
  | 'dedup-cross-category-recent'
  // #1656 — phase↔phase cross-station 즉시 cascade 윈도우(PHASE_TO_PHASE_CROSS_STATION_WINDOW_MS=3s)
  // 안에서 다른 station에 두 phase 알람(transfer + destination 또는 역방향)이 leg 전환 race로
  // 연이어 발사되는 회귀 차단(2026-06-20 12:32 건대+성수, 2026-06-19 15:37 이수+사당).
  | 'dedup-phase-to-phase'
  // #1816 (paradigm shift Phase 1 보강) — lockless trip + 사용자 명시 의향 없음 시 FG device fire 차단.
  // lock=null + boardingPrompt 미응답 + BoardingTrainList 미탭 = 사용자가 열차 선택 의향을 밝히지 않은 상태.
  // 이 상태에서 FG fg/fg-phase/subsurface 3 path가 역 통과·환승·도착 알람을 발사하던 회귀 차단.
  // lock 활성(lock !== null) trip은 fire 허용 — 사용자 명시 의향 = lock 동급 (ADR-010 §1, ADR-014 §B3).
  | 'lockless-no-user-intent'
  // #1844 (Phase 6.1 Sub-step 5) — cold start 선택 역과 진행 중 신호 mismatch 감지.
  // useStationMismatchDetector가 3회 연속 불일치 확인 시 적재. expectedStationAtFire 슬롯에
  // reason 문자열(route-diverged / line-mismatch / environment-mismatch) stamp.
  // 1주 production 빈도 측정 — `/admin/alarm-log-stats` reason='cold-start-mismatch' 카운트.
  | 'cold-start-mismatch'
  // #1901/#1900 (RC-7/RC-10a) — channel-agnostic station dedup 차단 1건.
  // 같은 (destinationId, stationName)이 CHANNEL_AGNOSTIC_DEDUP_WINDOW_MS(8분) 안에 어떤
  // channel/category로든 이미 fire됐을 때 후속 발사 차단(2026-06-26 trip-3 동대문역사문화공원
  // 8분 차 cross-channel 중복 회귀). 기존 'dedup-station-unified'(30s, cross-category 한정)는
  // phase↔SP만 dedup해 silent state push + LA dirty update 같은 cross-channel 중복을 통과
  // 시켰음. burst dedup으로 같은 (source, stationName) 반복 로그는 1건만 적재.
  | 'dedup-channel-agnostic'
  // #1893 (RC-17) — trip 경계에서 firedAlarmsRef in-memory Set이 reset된 1건. 같은 destinationId
  // 로 trip 재시작 시 BG가 storage(FIRED_ALARMS_KEY)는 비웠지만 FG React useRef는 이전 trip의
  // fired key를 유지해 새 trip의 첫 fire가 dedup으로 차단되거나 dump가 cross-trip carry-over로
  // 오염되던 회귀(2026-06-26 T4 dump에 T3 fired 2건 carry-over evidence). tripStartedAt 변경
  // detection을 기준으로 1회 적재 — 운영에서 trip 경계 reset 적중 횟수 측정.
  | 'fired-alarms-trip-boundary-reset'
  // #1984 (Phase 1-4, ADR-022 B3) — client 채널 통합 fire ledger가 catch한 재발사 1건.
  // Phase ETA + API imminent 두 useEffect가 같은 초에 동일 (station+line+kind+phase) 조합으로
  // dispatch 시도한 케이스를 sync entry-guard로 차단. evidence: 2026-07-01 08:32:09 fg fired
  // station-passed 성수 2건. `isSimpleArchEnabled()` ON (env=true / KV=on) 상태에서만 발생
  // — flag OFF 시 unified gate 는 dead code.
  | 'dedup-simple-arch-fire-once'
  // #2064 (Phase 1-device) — 매역 알림이 backend visible push 단일 채널로 전환됨에 따라
  // silent push kind(transfer/destination/intermediate)가 도달해도 device는 더 이상 로컬
  // 알림을 발사하지 않는다. 전환기 구버전 backend가 여전히 이 kind를 보내는 경우를 대비한
  // no-op 처리 1건 적재 — 상태 sync(lock-release/widget/LA)는 정상 진행.
  | 'legacy-station-kind-ignored'
  // #2114 (2026-08-03 건대 트립 종료 RCA) — trip-ended sentinel이 현재 활성 trip보다 이전
  // trip의 것으로 판정(isTripEndedSentinelStale)돼 reset을 skip하고 폐기한 1건. sentinel만
  // clear하고 store/storage는 유지 — 밤샘 trip force-end 직후 등록된 새 trip이 FG 재진입
  // 시 통째로 사라지는 회귀 차단. source='lifecycle-backstop'로 적재해 fire 분모 제외 유지.
  | 'trip-sentinel-stale-discarded'
  // #2120 (#2114 근본 수리 Phase 2) — trip-ended push의 corrId가 device 현재 corrId와
  // 불일치해 cleanup 전체를 skip한 1건. tripToken(기기 고정)만으로는 못 막는 인스턴스 race
  // (backend 자동종료 push in-flight 중 device 재등록) 차단 evidence.
  | 'trip-ended-corr-mismatch'
  // #2178 — pull 기반 trip 死 backstop이 backend `status: 'ended'` 명시 응답으로 death를
  // 확정하고 cleanup을 수행한 1건. silentPushTask 처리 말미(trip 신원 불일치/접촉 staleness)
  // 또는 BG location tick(저빈도 쿨다운) 두 진입점 공통 reason — source='lifecycle-backstop'로
  // 적재해 기존 backstop 계열과 같은 분포로 관측한다. 404/410(trip 부재)은 death 확정이
  // 아니므로 별도 reason 없이 무동작(ADR-010, false positive는 miss와 동급).
  | 'trip-dead-pull-detected'
  // #2243 (ADR-029 Phase 1, G6) — push 계약 unknown-kind skew 처리 결과.
  //   'push-contract-skew-station-fallback-fired': station-shaped(nextWaypoint 보유) payload가
  //     STATION_WAYPOINT_KINDS 밖의 kind를 실었을 때, drop 대신 generic imminent fallback을
  //     발사한 1건. `pushContract.UNKNOWN_KIND_POLICY.stationLike` 정책 적용 결과.
  //   'push-contract-skew-control-fail-closed': control-shaped(nextWaypoint 없음) payload가
  //     CONTROL_PUSH_KINDS 밖의 kind를 실었을 때 거부(발사 없음)한 1건.
  //     `pushContract.UNKNOWN_KIND_POLICY.controlLike` 정책 적용 결과.
  | 'push-contract-skew-station-fallback-fired'
  | 'push-contract-skew-control-fail-closed'
  // #2243 (ADR-029 Phase 1, G2) — kind는 알려진 값인데 그 아래 값(phase/etaSeconds 등)이 도메인
  // semantics를 벗어난 drift(NaN etaSeconds, 상한 초과, 알 수 없는 phase 문자열 등)를 경계에서
  // 포착해 적재. 처리 자체는 기존과 동일하게 skip(발사 안 함) — 관측만 추가.
  | 'push-contract-skew-value-drift'
  // #2253 (ADR-029 Phase 5, G1) — backend가 device보다 앞선 `contractVersion`을 stamp한 payload를
  // 수신한 1건(런타임 버전 스큐). P1 G6 fail-open 정책 재사용 — 발사는 막지 않는다(기존 kind 처리가
  // 이 skip과 별개로 정상 진행), 이 reason은 순수 관측용.
  | 'push-contract-skew-version-old'
  // #2293 (Part of #2285 결정 ①+③) — "일시정지"(navigationActive=false && destination 존재)
  // 상태가 PAUSE_AUTO_END_MS(15분) 경과해 자동 종료된 1건. FG useCountdown 만료 /
  // cold-start rehydration backstop 두 진입점 공통 reason — source='lifecycle-backstop'로
  // 적재해 기존 backstop 계열과 같은 분포로 관측(fire 분모 제외 유지).
  | 'trip-paused-auto-ended'
  // PR-2 — backend 404/410 자가 종료(B 최소판). 종료 시 fired, 유예 시 suppressed + 사유별 reason.
  | 'trip-gone-self-end'
  | 'trip-gone-defer-young'
  | 'trip-gone-defer-lock'
  | 'trip-gone-defer-alarm'
  // #3143 — backend status='ended'/trip-ended push도 미발사 도착 OS 알람이 있으면 cleanup을 유예(gone과 동일 가드).
  | 'trip-ended-defer-alarm'
  // #2687 — LA fallback 알림 content dedup 적중. 직전 발사와 (title, body)가 완전히 동일해
  // 재예약을 건너뛴 경우. 시간 기반이 아닌 내용 동일성 기준 — 내용이 바뀌면 즉시 재적재된다.
  | 'dedup-la-fallback-content'
  // #2688 — early phase 출발 확인 게이트(evaluateAlarmPhase heldOut) 적중. 승차역을 아직
  // 벗어나지 않은 상태(`departed===false`)에서 remainingStops<=1(early 조건)이 만족돼도 발사를
  // 보류한 1건. 억제(dedup류)와 달리 영구 소멸이 아니다 — 출발이 확인되면 다음 tick에 동일
  // 조건으로 그대로 발사된다(2026-09-17 성수→뚝섬 40초 오발사 evidence 회귀 방지).
  | 'gate-not-departed'
  // #2686 — backend SSoT mirror가 경로를 거스르는 표시(되감김)를 시도해 거부된 1건의 reason.
  | 'backend-ssot-route-regression'
  // #3177 — 저장 경로 stationId 마이그레이션 실패(환승역/목적지 id 조회 불가) → 경로를 null로 취급.
  | 'route-migration-failed'
  // #3177 — 하차문 좌/우: event.stationId가 없거나 stations.json에 없어 안내 생략(이름 대체 조회 금지, ADR-010).
  | 'exit-side-unknown-station-id'
  // #2709 — lock-sync-delivery(outcome='suppressed') 전용. 좋은 GPS fix도, lock의
  // boardingStationId station lookup도 실패해 backend에 보낼 observedStationName 앵커가
  // 전혀 없는 경우 — 시도 자체가 불가능해 attempt/success 어느 쪽도 적재되지 않는다.
  | 'lock-sync-blocked-no-anchor'
  // #3222 PR-0b — lock-sync-delivery(outcome='suppressed') 전용. 현재역은 있으나 GPS 정확도
  // 게이트 탈락(lock 신원 fallback도 없음)으로 backend sync를 보내지 않은 관측역 변경 전이 1건.
  | 'low-accuracy'
  // #2728 (ADR-039 §5 3단계) — lock 활성 trip의 destination phase ETA 산출 출처 관측.
  //   'eta-source-train-feed'  : Seoul 열차 피드(trainCode 일치 arrivalSeconds)를 사용(1순위).
  //   'eta-source-gps-fallback': 피드 매칭 실패(장애/미도달/미확정)로 GPS 거리 계산으로 강등.
  // 순수 관측 — 값 자체는 evaluateAlarmPhase 입력(etaSeconds)에 어느 쪽이든 그대로 전달되며
  // 발사 판정 로직은 변경하지 않는다.
  | 'eta-source-train-feed'
  | 'eta-source-gps-fallback'
  // #2728 (ADR-039 §5 4단계) — lock 활성 trip에서 GPS 기반 발사 게이트가 발사를 막지 않고
  // 통과시킨(예외 처리한) 1건 관측. 순수 관측(outcome='received') — 발사를 억제하지 않는다.
  //   'gate-phase-accuracy-lock-exempt'        : accuracyMeters 불량이었지만 lock 활성이라 통과.
  //   'gate-phase-time-integration-lock-exempt': fusionSource 약(gps/route-progress)이었지만
  //                                               lock 활성이라 통과(fusionSource 명시 전달 시에만 —
  //                                               #1817 legacy fallback 경로(estimatorIsTimeIntegration
  //                                               단독)는 예외 대상이 아니다, useStationAlarm.ts 참고).
  //   'movement-low-accuracy-lock-exempt'      : movementGate.ts의 low-accuracy 판정이었지만
  //                                               lock 활성이라 통과. movementGate.ts 판정 로직 자체는
  //                                               불변 — 호출부(destination/transfer phase 발사 2곳)에서만 예외.
  | 'gate-phase-accuracy-lock-exempt'
  | 'gate-phase-time-integration-lock-exempt'
  | 'movement-low-accuracy-lock-exempt'
  // #2768 — LA mirror sync 3개 skip 사이트 discriminator. liveActivityMirrorSync.ts 순서대로:
  //   'la-mirror-skip-dismissed'         : LA dismiss sentinel(#926) 활성.
  //   'la-mirror-skip-gps-writer-recent' : GPS writer가 arbitration 창 내에 최근 씀 — mirror 양보.
  //   'la-mirror-skip-no-active-la'      : update-only 가드 — 활성 LA 없음(create 안 함).
  //   'la-mirror-skip-backend-authority' : backend가 LA를 갱신 중(#2735 PR-4) — device 쓰기 양보.
  | 'la-mirror-skip-dismissed'
  | 'la-mirror-skip-gps-writer-recent'
  | 'la-mirror-skip-no-active-la'
  | 'la-mirror-skip-backend-authority'
  // #2735 PR-1 — source='la-write'(writer별)·'la-refresh-decision'(반환 지점별) reason.
  | `la-write-${LaWriterId}`
  | `la-decision-${LaRefreshDecision}`
  // #2768 — backend SSoT mirror 단조성 가드(persistBackendSsotMirror) stale-skip 2 분기.
  //   'ssot-mirror-stale-skip-lastadvance' : incoming.lastAdvanceAt < existing.lastAdvanceAt.
  //   'ssot-mirror-stale-skip-tiebreak'    : lastAdvanceAt 동률 + incoming.sentAt < existing.sentAt.
  | 'ssot-mirror-stale-skip-lastadvance'
  | 'ssot-mirror-stale-skip-tiebreak'
  // #2814 — PENDING lock(auto-lock fallback으로 실 trainCode 미해결) station-passed 억제.
  // lock !== null이라 'lockless-no-user-intent'(isLocklessNoUserIntent = !lock && ...) 조건을
  // 통과해버려 estimate(GPS 동결) 기반 오발사가 발생(2026-09-27 용마산→사가정 실측).
  // 실 trainCode 해결 전까지는 infoModeEnabled여도 억제 — "명시 의향 = lock 동급"과 별개로
  // 열차 자체가 미해결이면 어느 역인지 신뢰할 수 없다.
  | 'lockless-pending-unresolved';

/**
 * #2770 code review 6번 — LA mirror skip 3-사유 유니온이 AlarmLogReason 본체/tracker
 * 변수/함수 파라미터 3곳에 리터럴로 중복되지 않도록 named alias 하나로 파생한다.
 * `AlarmLogReason`에 `la-mirror-skip-*` 사유가 추가/제거되면 이 alias가 자동 반영.
 */
export type LiveActivityMirrorSkipReason = Extract<AlarmLogReason, `la-mirror-skip-${string}`>;

export type AlarmLogKind = 'destination' | 'transfer' | 'station-passed';
export type AlarmLogDirection = 'up' | 'down';
// imminent 발사 신호 출처. 'eta'는 ETA 임계 기반 발사. early phase 등 imminent 외 발사에선 미설정.
// #2767 — 'api'(도착정보 arrivalCode 단독 신호, #396 유래) 발사 경로는 writer 0건 dead code로
// 삭제됨. 과거 실기기 alarmLog에는 trigger:'api' 기록이 남아있을 수 있으나(문자열로만 보존,
// 재검증 대상 아님) 신규 발사는 더 이상 'api'를 생산하지 않아 타입에서도 제거한다.
export type AlarmLogTrigger = 'eta';

export interface AlarmLogLocation {
  lat: number;
  lng: number;
  accuracy: number | null;
  ageMs: number;
}

/**
 * 사전 예약 알람에 첨부되는 컨텍스트 stamp (#372).
 * "이 알람이 어떤 입력값으로 산출됐는가?"를 발사 시점 진단 없이도 알 수 있게 한다.
 *
 * 모든 필드는 null 허용 — caller가 모르면 그대로 null. (예: silent push BG는
 * 방향/trainCode를 모른다.)
 *
 * 시점 주의:
 *   - 사전 예약 알람은 expo-notifications OS 레벨로 발사되므로 fire-time hook이 없다.
 *   - 따라서 `actualLastNotifiedStation`은 발사 시점 값이 아닌 **예약 시점 스냅샷**이다.
 *   - 이름은 이슈 #372 스펙(`actualLastNotifiedStation`)을 유지하지만, 진단 시
 *     "예약 직후 알고 있던 가장 최신 위치"로 해석해야 한다.
 */
export interface AlarmLogStamp {
  direction: AlarmLogDirection | null;
  usedTrainCode: string | null;
  selectedArrivalSeconds: number | null;
  expectedStationAtFire: string | null;
  actualLastNotifiedStation: string | null;
}

export interface AlarmLogEntry {
  ts: number;
  source: AlarmLogSource;
  outcome: AlarmLogOutcome;
  reason?: AlarmLogReason;
  stationName?: string;
  kind?: AlarmLogKind;
  /**
   * #2231 — silent-push-received 엔트리 중 표준 station kind(station-passed/transfer/destination)로
   * 매핑되지 않는 discriminator를 device 관측용으로 보존한다.
   * - 'reschedule' / 'trip-ended': 알려진 non-station 제어 push (계약 스큐 아님).
   * - 그 외 문자열: backend가 보낸, device가 모르는 kind 원본 값 — 진짜 계약 스큐.
   */
  pushKindRaw?: string;
  phaseId?: AlarmPhaseId;
  location?: AlarmLogLocation;
  // #372 — 사전 예약 알람 stamp. 모두 optional (구버전/일부 caller 호환).
  direction?: AlarmLogDirection | null;
  usedTrainCode?: string | null;
  selectedArrivalSeconds?: number | null;
  expectedStationAtFire?: string | null;
  actualLastNotifiedStation?: string | null;
  // #478 — silent push 측정 인프라. silent-push-received 엔트리에서만 사용.
  // sentAt: 백엔드 발사 시점(payload), receivedAt: 클라 수신 시점.
  // 두 시각 차로 도달 지연 분포 측정.
  sentAt?: number;
  receivedAt?: number;
  /**
   * #2979 — OS가 알림을 **실제로 전달한** 시각(ms). `boarding-prompt` displayed 엔트리에서만
   * 사용한다. `ts`(적재 시각)와 분리해야 하는 이유: 트레이 drain은 앱이 다시 떴을 때 돌므로
   * `ts`는 "언제 셌는가"일 뿐이고, 앱이 죽어 있던 동안의 전달 시각을 알려주지 못했다.
   * 2026-10-13 실측에서 "28분에 또 탑승여부 알림이 왔다"와 "뚝섬에서 연속해서 왔다"를
   * 양쪽 로그로 전부 가릴 수 없던 직접 원인이다.
   *
   * 원본은 `Notification.date`(expo-notifications, iOS `timeIntervalSince1970` — **초 단위**)이므로
   * caller가 ms로 변환해 넘긴다.
   */
  deliveredAt?: number;
  // #396 — imminent phase 발사 trigger 출처. 미설정은 트리거 무관(early 등) 또는 구버전 로그.
  trigger?: AlarmLogTrigger;
  // #478 PR 1-2 — silent push 위치 게이트 결과.
  // silent-push-fired / silent-push-skipped 엔트리에서 사용.
  distanceM?: number;
  thresholdM?: number;
  locationSource?: 'cache' | 'fresh';
  locationAgeMs?: number;
  // #580: fg-hydrate 엔트리 — destinationId + 복원된 fired set 크기.
  destinationId?: string | null;
  firedAlarmsCount?: number;
  // #580 M4: fg-ref-mismatch 엔트리 — 예상 destinationId와 실제 refDestId 기록.
  refDestId?: string | null;
  // #1024 — burst inline counter. 같은 reason 연속 발생 시 count++ (새 entry 추가 대신).
  // 미설정이면 1로 해석 — 기존 entry와 완전 하위 호환.
  count?: number;
  // #1208 (Epic #1204 D2) — hop window 게이트 적재 시 진단 컨텍스트.
  // currentHopIndex = D1 estimator/fallback이 결정한 SSOT hop, candidateIndex = arc 위 candidate 위치.
  currentHopIndex?: number;
  candidateIndex?: number;
  // #3100 — companion fired 엔트리 전용: wire 칸(remainingStops)과 수신 시점 AppState(O5 측정).
  remainingStops?: number;
  appState?: string;
  // #3373 — companion fired 엔트리 전용: 기기 로컬 배너 게시 성공 여부(false = 진동/TTS만 울림, 배너 없음).
  bannerPosted?: boolean;
  // #2709 — lock-sync-delivery(outcome='fired') 전용. lock 생성(boardedAt) → backend 반영
  // 확인(POST /boarding-lock/sync 200 응답) 사이 경과 초. 전달 지연 실측 — 과거엔 ∞였으나
  // 관측조차 안 남던 사실 자체가 회귀 재발 시 재확인을 불가능하게 했다(#2709 요구사항 7).
  delaySeconds?: number;
}

/**
 * #2284 — fired-only 독립 영속 링버퍼 entry.
 *
 * `alarmLog`(200-cap, 모든 outcome/source 혼합)는 suppressed/received burst가 몰리면
 * 이전 fired 기록을 rotate로 밀어낸다(2026-08-11 덤프: 07:38:28 이전 fired 소실).
 * DebugModal의 "Notifications fired" 파생값(`logs.filter(outcome==='fired')`)이 이 절단을
 * 그대로 상속해 "실알람 0건" 오판을 낳았다 — 별도 key/cap으로 분리해 alarmLog rotate와
 * 무관하게 보존한다.
 *
 * `line`은 stationName → 데이터 기반 최근접 노선 조회(`findLineByStationName`)로 채운다.
 * AlarmEvent 자체에 line 필드가 없어 발사 시점 정확한 노선을 항상 보장하지 못하지만(동명이역
 * 등 ambiguous 케이스는 null), 진단 목적에는 충분하다.
 */
export interface FiredAlarmLogEntry {
  ts: number;
  kind: AlarmLogKind | 'unknown';
  station: string;
  line: string | null;
  channel: AlarmLogSource;
}

// #2284 — 별 ring cap. alarmLog(200)와 무관 — fired만 담으므로 훨씬 적은 cap으로 충분.
export const FIRED_ALARM_LOG_BUFFER_SIZE = 100;

const logger = createLogger('AlarmLog');

// ── 적재 helper ──
// 호출자는 `void log*(...)` 한 줄로 적재한다. ts/source/outcome 등 필드는
// helper가 채운다 — 호출부에서 누락하거나 잘못 채우는 사고를 차단.
// 모든 helper는 fire-and-forget: 실패해도 후속 정합성에 영향 없음(이미 swallow).

export function logFiredAlarm(
  source: AlarmLogSource,
  event: AlarmEvent,
  trigger?: AlarmLogTrigger,
): void {
  appendAlarmLog({
    ts: Date.now(),
    source,
    outcome: 'fired',
    stationName: event.stationName,
    kind: event.type,
    phaseId: event.phaseId,
    trigger,
  });
  // #2309 — destination imminent 발사는 fusion이 arrival을 확인(진입/도착 감지)해야만 나가는
  // 신호다(useStationAlarm.ts `isImminentByArrivalCode` / stationPipeline.ts 동일 phase 게이트).
  // 즉 이 fire 자체가 "정확했다"는 객관적 ground truth. 발사 직후 사용자가 바로 trip을 종료하면
  // (안내 종료 → user-delete) 수동 정답지 prompt가 완료되지 못해 miss로 self-report되는 왜곡이
  // 있었다 — trip 종료 시 이 flag를 소비해 수동 응답 없이 즉시 accurate로 확정한다
  // (triggerTripGroundTruthPrompt 참고).
  if (event.type === 'destination' && event.phaseId === 'imminent') {
    accurateDestinationFired = true;
  }
}

// #2309 — 직전 destination imminent 발사가 fusion arrival-confirmed였는지 나타내는 in-memory
// flag. trip 1개당 활성 trip은 항상 최대 1개라 corrId 매칭 없이도 안전 — trip 종료 시
// `consumeAccurateDestinationFire`가 읽고 즉시 리셋해 다음 trip으로 새지 않는다. 다른 in-memory
// ledger(`fireAlarmOnce`)와 동일하게 AsyncStorage roundtrip 없이 앱 lifetime 동안만 유지.
let accurateDestinationFired = false;

/**
 * #2309 — pending 상태의 accurate destination fire flag를 읽고 즉시 리셋한다.
 * trip 종료 흐름(`triggerTripGroundTruthPrompt`)이 정답지 prompt를 enqueue하기 직전 1회 호출.
 */
export function consumeAccurateDestinationFire(): boolean {
  const value = accurateDestinationFired;
  accurateDestinationFired = false;
  return value;
}

export function _resetAccurateDestinationFireForTests(): void {
  accurateDestinationFired = false;
}

/**
 * #2122 (FG 보조 발사) — station-passed 로컬 발사 stamp.
 * `logFiredAlarm`은 `AlarmEvent`(destination/transfer 전용, phaseId 필수)를 받는데
 * station-passed는 phase 개념이 없어 재사용 대신 전용 helper로 kind 고정.
 * DebugModal Alarm log `fg / fired` + `/admin/alarm-log-stats` `sources.fg`가 이 stamp를 관측한다.
 */
export function logFiredStationPassed(source: AlarmLogSource, stationName: string): void {
  appendAlarmLog({
    ts: Date.now(),
    source,
    outcome: 'fired',
    stationName,
    kind: 'station-passed',
  });
}

/**
 * 사전 예약(BG) 알람 1건의 stamp 컨텍스트를 적재한다 (#372).
 * source는 항상 'bg-scheduled', outcome은 'fired'(사전 예약된 발사 예정 기록).
 * 발사 자체는 expo-notifications가 처리하므로 별도 fire-time 로그는 없다.
 */
export function logScheduledAlarm(event: AlarmEvent, stamp: AlarmLogStamp): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'bg-scheduled',
    outcome: 'fired',
    stationName: event.stationName,
    kind: event.type,
    phaseId: event.phaseId,
    direction: stamp.direction,
    usedTrainCode: stamp.usedTrainCode,
    selectedArrivalSeconds: stamp.selectedArrivalSeconds,
    expectedStationAtFire: stamp.expectedStationAtFire,
    actualLastNotifiedStation: stamp.actualLastNotifiedStation,
  });
}

/**
 * #1515 — cross-category station-level dedup 적중 1건 적재.
 *
 * 같은 (destinationId, stationName)이 CROSS_CATEGORY_DEDUP_WINDOW_MS 안에 fire된 station에
 * destination/transfer/station-passed 어느 카테고리든 후속 발사를 차단한 케이스.
 * burst dedup 윈도우로 같은 (source, stationName) 반복 로그는 1건만 적재.
 */
export function logSuppressedCrossCategoryDedup(input: {
  source: AlarmLogSource;
  stationName: string;
  kind: AlarmLogKind;
  phaseId?: AlarmPhaseId;
}): void {
  if (isBurstDuplicate('dedup-station-unified', input.stationName)) return;
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'dedup-station-unified',
    stationName: input.stationName,
    kind: input.kind,
    phaseId: input.phaseId,
  });
}

/**
 * #1643 — trip-scoped cross-category cascade 차단 1건 적재.
 *
 * 같은 trip(destinationId)에 직전 cross-category fire(phase ↔ station-passed)가 5s 윈도우 안에
 * 있을 때 다른 station 후속 발사를 차단한 케이스. 'dedup-station-unified'(같은 station 30s)와
 * 다른 신호 — station 무관 trip-wide 즉시 cascade(2026-06-19 15:37 이수-사당, 2026-06-20 12:31
 * 어대-군자-성수)를 잡는다.
 *
 * burst dedup 윈도우로 같은 (source, stationName) 반복 로그는 1건만 적재.
 */
export function logSuppressedCrossCategoryRecent(input: {
  source: AlarmLogSource;
  stationName: string;
  kind: AlarmLogKind;
  phaseId?: AlarmPhaseId;
}): void {
  if (isBurstDuplicate('dedup-cross-category-recent', input.stationName)) return;
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'dedup-cross-category-recent',
    stationName: input.stationName,
    kind: input.kind,
    phaseId: input.phaseId,
  });
}

/**
 * #1656 — phase↔phase cross-station cascade 차단 suppression 로그.
 * 같은 trip 안에서 다른 station에 transfer/destination phase가 3s 안에 연이어 fire될 때 차단.
 * 2026-06-20 12:32 어대 "곧 건대"+성수 도착 / 2026-06-19 15:37 이수+사당 회귀.
 *
 * burst dedup 윈도우로 같은 (source, stationName) 반복 로그는 1건만 적재.
 */
export function logSuppressedPhaseToPhaseDedup(input: {
  source: AlarmLogSource;
  stationName: string;
  kind: AlarmLogKind;
  phaseId?: AlarmPhaseId;
}): void {
  if (isBurstDuplicate('dedup-phase-to-phase', input.stationName)) return;
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'dedup-phase-to-phase',
    stationName: input.stationName,
    kind: input.kind,
    phaseId: input.phaseId,
  });
}

/**
 * #1901/#1900 (RC-7/RC-10a) — channel-agnostic station dedup 차단 1건 적재.
 *
 * 같은 (destinationId, stationName)이 CHANNEL_AGNOSTIC_DEDUP_WINDOW_MS(8분) 안에 channel/category
 * 무관 fire됐을 때 후속 발사를 차단한 case. 'dedup-station-unified'(30s, phase↔SP 한정)와 다른
 * 신호 — cross-channel(silent state push + LA dirty update) 중복 fire를 station 단위 8분 backstop
 * 으로 잡는다. 2026-06-26 trip-3 동대문역사문화공원 8분 차 fired 2건 evidence.
 *
 * burst dedup 윈도우로 같은 (source, stationName) 반복 로그는 1건만 적재.
 */
export function logSuppressedChannelAgnosticDedup(input: {
  source: AlarmLogSource;
  stationName: string;
  kind: AlarmLogKind;
  phaseId?: AlarmPhaseId;
}): void {
  if (isBurstDuplicate('dedup-channel-agnostic', input.stationName)) return;
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'dedup-channel-agnostic',
    stationName: input.stationName,
    kind: input.kind,
    phaseId: input.phaseId,
  });
}

/**
 * #1984 (Phase 1-4, ADR-022 B3) — client 채널 통합 fire ledger 차단 1건 적재.
 *
 * 같은 (stationName, line, kind, phase) 조합이 FIRE_ONCE_WINDOW_MS(30s) 안에 이미 fire된 상태
 * 에서 Phase ETA 또는 API imminent useEffect가 재발사를 시도한 case. sync entry-guard로 fire
 * callback 실행 자체를 차단 — 사용자 체감 "같은 초 2건" 회귀 근본 차단.
 *
 * `isSimpleArchEnabled()` ON (useStationAlarm) 상태에서만 발생. flag OFF 시 본 helper는 호출 X
 * (dead code). burst dedup으로 같은 (source, stationName) 반복 로그는 1건만 적재.
 */
export function logSuppressedFireAlarmOnce(input: {
  source: AlarmLogSource;
  stationName: string;
  kind: AlarmLogKind;
  phaseId?: AlarmPhaseId;
}): void {
  if (isBurstDuplicate('dedup-simple-arch-fire-once', input.stationName)) return;
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'dedup-simple-arch-fire-once',
    stationName: input.stationName,
    kind: input.kind,
    phaseId: input.phaseId,
  });
}

/**
 * #1893 (RC-17) — trip 경계 firedAlarmsRef in-memory Set reset 1건 적재.
 *
 * 같은 destinationId로 trip 재시작 detection 시점에 호출. 운영에서 trip 경계 reset 적중 횟수를
 * 측정 — backend trip-ended 신호 (storage clear) 대비 FG ref reset 1:1 매칭 확인용. burst dedup 미적용
 * (trip 경계는 trip당 1회만 적재되므로 자연 dedup).
 */
export function logFiredAlarmsTripBoundaryReset(input: {
  source: AlarmLogSource;
  destinationId: string;
  previousTripStartedAt: number | null;
  nextTripStartedAt: number;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'fired-alarms-trip-boundary-reset',
    destinationId: input.destinationId,
    // sentAt/receivedAt 슬롯을 재사용해 prev/next tripStartedAt epoch 보존 — DebugModal/admin
    // dashboard에서 trip 경계 시각 추적 가능.
    sentAt: input.previousTripStartedAt ?? undefined,
    receivedAt: input.nextTripStartedAt,
  });
}

export function logSuppressedDedupStation(source: AlarmLogSource, station: Station): void {
  // #2618 — 60s TTL(DEDUP_SUPPRESS_ENTRY_TTL_MS) 내 재발생은 drop 대신 count 증분
  // (appendOrIncrementDedupEntry). 키에 source 포함 — source 미포함 시 fg가 bg-scheduled의
  // dedup 로그를 가리는 교차 은폐(cross-source masking)가 발생한다(리뷰 지적).
  appendOrIncrementDedupEntry(
    `dedup-station|${source}|${station.name}`,
    DEDUP_SUPPRESS_ENTRY_TTL_MS,
    () => ({
      ts: Date.now(),
      source,
      outcome: 'suppressed',
      reason: 'dedup-station',
      stationName: station.name,
      kind: 'station-passed',
    }),
  );
}

/**
 * #580: useStationAlarm 하이드레이션 1회당 1엔트리. dedup race 진단용.
 *
 * 두 번째 fire 발생 시점 직전에 ref가 비워졌는지(=fired set이 비어있었는지) 직접 관찰한다.
 * 정상 동작: 하이드레이션 후 firedAlarmsCount는 이전 trip의 fired 누적치(>0)이거나 0(새 trip).
 * 회귀 패턴: fire 이후 destinationId 변동 없이 다시 0이 찍히면 storage write 손실/race 정황.
 */
export function logFiredAlarmsHydrate(destinationId: string | null, firedAlarmsCount: number): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'fg-hydrate',
    outcome: 'received',
    destinationId,
    firedAlarmsCount,
  });
}

/**
 * #580 M4: firedAlarmsRefDestIdRef mismatch 1건 적재.
 *
 * ETA/API imminent/FG arvlCd 3개 effect 진입 시 ref가 가리키는 destinationId(refDestId)가
 * 현재 destination.id(destinationId)와 다를 때 호출된다.
 *
 * 정상 동작: destination 전환 직후 hydration 완료 전에만 발생 → hydration 완료되면 소멸.
 * 회귀 패턴: 같은 destinationId에서 mismatch가 반복되면 hydration이 완료되지 않거나 ref가
 * 잘못 갱신되는 race 정황.
 *
 * in-memory time-window dedup (#626 패턴). ETA/API effect가 GPS fix마다 재실행되므로
 * dedup 없이는 hydration 창 동안 수백 건이 적재돼 ring buffer를 가득 채운다.
 * 같은 (destinationId, refDestId) 쌍이 DEDUP_LOG_WINDOW_MS 안에 재호출되면 drop.
 */
const lastRefMismatchTs = new Map<string, number>();

export function logRefMismatch(destinationId: string, refDestId: string | null): void {
  const now = Date.now();
  const key = `${destinationId}|${refDestId}`;
  const last = lastRefMismatchTs.get(key);
  if (last !== undefined && now - last < DEDUP_LOG_WINDOW_MS) return;
  lastRefMismatchTs.set(key, now);
  appendAlarmLog({
    ts: now,
    source: 'fg-ref-mismatch',
    outcome: 'suppressed',
    destinationId,
    refDestId,
  });
}

/** 테스트 전용 — refMismatch 윈도우 캐시 리셋. */
export function _resetRefMismatchWindowForTests(): void {
  lastRefMismatchTs.clear();
}

/**
 * #580: phase alarm dedup 적중 1건 적재. destination/transfer phase가 firedAlarms로
 * 이미 발화된 것을 evaluateAlarmPhase가 인지해 재발화하지 않을 때 호출.
 * 발사 횟수 vs dedup 횟수 비율로 dedup이 정상 동작 중인지 운영 데이터로 확인 가능.
 *
 * #626: in-memory time-window dedup. FG polling cycle이 매초 같은 phase를 평가해
 * dedup-alarm 로그가 alarmLog 버퍼를 채우는 회귀 차단 (alarmLog 46개 중 41개가 같은
 * 이벤트인 케이스 관측). 같은 (source/type/phaseId/stationName)이 윈도우 안에 재호출되면
 * drop — dedup이 동작 중인지 운영 신호는 첫 1건으로 충분.
 *
 * 키에 type 포함 — 환승역에서 같은 phaseId가 destination/transfer 두 type으로 동시
 * 평가될 때 한쪽이 다른 쪽을 silence하지 않게 (실제 firedAlarms도 type까지 구분함).
 *
 * #2618 — 24분 실측에서 dedup-alarm이 반복 적재돼 RCA 유효 이벤트를 밀어내는 것을 관측.
 * 전용 Map(옛 `lastDedupLogTs`)을 제거하고 60s TTL 내 재발생은 drop 대신 count 증분
 * (`appendOrIncrementDedupEntry`, 리뷰 fix) — 버퍼 점령은 억제하되 Suppress Reasons/
 * Counters 산출 로직(summarizeAlarmLogByReason/Counters)은 무변경, 관측 손실 없음.
 */
export const DEDUP_LOG_WINDOW_MS = 5_000;

export function logSuppressedDedupAlarm(
  source: AlarmLogSource,
  event: Pick<AlarmEvent, 'phaseId' | 'type' | 'stationName'>,
): void {
  appendOrIncrementDedupEntry(
    `dedup-alarm|${source}|${event.type}|${event.phaseId}|${event.stationName}`,
    DEDUP_SUPPRESS_ENTRY_TTL_MS,
    () => ({
      ts: Date.now(),
      source,
      outcome: 'suppressed',
      reason: 'dedup-alarm',
      stationName: event.stationName,
      kind: event.type,
      phaseId: event.phaseId,
    }),
  );
}

/** 테스트용 — 윈도우 캐시 리셋. #2618 이후 dedupEntryTrackers로 통합돼 그 clear를 위임한다. */
export function _resetDedupAlarmWindowForTests(): void {
  _resetDedupEntryTrackersForTests();
}

/**
 * #2687 — LA fallback 알림(iOS LA 비활성/예외, Android)이 실제로 재예약된 1건 적재.
 * `updateStationNotification`의 content dedup 통과 후에만 호출된다.
 */
export function logFiredLaFallbackNotification(stationName: string): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'la-fallback-notification',
    outcome: 'fired',
    stationName,
  });
}

/**
 * #2687 — LA fallback 알림 content dedup 적중(직전 발사와 (title, body) 동일)으로
 * 재예약을 건너뛴 1건. GPS 폴링마다 반복 억제되는 케이스가 흔해 dedup-alarm과 동일하게
 * 60s TTL 내 재발생은 drop 대신 count 증분(`appendOrIncrementDedupEntry`) — 억제가 계속
 * 관측되되 alarmLog 200-cap 버퍼를 점령하지 않는다.
 */
export function logSuppressedLaFallbackContentDedup(stationName: string): void {
  appendOrIncrementDedupEntry(
    `dedup-la-fallback-content|${stationName}`,
    DEDUP_SUPPRESS_ENTRY_TTL_MS,
    () => ({
      ts: Date.now(),
      source: 'la-fallback-notification',
      outcome: 'suppressed',
      reason: 'dedup-la-fallback-content',
      stationName,
    }),
  );
}

/**
 * #1023: burst-prone 5 reason (movement-* 3종 + dedup-station + movement-low-accuracy)용
 * in-memory time-window dedup.
 *
 * logSuppressedDedupAlarm과 동일한 DEDUP_LOG_WINDOW_MS / DEDUP_LOG_MAP_CAP 정책을 공유한다.
 * 키: `${reason}|${stationName}` — 같은 역의 같은 reason 반복 스팸 차단.
 * stationName까지 구분해야 역이 바뀌었을 때 첫 신호를 drop하지 않는다.
 */
const DEDUP_LOG_MAP_CAP = 64;

/**
 * #2618 — dedup-station / dedup-alarm 전용 억제 TTL. 24분 실측(bg-task-heartbeat 62건 +
 * dedup-station 38~51건)에서 5s 윈도우로는 여전히 alarmLog(200-cap)를 점령하는 것을 관측 —
 * 60s로 확장해 버퍼 엔트리 적재 빈도를 낮춘다. 카운터(summarizeAlarmLogByReason/Counters)
 * 산출 로직은 무변경 — 버퍼에 실제로 남는 엔트리 기준 그대로 집계한다.
 */
export const DEDUP_SUPPRESS_ENTRY_TTL_MS = 60_000;

const lastBurstSuppressTs = new Map<string, { ts: number; windowMs: number }>();

function sweepExpiredBurstEntries(now: number): void {
  if (lastBurstSuppressTs.size <= DEDUP_LOG_MAP_CAP) return;
  for (const [k, entry] of lastBurstSuppressTs) {
    if (now - entry.ts >= entry.windowMs) lastBurstSuppressTs.delete(k);
  }
}

// discriminator는 dedup key를 reason과 함께 구성하는 두 번째 차원 — 호출자는 station name이든
// site label('register'/'mismatch'/'launch')이든 자유롭게 사용한다 (#1628). 키 구성은
// `${reason}|${discriminator}` 단순 문자열 결합으로, 호출 간 의미 차이는 reason 단위로
// 격리되므로 같은 reason에서 일관된 차원만 쓰면 충돌하지 않는다.
//
// #2093 (B) — windowMs 옵션 파라미터. 기본은 DEDUP_LOG_WINDOW_MS(5s)지만 호출자가 더 긴
// 쿨다운(예: LOCK_ORIGIN_SUPPRESS_COOLDOWN_MS 30s)을 요구할 수 있어 per-entry windowMs를
// 함께 저장 — sweep도 entry별 windowMs 기준으로 만료 판정한다.
function isBurstDuplicate(
  reason: string,
  discriminator: string,
  windowMs: number = DEDUP_LOG_WINDOW_MS,
): boolean {
  const now = Date.now();
  const key = `${reason}|${discriminator}`;
  const last = lastBurstSuppressTs.get(key);
  if (last !== undefined && now - last.ts < last.windowMs) return true;
  lastBurstSuppressTs.set(key, { ts: now, windowMs });
  sweepExpiredBurstEntries(now);
  return false;
}

/** 테스트용 — burst dedup 윈도우 캐시 리셋. */
export function _resetBurstSuppressWindowForTests(): void {
  lastBurstSuppressTs.clear();
}

/**
 * #2618 (리뷰 fix) — dedup-station/dedup-alarm 전용: TTL 내 동일 키 재발생 시 drop 대신
 * count 증분.
 *
 * `appendAlarmLog`의 #1024 inline counter(직전 pendingEntry와 시그니처가 같으면 count++)는
 * flush 주기(최대 FLUSH_MAX_DELAY_MS=5s) 안에서만 동작한다. dedup-station/dedup-alarm은
 * 실측상 재발생 간격이 수십 초 단위라 대부분 flush 이후 도착 — isBurstDuplicate로 단순
 * drop하면 그 재발생은 Suppress Reasons/Counters 어디에도 반영되지 않고 사라진다(관측 손실).
 *
 * 이 helper는 (a) 아직 flush되지 않고 `pendingEntries`에 남아있으면 해당 entry를 in-place로
 * mutate(count++/ts 갱신) — flush 시 자연히 반영, (b) 이미 flush돼 storage에만 있으면
 * 최근 매칭 entry를 찾아 count/ts를 직접 patch한다(fire-and-forget, `flushInFlight`가 있으면
 * 먼저 대기해 같은 storage 키에 대한 RMW 충돌 가능성을 줄인다 — best-effort, 카운터 성격상
 * 완벽한 직렬화는 요구하지 않는다).
 */
interface DedupEntryMatch {
  source: AlarmLogSource;
  reason: AlarmLogReason;
  kind?: AlarmLogKind;
  phaseId?: AlarmPhaseId;
  stationName?: string;
}

function matchesDedupEntry(entry: AlarmLogEntry, match: DedupEntryMatch): boolean {
  return (
    entry.source === match.source &&
    entry.reason === match.reason &&
    entry.kind === match.kind &&
    entry.phaseId === match.phaseId &&
    entry.stationName === match.stationName
  );
}

async function incrementPersistedDedupEntry(match: DedupEntryMatch): Promise<void> {
  if (flushInFlight) await flushInFlight;
  try {
    const raw = await AsyncStorage.getItem(ALARM_LOG_KEY);
    if (!raw) return;
    const existing: AlarmLogEntry[] = safeParse(raw);
    for (let i = existing.length - 1; i >= 0; i--) {
      if (matchesDedupEntry(existing[i], match)) {
        existing[i].count = (existing[i].count ?? 1) + 1;
        existing[i].ts = Date.now();
        await AsyncStorage.setItem(ALARM_LOG_KEY, JSON.stringify(existing));
        return;
      }
    }
  } catch (e) {
    logger.error('suppress entry count 증분 실패:', e);
  }
}

const dedupEntryTrackers = new Map<string, { ts: number; match: DedupEntryMatch }>();

function appendOrIncrementDedupEntry(
  key: string,
  windowMs: number,
  buildEntry: () => AlarmLogEntry,
): void {
  const now = Date.now();
  const tracked = dedupEntryTrackers.get(key);
  // 창 anchor(tracked.ts)는 최초 발생 시각으로 고정 — isBurstDuplicate 원 시맨틱과 동일하게
  // 재발생마다 ts를 갱신(sliding window)하지 않는다. sliding이면 재발생이 끊이지 않는 한
  // 창이 영원히 만료되지 않아 60s 이후에도 새 entry가 생성되지 않는 회귀가 생긴다.
  if (tracked && now - tracked.ts < windowMs) {
    const pendingMatch = pendingEntries.find((e) => matchesDedupEntry(e, tracked.match));
    if (pendingMatch) {
      pendingMatch.count = (pendingMatch.count ?? 1) + 1;
      pendingMatch.ts = now;
    } else {
      void incrementPersistedDedupEntry(tracked.match);
    }
    return;
  }
  const entry = buildEntry();
  dedupEntryTrackers.set(key, {
    ts: now,
    match: {
      source: entry.source,
      // dedup-station/dedup-alarm 빌더는 항상 reason을 명시하므로 non-null 단언 없이 캐스팅.
      reason: entry.reason as AlarmLogReason,
      kind: entry.kind,
      phaseId: entry.phaseId,
      stationName: entry.stationName,
    },
  });
  appendAlarmLog(entry);
}

/** 테스트용 — dedupEntryTrackers 캐시 리셋. */
export function _resetDedupEntryTrackersForTests(): void {
  dedupEntryTrackers.clear();
}

/**
 * #1628/#1902 — fusion candidate distance/line reject의 alarmLog mirror(`logFusionCandidateDistanceReject`
 * / `logFusionCandidateLineReject`)는 #2618에서 삭제됐다. `/admin/alarm-log-stats` 소비자가
 * 없음이 확인돼(2026-09-14 감사) 이중 적재를 제거 — candidateRejectBuffer(표시 전담, 별도 ring)만
 * 유지한다. 호출부는 `src/features/nearest-station/hooks/useFusedNearestStation.ts`의
 * `pushCandidateRejectEntry` 호출만 남는다.
 */

/**
 * #1628 — R11 cross-trip mirror skip 1건 적재 (PR #1613 효과 측정).
 *
 * R11 차단 site 3곳:
 *   - 'register' : `useApnsTripRegistration.ts:361` (POST /trips 직전 mirror clear)
 *   - 'mismatch' : `silentPushTask.ts:779` (token mismatch 시 mirror write skip)
 *   - 'launch'   : `useLaunchTripReconciliation.ts:89` (active trip 없을 때 mirror clear)
 *
 * burst dedup: site 키 — 같은 site에서 5s 윈도우 안에 반복 차단되면 첫 1건만 적재.
 * 정상 trip 1건 (각 site별 1-3건).
 */
export function logCrossTripMirrorSkip(site: 'register' | 'mismatch' | 'launch'): void {
  if (isBurstDuplicate('cross-trip-mirror-skip', site)) return;
  const source: AlarmLogSource =
    site === 'register'
      ? 'cross-trip-mirror-register'
      : site === 'mismatch'
        ? 'cross-trip-mirror-mismatch'
        : 'cross-trip-mirror-launch';
  appendAlarmLog({
    ts: Date.now(),
    source,
    outcome: 'suppressed',
    reason: 'cross-trip-mirror-skip',
  });
}

/**
 * #2686 — backend SSoT mirror 채택이 경로 역행 가드(`isBackendSsotRouteRegression`)에 거부된
 * 1건 적재. 되감김이 재발해도 이 reason 분포(`backend-ssot-route-regression: N`)로 다음 라이드
 * dump에서 즉시 확인 가능하게 한다 — 기존에는 아무 계측도 없어 재발해도 추적 불가했다.
 *
 * burst dedup: (mirror station, device station) 쌍 키 — 같은 되감김 판정이 폴링 cycle마다
 * 반복 적재돼 alarmLog(200-cap)를 점령하는 것을 방지.
 */
export function logBackendSsotRouteRegressionReject(
  mirrorStationName: string,
  deviceStationName: string,
): void {
  const discriminator = `${mirrorStationName}|${deviceStationName}`;
  if (isBurstDuplicate('backend-ssot-route-regression', discriminator)) return;
  appendAlarmLog({
    ts: Date.now(),
    source: 'backend-ssot-route-regression',
    outcome: 'suppressed',
    reason: 'backend-ssot-route-regression',
    stationName: mirrorStationName,
  });
}

/**
 * #3177 — 저장 경로(ROUTE_KEY) stationId 마이그레이션 실패 1건 적재(`route-migration-failed`).
 * 호출 지점(위치 task/재예약/재검증)이 폴링마다 반복하므로 역명 단위 burst dedup.
 */
export function logStoredRouteMigrationFailed(stationName: string): void {
  if (isBurstDuplicate('route-migration-failed', stationName)) return;
  appendAlarmLog({
    ts: Date.now(),
    source: 'stored-route-migration',
    outcome: 'suppressed',
    reason: 'route-migration-failed',
    stationName,
  });
}

/**
 * #3177 — 하차문 좌/우 안내를 stationId 부재/불명으로 생략한 1건 적재(`exit-side-unknown-station-id`).
 * LA·알림 본문 빌드가 폴링마다 반복하므로 역명 단위 burst dedup.
 */
export function logExitSideUnknownStationId(stationName: string): void {
  if (isBurstDuplicate('exit-side-unknown-station-id', stationName)) return;
  appendAlarmLog({
    ts: Date.now(),
    source: 'exit-side',
    outcome: 'suppressed',
    reason: 'exit-side-unknown-station-id',
    stationName,
  });
}

/**
 * #2686 — 실제 native `LiveActivity.updateLiveActivity()` 호출 1건 적재.
 *
 * 사용자 체감("같은 알림이 30번 이상")과 push 수신 로그(9건)의 갭이 push가 아니라 LA 갱신
 * 빈도일 가능성을 RCA가 지목했으나, 덤프에 LA 갱신 횟수를 직접 셀 수단이 없어 확정하지
 * 못했다. `summarizeAlarmLogBySource`(DebugModal 헤더/dump)가 이미 source별 카운트를
 * 데이터 주도로 노출하므로, 새 인프라 없이 이 source 1건만 추가하면 다음 라이드에서
 * `live-activity-updated=N`으로 즉시 확인 가능하다. dedup 없이 호출 시마다 그대로 적재
 * (실제 native 호출 횟수를 그대로 반영해야 측정 목적에 부합).
 */
export function logLiveActivityUpdated(): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'live-activity-updated',
    outcome: 'fired',
  });
}

/**
 * #2735 — LA 권위 상태 전이 1건 적재. 호출자(`liveActivityPushChannel.ts`)가 직전 상태와 달라졌을
 * 때만 호출한다(dedup은 호출자 책임 — 매 write 시도마다(수십초 간격) 호출되면 ring이 상태값으로
 * 도배되어 다른 RCA 신호를 밀어낸다). outcome은 상태 구분용일 뿐 성공/실패 의미가 아니다.
 */
/**
 * #2977 — ambient LA push token 등록 결과 1건. `liveActivityPushChannel`의 네 갈래 결과를
 * 덤프로 가시화한다(기존에는 `log.info`/`log.warn`뿐이라 관측 불가).
 *
 * **dedup 필수** — ambient 구독은 token emit마다, trip 전환마다 재시도하므로 같은 결과가
 * 반복되면 alarmLog ring(200-cap)을 도배해 다른 RCA 신호를 밀어낸다. 같은 파일
 * `#2768`(LA mirror skip)과 동형 패턴: 직전 결과를 모듈 레벨로 기억해 **바뀔 때만** 적재한다.
 * `registered`는 상태 전이 자체가 성공 신호라 tripToken 조합이 바뀌면 다시 적재된다.
 */
let lastLaTokenRegisterKey: string | null = null;

const LA_TOKEN_REGISTER_REASONS = {
  registered: 'la-token-registered',
  'no-active-trip': 'la-token-no-active-trip',
  'not-ok': 'la-token-not-ok',
  exhausted: 'la-token-exhausted',
  cancelled: 'la-token-cancelled',
} as const satisfies Record<string, AlarmLogReason>;

export type LaTokenRegisterOutcome = keyof typeof LA_TOKEN_REGISTER_REASONS;

export function logLiveActivityTokenRegister(
  outcome: LaTokenRegisterOutcome,
  detail?: string,
): void {
  const key = detail === undefined ? outcome : `${outcome}:${detail}`;
  if (key === lastLaTokenRegisterKey) return;
  lastLaTokenRegisterKey = key;
  appendAlarmLog({
    ts: Date.now(),
    source: 'live-activity-token-register',
    // 'registered'만 채널이 열린 성공 신호 — 나머지는 억제 사유다.
    outcome: outcome === 'registered' ? 'fired' : 'suppressed',
    reason: LA_TOKEN_REGISTER_REASONS[outcome],
    // detail(backend status / tripToken prefix)은 stationName 슬롯 인코딩.
    ...(detail === undefined ? {} : { stationName: detail }),
  });
}

/** 테스트 전용 — dedup 상태 초기화(#2977). production 호출 금지. */
export function resetLaTokenRegisterDedupForTest(): void {
  lastLaTokenRegisterKey = null;
}

/** #3107 — `live-activity-lifecycle` source에 허용되는 reason (AlarmLogReason의 부분집합). */
export type LiveActivityLifecycleReason = Extract<
  AlarmLogReason,
  | 'la-end-observed'
  | 'la-sentinel-written'
  | 'la-session-teardown'
  | 'la-register-cancelled'
  | 'la-adopt-token-state'
  | 'la-token-recreate'
>;

/**
 * #3107 — LA 라이프사이클 관측 1건 적재(관측 전용). detail은 `key=value;key=value` 문자열로
 * stationName 슬롯에 싣는다. 이 함수 고유의 dedup은 없다 — 종료/teardown/adopt는 트립당 드물고,
 * 같은 값의 반복 자체가 신호(예: 8h 종료 vs swipe 연타)다. `appendAlarmLog` 공통의 연속 중복
 * 합산(`count`)만 적용되어 반복 횟수는 보존된다.
 */
export function logLiveActivityLifecycle(
  reason: LiveActivityLifecycleReason,
  detail: string,
): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'live-activity-lifecycle',
    outcome: 'received',
    reason,
    stationName: detail,
  });
}

export function logLiveActivityAuthorityState(
  state:
    | 'live-activity-authority-device-write'
    | 'live-activity-authority-backend-pending'
    | 'live-activity-authority-backend-active',
): void {
  appendAlarmLog({
    ts: Date.now(),
    source: state,
    outcome: 'fired',
  });
}

// #2768 — LA mirror sync는 5s 폴링 경로(useForegroundLaMirrorSync/BG mirror advance trigger)라
// 매 tick 적재하면 alarmLog ring(200-cap)을 skip 엔트리로 도배해 다른 RCA 신호를 밀어낸다.
// 직전에 적재한 skip reason을 모듈 레벨로 기억해, 같은 reason이 반복되는 동안은 추가 적재를
// 생략하고 reason이 바뀔 때(=상태 전이)만 1건 적재한다.
let lastLiveActivityMirrorSkipReason: LiveActivityMirrorSkipReason | null = null;

// #2770 code review 3번 — 전이 판정만으로는 reason이 두 값 사이를 빠르게 교번(A→B→A→B, 5s
// tick마다)하면 매번 "전이"로 판정돼 ring(200-cap)을 ~17분에 잠식한다. reason별 마지막 적재
// 시각을 별도로 추적해, 전이 조건을 통과해도 같은 reason이 최근에 이미 적재됐으면 한 번 더
// 억제한다(기존 isBurstDuplicate 시간창 패턴과 동일 아이디어, 다만 성공 tick에서
// resetLiveActivityMirrorSkipTracking()이 이 창도 함께 비워야 "성공 이후 첫 skip은 즉시
// 다시 보인다" 의미가 유지되므로 전역 공유 맵(lastBurstSuppressTs)을 재사용하지 않고 이
// 채널 전용 맵을 둔다).
const lastLiveActivityMirrorSkipLoggedAt = new Map<LiveActivityMirrorSkipReason, number>();

export function logLiveActivityMirrorSkip(
  reason: LiveActivityMirrorSkipReason,
  stationName: string,
): void {
  const isTransition = lastLiveActivityMirrorSkipReason !== reason;
  lastLiveActivityMirrorSkipReason = reason;
  if (!isTransition) return;
  const now = Date.now();
  const lastLoggedAt = lastLiveActivityMirrorSkipLoggedAt.get(reason);
  if (lastLoggedAt !== undefined && now - lastLoggedAt < DEDUP_LOG_WINDOW_MS) return;
  lastLiveActivityMirrorSkipLoggedAt.set(reason, now);
  appendAlarmLog({
    ts: now,
    source: 'live-activity-mirror-skip',
    outcome: 'suppressed',
    reason,
    stationName,
  });
}

/**
 * mirror sync가 실제로 `updateLiveActivity`를 호출(성공 tick)했을 때 호출한다 — 다음 skip이
 * 이전 reason과 같더라도 "성공 이후 첫 skip"이므로 다시 적재되게 전이 tracker와 시간창
 * backstop을 모두 비운다. trip 경계(clearAlarmLogWindows, #2770 code review 2번)에서도
 * 호출해, LA가 한 번도 뜨지 않은 trip이 끝나고 다음 trip이 같은 사유로 skip해도(전이 없음)
 * 0건으로 사라지지 않게 한다. 테스트에서도 상태 격리용으로 사용.
 */
export function resetLiveActivityMirrorSkipTracking(): void {
  lastLiveActivityMirrorSkipReason = null;
  lastLiveActivityMirrorSkipLoggedAt.clear();
}

// #2735 PR-1 — la-write 연속 동일값 dedup 키. 같은 writer·source·역·eta·stops·권위가 이어지면
// 적재하지 않는다(ring 도배 방지). 값이 달라지면 즉시 적재. trip 경계(clearAlarmLogWindows)에서 리셋.
let lastLaWriteKey: string | null = null;
// mirror-advance-dedup은 BG tick(~10s)마다 발생하므로 연속 동일 결정만 접는다. 다른 결정은 wake마다 1행.
let lastLaRefreshDecision: LaRefreshDecision | null = null;

const formatLaNumber = (n: number | undefined): string => (n === undefined ? '-' : String(n));

export interface LaWriteInput {
  writer: LaWriterId;
  /** 쓰기 출처(예: 'gps-bg', 'backend-ssot', 'pre-boarding'). */
  source: string;
  data: Pick<LiveActivityData, 'stationName' | 'etaMinutes' | 'stopsRemaining'>;
  authority: LaWriteAuthority;
}

export function logLaWrite({ writer, source, data, authority }: LaWriteInput): void {
  const { stationName, etaMinutes, stopsRemaining } = data;
  const detail = `src=${source};st=${stationName};eta=${formatLaNumber(etaMinutes)};stops=${formatLaNumber(stopsRemaining)};auth=${authority}`;
  const key = `${writer}|${detail}`;
  if (key === lastLaWriteKey) return;
  lastLaWriteKey = key;
  appendAlarmLog({
    ts: Date.now(),
    source: 'la-write',
    // 'fired'는 사용자 노출 알람 KPI 분모와 섞일 수 있어 쓰지 않는다 — 진단 stamp는 'received'.
    outcome: 'received',
    reason: `la-write-${writer}`,
    stationName: detail,
  });
}

/** #3221 PR-4 — 탑승 LA writer(B1~B4) 1건. 여정 LA 쓰기와 달리 content가 없어 source만 싣는다(dedup 없음: 호출 자체가 드물다). */
export function logBoardingLaWrite({ writer, source }: { writer: Extract<LaWriterId, `B${number}`>; source: string }): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'la-write',
    outcome: 'received',
    reason: `la-write-${writer}`,
    stationName: `src=${source}`,
  });
}

export function logLaRefreshDecision(decision: LaRefreshDecision, detail = ''): void {
  const isRepeat = lastLaRefreshDecision === decision;
  lastLaRefreshDecision = decision;
  if (decision === 'mirror-advance-dedup' && isRepeat) return;
  appendAlarmLog({
    ts: Date.now(),
    source: 'la-refresh-decision',
    outcome: 'received',
    reason: `la-decision-${decision}`,
    stationName: detail,
  });
}

/**
 * #2768 — backend SSoT mirror 단조성 가드(`persistBackendSsotMirror`)가 stale write를 거부한
 * 1건 적재. 기존에는 `logger.info`만 있어 "왜 mirror가 멈췄나" RCA에서 재구성 불가했다
 * (#2732 acceptance 진행 중 반복 이력). push 수신 시점에만 호출되는 경로라 5s 폴링만큼 폭주하지
 * 않지만, 동일 stale push가 재전송되는 경우를 대비해 burst dedup을 적용한다.
 *
 * #2770 code review 5번 — `existingStationId`(되감김이 거부된 기존 mirror station)를 기존
 * dedup 판별자로만 쓰고 버리면 "무엇 대비 되감김인지"가 덤프에 안 남는다. 기존 stamp 필드
 * `actualLastNotifiedStation`(#372, "그 시점 실제로 유효했던 station"이라는 의미를 그대로
 * 재사용 가능)에 persist한다 — 새 필드 추가 없이 기존 패턴 재사용.
 */
export function logBackendSsotMirrorStaleSkip(
  reason: 'ssot-mirror-stale-skip-lastadvance' | 'ssot-mirror-stale-skip-tiebreak',
  incomingStationId: string,
  existingStationId: string,
): void {
  const discriminator = `${incomingStationId}|${existingStationId}`;
  if (isBurstDuplicate(reason, discriminator)) return;
  appendAlarmLog({
    ts: Date.now(),
    source: 'backend-ssot-mirror-stale-skip',
    outcome: 'suppressed',
    reason,
    stationName: incomingStationId,
    actualLastNotifiedStation: existingStationId,
  });
}

/**
 * #2768 — `useArrivalAutoClear`가 도착 조건 충족으로 trip을 자동 종료시키는 부수효과(onClear)를
 * 발동시킨 1건 적재. 기존에는 로그가 전혀 없어 오종료 시 사후 재구성이 불가했다.
 *
 * #2770 code review 4번 — 호출 시점은 반드시 실제 clear(onClear)가 실행되는 시점(2s 타임아웃
 * 콜백 내부)이어야 한다. 트리거(조건 충족) 시점에 적재하면 그 직후 unmount로 타이머가
 * 취소돼 실제로는 발동 안 한 auto-clear가 'fired'로 남는 거짓 양성이 생긴다.
 */
export function logArrivalAutoClearFired(stationName: string): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'arrival-auto-clear-fired',
    outcome: 'fired',
    stationName,
  });
}

/**
 * #2709 — lock 신원(trainCode/boardingLine) → backend 전달(`/boarding-lock/sync`) 계측.
 *
 * 과거 두 경로(POST /trips의 boardingLockMeta + /boarding-lock/sync)가 각자 다른 이유로
 * 조용히 lock을 누락했다 — 2026-09-18 라이드에서 13분간 backend가 lock을 못 받았는데도
 * 그 사실이 어디에도 남지 않았다(#2709 요구사항 7). 통합된 유일 경로(useBoardingLockSync
 * lock-identity effect)가 시도/성공/차단 3종을 이 한 곳으로 적재한다:
 *   - 'attempt'  → outcome='received' — POST 발사 직전.
 *   - 'success'  → outcome='fired' — backend 200 응답. `delaySeconds`에 lock.boardedAt으로부터
 *     경과 초를 함께 실어 전달 지연을 실측 가능하게 한다.
 *   - 'blocked'  → outcome='suppressed', reason='lock-sync-blocked-no-anchor' — 좋은 GPS fix도
 *     lock의 boardingStationId station lookup도 없어 backend에 보낼 observedStationName 자체가
 *     없는 경우(시도조차 불가능).
 *   - 'skipped'  → outcome='suppressed', reason=입력 reason(#3222: 'low-accuracy') — 정확도
 *     탈락으로 sync를 보내지 않음. 호출부가 관측역 변경 전이당 1회만 호출한다.
 */
export function logLockSyncDelivery(input: {
  outcome: 'attempt' | 'success' | 'blocked' | 'skipped';
  /** 'skipped'에서만 의미 — 미송신 사유. */
  reason?: 'low-accuracy';
  /** 'success'에서만 의미 — lock.boardedAt(생성 시각)으로부터 경과 초. */
  delaySeconds?: number;
}): void {
  if (input.outcome === 'blocked') {
    appendAlarmLog({
      ts: Date.now(),
      source: 'lock-sync-delivery',
      outcome: 'suppressed',
      reason: 'lock-sync-blocked-no-anchor',
    });
    return;
  }
  if (input.outcome === 'skipped') {
    appendAlarmLog({
      ts: Date.now(),
      source: 'lock-sync-delivery',
      outcome: 'suppressed',
      reason: input.reason,
    });
    return;
  }
  appendAlarmLog({
    ts: Date.now(),
    source: 'lock-sync-delivery',
    outcome: input.outcome === 'success' ? 'fired' : 'received',
    ...(input.outcome === 'success' && input.delaySeconds !== undefined
      ? { delaySeconds: input.delaySeconds }
      : {}),
  });
}

/**
 * #1693/#1706 — fusion cascade picker tier 채택 1건 적재.
 *
 * **별 ring buffer (#1706).** PR #1697까지는 `appendAlarmLog`로 alarmLog 200 cap에 적재했으나
 * 1 trip에 110/137 (≈99%) 점령으로 silent-push-received/fired 같은 진짜 측정 신호가 ring
 * 밖으로 밀려나 R2 forward에 도달 못 함. 별 200 cap ring으로 분리해 채널 오염 차단.
 *
 * tier가 변경됐을 때만 적재(dedup window 1s) — 같은 tier가 연속 폴링으로 반복 채택돼도
 * log spam 없이 tier 변화 분포만 측정한다.
 * 호출 site: `useFusedNearestStation.ts` cascade picker if/else if 블록 이후.
 *
 * 각 tier 이름 → reason 매핑:
 *   positionTrainBoardingLockMatch (#1646) → tier-positionTrainBoardingLockMatch
 *   gpsDerivedFastPath (#1657)             → tier-gpsDerivedFastPath
 *   arvlCdArrivedMatch (#1668)             → tier-arvlCdArrivedMatch
 *   backendSsotAccepts (#1568 T8b)         → tier-backendSsotAccepts
 *   wifiStationResolved (#1286)            → tier-wifiStationResolved
 *   positionTrain (Phase 1C)               → tier-positionTrain
 *   fused (pickFusedStation)               → tier-fused
 *   detectionVerdictAccepts (#1513)        → tier-detectionVerdictAccepts
 *   routeResult (Phase A)                  → tier-routeResult
 *   gpsFallback (gps.liveResult)           → tier-gpsFallback
 */
export type FusionPickerTier =
  | 'positionTrainBoardingLockMatch'
  | 'gpsDerivedFastPath'
  | 'arvlCdArrivedMatch'
  | 'backendSsotAccepts'
  | 'wifiStationResolved'
  | 'positionTrain'
  | 'fused'
  | 'detectionVerdictAccepts'
  | 'routeResult'
  | 'gpsFallback';

/** 별 ring buffer 엔트리 (alarmLog와 분리, #1706). */
export interface FusionTierLogEntry {
  ts: number;
  tier: FusionPickerTier;
}

/** 별 ring cap. alarmLog 200과 동일 정책 — DebugModal 표시 + R2 forward 용량 한정. */
export const FUSION_TIER_LOG_BUFFER_SIZE = 200;

const FUSION_PICKER_TIER_DEDUP_MS = 1_000;
const lastFusionPickerTierTs = new Map<string, number>();

// 별 ring buffer — module-private. AsyncStorage 적재 X (in-memory only, alarmLog와 다른 정책).
// trip 종료 시 `getFusionTierLog()` snapshot이 backend로 forward되어 R2에 archive.
const fusionTierLog: FusionTierLogEntry[] = [];

export function logFusionPickerTier(tier: FusionPickerTier): void {
  const now = Date.now();
  const last = lastFusionPickerTierTs.get(tier);
  if (last !== undefined && now - last < FUSION_PICKER_TIER_DEDUP_MS) return;
  lastFusionPickerTierTs.set(tier, now);
  fusionTierLog.push({ ts: now, tier });
  // FIFO — 가장 오래된 entry부터 drop.
  if (fusionTierLog.length > FUSION_TIER_LOG_BUFFER_SIZE) {
    fusionTierLog.splice(0, fusionTierLog.length - FUSION_TIER_LOG_BUFFER_SIZE);
  }
}

/**
 * 별 ring buffer 스냅샷 — 호출 시점 누적 entry copy.
 * DebugModal / triggerTripEndRecall에서 사용.
 */
export function getFusionTierLog(): readonly FusionTierLogEntry[] {
  return [...fusionTierLog];
}

/** 테스트용 — fusion picker tier dedup 윈도우 + ring buffer 모두 리셋. */
export function _resetFusionPickerTierWindowForTests(): void {
  lastFusionPickerTierTs.clear();
  fusionTierLog.length = 0;
}

/**
 * #1545 (S12) — trip 종료 시 dedup 윈도우 Map을 모두 클리어.
 *
 * 사용자가 직전 trip에서 동일 destination/같은 phaseId를 가진 새 trip을 즉시 시작하면,
 * 윈도우 안의 lastBurstSuppressTs / lastRefMismatchTs / dedupEntryTrackers(#2618, dedup-station·
 * dedup-alarm TTL 추적) 엔트리가 새 trip의 정상 신호를 silence할 수 있다. trip 경계에서
 * 세 Map을 함께 비워 다음 trip이 깨끗한 상태로 시작하도록 보장. `TRIP_BOUND_CLEANUPS`에
 * wiring (BG silent push trip-ended 경로 + FG setDestination(null/switch) 양쪽 커버).
 *
 * 멱등 — 빈 Map에서도 graceful no-op.
 */
export function clearAlarmLogWindows(): Promise<void> {
  lastRefMismatchTs.clear();
  lastBurstSuppressTs.clear();
  // #2618 (리뷰 fix) — dedup-station/dedup-alarm TTL 추적이 dedupEntryTrackers로 이전됨에
  // 따라 trip 경계 clear 대상에도 포함한다.
  dedupEntryTrackers.clear();
  // #2770 code review 2번 — LA mirror skip 전이 tracker는 "성공 tick"에서만 리셋됐다. LA가
  // 한 번도 뜨지 않은 trip이 끝나고 다음 trip이 같은 사유로 skip하면 전이가 없어 0건으로
  // 사라지는 회귀 차단 — trip 경계(runTripBoundCleanups → 이 함수)에서도 리셋한다.
  resetLiveActivityMirrorSkipTracking();
  lastLaWriteKey = null;
  lastLaRefreshDecision = null;
  return Promise.resolve();
}

/**
 * silent push 수신 1건 적재 (#478 측정 인프라).
 * sentAt(백엔드 payload)와 receivedAt(클라 수신 시점) 차로 도달 지연 측정.
 * sentAt이 없으면(구 백엔드) undefined로 기록 — 추후 백엔드 배포 전후 분리 분석 가능.
 * 동작 변경 없음 — 데이터만 모은다.
 */
export function logSilentPushReceived(input: {
  stationName: string;
  kind: StationWaypointKind | undefined;
  phaseId: AlarmPhaseId;
  sentAt: number | undefined;
  receivedAt: number;
  /**
   * #2231 — kind가 알려진 값(station-passed/transfer/destination/intermediate)과 매치되지 않을 때
   * backend가 실제로 보낸 원본 kind 문자열. 계약 스큐(backend가 새/변경된 kind를 보냈는데 device가
   * 모르는 값) 발생 시 즉시 관측 가능하도록 unknown 버킷과 별개로 엔트리에 보존한다.
   * kind가 정상 매핑되면(undefined 포함 — 구버전 backend의 단순 미지정) 전달하지 않는다.
   */
  rawKind?: string;
}): void {
  // 'intermediate'는 station-passed에 매핑 (#416 silent push intermediate 흐름).
  // kind 미상(구 백엔드)이면 kind 필드 자체를 비워둔다.
  const mappedKind: AlarmLogKind | undefined =
    input.kind === 'intermediate' ? 'station-passed' : input.kind;
  appendAlarmLog({
    ts: input.receivedAt,
    source: 'silent-push-received',
    outcome: 'received',
    stationName: input.stationName,
    kind: mappedKind,
    phaseId: input.phaseId,
    sentAt: input.sentAt,
    receivedAt: input.receivedAt,
    pushKindRaw: mappedKind === undefined ? input.rawKind : undefined,
  });
}

/**
 * Reschedule silent push 수신 1건 적재 (#725).
 *
 * 일반 silent push와 source가 같지만(`silent-push-received` — DebugModal `lastReceivedAt`이
 * 자동 갱신되도록), kind/phaseId는 reschedule 의미상 미적용. 추적은 stationName(=nextStation)과
 * sentAt/receivedAt 지연 측정으로 충분.
 *
 * 별도 helper로 분리한 이유: AlarmLogKind/AlarmPhaseId 타입에 'reschedule'을 끼워 넣으면
 * 호출자(다른 logSilentPush*)에 cascade 영향이 발생. 분리하면 reschedule만 isolated 경로.
 */
export function logSilentPushRescheduleReceived(input: {
  nextStation: string;
  sentAt: number | undefined;
  receivedAt: number;
}): void {
  appendAlarmLog({
    ts: input.receivedAt,
    source: 'silent-push-received',
    outcome: 'received',
    stationName: input.nextStation,
    sentAt: input.sentAt,
    receivedAt: input.receivedAt,
    // #2231 — reschedule은 station kind가 없는 제어용 push. unknown(=진짜 계약 스큐)과
    // 분리 집계하기 위한 discriminator.
    pushKindRaw: PUSH_KIND_RAW.RESCHEDULE,
  });
}

/**
 * Trip-ended silent push 수신 1건 적재 (#868).
 *
 * server-side trip auto-end 신호. 일반 silent push와 source는 같지만 station/kind/phaseId 모두 무의미
 * (trip 자체가 종료되므로 다음 역 컨텍스트 없음). reason은 stationName 자리에 인코딩해 DebugModal에서
 * 가시화 — alarmLog schema에 새 reason 필드를 더하지 않고 기존 슬롯을 재사용한다.
 */
export function logSilentPushTripEndedReceived(input: {
  reason: string;
  sentAt: number | undefined;
  receivedAt: number;
}): void {
  appendAlarmLog({
    ts: input.receivedAt,
    source: 'silent-push-received',
    outcome: 'received',
    stationName: `trip-ended:${input.reason}`,
    sentAt: input.sentAt,
    receivedAt: input.receivedAt,
    // #2231 — trip-ended는 station kind가 없는 제어용 push. unknown(=진짜 계약 스큐)과
    // 분리 집계하기 위한 discriminator.
    pushKindRaw: PUSH_KIND_RAW.TRIP_ENDED,
  });
}

/**
 * silent push 위치 게이트 실패 → 발사 skip 한 1건 (#478 PR 1-2).
 * reason은 게이트 사유: gate-unknown-station / gate-no-location /
 * gate-stale-location / gate-out-of-range.
 *
 * phaseId는 대부분 호출부가 payload.phase를 그대로 넘기지만, trip-ended 분기(#2120)처럼
 * phase 개념이 없는 skip 사유는 undefined로 생략한다 — appendAlarmLog 자체가 optional로
 * 받으므로 여기서도 optional화해 호출부 강제 없이 자연 전달한다.
 */
export function logSilentPushSkipped(input: {
  stationName: string;
  kind: AlarmLogKind | undefined;
  phaseId?: AlarmPhaseId;
  reason: AlarmLogReason;
  distanceM?: number;
  thresholdM?: number;
  locationSource?: 'cache' | 'fresh';
  locationAgeMs?: number;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'silent-push-skipped',
    outcome: 'suppressed',
    reason: input.reason,
    stationName: input.stationName,
    kind: input.kind,
    phaseId: input.phaseId,
    distanceM: input.distanceM,
    thresholdM: input.thresholdM,
    locationSource: input.locationSource,
    locationAgeMs: input.locationAgeMs,
  });
}

/**
 * push 계약 unknown-kind skew 1건 적재 (#2243, ADR-029 Phase 1 G6).
 *
 * `pushContract.UNKNOWN_KIND_POLICY`가 판정한 결과를 적재한다 — station-like는 fallback fire
 * (outcome='fired'), control-like는 fail-closed(outcome='suppressed'). `source`를
 * 'push-contract-skew'로 분리해 기존 silent-push 분포와 섞이지 않게 하고, `pushKindRaw`에
 * backend가 실제로 보낸 원본 kind 문자열을 보존해 어떤 값이 새로 나타났는지 바로 진단 가능하게
 * 한다(A2 — silent drop 대신 명시적 관측).
 */
export function logPushContractKindSkew(input: {
  category: 'station-like' | 'control-like';
  rawKind: string;
  stationName?: string;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'push-contract-skew',
    outcome: input.category === 'station-like' ? 'fired' : 'suppressed',
    reason:
      input.category === 'station-like'
        ? 'push-contract-skew-station-fallback-fired'
        : 'push-contract-skew-control-fail-closed',
    stationName: input.stationName,
    pushKindRaw: input.rawKind,
  });
}

/**
 * push 계약 semantic value drift 1건 적재 (#2243, ADR-029 Phase 1 G2).
 *
 * kind는 SSoT에 있는 값인데 그 아래 값(phase/etaSeconds 등)이 도메인 범위를 벗어난 경우.
 * 처리(발사 skip)는 기존과 동일 — 이 함수는 관측만 추가한다.
 */
export function logPushContractValueSkew(input: {
  field: 'phase' | 'etaSeconds';
  rawValue: unknown;
  stationName?: string;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'push-contract-skew',
    outcome: 'suppressed',
    reason: 'push-contract-skew-value-drift',
    stationName: input.stationName,
    pushKindRaw: `${input.field}=${JSON.stringify(input.rawValue)}`,
  });
}

/**
 * push 계약 런타임 버전 스큐 1건 적재 (#2253, ADR-029 Phase 5 G1).
 *
 * backend가 device보다 앞선 `contractVersion`을 stamp한 payload를 수신했을 때 관측용으로만
 * 적재한다 — 처리(발사)는 fail-open으로 기존 kind 로직이 그대로 진행하므로 outcome은 'received'
 * (관측일 뿐 자체 skip/fire 판정이 아님). `pushKindRaw`에 두 버전을 `device=X backend=Y` 형식으로
 * 남겨 어떤 배포 창에서 스큐가 발생했는지 바로 진단 가능하게 한다.
 */
export function logPushContractVersionSkew(input: {
  deviceVersion: number;
  backendVersion: number;
  stationName?: string;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'push-contract-skew',
    outcome: 'received',
    reason: 'push-contract-skew-version-old',
    stationName: input.stationName,
    pushKindRaw: `device=${input.deviceVersion} backend=${input.backendVersion}`,
  });
}

/**
 * 채널 2 alert fallback 발사 1건 적재 (#564).
 * 백엔드 ACK 타임아웃 후 alert push가 전달돼 발사된 경우. silent push와 다르게
 * 클라 위치 게이트 없이 OS가 즉시 표시하므로 distance/threshold는 기록하지 않는다.
 */
export function logAlertFallbackFired(input: {
  stationName: string;
  kind: AlarmLogKind;
  phaseId: AlarmPhaseId;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'alert-fallback-fired',
    outcome: 'fired',
    stationName: input.stationName,
    kind: input.kind,
    phaseId: input.phaseId,
  });
}

/**
 * 로그 엔트리들을 source별로 카운트한다 (#564).
 * DebugModal 헤더/dump에 채널별 도달률 요약을 표기하기 위한 측정 인프라.
 * 결과는 카운트가 0이 아닌 source만 포함 — 노이즈 줄이고 새 source가 추가돼도
 * 코드 수정 없이 자동 반영된다 (UI는 데이터 주도).
 */

/**
 * 게이트/reason별 억제 횟수를 집계한다 (#1019).
 */
export function summarizeAlarmLogByReason(entries: readonly AlarmLogEntry[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const e of entries) {
    if (e.outcome !== 'suppressed') continue;
    const key = e.reason ?? '(unknown)';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

export function summarizeAlarmLogBySource(
  entries: readonly AlarmLogEntry[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of entries) {
    counts[entry.source] = (counts[entry.source] ?? 0) + 1;
  }
  return counts;
}

export interface AlarmLogReasonCounter {
  reason: string;
  count: number;
  lastTs: number;
}

/**
 * reason별 누적 count + 마지막 발생 시각 집계 (#1024).
 * suppressed 엔트리의 count 필드(미설정 시 1로 해석)를 합산하고 마지막 ts를 추적한다.
 * DebugModal ## Counters 섹션에서 어떤 reason이 얼마나 자주 억제됐는지 시각화용.
 * count 내림차순으로 정렬해 반환 — 가장 빈번한 reason이 상단에 노출.
 */
export function summarizeAlarmLogCounters(
  entries: readonly AlarmLogEntry[],
): AlarmLogReasonCounter[] {
  const map = new Map<string, AlarmLogReasonCounter>();
  for (const entry of entries) {
    if (entry.outcome !== 'suppressed') continue;
    const key = entry.reason ?? '(unknown)';
    const entryCount = entry.count ?? 1;
    const existing = map.get(key);
    if (existing) {
      existing.count += entryCount;
      if (entry.ts > existing.lastTs) existing.lastTs = entry.ts;
    } else {
      map.set(key, { reason: key, count: entryCount, lastTs: entry.ts });
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}



/**
 * #1693/#1706 — fusion picker tier 채택 분포 집계 (최근 1h, DebugModal Telemetry row).
 *
 * 직전 1h의 fusionTierLog 엔트리에서 tier 별 count를 집계. DebugModal이 "Fusion Tier (1h)"
 * row에 표시할 문자열로 포맷해 반환한다.
 *
 * 예: "tier-positionTrainBoardingLockMatch=3, tier-gpsFallback=12"
 * 엔트리 없음 시 "(none)" 반환.
 *
 * **별 ring 분리 (#1706).** 입력은 `FusionTierLogEntry[]` — alarmLog ring과 채널 분리로
 * 점령 회귀 차단.
 */
export function formatFusionPickerTierDistribution(
  entries: readonly FusionTierLogEntry[],
  nowMs: number = Date.now(),
): string {
  const ONE_HOUR_MS = 60 * 60 * 1_000;
  const counts: Record<string, number> = {};
  for (const e of entries) {
    if (nowMs - e.ts > ONE_HOUR_MS) continue;
    const key = `tier-${e.tier}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const keys = Object.keys(counts);
  if (keys.length === 0) return '(none)';
  return keys
    .sort((a, b) => (counts[b] as number) - (counts[a] as number))
    .map((k) => `${k}=${counts[k]}`)
    .join(', ');
}

/**
 * Silent push outcome별 집계 (#856).
 *
 * DebugModal Silent Push 섹션에서 "lastRecv 시간만 보고 왜 안 울리지?" 의문을 해소하기 위한
 * UX 보조 카운트. `summarizeAlarmLogBySource`와 별개로 silent push 3개 source만 좁혀 집계.
 *
 * - `received`: backend가 보낸 silent push 도달 횟수 (`silent-push-received`)
 * - `fired`: 위치 게이트 통과해 실제 알림이 노출된 횟수 (`silent-push-fired`)
 * - `skipped`: 위치 게이트 실패로 발사 안 한 횟수 (`silent-push-skipped`)
 *
 * 새 silent push source가 추가되면 SILENT_PUSH_OUTCOME_SOURCES 맵에 한 줄만 더하면
 * 자동 반영 (글로벌 룰 3 — 데이터 주도).
 */
const SILENT_PUSH_OUTCOME_SOURCES: Record<AlarmLogSource, keyof SilentPushOutcomeCounts | null> = {
  // #2977 — silent push 집계 대상이 아니다(진단 stamp).
  'live-activity-token-register': null,
  // #3107 — 진단 stamp.
  'live-activity-lifecycle': null,
  // #2735 PR-1 — LA 쓰기/refresh 결정 진단 stamp. silent push 집계와 무관.
  'la-write': null,
  'la-refresh-decision': null,
  // PR-3a — 종료 알림 stamp. silent push 집계 대상 아님.
  'trip-end-notice': null,
  'silent-push-received': 'received',
  'silent-push-fired': 'fired',
  'silent-push-skipped': 'skipped',
  fg: null,
  bg: null,
  'fg-evaluated': null,
  'bg-scheduled': null,
  'alert-fallback-fired': null,
  'fg-hydrate': null,
  'fg-arvlcd': null,
  'fg-ref-mismatch': null,
  'boarding-prompt': null,
  'lifecycle-backstop': null,
  'fusion-candidate-reject': null,
  'cross-trip-mirror-register': null,
  'cross-trip-mirror-mismatch': null,
  'cross-trip-mirror-launch': null,
  'accel-pattern-observed': null,
  'leg-transition': null,
  'boardable-lookup': null,
  'ground-truth-response': null,
  'lockless-trip-end': null,
  // #2067 (Phase 2-device, D3) — companion은 device UI 발사이므로 silent push outcome 통계에서 제외.
  companion: null,
  // #2243 (ADR-029 Phase 1) — 계약 스큐는 별도 전용 counter(countPushContractSkew)로 집계.
  'push-contract-skew': null,
  // #2284 — 막차 알람은 silent push와 무관한 device 로컬 채널이므로 이 counter 제외.
  'last-train-alarm': null,
  // #2398 — category 등록 성공/실패는 silent push와 무관한 진단 stamp.
  'category-registration': null,
  // #2398 — 수신 categoryIdentifier 진단 stamp도 silent push outcome과 무관.
  'boarding-prompt-category-received': null,
  // #2687 — LA fallback 알림은 silent push와 무관한 device 로컬 채널(expo-notifications).
  'la-fallback-notification': null,
  // #2686 — backend SSoT 경로 회귀 거부/LA 갱신 계측은 silent push outcome과 무관.
  'backend-ssot-route-regression': null,
  // #3177 — 저장 경로 마이그레이션 실패는 silent push와 무관한 진단 stamp.
  'stored-route-migration': null,
  // #3177 — 하차문 안내 생략 진단 stamp는 silent push와 무관.
  'exit-side': null,
  'live-activity-updated': null,
  // #2709 — lock 신원 전달 계측은 silent push와 무관한 별도 채널(POST /boarding-lock/sync).
  'lock-sync-delivery': null,
  // #2735 — LA 권위 상태 전이는 silent push와 무관한 별도 채널.
  'live-activity-authority-device-write': null,
  'live-activity-authority-backend-pending': null,
  'live-activity-authority-backend-active': null,
  // #2768 — LA mirror skip / backend mirror stale-skip / arrival auto-clear는 silent push와
  // 무관한 별도 채널(관측 전용 stamp).
  'live-activity-mirror-skip': null,
  'backend-ssot-mirror-stale-skip': null,
  'arrival-auto-clear-fired': null,
  // #2699 — subsurface 확정 전환 계측은 silent push와 무관한 별도 채널.
  'subsurface-register-confirmed': null,
  // #2927 — 유예 타이머 후 대리 발사는 silent push와 무관한 별도 채널(FG 로컬 알림).
  'device-proxy-fired': null,
  // #3006 PR-1 — register 억제 skip 진단 stamp. silent push 집계와 무관.
  'register-suppressed': null,
};

export interface SilentPushOutcomeCounts {
  received: number;
  fired: number;
  skipped: number;
}

export function countSilentPushOutcomes(
  entries: readonly AlarmLogEntry[],
): SilentPushOutcomeCounts {
  const counts: SilentPushOutcomeCounts = { received: 0, fired: 0, skipped: 0 };
  for (const entry of entries) {
    const bucket = SILENT_PUSH_OUTCOME_SOURCES[entry.source];
    if (bucket !== null) counts[bucket] += 1;
  }
  return counts;
}

/**
 * #1972 (#1503 잔여 3/3) — 실제 사용자에게 노출된 알람 fire source 분류 (데이터 주도).
 *
 * fire 분모: 매역 안내/도착 임박/사전 예약 등 사용자에게 실제로 알림이 노출된 source만 카운트.
 * Metadata source (boarding-prompt / hydrate / ref-mismatch / accel-pattern / leg-transition /
 * boardable-lookup / ground-truth-response / fusion-candidate-reject / cross-trip-mirror /
 * lifecycle-backstop / lockless-trip-end 자체)는 fire 분모에서 제외 — 실제 알람이 아니라 측정/진단 stamp.
 *
 * 새 source 추가 시 본 Record에 한 줄만 더하면 자동 반영 (글로벌 룰 3 — 데이터 주도).
 */
// #2770 code review 1번 — export해 recallMetrics.ts(computeTripRecall)의 accountForFiredEntry가
// consult할 수 있게 한다. countFiredAlarms/flushFiredAlarmLog와 동일한 단일 권위 — "실제 사용자
// 노출 알람"과 "metadata/진단 stamp"를 나누는 기준이 여러 곳에 흩어지면 신규 metadata source
// 추가 시 recall 같은 다른 KPI가 재오염될 수 있다(재발 원천 차단).
export const FIRED_ALARM_SOURCES: Record<AlarmLogSource, boolean> = {
  // #2977 — 사용자 노출 알람이 아니라 진단 stamp다. recall/정확도 KPI 분모에 섞이면 안 된다.
  'live-activity-token-register': false,
  // #3107 — 진단 stamp. KPI 분모 오염 금지.
  'live-activity-lifecycle': false,
  // #2735 PR-1 — 진단 stamp. KPI 분모 오염 금지.
  'la-write': false,
  'la-refresh-decision': false,
  // PR-3a — 종료 통지는 매역/도착 안내 같은 "알람 fire"가 아니다. KPI 분모 오염 금지.
  'trip-end-notice': false,
  // #3006 PR-1 — register 억제 skip은 사용자 노출 알람이 아니라 진단 stamp다. KPI 분모 오염 금지.
  'register-suppressed': false,
  fg: true,
  bg: true,
  'fg-evaluated': true,
  'bg-scheduled': true,
  'fg-arvlcd': true,
  'silent-push-fired': true,
  'alert-fallback-fired': true,
  // metadata / 진단 / 측정 source — 실제 알람 아님.
  'silent-push-received': false,
  'silent-push-skipped': false,
  'fg-hydrate': false,
  'fg-ref-mismatch': false,
  'boarding-prompt': false,
  'lifecycle-backstop': false,
  'fusion-candidate-reject': false,
  'cross-trip-mirror-register': false,
  'cross-trip-mirror-mismatch': false,
  'cross-trip-mirror-launch': false,
  'accel-pattern-observed': false,
  'leg-transition': false,
  'boardable-lookup': false,
  'ground-truth-response': false,
  'lockless-trip-end': false,
  // #2067 (Phase 2-device, D3) — companion은 실제 사용자에게 노출되는 알람이므로 fire 분모에 포함.
  companion: true,
  // #2243 (ADR-029 Phase 1, G6) — station-shaped skew fallback은 실제 사용자에게 노출되는
  // generic imminent 알림이므로 fire 분모에 포함(outcome='fired'인 항목만 카운트되므로
  // control-like fail-closed 'suppressed' 항목은 자동 제외).
  'push-contract-skew': true,
  // #2284 (P1) — 즉시 발사(trigger: null) 확정 알람. 실제 사용자 노출이므로 fire 분모 포함.
  'last-train-alarm': true,
  // #2398 — category 등록 성공(outcome='fired')은 사용자 노출 알람이 아닌 진단 stamp. fire 분모 제외.
  'category-registration': false,
  // #2398 — 수신 categoryIdentifier 진단 stamp(outcome='received')도 fire 분모 제외.
  'boarding-prompt-category-received': false,
  // #2687 — LA fallback 알림은 실제 사용자에게 노출되는 알림(배너/잠금화면)이므로 fire
  // 분모에 포함. outcome='suppressed'(content dedup 적중)는 FIRED_ALARM_SOURCES와 무관하게
  // countFiredAlarms가 outcome 필터로 자동 제외한다.
  'la-fallback-notification': true,
  // #2686 — 되감김 거부/LA 갱신은 station-passed/transfer/destination 알람이 아닌 표시 계층
  // 측정·진단 stamp. fire 분모(트립 miss ratio) 오염 방지 위해 제외.
  'backend-ssot-route-regression': false,
  // #3177 — 마이그레이션 실패 진단 stamp는 fire 분모에서 제외.
  'stored-route-migration': false,
  // #3177 — 안내 생략 진단 stamp는 fire 분모에서 제외.
  'exit-side': false,
  'live-activity-updated': false,
  // #2709 — lock 신원 전달 시도/성공/차단은 진단 계측이지 사용자에게 노출되는 알람이 아니다.
  'lock-sync-delivery': false,
  // #2735 — LA 권위 상태 전이는 진단 계측이지 사용자에게 노출되는 알람이 아니다.
  'live-activity-authority-device-write': false,
  'live-activity-authority-backend-pending': false,
  'live-activity-authority-backend-active': false,
  // #2768 — LA mirror skip / backend mirror stale-skip은 표시 계층 진단 stamp, arrival
  // auto-clear는 trip 종료 부수효과 — 셋 다 station-passed/transfer/destination 알람이
  // 아니므로 fire 분모(트립 miss ratio) 오염 방지 위해 제외.
  'live-activity-mirror-skip': false,
  'backend-ssot-mirror-stale-skip': false,
  'arrival-auto-clear-fired': false,
  // #2699 — subsurface 확정 전환은 backend threshold 조정 신호이지 사용자에게 노출되는
  // station-passed/transfer/destination 알람이 아니다. fire 분모 오염 방지 위해 제외.
  'subsurface-register-confirmed': false,
  // #2927 — 유예 만료 후 실제 발사된 station-passed 로컬 배너는 'fg'/'fg-arvlcd'와 동등하게
  // 사용자에게 실제 노출되는 알람이므로 fire 분모에 포함.
  'device-proxy-fired': true,
};

/**
 * #1972 (#1503 잔여 3/3) — alarmLog ring scan으로 trip 동안 fired outcome 알람 수 산출.
 *
 * `triggerTripEndRecall`이 호출 — lockless trip 분기 stamp(`logLocklessTripEnd`)의 입력.
 * FIRED_ALARM_SOURCES Record가 source를 데이터 주도로 분류해 metadata stamp가 분모를 오염하지 않게 한다.
 *
 * @param entries alarmLog ring buffer entries (getAlarmLog() snapshot).
 * @returns outcome='fired' && FIRED_ALARM_SOURCES[source]=true 인 entries 수.
 */
export function countFiredAlarms(entries: readonly AlarmLogEntry[]): number {
  let count = 0;
  for (const entry of entries) {
    if (entry.outcome !== 'fired') continue;
    if (!FIRED_ALARM_SOURCES[entry.source]) continue;
    count += 1;
  }
  return count;
}

/**
 * #1683 — silent push received 엔트리를 kind별로 집계.
 * #2231 — reschedule/trip-ended(알려진 non-station 제어 push discriminator)를 unknown과
 * 분리 집계. unknown은 진짜 계약 스큐(device가 모르는 kind)만 남는다.
 *
 * `silent-push-received` 소스의 엔트리만 추출해 kind 분포를 반환.
 * kind가 station kind로도, reschedule/trip-ended로도 식별되지 않는(구버전 backend 단순 미지정
 * 포함) 엔트리만 `unknown` 버킷에 포함.
 * DebugModal Silent Push 섹션에서 "received by kind" 분포로 시각화한다.
 */
export interface SilentPushKindBreakdown {
  'station-passed': number;
  transfer: number;
  destination: number;
  reschedule: number;
  tripEnded: number;
  unknown: number;
}

export function countSilentPushKindBreakdown(
  entries: readonly AlarmLogEntry[],
): SilentPushKindBreakdown {
  const counts: SilentPushKindBreakdown = {
    'station-passed': 0,
    transfer: 0,
    destination: 0,
    reschedule: 0,
    tripEnded: 0,
    unknown: 0,
  };
  for (const entry of entries) {
    if (entry.source !== 'silent-push-received') continue;
    const { kind, pushKindRaw } = entry;
    if (kind === 'station-passed' || kind === 'transfer' || kind === 'destination') {
      counts[kind] += 1;
    } else if (pushKindRaw === PUSH_KIND_RAW.RESCHEDULE) {
      counts.reschedule += 1;
    } else if (pushKindRaw === PUSH_KIND_RAW.TRIP_ENDED) {
      counts.tripEnded += 1;
    } else {
      counts.unknown += 1;
    }
  }
  return counts;
}

/**
 * #2231 — silentPushReach(local) 재정의.
 *
 * #2064(Phase 1-device)로 device 로컬 발사(`silent-push-fired` source)가 구조적으로 no-op
 * (`legacy-station-kind-ignored`)가 되어, 기존 fired/received 비율은 분자가 항상 0인 죽은 지표였다.
 *
 * 현 아키텍처(#2063/#2092)에서 매역 알림은 backend visible alert push가 `content-available`을
 * 동봉해 보내고, device는 이를 `silent-push-received`(kind=station-passed/transfer/destination)로
 * 수신한다 — 즉 "받은 station kind" 자체가 이제 "visible push가 device에 도달했다"는 신호다.
 * reschedule/trip-ended 등 제어용 data-only push는 사용자에게 보이지 않으므로 분모(전체 수신)에는
 * 포함하되 분자(visible 도달)에서는 제외한다.
 *
 * - visibleReceived: 사용자에게 실제로 노출되는 station 알림 kind로 도달한 silent push 수.
 * - totalReceived:   `silent-push-received` 전체(제어용 push 포함) — device가 수신한 모든 silent data push.
 */
export interface SilentPushReachCounts {
  visibleReceived: number;
  totalReceived: number;
}

export function computeSilentPushReach(
  entries: readonly AlarmLogEntry[],
): SilentPushReachCounts {
  const breakdown = countSilentPushKindBreakdown(entries);
  const { received } = countSilentPushOutcomes(entries);
  return {
    visibleReceived: breakdown['station-passed'] + breakdown.transfer + breakdown.destination,
    totalReceived: received,
  };
}

/**
 * #2339 — 지하 BG trip에서 같은 gate reason이 fix마다 반복 suppress되어 burst dedup 없이
 * 매 append(ring buffer write + Sentry breadcrumb + AsyncStorage flush)를 유발하던 배터리
 * 소모 차단. 형제 suppress 함수와 동일하게 isBurstDuplicate로 같은 reason 연속 발생은
 * DEDUP_LOG_WINDOW_MS 안에서 count만 유지(신규 append 생략)하고 최초 1건만 적재한다.
 * DebugModal Gates 집계는 summarizeAlarmLogByReason이 엔트리 수를 세므로, 반복 suppress를
 * count 없이 그냥 버려도 "gate 발생 자체는 있었다"는 신호(count > 0)는 보존된다.
 */
export function logSuppressedGate(
  reason: 'gate-age' | 'gate-accuracy' | 'gate-jump' | 'gate-motion-stationary',
  location: AlarmLogLocation,
): void {
  if (isBurstDuplicate('gate', reason)) return;
  appendAlarmLog({
    ts: Date.now(),
    source: 'bg',
    outcome: 'suppressed',
    reason,
    location,
  });
}

/** #2618 — BG task heartbeat 단일 스냅샷 형태. ts+acc만 보존(생존 확인 목적). */
export interface BgTaskHeartbeatSnapshot {
  ts: number;
  acc: number | null;
}

/**
 * #2403 — BG task 발화 heartbeat 갱신. 순수 진단 계측 — behavior 무변경.
 *
 * `BACKGROUND_LOCATION_TASK`가 `latest` fix를 확보한 직후, 기존 gate-age/gate-accuracy 게이트나
 * position-train-lock 발사 경로(#3063 철거)보다 먼저 호출한다.
 *
 * #2618 — 기존에는 alarmLog ring(200-cap)에 매 tick(~2s 간격) 적재해 24분간 62건이 RCA 유효
 * 이벤트를 밀어내는 회귀를 유발했다. "BG task가 죽지 않았다"는 생존 확인만이 목적이므로 ring
 * 적재 대신 AsyncStorage 단일 키(BG_TASK_LAST_HEARTBEAT_KEY)를 최신 값으로 덮어쓴다.
 * DebugModal이 `readBgTaskLastHeartbeat()`로 읽어 "마지막 BG heartbeat: N초 전" 1줄로 표시.
 */
export async function logBgTaskHeartbeat(location: AlarmLogLocation): Promise<void> {
  const snapshot: BgTaskHeartbeatSnapshot = { ts: Date.now(), acc: location.accuracy };
  // #2681 — fire-and-forget이 아니라 **await 가능한** write로 바꾼다.
  //
  // 이 heartbeat는 "BG task가 실제로 깨어났는가"를 판정하는 유일한 신호인데, 호출부가 결과를
  // 기다리지 않으면 BG 컨텍스트가 짧게 끝나는 tick에서 setItem이 flush 전에 잘려 **돌았는데도
  // 안 돈 것처럼** 보인다. 2026-09-17 덤프가 정확히 그 모순을 보여줬다 — 같은 덤프 안에서
  // `bg` 알람 로그 5건이 06:44:37~44 한 tick에 몰려 있는데(= BG가 돌았다는 증거), BG heartbeat는
  // "86507초 전"(24시간)이었다. 진단이 여기서 멈췄다.
  //
  // 반환 promise를 호출부가 await하면 그 tick 안에서 flush가 보장된다. 실패는 그대로 swallow —
  // 계측 하나가 BG 파이프라인을 막으면 안 된다.
  try {
    await AsyncStorage.setItem(BG_TASK_LAST_HEARTBEAT_KEY, JSON.stringify(snapshot));
  } catch (e) {
    logger.error('BG heartbeat 적재 실패:', e);
  }
}

/** #2618 — DebugModal이 폴링해 "마지막 BG heartbeat: N초 전"을 표시하기 위한 read. */
export async function readBgTaskLastHeartbeat(): Promise<BgTaskHeartbeatSnapshot | null> {
  try {
    const raw = await AsyncStorage.getItem(BG_TASK_LAST_HEARTBEAT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<BgTaskHeartbeatSnapshot>;
    if (typeof parsed.ts !== 'number') return null;
    return { ts: parsed.ts, acc: typeof parsed.acc === 'number' ? parsed.acc : null };
  } catch (e) {
    logger.error('BG heartbeat 읽기 실패:', e);
    return null;
  }
}

/**
 * FG phase ETA effect의 진입 게이트 차단 1건 적재 (#1019).
 * 'gate-phase-accuracy': isAccuracyAcceptable(accuracyMeters) 실패.
 * 'gate-phase-warmup': 첫 trigger suppress (warmup window).
 * 'gate-phase-time-integration': 시간 적분 estimator 활성 시 fusion/GPS mismatch 가드 (#1817).
 * isBurstDuplicate로 DEDUP_LOG_WINDOW_MS 안의 같은 reason+station 중복 drop.
 */
export function logSuppressedPhaseGate(reason: 'gate-phase-accuracy' | 'gate-phase-warmup' | 'gate-phase-time-integration', stationName: string | undefined): void {
  const name = stationName ?? '(unknown)';
  if (isBurstDuplicate(reason, name)) return;
  appendAlarmLog({ ts: Date.now(), source: 'fg-evaluated', outcome: 'suppressed', reason, stationName: name });
}

/**
 * ADR-039 §5 3단계 (#2728) — lock 활성 trip의 destination phase ETA 산출 출처 1건 적재.
 * 순수 관측(outcome='received') — 발사 판정에 영향 없음. isBurstDuplicate로 DEDUP_LOG_WINDOW_MS
 * 안의 같은 (reason, station) 중복은 drop해 매 FG cycle(5s 안팎)마다의 ring 점령을 막는다.
 */
export function logEtaSource(
  reason: 'eta-source-train-feed' | 'eta-source-gps-fallback',
  stationName: string | undefined,
): void {
  const name = stationName ?? '(unknown)';
  if (isBurstDuplicate(reason, name)) return;
  appendAlarmLog({ ts: Date.now(), source: 'fg-evaluated', outcome: 'received', reason, stationName: name });
}

/**
 * ADR-039 §5 4단계 (#2728) — lock 활성 trip에서 GPS 기반 발사 게이트가 발사를 억제하지 않고
 * 통과(예외 처리)시킨 1건 적재. 순수 관측(outcome='received') — 발사 판정에는 영향 없다(게이트를
 * 건너뛰었다는 사실만 기록). isBurstDuplicate로 DEDUP_LOG_WINDOW_MS 안의 같은 (reason, station)
 * 중복은 drop.
 *
 * 다음 라이드에서 "lock 활성이라 게이트를 건너뛴" 건수를 alarmLog dump에서 관측하기 위한 계측
 * (요구사항 4). lockless trip에는 호출되지 않는다 — 호출자(useStationAlarm.ts)가 lock 활성일 때만
 * 호출한다.
 */
export function logLockExemptGate(
  reason:
    | 'gate-phase-accuracy-lock-exempt'
    | 'gate-phase-time-integration-lock-exempt'
    | 'movement-low-accuracy-lock-exempt',
  stationName: string | undefined,
): void {
  const name = stationName ?? '(unknown)';
  if (isBurstDuplicate(reason, name)) return;
  appendAlarmLog({ ts: Date.now(), source: 'fg-evaluated', outcome: 'received', reason, stationName: name });
}

/**
 * #1616 (R8a) — lockless trip + route 활성 시 forward-only 가드(추정 arcStations)가 backward
 * jump candidate를 reject한 1건 적재. trackTrainProgress의 onFilteredBackward 콜백에서 호출.
 *
 * source='fg-evaluated' — picker는 FG 루프에서 동작. burst dedup으로 같은 stationName+reason
 * 연속 발생 시 burst 카운트만 누적(새 entry 생성 X) — 한 trip에서 폭주해 다른 entry 점령 방지.
 *
 * 측정 목적:
 *  - 1주 production: 본 reason count > 0이면 lockless 회복 path 동작 evidence.
 *  - false positive 감지: 동일 stationName에 burst count가 비정상적으로 높으면 추정 윈도우 정확도 의심.
 */
export function logSuppressedLocklessForwardOnly(input: {
  rejectedStationName: string;
  rejectedTrainNo: string;
}): void {
  const name = input.rejectedStationName;
  if (isBurstDuplicate('lockless-forward-only-block', name)) return;
  appendAlarmLog({
    ts: Date.now(),
    source: 'fg-evaluated',
    outcome: 'suppressed',
    reason: 'lockless-forward-only-block',
    stationName: name,
    usedTrainCode: input.rejectedTrainNo,
  });
}

/**
 * 정적 misfire 가드(movementGate.ts)가 차단한 발사 1건 적재 (#727).
 * source는 호출자에 따라 fg/silent-push-skipped/bg-scheduled 등 — 정적 회귀의 출처를 좁히기 위해.
 * stationName/kind/phaseId는 차단된 알람 컨텍스트. reason은 'movement-*' 4종 중 하나.
 */
export function logSuppressedMovement(input: {
  source: AlarmLogSource;
  stationName: string;
  kind?: AlarmLogKind;
  phaseId?: AlarmPhaseId;
  reason: Extract<AlarmLogReason, `movement-${string}`>;
}): void {
  if (isBurstDuplicate(input.reason, input.stationName)) return;
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: input.reason,
    stationName: input.stationName,
    kind: input.kind,
    phaseId: input.phaseId,
  });
}

/**
 * #746 — dismiss silence 게이트가 차단한 알람 1건 적재.
 * source는 호출 path를 식별: FG polling은 'fg', BG location task는 'bg',
 * silent push BG handler는 'silent-push-skipped'.
 */
export function logSuppressedDismissSilence(input: {
  source: AlarmLogSource;
  stationName: string;
  kind: AlarmLogKind;
  phaseId?: AlarmPhaseId;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'dismiss-silence',
    stationName: input.stationName,
    kind: input.kind,
    phaseId: input.phaseId,
  });
}

/**
 * 취침모드 첫 환승 알람 누수 차단 1건 적재 (#750).
 * source는 호출 path를 식별: scheduler 사전예약은 'bg-scheduled', FG polling은 'fg',
 * BG silent push 등은 'bg' / 'silent-push-skipped' 중 호출자가 결정.
 * 알람 유형은 항상 transfer이므로 kind 고정 — 호출자가 다시 채울 필요 없음.
 */
export function logSuppressedSleepFirstTransfer(input: {
  source: AlarmLogSource;
  stationName: string;
  phaseId?: AlarmPhaseId;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'sleep-first-transfer',
    stationName: input.stationName,
    kind: 'transfer',
    phaseId: input.phaseId,
  });
}

/**
 * #1236 (Epic #1204 D8 wire) — sleep 룰 게이트가 station-passed 카테고리에서 차단한 발사 1건 적재.
 * D8(#1227)에서 shouldSuppressBySleepRule이 'station-passed'도 차단하도록 확장됐고,
 * 본 PR이 dispatch path(FG GPS/arvlCd, BG)에서 동 게이트를 호출하도록 wire.
 * 2026-06-12 22:11:56 사가정 회귀 차단 evidence와 1:1 매핑.
 */
export function logSuppressedSleepStationPassed(input: {
  source: AlarmLogSource;
  stationName: string;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'sleep-first-station-passed',
    stationName: input.stationName,
    kind: 'station-passed',
  });
}

/**
 * #1010 — station-passed effect가 lock hydrate 직후 30s warmup window 동안 차단된 발사 1건 적재.
 * stationName은 nearestStation?.name — unknown이면 undefined.
 */
/**
 * #1208 (Epic #1204 D2) — station-passed가 trip 진행도 hop window 밖이라 차단된 발사 1건 적재.
 * candidateIndex/currentHopIndex가 모두 알려진 경우 phaseId 슬롯에 ":hop=cur/cand" 문자열로 노출.
 * source는 호출 path 식별: FG polling은 'fg', BG는 'bg' 등.
 */
export function logSuppressedHopWindow(input: {
  source: AlarmLogSource;
  stationName: string;
  currentHopIndex: number;
  candidateIndex: number;
  // #2373 — BG 채널은 station-passed가 아닌 phase 알람(transfer/destination)을 이 게이트로
  // 차단한다. kind/phaseId 미전달 시 기존 FG station-passed 호출부와 동일하게 동작(회귀 없음).
  kind?: AlarmLogKind;
  phaseId?: AlarmPhaseId;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'gate-hop-window',
    stationName: input.stationName,
    kind: input.kind ?? 'station-passed',
    phaseId: input.phaseId,
    currentHopIndex: input.currentHopIndex,
    candidateIndex: input.candidateIndex,
  });
}

/**
 * #1208 (Epic #1204 D2) — hop window SSOT 부재로 게이트 미적용 1건 적재.
 * estimator/lock/firedAlarms 셋 다 hop index를 결정하지 못한 graceful skip을 측정.
 */
export function logSuppressedHopWindowNoSource(input: {
  source: AlarmLogSource;
  stationName: string;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'gate-hop-window-no-source',
    stationName: input.stationName,
    kind: 'station-passed',
  });
}

/**
 * #2688 — early phase 출발 확인 게이트가 보류한 1건 적재.
 *
 * `evaluateAlarmPhase`의 `heldOut` out-param(승차역을 아직 벗어나지 않은 상태에서
 * remainingStops<=1이 만족된 이벤트)을 caller가 이 함수로 alarmLog에 기록한다. 억제(suppressed
 * dedup류)와 의미가 다르다 — 발사가 사라지는 게 아니라 다음 tick(출발 확인 후)으로 미뤄진다.
 * outcome은 그래도 'suppressed'로 적재(이번 tick 발사는 안 됐다는 사실 관측 목적)하되 reason으로
 * 구분 가능하게 한다.
 */
export function logSuppressedNotDeparted(input: {
  source: AlarmLogSource;
  stationName: string;
  kind: AlarmLogKind;
  phaseId?: AlarmPhaseId;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'gate-not-departed',
    stationName: input.stationName,
    kind: input.kind,
    phaseId: input.phaseId,
  });
}

/**
 * #1514 — lockless trip의 origin hop(arc[0] + currentHopIndex=0) station-passed 1건 차단 적재.
 *
 * `gate-hop-window`는 currentHopIndex ± windowSize 안의 candidate를 허용하므로 hopIndex=0일 때
 * arc[0] (출발역 자기 자신)이 통과한다. lockless trip은 사용자가 origin에 도달한 신호가 아니라
 * estimator default-hop이라 false positive — 본 reason으로 별도 분리해 운영에서 발생률을 추적한다.
 *
 * 호출자는 lock=null일 때만 본 함수를 호출 — lock 활성 trip은 boardingStationId 기준 origin
 * 알림이 정당 신호이므로 본 가드 미적용 (ADR-014 §4 사용자 명시 의향 동급 보장).
 */
export function logSuppressedOriginHopLockless(input: {
  source: AlarmLogSource;
  stationName: string;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'gate-origin-hop-lockless',
    stationName: input.stationName,
    kind: 'station-passed',
  });
}

/**
 * #1816 (paradigm shift Phase 1 보강) — lockless trip + 사용자 명시 의향 없음으로 FG device fire 차단.
 *
 * lock=null 상태(boardingPrompt 미응답 + BoardingTrainList 미탭)에서 FG 3 path
 * (GPS station-passed / ETA phase / subsurface verdict)가 역 통과·환승·도착 알람을 발사하던 회귀 차단.
 * lock 활성(lock !== null) trip은 gate 미통과 — ADR-010 §1, ADR-014 §B3 동급 보장.
 *
 * source는 호출 path별로:
 *   'fg'         : GPS station-passed / subsurface verdict
 *   'fg-evaluated': ETA phase / API imminent (fireAndLog 내부)
 *
 * kind는 호출자가 명시 — station-passed / transfer / destination 분포 측정.
 */
export function logSuppressedLocklessNoUserIntent(input: {
  source: AlarmLogSource;
  stationName: string;
  kind: AlarmLogKind;
  phaseId?: AlarmPhaseId;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'lockless-no-user-intent',
    stationName: input.stationName,
    kind: input.kind,
    phaseId: input.phaseId,
  });
}

/**
 * #2814 — PENDING lock(auto-lock fallback으로 실 trainCode 미해결) station-passed 억제 적재.
 * `logSuppressedLocklessNoUserIntent`와 형태는 같으나 reason이 다르다(lockless-pending-unresolved) —
 * lock !== null이라 lockless 카운트에 섞이면 "명시 의향 없음"과 "열차 미해결"을 구분할 수 없다.
 */
export function logSuppressedPendingLockUnresolved(input: {
  source: AlarmLogSource;
  stationName: string;
  kind: AlarmLogKind;
  phaseId?: AlarmPhaseId;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'lockless-pending-unresolved',
    stationName: input.stationName,
    kind: input.kind,
    phaseId: input.phaseId,
  });
}

/**
 * #1599 — boardingLock active 상태에서 candidate stationId === lock.boardingStationId일 때
 * station-passed 발사 1건 차단 적재. #1596(autoLock multi-signal consensus) 머지 전까지 band-aid.
 *
 * 2026-06-20 용마산 evidence: lock 활성 1초 후 lock origin (= boardingStationId) 자체에
 * station-passed fire → "출발도 안 했는데 통과 알람"(X1). lock origin은 사용자가 직접 탭한
 * 출발역이므로 station-passed의 의미상 첫 대상이 될 수 없다 (출발역에서 출발 → 다음 역이 첫 hop).
 *
 * 호출자는 lock 활성(lock !== null)이며 candidate.id === lock.boardingStationId일 때만 호출.
 * lockless 케이스는 'gate-origin-hop-lockless'(#1514)가 별도 담당.
 *
 * #2093 (B) — fg + fg-arvlcd 두 path가 매초 재평가 → 같은 (station, phase='station-passed')
 * 조합이 suppress로 확정된 채 반복 재평가되는 busy-loop 관측(gate-passed-event-on-lock-origin
 * 93회/70초, 2026-07-07 evidence). LOCK_ORIGIN_SUPPRESS_COOLDOWN_MS 동안은 재적재를 skip해
 * appendAlarmLog/Sentry breadcrumb 반복 비용을 제거한다 — 호출자는 이 함수 호출 전후로 이미
 * 항상 return하므로 fire/advance semantics는 변경되지 않는다(빈도 제한만).
 */
export const LOCK_ORIGIN_SUPPRESS_COOLDOWN_MS = 30_000;

export function logSuppressedPassedEventOnLockOrigin(input: {
  source: AlarmLogSource;
  stationName: string;
}): void {
  if (isBurstDuplicate('gate-passed-event-on-lock-origin', input.stationName, LOCK_ORIGIN_SUPPRESS_COOLDOWN_MS)) {
    return;
  }
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: 'gate-passed-event-on-lock-origin',
    stationName: input.stationName,
    kind: 'station-passed',
  });
}

/**
 * #1572 (T9, ADR-017) — device fire path SSoT 게이트 차단 1건 적재.
 *
 * 5 fire path(A=fg / B=fg-arvlcd / C=fg / D=fg / E=silent-push-skipped) 어디서든 본 helper 호출.
 * reason은 'gate-alarm-already-decided'(Gate A) 또는 'gate-station-already-passed'(Gate B).
 * stationName은 발사 시도된 station — DebugModal에서 어느 station에서 게이트가 동작했는지 추적.
 *
 * kind는 호출자가 명시 (station-passed/transfer/destination/imminent) — Sentry breadcrumb +
 * Counters section 분류에 사용.
 */
export function logSuppressedSsotFireGate(input: {
  source: AlarmLogSource;
  reason: 'gate-alarm-already-decided' | 'gate-station-already-passed';
  stationName: string;
  kind?: AlarmLogKind;
  phaseId?: AlarmPhaseId;
}): void {
  if (isBurstDuplicate(input.reason, input.stationName)) return;
  appendAlarmLog({
    ts: Date.now(),
    source: input.source,
    outcome: 'suppressed',
    reason: input.reason,
    stationName: input.stationName,
    kind: input.kind,
    phaseId: input.phaseId,
  });
}

export function logSuppressedStationPassedWarmup(stationName: string | undefined): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'fg',
    outcome: 'suppressed',
    reason: 'gate-station-passed-warmup',
    stationName,
    kind: 'station-passed',
  });
}

/**
 * #1012 (H5) — useStationAlarm hydration state machine transition 1건 적재.
 *
 * pre-hydrate → hydrating → storage-synced → ready 4단계 중 진입 직후 호출.
 * destinationId는 같은 trip 내 transition 묶음을 그루핑하기 위한 컨텍스트.
 * source는 'fg-hydrate' 재사용 — 기존 hydrate 측정과 동일 소스에서 phase별 reason으로 구분.
 *
 * outcome='received'는 정책적으로 "관찰 신호" 의미 (적재만 하고 발사·억제 없음).
 */
export type HydrationPhase = 'pre-hydrate' | 'hydrating' | 'storage-synced' | 'ready';

const HYDRATION_PHASE_REASON: Record<HydrationPhase, AlarmLogReason> = {
  'pre-hydrate': 'hydration-pre-hydrate',
  hydrating: 'hydration-hydrating',
  'storage-synced': 'hydration-storage-synced',
  ready: 'hydration-ready',
};

export function logHydrationTransition(
  phase: HydrationPhase,
  destinationId: string | null,
): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'fg-hydrate',
    outcome: 'received',
    reason: HYDRATION_PHASE_REASON[phase],
    destinationId,
  });
}

/**
 * #918 A3 PR2 (#729 흡수) → #2089 — safety-net(구 3종 통합) 사전 예약 알람의 fire-time
 * 재검증 실패 1건 적재.
 *
 * scheduledAlarmReceiver가 OS-fired identifier를 reconcile하기 직전에 호출 — 적재 후 fired set /
 * lastStationName 갱신을 skip해 stale 알람이 후속 상태(BG arrival 기준역 등)를 오염시키지 않게 한다.
 * source='bg-scheduled' 재사용 — preschedule path 출처 통일(stamp/fired log와 동일 source).
 */
/**
 * #918 — stationPrescheduler 알람의 fire-time 재검증 실패 1건 적재.
 * `revalidatePrescheduledAlarm`이 suppress를 반환하기 직전에 호출한다.
 * `logSuppressedSafetyNetRevalidation`과 동일 source/outcome 관례를 따르되, 재검증 항목이
 * 다르므로(sleepMode 게이트 포함) 별도 reason union을 갖는 sibling 함수로 분리한다.
 */
export function logSuppressedPrescheduledRevalidation(input: {
  reason: 'revalidate-no-trip' | 'revalidate-trip-token-mismatch' | 'revalidate-sleep-mode-on';
  stationName: string;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'bg-scheduled',
    outcome: 'suppressed',
    reason: input.reason,
    stationName: input.stationName,
  });
}

export function logSuppressedSafetyNetRevalidation(input: {
  reason:
    | 'revalidate-no-trip'
    | 'revalidate-trip-token-mismatch'
    // #2089 리뷰 P3(2) — route/destination storage 파싱 실패는 trip-token-mismatch와 원인이
    // 달라 분리(진단 시 "다른 trip 잔여 발화" vs "route 정보 없음"을 구분 가능해야 한다).
    | 'revalidate-route-missing'
    | 'revalidate-waypoint-mismatch'
    | 'revalidate-position-mismatch';
  stationName: string;
  phaseId?: AlarmPhaseId;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'bg-scheduled',
    outcome: 'suppressed',
    reason: input.reason,
    stationName: input.stationName,
    phaseId: input.phaseId,
  });
}

/**
 * #1357 (S1) — preschedule 시점 motion gate가 사전예약을 skip한 1건 적재.
 *
 * `prescheduleStationAlerts` / `scheduleHopsForLock` 진입 직후 motion=stationary 확정 시 호출.
 * source는 'bg-scheduled'로 통일(다른 preschedule path log와 동일 source).
 * channel은 stationName 슬롯에 'tba'|'bl'로 인코딩해 두 path 분포를 같은 reason 카운터에서 구분 가능.
 */
export function logScheduleSkipped(input: {
  channel: 'tba' | 'bl';
  reason: 'motion-stationary';
  destinationName?: string;
}): void {
  // channel + destinationName을 stationName 슬롯에 인코딩 — 새 컬럼 추가 없이 share dump 가시화.
  // destinationName 미상이면 channel만 기록.
  const stationName = input.destinationName
    ? `${input.channel}:${input.destinationName}`
    : input.channel;
  appendAlarmLog({
    ts: Date.now(),
    source: 'bg-scheduled',
    outcome: 'suppressed',
    reason: 'schedule-skipped-motion-stationary',
    stationName,
  });
}

/** #1021: boardingPrompt 발사 1건 적재. */
export function logBoardingPromptFired(input: {
  originStation: string;
  line: string;
  /** #2979 — OS 전달 시각(ms). 미전달 시 기존 동작 그대로(필드 생략). */
  deliveredAt?: number;
}): void {
  const ts = Date.now();
  appendAlarmLog({
    ts,
    source: 'boarding-prompt',
    outcome: 'fired',
    stationName: `${input.line}\u00b7${input.originStation}`,
    ...(input.deliveredAt !== undefined ? { deliveredAt: input.deliveredAt } : {}),
  });
  // #2861 (T2) — fire-and-forget. 실패해도 ring 적재(위)는 이미 완료 — 영속 daily counter 한
  // 건 손실만 발생(graceful, recordBoardingPromptDailyCount 내부에서 catch).
  //
  // #2979 — 분모는 `ts`(적재 시각) 기준을 유지한다. `deliveredAt`(OS 전달 시각)으로 바꾸면
  // 트레이 drain이 과거 알림을 소급 집계할 때 **지난 날짜 bucket**에 가산돼 daily counter가
  // 사후 변동한다(append-only 집계 계약 위반). `deliveredAt`은 진단 전용이다.
  void recordBoardingPromptDailyCount('displayed', ts);
}

/**
 * #2398 — UNNotificationCategory 등록 성공 1건 적재. `setup*Category`(notificationCategory.ts)가
 * `setNotificationCategoryAsync` 성공 직후 호출. categoryId + 버튼 개수/타이틀을 stationName
 * 슬롯에 인코딩 — 기존 schema 확장 없이 DebugModal 가시화(logBoardingPromptFired 패턴 재사용).
 */
export function logCategoryRegistrationSucceeded(input: {
  categoryId: string;
  buttonTitles: string[];
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'category-registration',
    outcome: 'fired',
    stationName: `${input.categoryId}:buttons=${input.buttonTitles.length}:[${input.buttonTitles.join('|')}]`,
  });
}

/**
 * #2398 — UNNotificationCategory 등록 실패 1건 적재. `setup*Category`의 삼킨 `catch {}`에서
 * 호출 — graceful 유지(throw 재전파 없음)한 채 실패 흔적만 device 덤프로 가시화.
 */
export function logCategoryRegistrationFailed(input: {
  categoryId: string;
  errorMessage: string;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'category-registration',
    outcome: 'suppressed',
    reason: 'category-registration-failed',
    stationName: `${input.categoryId}:${input.errorMessage}`,
  });
}

/**
 * #2398 — boardingPrompt 알림 수신 시 실제 categoryIdentifier 값 1건 적재.
 * #2627 — `useBoardingPromptDisplayLogger`의 FG `addNotificationReceivedListener` 콜백
 * (`logFgCategoryReceived`)에서만 호출한다 — BG drain(트레이 전체 재적재) 경로는 절대 호출하지
 * 않는다. categoryIdentifier가 null이면 문자열 'null'로 인코딩(AlarmLogEntry stationName은
 * string만 허용).
 *
 * `identifier`(notification.request.identifier)를 burst dedup 키로 사용 — 같은 identifier가
 * DEDUP_LOG_WINDOW_MS(기본 5s) 안에 재수신되면 drop(같은 notification이 FG 재전달되는 케이스),
 * 창 밖 재수신은 다시 적재한다(backend가 같은 collapseId로 진짜 재발사한 trip당 반복 신호를
 * 계측에서 지우지 않기 위함 — #2627 P1). identifier가 비어있으면(비정상 payload) categoryIdentifier
 * 값으로 bounded discriminator를 구성해 무경계 재적재를 막는다.
 */
export function logBoardingPromptCategoryReceived(input: {
  categoryIdentifier: string | null;
  payloadMatched: boolean;
  identifier?: string;
}): void {
  const discriminator =
    typeof input.identifier === 'string' && input.identifier.length > 0
      ? input.identifier
      : `no-identifier:${input.categoryIdentifier ?? 'null'}`;
  if (isBurstDuplicate('boarding-prompt-category-received', discriminator)) return;
  appendAlarmLog({
    ts: Date.now(),
    source: 'boarding-prompt-category-received',
    outcome: 'received',
    stationName: `category=${input.categoryIdentifier ?? 'null'}:payloadMatched=${input.payloadMatched}`,
  });
}

/**
 * #2067 (Phase 2-device, D3) — 취침모드 companion 알람(TTS/진동) 부가 1건 적재.
 *
 * device silentPushTask가 backend sleep-alarm-companion silent push 수신 후 sleepMode=true
 * 확인 → AlarmLocalAuthority 경유 TTS/진동 부가(알림 생성 없음) 시 호출. dashboard/observabilityMetrics는
 * `source='companion' + outcome='fired'` 로 companion wake count 산출.
 *
 * stationName은 `${nextLine}·${nextStation}` 형태로 인코딩해 boarding-prompt 패턴과 동일.
 */
export function logCompanionAlarmFired(input: {
  originStation: string;
  nextStation: string;
  nextLine: string;
  /** #3100 — wire 칸(타깃까지 실제 남은 정거장 수). 기본 칸(생략)이면 적재하지 않는다. */
  remainingStops?: number;
  /**
   * #3100 (O5) — 수신 시점 AppState. companion이 FG에서 실제로 task로 전달되는지(`active` 행 존재 여부)를
   * 배포 후 첫 덤프/D1 대조로 판정하는 측정 필드 — 없으면 FG 오버레이가 동작하지 않는다.
   */
  appState?: string;
  /** #3373 — 기기 로컬 배너 게시 성공 여부. 생략 = 미기록. */
  bannerPosted?: boolean;
  /** #3379 — AlarmKit 상태. 생략 = 미기록. */
  alarmKit?: CompanionAlarmKitStatus;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'companion',
    outcome: 'fired',
    stationName: `${input.nextLine}·${input.nextStation}`,
    ...(input.remainingStops !== undefined && { remainingStops: input.remainingStops }),
    ...(input.appState !== undefined && { appState: input.appState }),
    ...(input.bannerPosted !== undefined && { bannerPosted: input.bannerPosted }),
    ...(input.alarmKit !== undefined && { reason: `alarmkit-${input.alarmKit}` as const }),
  });
}

/**
 * #2284 (P1 wire matrix gap) — 막차 임박 알람 즉시 발사(`lastTrainAlarm.ts fireLastTrainAlarm`)
 * 1건 적재. `trigger: null`로 스케줄하므로 호출 시점이 곧 확정 발사 시점이다(OS 사전예약과
 * 달리 "예약≠발사" 갭 없음) — `appendAlarmLog`를 거쳐 fired-only 독립 버퍼(#2284)에도
 * genuine fire로 자동 반영된다.
 *
 * stationName은 로컬라이즈된 표시명이 아닌 origin의 정규 한글 station명이어야 한다 —
 * fired-only 버퍼가 `findLineByStationName`으로 line을 조회할 때 stations.json 원본과
 * 매칭돼야 하기 때문.
 */
export function logLastTrainAlarmFired(input: { stationName: string }): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'last-train-alarm',
    outcome: 'fired',
    stationName: input.stationName,
  });
}

/** #1021: 시간 윈도우별 boardingPrompt 발사 횟수. 5m / 1h / all. */
export const BOARDING_PROMPT_WINDOWS = [
  { key: '5m', label: '5m', ms: 5 * 60 * 1000 },
  { key: '1h', label: '1h', ms: 60 * 60 * 1000 },
  { key: 'all', label: 'all', ms: Infinity },
] as const;

export type BoardingPromptWindowKey = (typeof BOARDING_PROMPT_WINDOWS)[number]['key'];

export function countBoardingPromptByWindow(
  entries: readonly AlarmLogEntry[],
  now: number = Date.now(),
): Record<BoardingPromptWindowKey, number> {
  const counts: Record<BoardingPromptWindowKey, number> = { '5m': 0, '1h': 0, all: 0 };
  for (const entry of entries) {
    // #1170 — fired 중에서도 reason이 없는 entry만 "발사 빈도"로 계산. response/autolock telemetry
    // entry는 별도 채널이므로 제외(중복 집계 방지).
    if (entry.source !== 'boarding-prompt' || entry.outcome !== 'fired') continue;
    // #1167 — autolock outcome도 source='boarding-prompt'를 재사용하지만 outcome='suppressed'
    // 또는 reason='autolock-success'로 구분. 발사 빈도(#1021) 집계에는 reason 미설정 entry만 포함.
    // #1170 — response telemetry entry도 reason 필드를 채워 같은 규칙으로 제외된다.
    if (entry.reason !== undefined) continue;
    const ageMs = now - entry.ts;
    for (const { key, ms } of BOARDING_PROMPT_WINDOWS) {
      if (ageMs <= ms) counts[key] += 1;
    }
  }
  return counts;
}

/**
 * #1167 — boardingPrompt autoLock outcome 적재.
 *
 * 성공 시 outcome='fired' + reason='autolock-success', skip 시 outcome='suppressed' + skip 이유.
 * source='boarding-prompt'를 재사용해 한 화면에서 발사 빈도(#1021) + autolock 분포를 같이 본다.
 */
export type BoardingPromptAutoLockReason =
  | 'autolock-success'
  | 'autolock-no-trip'
  | 'autolock-arrivals-empty'
  | 'autolock-ambiguity'
  | 'autolock-station-lookup'
  | 'autolock-lock-failed'
  // #2407 — train 확정 실패해도 lock은 생성한 root-fix fallback 경로. trainCode=pending sentinel.
  | 'autolock-fallback-pending'
  // #2408 — 위험1 guard: fresh BG_LAST_STATION이 payload.line과 모순돼 stale prompt로 판단,
  // pending fallback lock 생성을 skip.
  | 'fallback-skipped-position-contradiction'
  // #2696 — payload.destinationDirection 미해결. isBoardableCandidate가 후보를 전부 배제한다.
  | 'autolock-direction-unresolved';

export function logBoardingPromptAutoLock(input: {
  reason: BoardingPromptAutoLockReason;
  originStation: string;
  line: string;
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'boarding-prompt',
    outcome: input.reason === 'autolock-success' ? 'fired' : 'suppressed',
    reason: input.reason,
    stationName: `${input.line}·${input.originStation}`,
  });
}

/** #2408 — `countBoardingPromptAutoLockOutcomes`/`countAutoLockReasonsByWindow`가 공유하는 0값 초기 분포. */
function createEmptyAutoLockReasonCounts(): Record<BoardingPromptAutoLockReason, number> {
  return {
    'autolock-success': 0,
    'autolock-no-trip': 0,
    'autolock-arrivals-empty': 0,
    'autolock-ambiguity': 0,
    'autolock-station-lookup': 0,
    'autolock-lock-failed': 0,
    'autolock-fallback-pending': 0,
    'fallback-skipped-position-contradiction': 0,
    'autolock-direction-unresolved': 0,
  };
}

/** #1167 — 최근 N건의 autolock outcome 분포 (운영 측정용). */
export function countBoardingPromptAutoLockOutcomes(
  entries: readonly AlarmLogEntry[],
): Record<BoardingPromptAutoLockReason, number> {
  const counts = createEmptyAutoLockReasonCounts();
  for (const entry of entries) {
    if (entry.source !== 'boarding-prompt') continue;
    const reason = entry.reason;
    if (reason === undefined) continue;
    if (reason in counts) counts[reason as BoardingPromptAutoLockReason] += 1;
  }
  return counts;
}

/**
 * #1687 — 시간 윈도우 기반 autolock outcome 분포 집계.
 *
 * `countBoardingPromptAutoLockOutcomes`와 동일 로직에 windowMs 시간 필터를 추가.
 * DebugModal Telemetry 섹션에서 "autoLock (1h)" 같은 최근 N분/시간 집계에 사용.
 *
 * @param entries  alarmLog 전체 엔트리 배열
 * @param windowMs 집계 윈도우(ms). `now - windowMs` 이후 엔트리만 포함.
 * @param now      현재 시각(epoch ms). 기본값 Date.now() — 테스트에서 고정값 주입 가능.
 */
export function countAutoLockReasonsByWindow(
  entries: readonly AlarmLogEntry[],
  windowMs: number,
  now: number = Date.now(),
): Record<BoardingPromptAutoLockReason, number> {
  const cutoff = now - windowMs;
  const counts = createEmptyAutoLockReasonCounts();
  for (const entry of entries) {
    if (entry.ts <= cutoff) continue;
    if (entry.source !== 'boarding-prompt') continue;
    const { reason } = entry;
    if (reason === undefined) continue;
    if (reason in counts) counts[reason as BoardingPromptAutoLockReason] += 1;
  }
  return counts;
}

/** #1170: boardingPrompt 사용자 응답 1건 적재. */
export function logBoardingPromptResponded(input: {
  outcome: 'boarded' | 'dismissed';
}): void {
  const ts = Date.now();
  appendAlarmLog({
    ts,
    source: 'boarding-prompt',
    outcome: 'received',
    reason: input.outcome === 'boarded' ? 'response-boarded' : 'response-dismissed',
  });
  // #2861 (T2) — fire-and-forget. logBoardingPromptFired와 동일 trade-off.
  void recordBoardingPromptDailyCount(input.outcome, ts);
}



// #1769 — accel-pattern-observed dedup: 같은 pattern 연속 1s 이내 repeat 시 drop.
// 4 pattern 각각 별도 타임스탬프. Map key = MotionLabel('automotive'|'walking'|'stationary'|'unknown').
export const ACCEL_PATTERN_DEDUP_MS = 1_000;
const lastAccelPatternTs = new Map<string, number>();

/**
 * #1769 — accelerometer pattern 관찰 1건 적재.
 *
 * accelerometer fingerprint cycle에서 pattern이 결정될 때 호출된다.
 * pattern: 'automotive' | 'walking' | 'stationary' | 'unknown'
 * 1s dedup — 같은 pattern이 연속 발생해도 1건만 적재. 다른 pattern으로 전환되면 즉시 새 엔트리.
 * source='accel-pattern-observed', outcome='received' (관찰 신호).
 */
export function logAccelPatternObserved(pattern: 'automotive' | 'walking' | 'stationary' | 'unknown'): void {
  const now = Date.now();
  const last = lastAccelPatternTs.get(pattern);
  if (last !== undefined && now - last < ACCEL_PATTERN_DEDUP_MS) return;
  lastAccelPatternTs.set(pattern, now);
  appendAlarmLog({
    ts: now,
    source: 'accel-pattern-observed',
    outcome: 'received',
    // stationName 슬롯에 pattern 인코딩 — 기존 schema 확장 없이 DebugModal에서 가시화.
    stationName: pattern,
  });
}

/** 테스트용 — accel-pattern dedup 윈도우 리셋. */
export function _resetAccelPatternWindowForTests(): void {
  lastAccelPatternTs.clear();
}

// #1503 (M3 Sub C wire) — boardable lookup dedup: 같은 (status,line,stationName)
// 연속 1s 이내 repeat 시 drop. journeyTimeline 엔진은 stable 입력에 대해 idempotent
// 결과를 내므로 매 cycle마다 같은 leg 결과 반복 적재되는 burst를 차단.
export const BOARDABLE_LOOKUP_DEDUP_MS = 1_000;
const lastBoardableLookupTs = new Map<string, number>();

/**
 * #1503 (M3 Sub C wire) — boardable train timetable lookup 결과 1건 적재.
 *
 * journeyTimeline 시간표 조회 후 호출: status='ok' → outcome='received',
 * 그 외(no-timetable / station-missing / day-type-unknown / no-departures / direction-null)
 * → outcome='suppressed'. backend `alarmLogStats`가 boardableLookupCounts 누적,
 * `observabilityMetrics.boardableMissRatio`가 (miss / (ok + miss))로 계산.
 *
 * dedup key: `${status}|${line}|${stationName}` — 같은 leg 재계산 시 1s 윈도우 1건만.
 * 다른 leg(line/stationName 다른) 또는 status 전환(ok↔miss)은 즉시 새 엔트리.
 *
 * stationName 슬롯은 dedup/forward 모두에서 raw station name을 그대로 사용 — backend
 * 집계는 outcome 분기만 보고 stationName은 RCA용 (어느 환승역에서 miss 빈발).
 */
export function logBoardableLookupResult(input: {
  status: 'ok' | 'miss';
  line: string;
  stationName: string;
}): void {
  const key = `${input.status}|${input.line}|${input.stationName}`;
  const now = Date.now();
  const last = lastBoardableLookupTs.get(key);
  if (last !== undefined && now - last < BOARDABLE_LOOKUP_DEDUP_MS) return;
  lastBoardableLookupTs.set(key, now);
  appendAlarmLog({
    ts: now,
    source: 'boardable-lookup',
    outcome: input.status === 'ok' ? 'received' : 'suppressed',
    stationName: input.stationName,
  });
}

/** 테스트용 — boardable lookup dedup 윈도우 리셋. */
export function _resetBoardableLookupWindowForTests(): void {
  lastBoardableLookupTs.clear();
}

// #1957 (#1503 잔여 1/3) — ground-truth-response outcome 매핑.
// useTripGroundTruthStore의 outcome union('accurate'/'inaccurate'/'unanswered')을 alarmLog
// outcome 슬롯('fired'/'suppressed'/'received')으로 변환. backend alarmLogStats가 outcome 분기로
// groundTruthCounts(yes/no/pending) 누적. 데이터 주도 매핑 — 새 outcome 추가 시 이 record만 수정.
const GROUND_TRUTH_OUTCOME_TO_ALARM_LOG_OUTCOME: Readonly<
  Record<'accurate' | 'inaccurate' | 'unanswered', AlarmLogOutcome>
> = {
  accurate: 'fired', // yes (정답)
  inaccurate: 'suppressed', // no (오답)
  unanswered: 'received', // pending (회피/dismiss/자동 만료)
};

/**
 * #1957 (#1503 잔여 1/3) — M2 사용자 정답지 응답 1건 적재.
 *
 * `useTripGroundTruthStore.respond()`가 호출 직후 alarmLog에 stamp한다.
 * trip corrId가 stationName 슬롯에 인코딩 — backend alarmLogStats가 outcome 분기만 보고
 * groundTruthCounts(yes/no/pending) 누적, observabilityMetrics.algorithmAccuracyRatio
 * = yes / (yes + no) 산출. corrId는 RCA용 (어느 trip에서 inaccurate 빈발).
 *
 * dedup 없음 — 응답 1건당 1 stamp가 1:1 신호. 사용자가 동일 trip에 대해 두 번 응답할 수
 * 없으므로 (store.respond가 pendingPrompt를 null로 비워서 차단) burst 가능성 없음.
 */
export function logGroundTruthResult(input: {
  corrId: string;
  outcome: 'accurate' | 'inaccurate' | 'unanswered';
}): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'ground-truth-response',
    outcome: GROUND_TRUTH_OUTCOME_TO_ALARM_LOG_OUTCOME[input.outcome],
    stationName: input.corrId,
  });
}

/**
 * #1972 (#1503 잔여 3/3) — lockless trip 종료 시 fire counter == 0 분기 stamp.
 *
 * `triggerTripEndRecall`이 trip telemetry forward 직전에 호출한다. 입력 분기:
 *   - fireCount >= 1                              → outcome='fired'      (정상 동작)
 *   - fireCount == 0 && userIntentDeclared=true   → outcome='suppressed' (진짜 miss)
 *   - fireCount == 0 && userIntentDeclared=false  → outcome='received'   (paradigm intent)
 *
 * `lesson_silent_push_zero_is_paradigm_intent` 패턴 — 사용자가 informational mode 토글을 끈 상태
 * (infoModeEnabled=false)에서 lockless trip 종료 시 fire 0건은 본질적 동작(paradigm intent)이며
 * miss로 분류해서는 안 된다. backend alarmLogStats가 outcome 분기로 locklessTripCounts
 * { miss, fired, paradigmIntent }를 누적, observabilityMetrics.locklessTripMissRatio
 * = miss / (miss + fired) 산출 (paradigmIntent는 분모/분자 모두 제외).
 *
 * stationName 슬롯에 `fireCount:userIntent` 인코딩 — DebugModal RCA용.
 *
 * dedup 없음 — trip 1건당 1 stamp가 1:1 신호. trip 종료 자체가 1회성 이벤트.
 *
 * @param input.fireCount alarmLog ring scan으로 산출한 trip 동안 fired outcome 알람 수.
 * @param input.userIntentDeclared `useUserIntentStore.infoModeEnabled` 값. paradigm intent 분기 기준.
 */
export function logLocklessTripEnd(input: {
  fireCount: number;
  userIntentDeclared: boolean;
}): void {
  const outcome: AlarmLogOutcome =
    input.fireCount >= 1
      ? 'fired'
      : input.userIntentDeclared
        ? 'suppressed'
        : 'received';
  appendAlarmLog({
    ts: Date.now(),
    source: 'lockless-trip-end',
    outcome,
    stationName: `${input.fireCount}:${input.userIntentDeclared ? 'intent' : 'paradigm'}`,
  });
}

/**
 * #1887 (RC-14 paradigm 4) — 환승역 도달 + motion stationary 30s + 거리/grace 모두 충족 시
 * transfer 분기 자동 lock release 발생을 1건 stamp.
 *
 * device-side self-contained evidence — push notification fire는 backend cascade(RC-13/RC-16)
 * 의존이라 본 PR 범위 외. 7일 production 측정에서:
 *   - `leg_swap_prompt_fired` count > 0 (= leg 전환 detect 성공 빈도)
 *   - `autoLock_fired_count = 0` (= RC-1 paradigm 1 회귀 없음) 와 같이 본다.
 *
 * stationName 슬롯에 `fromLine·transferStationName` 인코딩 — 기존 schema 확장 없이 DebugModal
 * 가시화 (logBoardingPromptFired 패턴 재사용).
 */
export function logLegTransition(input: { fromLine: string; transferStationName: string }): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'leg-transition',
    outcome: 'fired',
    stationName: `${input.fromLine}·${input.transferStationName}`,
  });
}

/**
 * #2699 (요구사항 4) — subsurface 값이 flap-quarantine 게이트를 통과해 backend register
 * 트리거로 실제 승격된 시점 1건 적재. `useApnsTripRegistration`의 confirm effect가 "새로운
 * 전환"으로 판단할 때만 호출된다(flap으로 판단해 되돌리는 보정 경로는 호출하지 않음).
 *
 * #2699 (리뷰 지적, PR #2789 리뷰 2라운드 — 항목 4) — `outcome`은 항상 `'received'`로
 * 고정한다(이 entry는 사용자에게 노출되는 알람이 아니라 진단 stamp — 다른 non-alarm
 * source들과 동일 관례, `logAccelPatternObserved` 참고). 이전 버전은 `hasActiveTrip`을
 * `outcome`('fired'/'received')으로 인코딩했으나, `outcome==='fired'`를
 * `FIRED_ALARM_SOURCES` 화이트리스트 없이 **직접** 필터링하는 기존 소비자가 이미 여럿
 * 있다(`recallMetrics.ts`, `boardingPromptMonitor.ts` 등) — 이 entry가 `outcome:'fired'`를
 * 띠면 그런 소비자들의 "실제 알림 발사 수" 집계를 오염시킨다(리뷰 재지적). `hasActiveTrip`은
 * 대신 기존 `stationName` 인코딩 슬롯에 함께 실어 DebugModal에서 여전히 가시화한다.
 *
 * 다음 라이드 덤프에서 이 로그와 실제 `POST /trips` CALL 횟수를 대조해 RCA를 완전히 닫는다
 * (`stationName`의 `activeTrip=true` 항목만 register를 유발했을 것으로 기대).
 */
export function logSubsurfaceRegisterTransition(next: boolean, hasActiveTrip: boolean): void {
  appendAlarmLog({
    ts: Date.now(),
    source: 'subsurface-register-confirmed',
    outcome: 'received',
    // stationName 슬롯에 확정된 값 + hasActiveTrip 함께 인코딩 — 기존 schema 확장 없이
    // DebugModal에서 가시화(logAccelPatternObserved와 동일 관례).
    stationName: `subsurface=${next}|activeTrip=${hasActiveTrip}`,
  });
}

/**
 * #3006 PR-1 — register(POST /trips) 억제 skip 1건 적재.
 *
 * 억제 구간 중 main effect/token listener/Tier 1/Tier 2/retry가 같은 사유로 연달아 막히므로
 * 사유별 burst dedup(5s)을 적용해 alarmLog(200-cap)가 점령당하지 않게 한다.
 */
export function logRegisterSuppressed(reason: 'rate-limited' | 'backend-degraded'): void {
  if (isBurstDuplicate('register-suppressed', reason)) return;
  appendAlarmLog({
    ts: Date.now(),
    source: 'register-suppressed',
    outcome: 'suppressed',
    reason,
  });
}

// ── CRUD ──

// 모듈 스코프 mutable state (#735 batched write).
// 단일 프로세스 단일 인스턴스 가정 — React Native 앱 1 process.
//
// 동시성: JS는 single-thread지만 *await 사이*에 다른 microtask가 끼어든다 → RMW race 가능.
// flushInFlight Promise mutex로 두 개 이상의 flush가 동시에 getItem/setItem 사이클을 돌지 않도록
// 직렬화한다. 단순 single-thread 가정만으론 lost-update가 발생한다 (review #1 발견).
let pendingEntries: AlarmLogEntry[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let oldestPendingTs: number | null = null;
let flushInFlight: Promise<void> | null = null;

/**
 * 알람 로그 1건 적재 (#735 — 동기 in-memory push).
 *
 * 기존 RMW 동작에서 변경: 즉시 storage write 안 함. 메모리 pending에 push하고 debounce/max-delay
 * 정책에 따라 일괄 flush. UI(DebugModal)는 getAlarmLog()가 pending 병합해 반환하므로 즉시 가시.
 *
 * 호출자는 await 불필요 (void). 손실 cap을 더 줄여야 하는 critical 경로(silent push BG task 종료
 * 직전 등)에서는 await flushAlarmLog() 명시 호출.
 */
export function appendAlarmLog(entry: AlarmLogEntry): void {
  // #1024 — burst inline counter: reason이 있는 억제 엔트리에서 마지막 pendingEntry가
  // 동일한 (source, reason, kind, phaseId, stationName)이면 count++하고 ts를 갱신한다.
  if (entry.reason !== undefined && pendingEntries.length > 0) {
    const last = pendingEntries[pendingEntries.length - 1];
    if (
      last.reason === entry.reason &&
      last.source === entry.source &&
      last.kind === entry.kind &&
      last.phaseId === entry.phaseId &&
      last.stationName === entry.stationName
    ) {
      last.count = (last.count ?? 1) + 1;
      last.ts = entry.ts;
      scheduleFlush();
      return;
    }
  }
  pendingEntries.push(entry);
  oldestPendingTs ??= Date.now();
  scheduleFlush();
  // #1578 — alarmLog ring → Sentry breadcrumb forward (opt-in 시만 발사, 내부에서 no-op gate).
  // PII: stationName은 공개 정보로 허용. location/distance는 노출하지 않는다.
  addDomainBreadcrumb('alarm', `${entry.source}/${entry.outcome}`, {
    kind: entry.kind,
    phaseId: entry.phaseId,
    reason: entry.reason,
    stationName: entry.stationName,
    trigger: entry.trigger,
  });
  // #1578 — X event 실시간 alert. 가치 손상 reason → Sentry captureMessage(level=error).
  // captureXEvent 내부에서 opt-in 미동의 시 no-op.
  forwardXEventIfApplicable(entry);
}

/**
 * #1578 — V/X acceptance 표 매핑.
 *
 *  - `gate-stale-location` (SSoT lastAdvanceAt < now-5min에 fire) → X3
 *  - `revalidate-waypoint-mismatch` (BG scheduled queue 잔존 → 잘못된 waypoint로 발사 시도) → X11
 *
 * 추가 매핑은 후속 PR에서 (V8c motion gate burst → X4 등).
 */
function forwardXEventIfApplicable(entry: AlarmLogEntry): void {
  if (entry.reason === 'gate-stale-location') {
    captureXEvent('X3-stale-alarm', {
      source: entry.source,
      kind: entry.kind,
      phaseId: entry.phaseId,
      stationName: entry.stationName,
      locationAgeMs: entry.locationAgeMs,
    });
  } else if (entry.reason === 'revalidate-waypoint-mismatch') {
    captureXEvent('X11-bg-scheduled-leak', {
      source: entry.source,
      kind: entry.kind,
      phaseId: entry.phaseId,
      stationName: entry.stationName,
    });
  }
}

function fireAndForgetFlush(): void {
  // flushAlarmLog는 doFlushOnce 내부 try/catch로 모든 storage 에러를 swallow하므로 reject 안 함.
  // 따라서 별도 .catch가 dead branch라 생략 — Promise floating은 의도된 fire-and-forget.
  flushAlarmLog();
}

function scheduleFlush(): void {
  // 가장 오래된 pending이 MAX_DELAY 도달했으면 즉시 flush.
  // 기존 flushTimer는 doFlushOnce에서 클리어 — 본 위치에서 중복 클리어 불필요.
  if (oldestPendingTs != null && Date.now() - oldestPendingTs >= FLUSH_MAX_DELAY_MS) {
    fireAndForgetFlush();
    return;
  }
  if (flushTimer != null) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    fireAndForgetFlush();
  }, FLUSH_DEBOUNCE_MS);
}

/**
 * 메모리 pending을 storage에 1회 RMW로 일괄 적재 (#735).
 *
 * 호출 시점:
 *   1) scheduleFlush의 debounce timer 만료
 *   2) MAX_DELAY 즉시 flush
 *   3) AppState 'background'/'inactive' 진입 (모듈 스코프 listener)
 *   4) silentPushTask 종료 직전 명시 호출 (BG task 시간 만료 직전 손실 방지)
 *   5) 테스트
 *
 * 동시성 안전 (review P1 fix):
 *   - 첫 호출자만 doFlushOnce()를 실제 실행하고, 그 promise를 flushInFlight에 저장.
 *   - 중첩 호출자(다른 트리거가 동시에 flush 요청)는 같은 flushInFlight를 await한 뒤,
 *     자신이 추가한 pending이 남아있으면 재귀 호출로 다음 RMW 사이클을 보장.
 *   - JS single-thread는 동기 구간만 보호 — await 사이엔 다른 microtask가 끼어들어
 *     두 doFlushOnce가 같은 storage 상태를 보고 서로의 write를 덮는 lost-update가 발생.
 *     본 mutex 패턴이 RMW를 직렬화.
 */
export async function flushAlarmLog(): Promise<void> {
  if (flushInFlight) {
    await flushInFlight;
    // 직전 flush 중에 우리(다른 caller)가 추가한 entry가 남아있으면 다음 cycle로 적재 보장.
    if (pendingEntries.length > 0) await flushAlarmLog();
    return;
  }
  if (pendingEntries.length === 0) return;
  flushInFlight = doFlushOnce();
  try {
    await flushInFlight;
  } finally {
    flushInFlight = null;
  }
}

async function doFlushOnce(): Promise<void> {
  const toFlush = pendingEntries;
  pendingEntries = [];
  oldestPendingTs = null;
  if (flushTimer != null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  try {
    const raw = await AsyncStorage.getItem(ALARM_LOG_KEY);
    const existing: AlarmLogEntry[] = raw ? safeParse(raw) : [];
    const next = [...existing, ...toFlush];
    // FIFO: 가장 오래된 것부터 drop
    const trimmed = next.length > ALARM_LOG_BUFFER_SIZE
      ? next.slice(next.length - ALARM_LOG_BUFFER_SIZE)
      : next;
    await AsyncStorage.setItem(ALARM_LOG_KEY, JSON.stringify(trimmed));
  } catch (e) {
    logger.error('알람 로그 적재 실패:', e);
  }
  // #2284 — 같은 flush 사이클(동일 mutex 보호 구간) 안에서 fired-only 독립 버퍼도 함께 적재.
  // alarmLog write 실패와 독립적으로 시도 — 자체 try/catch로 격리.
  await flushFiredAlarmLog(toFlush);
}

/**
 * #2284 — pendingEntries 중 "실제 사용자에게 노출된" fired 엔트리만 골라 독립 버퍼에 적재.
 *
 * `FIRED_ALARM_SOURCES`(위 정의, countFiredAlarms가 쓰는 것과 동일 SSoT)로 metadata stamp
 * (boarding-prompt/lifecycle-backstop/lockless-trip-end 등)를 걸러낸다 — 이 버퍼가 "발사=사용자
 * 알림 노출"만 담아야 fired count가 다시 거짓말하지 않는다.
 *
 * appendAlarmLog를 거치는 모든 발사 경로(scheduleNotification/LA 계열 helper: logFiredAlarm /
 * logFiredStationPassed / logScheduledAlarm / logCompanionFired 등)가 단일 진입점이므로 신규
 * 발사 경로가 추가돼도 이 하나의 hook이 자동으로 커버한다 — 호출부별 개별 wiring 불필요.
 */
async function flushFiredAlarmLog(entries: readonly AlarmLogEntry[]): Promise<void> {
  const fired = entries.filter(
    (e) => e.outcome === 'fired' && FIRED_ALARM_SOURCES[e.source],
  );
  if (fired.length === 0) return;
  try {
    const raw = await AsyncStorage.getItem(FIRED_ALARM_LOG_KEY);
    const existing: FiredAlarmLogEntry[] = raw ? safeParseFired(raw) : [];
    const additions: FiredAlarmLogEntry[] = fired.map((e) => ({
      ts: e.ts,
      kind: e.kind ?? 'unknown',
      station: e.stationName ?? 'unknown',
      line: e.stationName ? findLineByStationName(e.stationName) : null,
      channel: e.source,
    }));
    const next = [...existing, ...additions];
    const trimmed = next.length > FIRED_ALARM_LOG_BUFFER_SIZE
      ? next.slice(next.length - FIRED_ALARM_LOG_BUFFER_SIZE)
      : next;
    await AsyncStorage.setItem(FIRED_ALARM_LOG_KEY, JSON.stringify(trimmed));
  } catch (e) {
    logger.error('fired 알람 로그 적재 실패:', e);
  }
}

export async function getAlarmLog(): Promise<AlarmLogEntry[]> {
  try {
    const raw = await AsyncStorage.getItem(ALARM_LOG_KEY);
    const persisted: AlarmLogEntry[] = raw ? safeParse(raw) : [];
    // #735 — pending 병합. UI는 최신 상태를 즉시 봐야 한다(flush 전 적재 entry 포함).
    // pending은 시간순으로 push되므로 persisted 뒤에 concat.
    if (pendingEntries.length === 0) return persisted;
    const merged = [...persisted, ...pendingEntries];
    return merged.length > ALARM_LOG_BUFFER_SIZE
      ? merged.slice(merged.length - ALARM_LOG_BUFFER_SIZE)
      : merged;
  } catch (e) {
    logger.error('알람 로그 읽기 실패:', e);
    // storage 실패해도 pending은 노출 — 진단 가시성 유지.
    return [...pendingEntries];
  }
}

export async function clearAlarmLog(): Promise<void> {
  // #735 — pending도 초기화. flush race로 storage 비운 후 pending이 다시 적재되지 않도록.
  pendingEntries = [];
  oldestPendingTs = null;
  if (flushTimer != null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  try {
    await AsyncStorage.removeItem(ALARM_LOG_KEY);
  } catch (e) {
    logger.error('알람 로그 삭제 실패:', e);
  }
}

/**
 * #2284 — fired-only 독립 버퍼 read. alarmLog와 분리된 key라 rotate와 무관하게 항상
 * 실제 발사 기록만 반환한다. DebugModal의 "Notifications fired" 섹션/dump가 이 함수로
 * 전환됐다 — 기존 `logs.filter(outcome==='fired')` 파생값(rotate 절단 상속) 대체.
 */
export async function getFiredAlarmLog(): Promise<FiredAlarmLogEntry[]> {
  try {
    const raw = await AsyncStorage.getItem(FIRED_ALARM_LOG_KEY);
    return raw ? safeParseFired(raw) : [];
  } catch (e) {
    logger.error('fired 알람 로그 읽기 실패:', e);
    return [];
  }
}

/** #2284 — fired-only 독립 버퍼 clear. DebugModal handleClear가 alarmLog와 함께 초기화. */
export async function clearFiredAlarmLog(): Promise<void> {
  try {
    await AsyncStorage.removeItem(FIRED_ALARM_LOG_KEY);
  } catch (e) {
    logger.error('fired 알람 로그 삭제 실패:', e);
  }
}

/**
 * 테스트 전용 — 모듈 스코프 상태 초기화 (#735).
 * pendingEntries / flushTimer / oldestPendingTs를 reset해 테스트 간 격리.
 * production 호출 금지.
 */
export function resetAlarmLogForTest(): void {
  pendingEntries = [];
  oldestPendingTs = null;
  if (flushTimer != null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  flushInFlight = null;
}

function safeParse(raw: string): AlarmLogEntry[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      logger.error('알람 로그 형태 손상(비배열) — 빈 로그로 초기화');
      return [];
    }
    return parsed;
  } catch {
    logger.error('알람 로그 JSON 손상 — 빈 로그로 초기화');
    return [];
  }
}

/** #2284 — fired-only 독립 버퍼 전용 파싱. safeParse와 동일 손상 방어 정책, 별도 로그 문구. */
function safeParseFired(raw: string): FiredAlarmLogEntry[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      logger.error('fired 알람 로그 형태 손상(비배열) — 빈 로그로 초기화');
      return [];
    }
    return parsed;
  } catch {
    logger.error('fired 알람 로그 JSON 손상 — 빈 로그로 초기화');
    return [];
  }
}

// #735 — AppState 'background'/'inactive' 진입 시 자동 flush. OS suspend 전 pending 손실 방지.
// 모듈 로드 시 1회 등록 (singleton). subscription.remove는 production에서 불필요 (앱 lifetime 동일).
function handleAppStateChange(state: AppStateStatus): void {
  if (state === 'background' || state === 'inactive') {
    fireAndForgetFlush();
  }
}
AppState.addEventListener('change', handleAppStateChange);

/**
 * 테스트 전용 — AppState 전환 시뮬레이트 (#735).
 * 모듈 스코프 listener 등록은 jest.mock 호이스팅과 race 발생하기 쉬워, 캡처된 listener를
 * 외부에서 호출하기 어렵다. 테스트는 본 helper로 handleAppStateChange를 직접 트리거.
 * production 호출 금지.
 */
export function _simulateAppStateForTest(state: AppStateStatus): void {
  handleAppStateChange(state);
}

/**
 * 알람 로그 항목에서 지정된 reason 목록에 해당하는 항목만 집계 (#1025).
 * DebugModal Gates 섹션에서 gate/movement reason별 분포를 시각화하는 데 사용.
 * 결과: `reason → count` (count > 0인 항목만). 빈 객체이면 관련 항목 없음.
 */
export function countGateReasons(
  logs: readonly AlarmLogEntry[],
  reasons: readonly AlarmLogReason[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  const reasonSet = new Set<string>(reasons);
  for (const entry of logs) {
    if (entry.reason && reasonSet.has(entry.reason)) {
      counts[entry.reason] = (counts[entry.reason] ?? 0) + 1;
    }
  }
  return counts;
}

/**
 * #1682/#1692 — suppressed reason별 집계 (시간 윈도우 필터링, top-N 옵션).
 *
 * summarizeAlarmLogCounters에 시간 윈도우 필터를 추가한 래퍼.
 * windowMs 이내 suppressed 엔트리만 집계해 반환. read-only, write 부담 0.
 *
 * count 내림차순 정렬 — 가장 빈번한 reason이 상단에 노출.
 *
 * @param entries  alarmLog 전체 또는 부분 스냅샷
 * @param windowMs 집계 윈도우 (ms). 기본값 1h. 0 이하이면 빈 배열 반환. Infinity이면 전체.
 * @param now      기준 시각 (ms epoch). 테스트 결정성용. 기본값 Date.now().
 * @param topN     반환할 최대 reason 수. 미지정 시 전체 반환.
 */
export function countAlarmLogReasonsByWindow(
  entries: readonly AlarmLogEntry[],
  windowMs: number = 60 * 60 * 1000,
  now: number = Date.now(),
  topN?: number,
): AlarmLogReasonCounter[] {
  if (windowMs <= 0) return [];
  const windowed = entries.filter((e) => now - e.ts <= windowMs);
  const result = summarizeAlarmLogCounters(windowed);
  return topN !== undefined ? result.slice(0, topN) : result;
}

/**
 * #1682 — 최근 N건의 suppressed reason raw entries 반환.
 *
 * DebugModal Telemetry 섹션에서 suppressed reason 분포를 빠르게 파악하기 위한 헬퍼.
 * reason 미설정 항목은 포함되지 않는다 (순수 suppressed signal만 취급).
 * 시간 역순 정렬 (최신이 앞) — DebugModal 표시에 직접 사용 가능.
 *
 * @param entries alarmLog 전체 또는 부분 스냅샷
 * @param n       반환할 최대 항목 수. 0 이하이면 빈 배열 반환.
 */
export function lastNReasons(
  entries: readonly AlarmLogEntry[],
  n: number,
): AlarmLogEntry[] {
  if (n <= 0) return [];
  const suppressed = entries.filter((e) => e.outcome === 'suppressed' && e.reason !== undefined);
  return suppressed.slice(-n).reverse();
}
