# Nítòsí Rider — Operations Console & Android Rider App

Production rider courier operations platform and React Native (Expo SDK 53) Android application for Nítòsí Osogbo food and pharmacy deliveries.

## Architecture Overview

- **Web Operations Console (`src/`)**: Vite + React + TypeScript SPA with MapLibre GL dispatch telemetry, rider verification review, SOS rescue command surface, and Better Auth / signed session authentication.
- **Backend / Serverless API (`src/server/`, `scripts/build-vercel-api.mjs`)**: Express + PostgreSQL API bundled to `api/index.mjs` for Vercel Node 22 serverless deployment (`vercel.json`) or executed via `server.ts` locally.
- **Rider Mobile App (`rider-mobile/`)**: Independent Expo SDK 53 + React Native `0.79.6` Android project (`com.nitosi.rider`) using `expo-asset`, `@maplibre/maplibre-react-native`, `expo-location`, `expo-task-manager`, `expo-notifications`, `expo-image-picker`, `expo-secure-store`, and `@better-auth/expo`.

---

## Environment Variables & `ENABLE_DEMO_DATA`

### Centralized Demo-Data Switch

`ENABLE_DEMO_DATA` controls simulated/demo/seed data across the backend and operations console:

| Value | Behavior |
|---|---|
| `false` *(default — also applies if unset or invalid)* | Live production mode. All demo/seed records (`is_demo = TRUE`) are excluded from public discovery, rider telemetry, dispatch cycles, emergencies, and admin dashboards. Simulation and USSD sandbox endpoints return HTTP `403`. |
| `true` | Explicitly enables demo/debugging records (`[DEMO]` badges in UI, simulation toolbar, explicit seeding). Even when `true`, demo orders cannot contaminate live analytics, notify real customers, initialize live payment gateways, or bypass auth/role checks. |

### Vercel Environment Setup (Configure Separately per Environment)

Changing a local `.env` file does **not** update Vercel. Set these in **Vercel Project Settings -> Environment Variables**:

1. **Production** (`https://rider.nitosi.ng`):
   - `APP_URL=https://rider.nitosi.ng`
   - `BETTER_AUTH_URL=https://rider.nitosi.ng`
   - `GOOGLE_CLIENT_ID` & `GOOGLE_CLIENT_SECRET` *(Web OAuth 2.0 credentials; callback `https://rider.nitosi.ng/api/auth/google/callback`)*
   - `GOOGLE_REDIRECT_URI=https://rider.nitosi.ng/api/auth/google/callback` *(optional — defaults automatically to `https://rider.nitosi.ng/api/auth/google/callback`)*
   - `ENABLE_DEMO_DATA=false` *(strictly `false`)*
   - `DATABASE_URL` *(Supabase Transaction Pooler URI)*
   - `DIRECT_DATABASE_URL` *(Supabase Direct URI for migrations)*
   - `SESSION_SECRET` *(min 32 chars random secret)*
   - `CRON_SECRET` *(for `/api/cron/dispatch-tick`)*
   - `NITOSI_ADMIN_PASSCODE` *(optional operations passcode)*
2. **Preview**:
   - `ENABLE_DEMO_DATA=false` *(set `true` only on temporary staging previews if debugging demo workflows)*
   - Same staging `DATABASE_URL` / `SESSION_SECRET`
3. **Development** (local `.env`):
   - `ENABLE_DEMO_DATA=false` for testing live empty/database-backed behavior, or `ENABLE_DEMO_DATA=true` when working with seeded fixtures.

### Explicit Database Seeding

Application startup (`server.ts`, `src/server/vercelHandler.ts`, serverless cold starts) **never** auto-seeds demo records.

```bash
# Run migrations + explicit demo seed (requires ENABLE_DEMO_DATA=true locally)
ENABLE_DEMO_DATA=true npm run seed

# Apply PostgreSQL migrations only (safe for production)
npx tsx scripts/migrate-postgres.ts

# Apply migrations + seed against a remote DB ONLY when explicitly confirmed:
ENABLE_DEMO_DATA=true ALLOW_PRODUCTION_SEED=true npx tsx scripts/migrate-postgres.ts --seed
```

---

## Building the Optimized Android APK

### Build Profiles (`rider-mobile/eas.json`)

- **`development`**: Expo Dev Client APK (`eas build --platform android --profile development`)
- **`preview`**: Optimized installable Release APK (`eas build --platform android --profile preview`) with Hermes enabled, R8 minification, resource shrinking, compressed `.so` libraries (`expo.useLegacyPackaging=true`), and `armeabi-v7a` + `arm64-v8a` only (drops emulator `x86` / `x86_64`).
- **`production`**: Google Play Android App Bundle (`.aab`) (`eas build --platform android --profile production`).

### Local Gradle Release APK Build (with ABI Splits)

```bash
cd rider-mobile
cp .env.example .env
# Edit .env so EXPO_PUBLIC_API_URL=https://rider.nitosi.ng
# Optional: set EXPO_PUBLIC_SHOW_DEV_TOOLS=true only for internal diagnostic builds (defaults to false)
npm ci --legacy-peer-deps
npx expo install --check
npx tsc --noEmit
npx expo prebuild --platform android --clean --non-interactive
cd android
./gradlew assembleRelease -PNITOSI_SPLIT_ABIS=true -PNITOSI_UNIVERSAL_APK=true -PNITOSI_USE_DEBUG_KEYSTORE_FOR_PREVIEW=true --no-daemon
```

> **Note on ABI Splits vs Universal APK**:
> - For modern physical Android phones (most 64-bit ARM devices), install `rider-mobile/android/app/build/outputs/apk/release/app-arm64-v8a-release.apk` (smallest download).
> - For older 32-bit ARM phones, install `app-armeabi-v7a-release.apk`.
> - Passing `-PNITOSI_UNIVERSAL_APK=true` also outputs `app-universal-release.apk` containing both ARM ABIs (`armeabi-v7a` + `arm64-v8a`, without `x86`/`x86_64` emulator binaries) for single-file distribution.
> - Replace `-PNITOSI_USE_DEBUG_KEYSTORE_FOR_PREVIEW=true` with your release keystore properties (`NITOSI_RELEASE_STORE_FILE`, `NITOSI_RELEASE_STORE_PASSWORD`, `NITOSI_RELEASE_KEY_ALIAS`, `NITOSI_RELEASE_KEY_PASSWORD`) before public release.

### GitHub Actions Release Workflow

Pushing or triggering **Build Nitosi Rider Release APK** (`.github/workflows/build-rider-apk.yml`) runs autolinking verification, TypeScript check, `expo prebuild --clean`, Gradle Release APK generation, and uploads `nitosi-rider-release-apks`.

### Installing the APK on an Android Device

Via ADB:
```bash
adb install -r path/to/app-arm64-v8a-release.apk
```
Or download the APK onto your Android phone, allow installs from your browser/Files app when prompted, and tap the `.apk` to install. If an older broken build is already installed, uninstall `com.nitosi.rider` first before installing the new build.
