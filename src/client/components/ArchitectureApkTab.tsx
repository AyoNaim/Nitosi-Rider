import React from 'react';

export function ArchitectureApkTab() {
  return (
    <div className="space-y-6">
      <div className="bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-6 space-y-4">
        <h2 className="font-editorial text-2xl text-[#22221F]">
          Native Android APK Build & Expo Workflow
        </h2>
        <p className="text-sm text-[#45443F] leading-relaxed max-w-3xl">
          The Nítòsí Rider mobile client lives in <code className="font-mono bg-white px-1.5 py-0.5 rounded border border-[#22221F]/15">rider-mobile/</code> as an independent React Native + Expo SDK 53 TypeScript project wired to this authoritative Express + PostgreSQL server. Release builds enable Hermes, R8 minification, resource shrinking, native <code className="font-mono">.so</code> compression, and ARM-only ABI splits (<code className="font-mono">arm64-v8a</code> + <code className="font-mono">armeabi-v7a</code>), while keeping background GPS, MapLibre navigation, push notifications, camera uploads, and Better Auth intact.
        </p>

        <div className="bg-[#22221F] text-[#EDE9DF] rounded-lg p-4 font-mono text-xs space-y-1.5 overflow-x-auto">
          <div>cd rider-mobile</div>
          <div>cp .env.example .env  # Set EXPO_PUBLIC_API_URL=https://rider.nitosi.ng (leave EXPO_PUBLIC_WS_URL blank on Vercel/Supabase Realtime)</div>
          <div>npm ci --legacy-peer-deps</div>
          <div>npx expo install --check</div>
          <div>eas build --platform android --profile preview   # Produces optimized Release APK</div>
          <div># Or locally with Android SDK + JDK 17:</div>
          <div>npx expo prebuild --platform android --clean --non-interactive</div>
          <div>cd android && ./gradlew assembleRelease -PNITOSI_SPLIT_ABIS=true -PNITOSI_UNIVERSAL_APK=true -PNITOSI_USE_DEBUG_KEYSTORE_FOR_PREVIEW=true</div>
        </div>

        <p className="text-xs text-[#45443F]">
          Package ID: <span className="font-mono">com.nitosi.rider</span> · Deep-link scheme:{' '}
          <span className="font-mono">nitosi-rider://auth</span> · Native modules configured: ExpoAsset, MapLibre GL Native, Background Location TaskManager + Foreground Service, Expo Notifications, Expo SecureStore, Better Auth Expo.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-5 space-y-2">
          <h3 className="text-sm font-bold text-[#22221F]">
            01. Spatial Filtering & Road-ETA Dispatch
          </h3>
          <p className="text-xs text-[#45443F] leading-relaxed">
            Straight-line PostGIS <code className="font-mono">ST_DWithin</code> (or indexed lat/lng bounding box in PGlite) filters nearby riders across 2 km, 4 km, and 6 km radii. Final ranking scores road travel time (<code className="font-mono">motor_scooter</code> Valhalla / OSRM / Osogbo corridor fallback), active workload, reliability, and idle-time fairness so riders stuck across Olaiya market congestion never outrank faster corridor riders.
          </p>
        </div>

        <div className="bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-5 space-y-2">
          <h3 className="text-sm font-bold text-[#22221F]">
            02. Atomic Locking & Persistent Offer Waves
          </h3>
          <p className="text-xs text-[#45443F] leading-relaxed">
            Offers persist in <code className="font-mono">delivery_offers</code> and expire on a persistent PostgreSQL scheduler tick rather than volatile timers. Accepting an offer acquires a <code className="font-mono">FOR UPDATE</code> row lock on <code className="font-mono">delivery_requests</code>, rejecting concurrent second-rider claims with HTTP <code className="font-mono">409 Conflict</code>.
          </p>
        </div>

        <div className="bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-5 space-y-2">
          <h3 className="text-sm font-bold text-[#22221F]">
            03. Emergency SOS & Rescue Dispatch
          </h3>
          <p className="text-xs text-[#45443F] leading-relaxed">
            A 1.5-second hold SOS beacon submits GPS coordinates to <code className="font-mono">emergency_incidents</code>, safely takes the distressed rider offline, flags the active delivery, and launches an elevated-priority rescue wave targeting approved backup riders nearby.
          </p>
        </div>

        <div className="bg-[#F5F2EA] border border-[#22221F]/12 rounded-lg p-5 space-y-2">
          <h3 className="text-sm font-bold text-[#22221F]">
            04. Pharmacy Safety & Identity Isolation
          </h3>
          <p className="text-xs text-[#45443F] leading-relaxed">
            Better Auth links seamlessly to existing Nítòsí <code className="font-mono">users</code> without duplicating accounts, while <code className="font-mono">requireApprovedRider</code> prevents customers, businesses, or unapproved applicants from viewing dispatch jobs. Paid pharmacy orders remain blocked until prescription verification completes.
          </p>
        </div>
      </div>
    </div>
  );
}
