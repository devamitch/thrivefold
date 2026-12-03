/**
 * Safe Over-The-Air (OTA) update lifecycle service built on `expo-updates`.
 *
 * Design guarantees:
 * - Never triggers `Updates.reloadAsync()` while an AI model download, staging, inference,
 *   or active workout/upload operation is in progress.
 * - Background checks fetch compatible updates silently so they apply cleanly on next cold start.
 * - Interactive checks (e.g. from Settings) report status clearly and respect busy guards.
 */
import * as Updates from 'expo-updates';
import { AppState, type AppStateStatus } from 'react-native';

import { getSetupState } from '@/services/ai/modelSetup';

export interface OtaDiagnostics {
  isEnabled: boolean;
  channel: string | null;
  runtimeVersion: string | null;
  updateId: string | null;
  isEmbeddedLaunch: boolean;
  createdAt: string | null;
}

export type InteractiveUpdateResult =
  | { status: 'disabled'; message: string }
  | { status: 'up_to_date'; message: string }
  | { status: 'downloaded_deferred'; message: string }
  | { status: 'reloading'; message: string }
  | { status: 'error'; message: string };

const activeOperations = new Set<string>();
let lastBackgroundCheckAt = 0;
let checkInFlight: Promise<boolean> | null = null;

const MIN_BACKGROUND_CHECK_INTERVAL_MS = 15 * 60 * 1000;

export function setOtaCriticalOperationActive(operationKey: string, active: boolean): void {
  if (active) {
    activeOperations.add(operationKey);
  } else {
    activeOperations.delete(operationKey);
  }
}

export function isOtaReloadSafe(): boolean {
  if (activeOperations.size > 0) return false;
  const setup = getSetupState();
  if (
    setup &&
    (setup.phase === 'downloading' ||
      setup.phase === 'verifying' ||
      setup.phase === 'loading')
  ) {
    return false;
  }
  return true;
}

export function getOtaDiagnostics(): OtaDiagnostics {
  return {
    isEnabled: !__DEV__ && Updates.isEnabled,
    channel: Updates.channel ?? null,
    runtimeVersion: Updates.runtimeVersion ?? null,
    updateId: Updates.updateId ?? null,
    isEmbeddedLaunch: Updates.isEmbeddedLaunch,
    createdAt: Updates.createdAt ? Updates.createdAt.toISOString() : null,
  };
}

/**
 * Checks for and downloads a compatible OTA update in the background.
 * Does NOT force-reload the app; Expo Updates applies it on next cold start.
 */
export async function checkAndFetchOtaUpdateSilently(force = false): Promise<boolean> {
  if (__DEV__ || !Updates.isEnabled) return false;
  const now = Date.now();
  if (!force && now - lastBackgroundCheckAt < MIN_BACKGROUND_CHECK_INTERVAL_MS) {
    return false;
  }
  if (checkInFlight) return checkInFlight;

  checkInFlight = (async () => {
    lastBackgroundCheckAt = Date.now();
    try {
      const check = await Updates.checkForUpdateAsync();
      if (!check.isAvailable) return false;
      const fetchResult = await Updates.fetchUpdateAsync();
      return Boolean(fetchResult.isNew);
    } catch {
      return false;
    }
  })().finally(() => {
    checkInFlight = null;
  });

  return checkInFlight;
}

/**
 * User-initiated update check from Settings.
 * Downloads any available update and reloads only when no critical operation is active.
 */
export async function checkForUpdateInteractive(): Promise<InteractiveUpdateResult> {
  if (__DEV__ || !Updates.isEnabled) {
    return {
      status: 'disabled',
      message: 'Updates are disabled in development mode',
    };
  }

  try {
    const check = await Updates.checkForUpdateAsync();
    if (!check.isAvailable) {
      return { status: 'up_to_date', message: 'Up to date' };
    }

    await Updates.fetchUpdateAsync();

    if (!isOtaReloadSafe()) {
      return {
        status: 'downloaded_deferred',
        message: 'Update downloaded. It will apply automatically on next restart after active tasks finish.',
      };
    }

    await Updates.reloadAsync();
    return { status: 'reloading', message: 'Update ready. Restarting app...' };
  } catch (e) {
    const detail = e instanceof Error ? e.message : '';
    return {
      status: 'error',
      message: detail ? `Could not check updates: ${detail}` : 'Could not check updates',
    };
  }
}

/**
 * Starts a lifecycle listener that checks for compatible OTA updates on startup
 * and when returning to the foreground (throttled to every 15 minutes).
 */
export function startOtaUpdateMonitor(): () => void {
  if (__DEV__ || !Updates.isEnabled) return () => {};

  const timer = setTimeout(() => {
    void checkAndFetchOtaUpdateSilently(false);
  }, 4_000);

  const sub = AppState.addEventListener('change', (nextState: AppStateStatus) => {
    if (nextState === 'active') {
      void checkAndFetchOtaUpdateSilently(false);
    }
  });

  return () => {
    clearTimeout(timer);
    sub.remove();
  };
}
