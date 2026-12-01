import ExpoModulesCore
import Foundation
import SwiftUI
#if canImport(AlarmKit)
import AlarmKit
#endif

/**
 * #3379 — iOS 26 AlarmKit wrapper (취침 알람 즉시 등록).
 *
 * 취침 알람은 서버가 "N역 전"을 판단해 companion silent push를 보내고, 기기는 수신 시점에 "지금+1초" 알람을 등록한다.
 * 시계 앱 알람처럼 잠금화면 전체 표시 + 끌 때까지 울림 + 무음/집중모드 통과.
 *
 * 배포 타깃은 iOS 15.1이라 AlarmKit 심볼은 전부 `#available(iOS 26.0, *)` 가드 안에서만 쓴다(podspec은 weak link).
 * 가설(이 이슈의 측정 대상): BG로 깨어난 앱에서 `AlarmManager.schedule`이 성공하는가. 실패는 'error'로 보고만 하고 삼킨다.
 *
 * 반환 문자열은 JS 래퍼(src/shared/infra/alarmKit/alarmKit.ts) 타입과 1:1:
 *   authorization: 'authorized' | 'denied' | 'notDetermined' | 'unsupported'
 *   schedule:      'scheduled' | 'unauthorized' | 'unsupported' | 'error'
 */

#if canImport(AlarmKit)
@available(iOS 26.0, *)
struct SubwayAlarmMetadata: AlarmMetadata {}

@available(iOS 26.0, *)
private func authorizationString(_ state: AlarmManager.AuthorizationState) -> String {
    switch state {
    case .authorized: return "authorized"
    case .denied: return "denied"
    case .notDetermined: return "notDetermined"
    @unknown default: return "notDetermined"
    }
}

@available(iOS 26.0, *)
private func makeAlert(title: String) -> AlarmPresentation.Alert {
    let localizedTitle = LocalizedStringResource(stringLiteral: title)
    if #available(iOS 26.1, *) {
        // 26.1+: stopButton 인자가 deprecated(시스템이 정지 버튼을 그린다).
        return AlarmPresentation.Alert(title: localizedTitle)
    }
    let stop = AlarmButton(text: "정지", textColor: .white, systemImageName: "stop.circle")
    return AlarmPresentation.Alert(title: localizedTitle, stopButton: stop)
}
#endif

public class AlarmKitModule: Module {
    public func definition() -> ModuleDefinition {
        Name("AlarmKit")

        // 취침 ON(FG 사용자 조작) 시점에 호출 — 시스템 권한 프롬프트.
        AsyncFunction("requestAuthorization") { () async -> String in
            #if canImport(AlarmKit)
            if #available(iOS 26.0, *) {
                do {
                    return authorizationString(try await AlarmManager.shared.requestAuthorization())
                } catch {
                    return "notDetermined"
                }
            }
            #endif
            return "unsupported"
        }

        // push 수신 시점에 "지금+1초" 알람 등록. BG에서는 프롬프트가 불가하므로 notDetermined/denied면 요청하지 않는다.
        AsyncFunction("scheduleAlarmNow") { (title: String) async -> String in
            #if canImport(AlarmKit)
            if #available(iOS 26.0, *) {
                let manager = AlarmManager.shared
                guard manager.authorizationState == .authorized else { return "unauthorized" }
                let attributes = AlarmAttributes<SubwayAlarmMetadata>(
                    presentation: AlarmPresentation(alert: makeAlert(title: title)),
                    tintColor: .red
                )
                let configuration = AlarmManager.AlarmConfiguration<SubwayAlarmMetadata>.alarm(
                    schedule: Alarm.Schedule.fixed(Date().addingTimeInterval(1)),
                    attributes: attributes
                )
                do {
                    _ = try await manager.schedule(id: UUID(), configuration: configuration)
                    return "scheduled"
                } catch {
                    return "error"
                }
            }
            #endif
            return "unsupported"
        }

        // 이 앱이 등록한 AlarmKit 알람 전부 정지·삭제(새 칸 등록 직전 / FG dismiss). 미지원·실패는 무시.
        AsyncFunction("stopAllAlarms") { () async -> Void in
            #if canImport(AlarmKit)
            if #available(iOS 26.0, *) {
                let manager = AlarmManager.shared
                guard let alarms = try? manager.alarms else { return }
                for alarm in alarms {
                    do {
                        try manager.cancel(id: alarm.id)
                    } catch {
                        try? manager.stop(id: alarm.id)
                    }
                }
            }
            #endif
        }
    }
}
