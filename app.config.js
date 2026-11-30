const pkg = require('./package.json');

// #696 — Silent push 디바이스 도달 0%(BadDeviceToken) root cause 차단.
// production 빌드는 APNS production host(`api.push.apple.com`)를 사용하므로
// entitlement `aps-environment`도 `production`이어야 한다. 그 외(development/preview)는
// sandbox(`api.sandbox.push.apple.com`)이므로 `development` 유지.
const isProductionApns =
  process.env.EAS_BUILD_PROFILE === 'production' ||
  process.env.EXPO_PUBLIC_APNS_ENV === 'production';
const apsEnvironment = isProductionApns ? 'production' : 'development';

module.exports = {
  expo: {
    name: 'subway-now',
    slug: 'subway-now',
    version: pkg.version,
    orientation: 'portrait',
    icon: './assets/icon.png',
    userInterfaceStyle: 'automatic',
    newArchEnabled: true,
    locales: {
      ko: './locales/ko.json',
      en: './locales/en.json',
      ja: './locales/ja.json',
      zh: './locales/zh.json',
    },
    splash: {
      image: './assets/splash/splash-11a-1170x2532.png',
      resizeMode: 'cover',
      backgroundColor: '#CDEBF7',
    },
    ios: {
      supportsTablet: false,
      bundleIdentifier: 'com.subwaynow.app',
      appleTeamId: '4755N5H4T4',
      entitlements: {
        'aps-environment': apsEnvironment,
        // #1508 — Apple Developer Portal "Access WiFi Information" Capability 활성(2026-06-19) 후속.
        // NEHotspotNetwork.fetchCurrent()가 SSID/BSSID를 노출하려면 본 entitlement 필요.
        // B3-native(#1476) bridge가 이 값을 읽어 F2 SSID lookup(`lookupStationBySsid`)에 공급.
        'com.apple.developer.networking.wifi-info': true,
        // #3373 — 취침 알람 backend push(`interruption-level: time-sensitive`)가 수면/방해금지 집중모드를
        // 뚫으려면 앱에 Time Sensitive Notifications entitlement가 있어야 한다(없으면 iOS가 active로 낮춤).
        // Apple Developer App ID의 해당 Capability + prebuild 필요.
        'com.apple.developer.usernotifications.time-sensitive': true,
      },
      infoPlist: {
        NSAppTransportSecurity: {
          NSExceptionDomains: {
            'swopenapi.seoul.go.kr': {
              NSExceptionAllowsInsecureHTTPLoads: true,
            },
          },
        },
        UIBackgroundModes: ['location', 'fetch', 'remote-notification'],
        ITSAppUsesNonExemptEncryption: false,
        // #728 — CMMotionActivity 권한 사용 설명. 정적 misfire 가드(motionStationary 신호)로
        // 정지 상태에서의 잘못된 알람 발사를 차단.
        NSMotionUsageDescription:
          '정지 상태에서 잘못된 알람이 울리지 않도록 움직임 감지를 사용합니다.',
        // #3379 — iOS 26 AlarmKit 알람 권한 사용 설명. 취침 모드에서 내릴 역이 가까워지면 잠금화면 전체 알람을 울린다.
        NSAlarmKitUsageDescription:
          '취침 모드에서 내릴 역이 가까워지면 알람을 울리기 위해 사용합니다.',
        // #913 (F2) — NEHotspotNetwork.fetchCurrent로 현재 wifi SSID를 조회해 지하철 SSID
        // 패턴 매칭(`lookupStationBySsid`)으로 지하에서 현재 역을 100% 확정한다.
        // 별도 entitlement(`HotspotConfiguration`) 대신 기존 WhileInUse Location 권한을 재사용.
        // 별도 prompt 없이 동작하지만 Apple Privacy nutrition label은 "Wifi connection" 카테고리로 분류 필요.
      },
    },
    android: {
      adaptiveIcon: {
        foregroundImage: './assets/adaptive-icon.png',
        backgroundColor: '#ffffff',
      },
      permissions: [
        'ACCESS_FINE_LOCATION',
        'ACCESS_BACKGROUND_LOCATION',
        'android.permission.ACCESS_COARSE_LOCATION',
        'android.permission.ACCESS_FINE_LOCATION',
        // #913 (F2) — WifiManager.connectionInfo.ssid 조회용. ACCESS_FINE_LOCATION과 함께 필요.
        'android.permission.ACCESS_WIFI_STATE',
      ],
      edgeToEdgeEnabled: true,
      predictiveBackGestureEnabled: false,
      package: 'com.subwaynow.app',
    },
    web: {
      favicon: './assets/favicon.png',
    },
    plugins: [
      [
        'expo-location',
        {
          locationAlwaysAndWhenInUsePermission: '현재 위치한 지하철역을 감지하기 위해 위치 권한이 필요합니다.',
          locationAlwaysPermission: '백그라운드에서 지하철역을 지속적으로 감지하기 위해 항상 위치 권한이 필요합니다.',
          locationWhenInUsePermission: '앱 사용 중 현재 지하철역을 감지하기 위해 위치 권한이 필요합니다.',
        },
      ],
      [
        'expo-notifications',
        {
          sounds: ['./assets/sounds/alarm.wav'],
          enableBackgroundRemoteNotifications: true,
        },
      ],
      'expo-router',
      'expo-localization',
      'expo-background-task',
      './modules/live-activity/app.plugin.js',
      './plugins/with-fmt-consteval-patch.js',
      '@sentry/react-native/expo',
      '@bacons/apple-targets',
      // #3340 — './plugins/with-icloud-kv'(#1861) 등록 보류. Portal App ID에 iCloud capability가
      // 없어 ubiquity-kvstore-identifier entitlement 주입 시 EAS iOS 빌드가 실패한다(8/29, 11/05).
      // 복구: Portal iCloud 활성화 → 이 자리에 플러그인 재등록 → expo prebuild --clean (이슈 #3340).
    ],
    extra: {
      publicDataApiKey: '',
      seoulDataApiKey: '',
      eas: {
        projectId: '0034b0da-c041-4119-8719-dcd1d517822a',
        build: {
          experimental: {
            ios: {
              appExtensions: [
                {
                  bundleIdentifier: 'com.subwaynow.app.widget',
                  targetName: 'subwaywidget',
                },
              ],
            },
          },
        },
      },
      router: {},
    },
    owner: 'handokei',
    scheme: 'subwaynow',
  },
};
