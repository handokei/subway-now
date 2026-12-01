require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'AlarmKit'
  s.version        = package['version']
  s.summary        = 'iOS 26 AlarmKit wrapper — 취침 알람 즉시 등록 (#3379)'
  s.homepage       = 'https://github.com/handokei/subway-now'
  s.license        = 'MIT'
  s.author         = 'subway-now'
  s.platform       = :ios, '15.1'
  s.source         = { path: '.' }
  s.source_files   = 'ios/**/*.swift'
  # 배포 타깃 iOS 15.1 — AlarmKit은 iOS 26+라 weak link(구 OS에서 로드 실패 방지).
  s.weak_frameworks = 'AlarmKit'
  s.dependency 'ExpoModulesCore'
end
