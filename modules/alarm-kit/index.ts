import { requireOptionalNativeModule } from 'expo-modules-core';

const AlarmKitModule =
  // jest/web/Android/구 빌드: null → JS wrapper(src/shared/infra/alarmKit/alarmKit.ts)가 'unsupported'로 graceful fallback.
  requireOptionalNativeModule('AlarmKit');

export default AlarmKitModule;
