const fs = require('node:fs');
const path = require('node:path');
const { withAppBuildGradle, withDangerousMod, withGradleProperties } = require('@expo/config-plugins');

const PROGUARD_MARKER = '# --- Nitosi Rider Release R8 Keep Rules ---';
const NITOSI_PROGUARD_RULES = `
${PROGUARD_MARKER}
# MapLibre GL Native & GeoJSON
-keep class org.maplibre.** { *; }
-dontwarn org.maplibre.**
-keep class com.mapbox.** { *; }
-dontwarn com.mapbox.**

# Expo Modules Core, ExpoAsset, Location, Notifications, SecureStore, ImagePicker
-keep class expo.modules.** { *; }
-keepclassmembers class * extends expo.modules.kotlin.modules.Module { *; }
-dontwarn expo.modules.**

# React Native & OkHttp / Kotlin coroutines
-keep class com.facebook.react.bridge.** { *; }
-keep class com.facebook.hermes.** { *; }
-dontwarn okhttp3.**
-dontwarn okio.**
`;

function setGradleProperty(properties, key, value) {
  const existingIndex = properties.findIndex((item) => item.type === 'property' && item.key === key);
  if (existingIndex >= 0) {
    properties[existingIndex].value = value;
  } else {
    properties.push({ type: 'property', key, value });
  }
}

function ensureReleaseSigningHelper(buildGradle) {
  let updated = buildGradle;

  // 1. Force R8 minification, resource shrinking, and strip NDK debug symbols on release builds
  updated = updated.replace(
    /minifyEnabled\s+enableProguardInReleaseBuilds/g,
    'minifyEnabled true',
  );
  updated = updated.replace(
    /shrinkResources\s+.*\n/g,
    'shrinkResources true\n',
  );

  // If shrinkResources wasn't already inside release { ... }, inject shrinkResources + ndk debugSymbolLevel NONE
  if (!/shrinkResources\s+true/.test(updated)) {
    updated = updated.replace(
      /(\brelease\s*\{[\s\S]*?minifyEnabled\s+true[^\n]*\n)/,
      '$1            shrinkResources true\n            ndk {\n                debugSymbolLevel "NONE"\n            }\n',
    );
  } else if (!/debugSymbolLevel\s+["']NONE["']/.test(updated)) {
    updated = updated.replace(
      /(\brelease\s*\{[\s\S]*?shrinkResources\s+true[^\n]*\n)/,
      '$1            ndk {\n                debugSymbolLevel "NONE"\n            }\n',
    );
  }

  // 2. Allow release APK signing via either CI release keystore properties or explicit preview debug-keystore fallback
  if (!updated.includes('NITOSI_USE_DEBUG_KEYSTORE_FOR_PREVIEW')) {
    updated = updated.replace(
      /(signingConfigs\s*\{)/,
      `$1
        nitosiRelease {
            if (project.hasProperty('NITOSI_RELEASE_STORE_FILE')) {
                storeFile file(project.property('NITOSI_RELEASE_STORE_FILE'))
                storePassword project.property('NITOSI_RELEASE_STORE_PASSWORD')
                keyAlias project.property('NITOSI_RELEASE_KEY_ALIAS')
                keyPassword project.property('NITOSI_RELEASE_KEY_PASSWORD')
            } else {
                storeFile file('debug.keystore')
                storePassword 'android'
                keyAlias 'androiddebugkey'
                keyPassword 'android'
            }
        }`,
    );

    updated = updated.replace(
      /(\brelease\s*\{[\s\S]*?signingConfig\s+)signingConfigs\.debug/,
      `$1(project.hasProperty('NITOSI_RELEASE_STORE_FILE') || project.hasProperty('NITOSI_USE_DEBUG_KEYSTORE_FOR_PREVIEW')) ? signingConfigs.nitosiRelease : signingConfigs.debug`,
    );
  }

  // 3. Conditional ABI splits enabled during APK builds (-PNITOSI_SPLIT_ABIS=true), disabled for AAB uploads
  // Note: native .so compression is driven cleanly via gradle.properties `expo.useLegacyPackaging=true`
  if (!updated.includes('NITOSI_SPLIT_ABIS')) {
    updated = updated.replace(
      /(android\s*\{)/,
      `$1
    splits {
        abi {
            def enableSplits = project.hasProperty('NITOSI_SPLIT_ABIS') && project.property('NITOSI_SPLIT_ABIS').toString() == 'true'
            enable enableSplits
            reset()
            include "armeabi-v7a", "arm64-v8a"
            universalApk project.hasProperty('NITOSI_UNIVERSAL_APK') && project.property('NITOSI_UNIVERSAL_APK').toString() == 'true'
        }
    }`,
    );
  }

  return updated;
}

module.exports = function withOptimizedAndroidBuild(config) {
  config = withGradleProperties(config, (cfg) => {
    setGradleProperty(cfg.modResults, 'hermesEnabled', 'true');
    setGradleProperty(cfg.modResults, 'reactNativeArchitectures', 'armeabi-v7a,arm64-v8a');
    setGradleProperty(cfg.modResults, 'android.enableProguardInReleaseBuilds', 'true');
    setGradleProperty(cfg.modResults, 'android.enableShrinkResourcesInReleaseBuilds', 'true');
    setGradleProperty(cfg.modResults, 'expo.useLegacyPackaging', 'true');
    setGradleProperty(cfg.modResults, 'EX_DEV_CLIENT_NETWORK_INSPECTOR', 'false');
    return cfg;
  });

  config = withAppBuildGradle(config, (cfg) => {
    if (cfg.modResults.language === 'groovy') {
      cfg.modResults.contents = ensureReleaseSigningHelper(cfg.modResults.contents);
    }
    return cfg;
  });

  config = withDangerousMod(config, [
    'android',
    async (cfg) => {
      const proguardPath = path.join(cfg.modRequest.platformProjectRoot, 'app', 'proguard-rules.pro');
      const existing = fs.existsSync(proguardPath) ? fs.readFileSync(proguardPath, 'utf8') : '';
      if (!existing.includes(PROGUARD_MARKER)) {
        fs.writeFileSync(proguardPath, `${existing.trimEnd()}\n${NITOSI_PROGUARD_RULES}`, 'utf8');
      }
      return cfg;
    },
  ]);

  return config;
};
