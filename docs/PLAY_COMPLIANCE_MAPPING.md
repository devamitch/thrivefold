# Google Play Compliance Mapping (Evidence-Based)

## 1. Data Safety — Location & Device Data

| Play Console Field | Accurate Answer | Source Evidence |
|---|---|---|
| **Does your app collect or share any of the required user data types?** | **Yes** | Profile/progress sync (`profileSync.ts`, `progressSync.ts`), optional Crashlytics/Analytics (opt-in), optional emergency location lookup. |
| **Precise Location — Collected?** | **Yes (Ephemeral, App Functionality, Optional)** | `src/services/location/emergencyLocationResolver.ts:240-260` (`findNearbyEmergencyCare` sends `lat, lon` via HTTPS POST to `overpass-api.de/api/interpreter` when user invokes `find_nearby_emergency_care`). Not stored by Thrivefold. |
| **Approximate Location — Collected?** | **Yes (Ephemeral, App Functionality, Optional)** | `src/services/location/emergencyLocationResolver.ts:122-134` (`Location.reverseGeocodeAsync` resolves country emergency numbers via Android Geocoder when location permission is granted). |
| **User-Initiated Trip SMS Link** | Not collected by Thrivefold | `src/services/safety/trip.ts:54-62` (`currentMapLink` opens user's SMS app via `sms:` intent). |
| **BLE Heart Rate Scan (`ACCESS_FINE_LOCATION` on Android < 12)** | Not collected or transmitted | `src/services/integrations/bleHeartRate.ts:26` (local OS BLE scan only; `neverForLocation` set for Android 12+ `BLUETOOTH_SCAN`). |
| **City Weather Search** | User-entered search, not device location | `src/services/world/weather.ts:4-67` (user-typed city coordinates sent to `api.open-meteo.com`). |
| **Data encrypted in transit?** | **Yes** | HTTPS/TLS for Supabase, OpenStreetMap Overpass, Open-Meteo, and Hugging Face model downloads. |
| **User can request data deletion?** | **Yes** | `src/services/privacy/localData.ts` + Account deletion in `src/app/(app)/you/account.tsx`. |

## 2. Health Connect Permissions — Source & Policy Audit

All 12 declared Health Connect permissions in `AndroidManifest.xml`:
- **Active Wellness & Recovery Flows:** `READ_STEPS`, `READ_SLEEP`, `READ_HEART_RATE`, `READ_EXERCISE`, `WRITE_EXERCISE`, `READ_HEART_RATE_VARIABILITY` (`HeartRateVariabilityRmssd` → `dailyVitals('hrv_ms')` → `VitalsCard.tsx` + `integrations.tsx`), `READ_RESTING_HEART_RATE`.
- **Passive Device-Vitals Flows (Displayed in `VitalsCard.tsx` & `integrations.tsx` when synced):** `READ_OXYGEN_SATURATION`, `READ_RESPIRATORY_RATE`, `READ_BLOOD_PRESSURE`, `READ_BLOOD_GLUCOSE`, `READ_WEIGHT`.
- **`CyclingPedalingCadence`:** **Not declared** in `app.json`, `AndroidManifest.xml`, or `app-release.aab` (`versionCode=22`). Only exists in `node_modules/react-native-health-connect` library type definitions.

### Policy Conflict Note (Requires Owner Decision on Play Console)
Google Play's Health Connect minimum-scope policy may still question passive-only medical-device vitals (`BloodGlucose`, `BloodPressure`, `OxygenSaturation`, `RespiratoryRate`) if no dedicated trend/coaching workflow consumes them beyond `VitalsCard` and `integrations.tsx`. All permissions are preserved in code as instructed; if Play Review requires further narrowing, remove only those 4–5 passive scopes in `app.json` + `AndroidManifest.xml` + `healthConnect.ts`.
