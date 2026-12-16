module.exports = {
  preset: '@react-native/jest-preset',
  // react-native-webview and safe-area-context ship untranspiled ESM: without
  // them in the allowlist Jest fails to parse the module before any test runs.
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|@react-native(-community)?|react-native-webview|react-native-safe-area-context)/)',
  ],
};
