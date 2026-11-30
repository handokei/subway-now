# ADR-048 — 취침 알람 "N역 전부터": 칸·방식·leg 단위

- 상태: Proposed (2026-10-24)
- 관련: #3100, ADR-024, ADR-023, ADR-041, ADR-042, `tasks/plan-2026-10-24-3100-minimal.md`
- 번호 배정: 043 lock-only 초안, 044 S1, 045 KV 절감, 046 device-departure-memory, 047 trip-instance-identity가 계획에서 예약돼 있어 048을 쓴다.

---

## 배경

취침 알람은 현재 환승역·하차역 "1개 역 전" 한 번뿐이다(ADR-024 스펙 표). 사용자 요구(2026-10-20, 2026-10-23, #3100):

> "취침모드에서 최대 3개역 전부터 알람이나 알림이 올 수 있도록 하자. 1~3개역 전에 알람 알림을 선택할 수 있고 …"
> "2역이면 두개 역 다 울리는 것이고, 1개역 3개역이면 그 환승 또는 하차 역 n 역 전 부터 매 역 울리는 것임."
> "이거는 설정탭에서 진행하는 것이고 ui 는 단어 글 만 바꾸면 되는거잖아"
> "알림과 알람은 겹쳐도 아무 문제가 없어"
> "용마산 -> 건대 -> 뚝섬 일 때 3개 역전이면, 건대 부터 건대 알람자체가 2개가 되고 … leg-1부터 알람을 가져오지 말고 leg-2부터 3개역 전이라도 그냥 2개역전부터 울릴 수있도록"
> "매역 알람, 선택한 역에서만 알람 체크 박스도 만들자"
> D-1 (10/23): 구간 출발역 알람(짧은 leg에서 출발역/환승역이 'N역 전' 범위에 들어가는 경우)은 그 leg 열차가 출발역을 떠난 것이 확인된 뒤 울린다(탑승 확인 즉시 X — #2688 40초 오발사 방지). 기본값 사용자(1역 전)는 출발역 알람을 적용하지 않아 현행과 동일.
> D-2 (10/23): "취침모드에서 알림은 없어도 돼" -> 설정에서 알림 열 삭제, 알람만 N역 전부터 선택(행 = N역 전, 발사 방식 = 매 역 / 선택한 역에서만). 취침 트립의 매역 알림은 현행 그대로.

## 이 ADR이 수정·대체·모순하는 결정

- **ADR-024 스펙 표 `발사 시점` 행(§결정 1, 알람 열 "환승역/도착역 1개 역 전")**: "1개 역 전 고정"을 **(방식, 칸 집합 {N}) 설정**으로 재배정한다. 기본값은 `{선택한 역에서만, {1역 전}}`이라 기본 사용자의 발사 시점·키·문구·wire는 바이트 동일하다(PR-1 golden). 알림 열(매역 알림)의 **설정 UI**는 D-2로 삭제하되, 알림 열의 **취침 mute 범위는 아래 개정(2026-10-25)으로 intermediate 한정으로 축소**한다(ADR-024 `:29` 재배정, 이 절 마지막 항목 참조).
- **ADR-024 스펙 표 `제약` 행("1역 전 = 출발역이면 발사 금지")**: 기본값에서는 그대로 유지한다. **비기본 설정에서만** "leg 길이가 N 이하인 칸"을 허용하되 그 leg 열차가 출발역을 **떠난 것이 확인된 뒤**에 발사하도록 재정의한다(D-1; 구현은 PR-6, 그 전에는 해당 칸이 울리지 않을 뿐 오발사 없음). 즉 금지 → "출발 미확인 시 금지, 출발 확인 후 허용"으로 재배정한다.
- **ADR-023 "Backend는 취침 무관 발사" / `sleepModeEnabled` monitoring 전용**: 취침 알람 발사 게이트(`evaluateSleepAlarmTrigger`)가 이미 `trip.sleepModeEnabled === true`를 읽는다(#2066 이후). 본 ADR은 이 현실을 인정해 `types.ts` 주석을 정정했고, 새 설정 `Trip.sleepAlarm`도 취침 ON일 때만 읽는다. **매역 push 경로의 취침 분기는 intermediate 매역 mute 하나뿐이다**(2026-10-25 개정: 환승·하차 도착 `station-` push는 취침 무관 발사. ADR-023 첫 원칙은 환승·하차 도착에 한해 복원). 취침 알람 경로의 backend 소유는 ADR-024가 이미 정한 "원격 visible 주 채널"의 연장이다.
- **ADR-041 결정 2 / ADR-042 결정 2.1 (발사 권위 불변)**: 재배정 없음. 발사 주체는 backend cron(원격 visible alert + companion) 그대로이고, 기기 로컬은 새 알림을 쏘지 않는다. **→ 2026-11-26 개정(#3373): 취침 알람(1역 전·N역 전)에 한해 기기가 companion 수신 시 로컬 배너+소리를 게시한다 — 이 절 마지막 개정 항목 참조.** 기기 변경(PR-3/4)은 표시·fired 키·dedup·안전망 칸에 한정된다.
- **ADR-040(매역 알림 단일 발사)**: 취침 알람 collapse-id는 칸마다 분리(`alarm-s{N}-…`)되나 매역 알림 collapse 규칙(`station-…`)은 건드리지 않는다.
- **ADR-024 스펙 표 `모드` 행 알림 열("취침모드 mute (backend 분기)", `:29`) — 개정 2026-10-25**: 취침 mute 축을 "취침 trip의 모든 매역 알림"에서 **"취침 trip의 intermediate 매역 알림"으로 축소**한다. 취침 lock trip의 환승·하차 도착 `station-` push는 mute하지 않고 비취침과 같은 코드·게이트·payload(`station-` collapse, `alarm.wav`, `time-sensitive`)로 발사한다(2026-10-25 사용자 결정; 근거: CLOSED #2363 acceptance — 취침 환승·도착 = loud wake). 구현: `fireArvlCdStationPush`·`fireVanishFallbackStationPush`·`runMidCycleFireOnly`의 취침 mute 조건을 `sleepModeEnabled === true && waypoint.kind === 'intermediate'`로 좁힌다. `fireSyncSkippedStationPasses`는 비취침도 intermediate만 발사하므로 변경 없음. 문구는 변경 없음(별도 결정). 한계: 앱이 화면에 켜진 상태(FG)에서는 원격 alert가 무음(비취침과 동일한 기존 동작), 환승역에서 hop-end 프롬프트 소리와 겹침(비취침 현행과 동일), 취침 trip은 직전 intermediate mute 때문에 cross-station 45초 dedup 창이 갱신되지 않아 비취침이 dedup으로 건너뛰는 환승·하차를 취침은 발사할 수 있다(의도로 수용). 취침 N역 전 알람(`alarm-` collapse)과는 키·collapse가 달라 서로 막지 않는다.
- **본 ADR 결정 5(출발역 칸, PR-6) · 결정 7(점프 1회) · 결정 8(관측 기준) · 위 `제약` 행 재배정 — 개정 2026-10-26 ("선택한 역에서만" 칸당 1회)**: 사용자 확인 "3역전에 한번만, 2역전, 1역전에 한번만" + "다음으로 확인되는 역에서 1번"(표에 "응 맞아"). `mode === 'selected'`인 설정에 한해 칸 N을 **타깃당 1회, 남은 수 ≤ N 이 된 첫 평가**에서 발사한다. 한 평가에서 여러 칸이 새로 충족되면 알람 1회 + 그 칸을 모두 기록하고, 문구는 실제 남은 수를 쓴다. 재배정되는 축: (a) 짧은 leg의 "출발 확인 뒤 발사"(결정 5, PR-6)는 선택 모드에서 **삭제** — 출발역은 여전히 칸이 아니고(`waypoints`에 없음), 짧은 leg 칸은 첫 평가(첫 역 도달)에서 1회 clamp 발사한다. 출발 확인 신호는 더 이상 필요 없다. (b) 점프·늦은 lock으로 칸을 정확히 못 밟은 경우(결정 7, "lock 이전 소비 칸")도 선택 모드는 **다음 평가에서 1회**로 수렴한다(이전: 소비된 칸은 영구 miss). (c) 관측(결정 8)의 기록 기준을 "남은 수 ≠ 1"에서 **"비기본 발사 = 남은 수 ≠ 1 또는 선점 칸 ≠ 남은 수(clamp)"**로 확장하고 clamp 행은 `meta.cells`를 싣는다. 매 역 모드와 기본값은 기존 `to ≤ N < from` 경로·키·KV 호출 수·D1 행 그대로다(바이트 동일).
- **기기 반영 (#3100 PR-3+4, 2026-10-28) — 발사 축은 불변, 표시·키·백업·dismiss만 재배정**: (a) 원장 키 = (trip, 역, 종류, **실제 남은 수 r**) — id `-s{r}`(기본 칸은 기존 id). wire에 cells는 없고 backend가 칸을 대표하는 실제 r을 싣는다. (b) 안전망 백업은 waypoint × 칸으로 예약하고(`sleepAlarmCellsForLeg` = 설정 칸을 leg 길이-1로 clamp, backend 발사 목록과 동일), companion 수신은 자기 칸 이상만 부분 취소한다. 수신 마킹은 1역 전 백업만 early/imminent 키를 남긴다. (c) **ADR-041 결정 2 / ADR-042 결정 2.1 재배정 없음**: 기기 phase band는 폐기(FG `route`가 trip 고정이라 칸을 진행시킬 수 없고 nearest 흔들림으로 역순 발사 가능)하고 기기는 새 알림·판정을 하지 않는다. (d) **오버레이 단일 소스 = FG에서 수신한 backend companion**(1역 전 포함 모든 칸). 이전 소스(FG phase 쓰기, BG→`ALARM_EVENT_KEY` 재생)는 끈다 — 잃는 것: BG 중 발사분의 FG 복귀 지연 오버레이; 얻는 것: 모든 칸 오버레이, 이중/지연 표시 소멸. **→ 2026-11-26 개정(#3377): BG 중 발사분의 FG 복귀 오버레이는 새 키로 되살린다 — 이 절 마지막 개정 항목 참조.** 전제(FG에서 companion이 task로 실제 전달되는가)는 `logCompanionAlarmFired.appState`로 배포 후 측정(O5). (e) **오버레이 dismiss = 진동 중단 + 알림 1건 dismiss만**: `killAllAlarms`(전체 예약 cancel; 이후 칸 백업·tripEndOffer·lastTrainAlarm을 죽임)와 `setDismissSilence`(5분 전역 무음; 다음 칸·station-passed 억제)를 제거 — ADR-024의 destination dismiss "모든 채널 종료(#633)" 보장은 이 범위에서 철회한다.
- **ADR-048:26 / :29 — 개정 2026-11-02 (#2510 재오픈)**: ":26 환승·하차 도착 `station-` push는 취침 무관 발사"는 **발사 여부**에 한해 유지하고 **sound는 모드별**로 재배정한다(취침 = alarm.wav·time-sensitive, 비취침 = 정책 표 `NORMAL_ARRIVAL_ALERT`). ":29 취침 lock trip의 환승·하차 도착 push는 비취침과 같은 payload(alarm.wav, time-sensitive)"는 "비취침과 같은 코드·게이트이되 payload의 sound는 비취침과 다르다(비취침 = alarm.wav 아님)"로 개정한다. 취침 쪽 동작은 불변이며 인용된 #2363 acceptance("취침 환승·도착 = loud wake")는 그대로 충족된다. 비취침 1정거장 전 알람(`prepare-` 경로)은 철거됐다. 근거: ADR-024 개정 이력(2026-11-02).
- **기기 로컬 배너 게시 + 기본 칸 D1 1행 — 개정 2026-11-26 (#3373)**: 사용자 결정 "서버가 보냈든, 아이폰에서 알람 울리는 게 어려운 건 아니잖아". 실측 근거: 11/24 트립(D1 trip_metrics 212, token_hash b00dd879, 뚝섬 -> 건대입구 환승 -> 용마산) 1역 전 알람이 BG에서 진동만 났고, 서버 visible alert의 표시 여부는 D1 행이 없어 사후 확정 불가였다. 재배정되는 축: (a) **기기 반영 (c)·(d)와 위 ADR-041/042 항목의 "기기는 새 알림·판정을 하지 않는다 / 새 알림을 쏘지 않는다"** — 취침 알람(1역 전 및 N역 전, 모든 칸) 한정으로 폐기한다. 기기는 `fireCompanionAlarm` 발사 시 로컬 알림 1건(identifier `ALARM_NOTIFICATION_ID`, title/body = companion payload, alarm.wav, time-sensitive, Android 취침 알람 채널)을 즉시 게시하고, 게시 직후 title·body가 동일한 원격 알림이 이미 표시돼 있으면 dismiss한다. dedup은 기존 로컬 ledger(칸별 id) 그대로라 같은 칸은 두 번 울리지 않는다. 일반 모드·매역 알림·프롬프트는 기존 결정 유지(일반 모드 companion은 로컬 게시 0건). 발사 **판정** 권위는 여전히 backend다(기기는 판정하지 않고 수신한 지시를 표시만 한다). (b) **결정 8 관측** — "기본 칸은 행 0"을 폐기하고 기본 칸(1역 전) fired / rolled-back도 D1 `trip_events kind='sleep-alarm'` 1행(meta `alertStatus`·`companionStatus`·`remaining`·`targetStation`)을 남긴다(트립당 0~2행 증가). companion wire 바이트와 dedup 키·KV 호출 수는 불변(결정 6 유지 — "D1 행"만 바이트 동일 대상에서 제외). 한계: 원격 alert가 로컬 게시보다 늦게 도착하면 2건이 표시될 수 있다(miss보다 중복이 낫다, ADR-010). 앱 강제 종료 상태는 silent push가 앱을 깨우지 못해 서버 alert가 유일 채널(기존과 동일).
- **오버레이 단일 소스 (d) — 개정 2026-11-26 (#3377, #3219 회귀)**: 사용자 결정 "알람 알림을 탭하면 알람 화면, 탭하지 않고 열어도 2분 이내면 알람 화면, FG 수신은 지금처럼 즉시". 실측 근거: 시뮬레이터에서 취침 알람 배너·소리는 나오는데 알람 화면(SleepAlarmOverlay)이 없었다 — (d)가 BG/잠금 수신분을 버려, 11/24 트립(D1 trip_metrics 212) 같은 잠금 중 알람은 앱을 열어도 화면이 없다. 재배정되는 축: (a) **(d) "BG→`ALARM_EVENT_KEY` 재생 끔" → "BG 수신 이벤트를 새 키 `PENDING_SLEEP_ALARM_OVERLAY_KEY`에 `{event, firedAt}` 최신 1건으로 저장하고 재생"**. `ALARM_EVENT_KEY`는 backgroundLocationTask가 firedAt 없이 쓰는 키라 재사용하지 않고 drain-only를 유지한다. (b) 재생 창: 탭 = 30분 상한(`ALARM_OVERLAY_TAP_WINDOW_MS`, 지난 트립 오표시 방지), 탭 없이 FG 진입 = 2분(`ALARM_OVERLAY_REPLAY_WINDOW_MS`, #2210 stale 억제 유지). 재생 후·창 밖 모두 키 삭제. (c) 이중 표시 방지: FG 수신은 저장하지 않는다 + 같은 칸 원장(dedup) 그대로 + 재생 즉시 삭제. (d) 판정은 storage sleepMode를 await한다(메모리 게이트 race 차단) — 일반 모드는 재생 0건. (e) 탭 판정은 로컬 `ALARM_NOTIFICATION_ID` 또는 원격 `aps.sound`(#3374)이며 `useBoardingPromptResponder` 단일 dispatcher(cold-start `getLastNotificationResponse` 회수 포함)가 처리한다; 로컬 알람 알림 `content.data`에 재구성 정보를 실어 저장 이벤트가 없어도 탭으로 재생한다. 트립 종료 정리는 새 키를 지우지 않는다(도착 알람 직후 종료돼도 화면은 보여야 함). 한계: 앱이 강제 종료된 상태는 companion을 못 받아 저장 이벤트가 없고(원격 알림은 data 없음) 재생 불가; 저장 이벤트는 최신 1건이라 여러 칸이 BG에서 연달아 오면 마지막 칸만 재생된다.
- **device 채널 = AlarmKit (iOS 26+ BG/잠금 + 권한 허용 시) — 개정 2026-11-30 (#3379)**: 사용자 결정(2026-11-30) "①로 진행" — 11/27 라이드 D1 sleep-alarm 2행 모두 `alertStatus 200`·`companionStatus 200`(서버·APNs 정상)인데 체감은 "배너+진동만, 알람 화면 없음, 진동 2~3초에 꺼짐"(`fireCompanionAlarm`은 진동 5초 상한 + TTS + 로컬 배너뿐이고 BG 앱은 곧 suspend). 재배정되는 축: (a) **ADR-024:32/:40/:138·ADR-023:116/:133의 "device 채널 = TTS/진동 + 로컬 배너+소리"** → **iOS 26+ · BG/잠금(AppState≠active) · AlarmKit 권한 authorized 일 때 = AlarmKit 알람(companion 수신 시점 "지금+1초" 즉시 등록, 잠금화면 전체·끌 때까지·무음/집중모드 통과) + 무음 로컬 배너(탭→오버레이 재생 #3378 유지)**로 재배정한다. 그 외 셀(FG, iOS<26, 권한 notDetermined/denied, native 오류)은 기존 그대로(진동+TTS+소리 배너). FG는 AlarmKit 호출 0회 — 이미 오버레이+원격 알람 소리(#3374)+로컬 배너 소리가 있다. (b) **본 ADR 기기 반영 (e) "오버레이 dismiss = 진동 중단 + 알림 1건 dismiss"**에 **AlarmKit 정지**를 추가한다(`clearAlarmNotification`이 SSoT, 호출부 4곳 상속). 단 `AppState === 'active'`일 때만 — BG/잠금에서 울리는 알람을 사용자 행동 없이 끄지 않는다. 트립 종료 정리(`runTripBoundCleanups`)에는 넣지 않는다: 도착 알람이 울리는 중 BG에서 트립이 끝나도 사용자가 끌 때까지 울려야 한다(깨우는 것이 목적). 새 칸 등록 직전 `stopAll` → 동시에 울리는 AlarmKit 알람은 최대 1개. (c) **발사 주체는 backend 원격 alert + device(로컬 배너 또는 AlarmKit) 2개 유지** — AlarmKit은 device 채널의 대체 구현이지 3번째 발사 주체가 아니다. 판정 권위는 여전히 backend(기기는 수신한 지시를 표시만). 허용하는 겹침: backend 원격 alert(alarm.wav)는 기기 깨어남과 무관한 fallback 채널이라 그대로 두며, BG/잠금에서 AlarmKit 시작 시 원격 alert 소리와 수 초 겹칠 수 있다(miss보다 중복이 낫다, ADR-010). 관측: `logCompanionAlarmFired.reason = 'alarmkit-<scheduled|unauthorized|unsupported|error|foreground-skip>'`(DebugModal + 트립 종료 시 `/telemetry/alarm-log` → `/admin/alarm-log-stats` `reasons`; push ack는 변경하지 않음). 가설(측정 대상): BG로 깨어난 앱(silent push 처리 중)에서 `AlarmManager.schedule`이 성공하는가 — Apple 문서에 명시 없음. 실패 시 대안 ②(Notification Service Extension)는 별도 이슈. 한계: 앱 강제 종료 상태는 silent push가 앱을 깨우지 못해 companion 경로 자체가 실행되지 않는다(원격 alert만). 이미 취침 ON인 사용자는 권한 프롬프트를 보려면 취침 모드를 한 번 껐다 켜야 한다(`setSleepMode(true)`에서 요청).
- 확인한 결정 목록: ADR-023, ADR-024, ADR-040, ADR-041, ADR-042, `tasks/` lock-only 초안(번호 미확정, 아직 docs/decisions에 없음; "lock 활성 취침 trip의 N역 전으로 범위 한정"과 정합 — 모든 발사는 lock 게이트 뒤).

## 결정

1. **칸**: 행 = "N역 전"(N은 최소 1 ~ 최대치). 최대치는 코드 상수 한 곳(`SLEEP_ALARM_MAX_STOPS_BEFORE`)에서만 파생하며 UI 행 수·검증 범위·칸 판정이 함께 따라간다(1·2·3 리터럴 금지, 가드 테스트로 강제).
2. **방식**: `매 역`(시작 N부터 도착 직전까지 매 역) / `선택한 역에서만`(체크한 칸마다 타깃당 1회 — 남은 수 ≤ N 이 된 첫 평가에서, 2026-10-26 개정). 기본값 = 선택한 역에서만 + 1역 전.
3. **leg 단위**: 남은 정거장은 타깃이 속한 leg 안에서만 센다. 앞 leg의 역은 세지 않는다(용마산→건대입구→뚝섬, 3역 전: leg-2는 2역 전부터).
4. **알림 열 삭제**: 알람만 설정한다. 같은 역에서 취침 알림과 알람이 겹쳐도 둘 다 발사한다.
5. **출발역 칸(PR-6) — 매 역 모드에 한정, 선택 모드는 개정 2026-10-26으로 삭제**: 비기본 설정에서 leg 길이 ≤ N인 칸은 출발 확인 뒤 발사. 기본값은 적용하지 않는다. 선택 모드의 짧은 leg 칸은 출발 확인 없이 첫 평가에서 1회 clamp 발사한다.
6. **기본값 불변**: 설정이 없거나 기본값과 같으면 payload·hash·dedup 키·collapse-id·문구·KV 호출 수가 현행과 바이트 동일하다(D1 행은 2026-11-26 개정으로 결정 8에 따라 1행 추가 — 그 외 불변).
7. **점프 처리**: 한 번의 전진/소비가 여러 칸을 건너뛰면 1회(catch-up)로 합치고 문구는 실제 남은 정거장 수를 쓴다. 선택 모드는 칸 단위 dedup(KV 키 `:s{N}`)으로 "칸당 1회"를 지키며, 한 평가에서 새로 충족된 칸은 모두 선점·기록한다.
8. **관측** (2026-11-26 개정, #3373): 기본 칸(1역 전)을 포함한 모든 취침 알람 발사의 fired / rolled-back을 D1 `trip_events kind='sleep-alarm'`에 1행 남긴다(meta `alertStatus`·`companionStatus`, clamp 발사만 `meta.cells`). ~~비기본 칸(남은 수 ≠ 1)과 선택 모드 clamp 발사만 1행(기본 칸은 행 0).~~ 폐기 근거는 "수정·대체·모순하는 결정" 마지막 항목.

## 대안 (기각)

- 최대치 3 하드코딩 / UI 3행 고정: 요구가 "최대 3"이지만 확장 가능해야 한다는 글로벌 규칙(하드코딩 금지)과 사용자 재지시에 위배. 상수 파생 + MAX=4 변형 테스트로 대체.
- 알림·알람 3x2 매트릭스(10/20 스펙): D-2로 철회(알림 열 삭제).
- leg 경계를 넘어 앞 leg부터 센다: 사용자가 명시 거부(leg-1부터 가져오지 말 것).
- 출발역 칸을 탑승 확인 즉시 발사: #2688 40초 오발사 재발. 출발 확인 뒤로 지연(D-1).
- 정확성 게이트 보강 없이 기기 로컬에서 N칸 발사: 발사 권위 재배정이라 ADR-041/042 모라토리엄에 위배.

## 결과

- 설정 탭(PR-5 이후)에서 N역 전·방식을 고를 수 있다. 기본 사용자는 변화 없음.
- backend는 비기본 설정 trip에 한해 칸당 KV get+put(+실패 시 delete) 1쌍이 늘고, 기본값은 증가 0. 선택 모드는 평가마다 후보 칸 수(≤ MAX)만큼 get, 발사 시 새 칸 수만큼 put — 이미 울린 칸을 거르려면 get이 필요하다(2026-10-26).
- 순서: PR-1(cron 발사) 배포 후에도 비기본 사용자는 PR-4(기기 송신) 전까지 없다.

## 리스크

- 짧은 leg 칸은 매 역 모드에서 PR-6 전까지 울리지 않는다(miss, 오발사 아님). 선택 모드는 첫 평가에서 1회 clamp 발사한다. 출발 신호가 샘플링 간격에 안 잡히면 "출발 시점"이 아니라 "첫 역 도착 시점"에 울릴 수 있다(트립 173 실측: `arvlCd=3` 행 0건).
- sync 경로(PR-2)·기기 ledger/안전망 칸 구분(PR-3/4)이 뒤따르기 전에는 해당 경로가 기본 칸만 다룬다.
- lockless 가짜 전진(#3083)이 칸을 lock 이전에 소비하면 매 역 모드의 그 칸은 울리지 않는다("lock 없음 = 알림 없음", miss만 남음). 선택 모드는 lock 이후 첫 평가에서 1회로 수렴한다.
- (2026-10-26) 선택 모드 한계: ① clamp 칸은 주 채널 transient 실패로 키가 rollback되면 다음 평가에서 다시 후보가 되어 재발사된다(실패한 알람의 재시도로 수용). ② dedup TTL 1h(`SLEEP_ALARM_FIRE_DEDUP_TTL_SEC`) — 칸 발사 후 1시간 넘게 같은 타깃 leg가 이어지면 재발사될 수 있다(수용). ③ 배포 경계: 비기본 설정 사용자는 프로덕션에 0명(설정 송신 PR-4, UI PR-5 미머지)이라 기존 `s{N}` 키를 가진 진행 중 trip이 없다. ④ 기기 phase band(PR-3/4)는 같은 `selectedCellsDue`를 써야 backend 판정과 어긋나지 않는다.
