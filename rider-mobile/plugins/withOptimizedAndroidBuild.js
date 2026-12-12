const fs = require('node:fs');
const path = require('node:path');
const {
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withGradleProperties,
} = require('@expo/config-plugins');

const PROGUARD_MARKER = '# --- Nitosi Rider Release R8 Keep Rules ---';
const NITOSI_PROGUARD_RULES = `
${PROGUARD_MARKER}
# MapLibre GL Native & GeoJSON
-keep class org.maplibre.** { *; }
-dontwarn org.maplibre.**
-keep class com.mapbox.** { *; }
-dontwarn com.mapbox.**

# Expo Modules Core, ExpoAsset, Location, Notifications, SecureStore, ImagePicker, ImageLoader, Updates
-keep class expo.modules.** { *; }
-keepclassmembers class * extends expo.modules.kotlin.modules.Module { *; }
-keepclassmembers class * implements expo.modules.core.interfaces.InternalModule { *; }
-keepclassmembers class * implements expo.modules.core.interfaces.Package { *; }
-dontwarn expo.modules.**

# Glide (expo-image-loader), Android Image Cropper, ExifInterface, FileProvider
-keep class com.bumptech.glide.** { *; }
-keep public class * implements com.bumptech.glide.module.GlideModule
-keep class * extends com.bumptech.glide.module.AppGlideModule { <init>(...); }
-dontwarn com.bumptech.glide.**
-keep class com.canhub.cropper.** { *; }
-dontwarn com.canhub.cropper.**
-keep class androidx.exifinterface.** { *; }
-keep class androidx.core.content.FileProvider { *; }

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
  if (!updated.includes('nitosiRelease')) {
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
      /(\brelease\s*\{[\s\S]*?)signingConfig\s+signingConfigs\.debug/,
      `$1if (project.hasProperty('NITOSI_RELEASE_STORE_FILE')) {\n                signingConfig signingConfigs.nitosiRelease\n            } else {\n                signingConfig signingConfigs.debug\n            }`,
    );
  }

  // 3. Conditional ABI splits enabled during APK builds (-PNITOSI_SPLIT_ABIS=true), disabled for AAB uploads
  if (!updated.includes('NITOSI_SPLIT_ABIS')) {
    updated = updated.replace(
      /(android\s*\{)/,
      `$1
    splits {
        abi {
            def enableSplits = project.findProperty('NITOSI_SPLIT_ABIS')?.toString() == 'true'
            enable = enableSplits
            if (enableSplits) {
                reset()
                include "armeabi-v7a", "arm64-v8a"
                universalApk = (project.findProperty('NITOSI_UNIVERSAL_APK')?.toString() == 'true')
            }
        }
    }`,
    );
  }

  return updated;
}

function addIntentQuery(queries, actionName, mimeType) {
  if (!Array.isArray(queries.intent)) {
    queries.intent = [];
  }
  const alreadyPresent = queries.intent.some(
    (item) => item?.action?.[0]?.$?.['android:name'] === actionName,
  );
  if (alreadyPresent) return;

  const entry = {
    action: [{ $: { 'android:name': actionName } }],
  };
  if (mimeType) {
    entry.data = [{ $: { 'android:mimeType': mimeType } }];
  }
  queries.intent.push(entry);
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

  config = withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults.manifest;
    if (!Array.isArray(manifest.queries) || manifest.queries.length === 0) {
      manifest.queries = [{}];
    }
    const queries = manifest.queries[0];
    addIntentQuery(queries, 'android.media.action.IMAGE_CAPTURE');
    addIntentQuery(queries, 'android.intent.action.GET_CONTENT', 'image/*');
    addIntentQuery(queries, 'android.intent.action.PICK', 'image/*');

    const application = manifest.application?.[0];
    if (application) {
      if (!Array.isArray(application['meta-data'])) {
        application['meta-data'] = [];
      }
      const ensureMetaResource = (name, resourceValue) => {
        const existing = application['meta-data'].find((m) => m?.$?.['android:name'] === name);
        if (existing) {
          existing.$['android:resource'] = resourceValue;
        } else {
          application['meta-data'].push({
            $: {
              'android:name': name,
              'android:resource': resourceValue,
            },
          });
        }
      };
      ensureMetaResource(
        'expo.modules.notifications.default_notification_icon',
        '@drawable/notification_icon',
      );
      ensureMetaResource(
        'com.google.firebase.messaging.default_notification_icon',
        '@drawable/notification_icon',
      );
    }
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
      const platformRoot = cfg.modRequest.platformProjectRoot;
      const proguardPath = path.join(platformRoot, 'app', 'proguard-rules.pro');
      const existing = fs.existsSync(proguardPath) ? fs.readFileSync(proguardPath, 'utf8') : '';
      if (!existing.includes(PROGUARD_MARKER)) {
        fs.writeFileSync(proguardPath, `${existing.trimEnd()}\n${NITOSI_PROGUARD_RULES}`, 'utf8');
      }

      // Ensure crisp transparent notification_icon drawable exists for foreground services & notifications
      const drawableDir = path.join(platformRoot, 'app', 'src', 'main', 'res', 'drawable');
      const sourceNotifIcon = path.resolve(cfg.modRequest.projectRoot, 'assets', 'notification-icon.png');
      const targetNotifIcon = path.join(drawableDir, 'notification_icon.png');
      if (fs.existsSync(sourceNotifIcon)) {
        fs.mkdirSync(drawableDir, { recursive: true });
        fs.copyFileSync(sourceNotifIcon, targetNotifIcon);
      }

      // Preserve notification_icon and FileProvider XML path specs when shrinkResources=true runs
      const rawDir = path.join(platformRoot, 'app', 'src', 'main', 'res', 'raw');
      fs.mkdirSync(rawDir, { recursive: true });
      const keepXmlPath = path.join(rawDir, 'keep.xml');
      fs.writeFileSync(
        keepXmlPath,
        `<?xml version="1.0" encoding="utf-8"?>\n<resources xmlns:tools="http://schemas.android.com/tools"\n    tools:keep="@drawable/notification_icon,@xml/image_picker_provider_paths,@xml/secure_store_*" />\n`,
        'utf8',
      );
      return cfg;
    },
  ]);

  return config;
};
