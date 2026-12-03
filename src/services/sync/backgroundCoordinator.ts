/**
 * Unified lifecycle and connectivity coordinator for Thrivefold's background-eligible work:
 * - Restores installed on-device AI models or resumes/auto-starts missing downloads
 * - Flushes persistent SQLite/MMKV sync queues (progressionSync, summaryOutbox)
 * - Retries pending profile/progress syncs when connectivity returns or the app resumes
 *
 * Respects mobile OS limits: Android DownloadManager handles model transfers in the background;
 * JS/API syncs use persistent queues resumed on foreground transitions and network reconnect.
 */
import * as Network from 'expo-network';
import { AppState } from 'react-native';

import { asyncKeyValueStorage, flushPersistedState } from '../../stores/persistStorage';
import { restoreOrAutoSetupBrain } from '../ai/modelSetup';
import { pushProfile } from '../account/profileSync';
import { syncProgress } from '../account/progressSync';
import { flushProgressionSync } from './progressionSync';
import { enqueueFinishedWeeks, flushSummaryOutbox } from './summaryOutbox';

const DIRTY_PROFILE_KEY = 'thrive.sync.dirtyProfile.v1';
const DIRTY_PROGRESS_KEY = 'thrive.sync.dirtyProgress.v1';

let started = false;
let syncInFlight: Promise<void> | null = null;
let lastSyncAt = 0;

function log(msg: string, extra?: unknown) {
  if (extra !== undefined) {
    console.info(`[BackgroundCoordinator] ${msg}`, extra);
  } else {
    console.info(`[BackgroundCoordinator] ${msg}`);
  }
}

export async function markProfileSyncDirty(dirty = true): Promise<void> {
  if (dirty) {
    await asyncKeyValueStorage.setItem(DIRTY_PROFILE_KEY, '1').catch(() => undefined);
  } else {
    await asyncKeyValueStorage.removeItem(DIRTY_PROFILE_KEY).catch(() => undefined);
  }
}

export async function markProgressSyncDirty(dirty = true): Promise<void> {
  if (dirty) {
    await asyncKeyValueStorage.setItem(DIRTY_PROGRESS_KEY, '1').catch(() => undefined);
  } else {
    await asyncKeyValueStorage.removeItem(DIRTY_PROGRESS_KEY).catch(() => undefined);
  }
}

async function isOnline(): Promise<boolean> {
  try {
    const net = await Network.getNetworkStateAsync();
    return Boolean(net.isConnected) && net.isInternetReachable !== false;
  } catch {
    return true;
  }
}

/**
 * Runs one coalesced recovery & sync pass (single-flight).
 * Safe to call from AppState listeners, network listeners, or startup.
 */
export async function runBackgroundRecoveryPass(reason: string): Promise<void> {
  if (syncInFlight) return syncInFlight;
  const now = Date.now();
  if (reason !== 'startup' && now - lastSyncAt < 3_000) return;

  syncInFlight = (async () => {
    lastSyncAt = Date.now();
    log(`Running recovery pass (reason=${reason})`);

    // 1. Always restore local AI models from disk (works offline) or resume/auto-start download.
    await restoreOrAutoSetupBrain().catch((e) => {
      log('restoreOrAutoSetupBrain error', e instanceof Error ? e.message : String(e));
    });

    // 2. Always enqueue finished weeks locally in SQLite even when offline.
    try {
      enqueueFinishedWeeks();
    } catch (e) {
      log('enqueueFinishedWeeks error', e instanceof Error ? e.message : String(e));
    }

    // 3. Network-dependent flushes only when online.
    if (!(await isOnline())) {
      log('Device offline; deferring cloud queue flushes until reconnect');
      return;
    }

    await flushProgressionSync().catch((e) => {
      log('flushProgressionSync error', e instanceof Error ? e.message : String(e));
    });
    await flushSummaryOutbox().catch((e) => {
      log('flushSummaryOutbox error', e instanceof Error ? e.message : String(e));
    });

    const dirtyProfile = (await asyncKeyValueStorage.getItem(DIRTY_PROFILE_KEY)) === '1';
    if (dirtyProfile) {
      const ok = await pushProfile().catch(() => false);
      if (ok) await markProfileSyncDirty(false);
    }

    const dirtyProgress = (await asyncKeyValueStorage.getItem(DIRTY_PROGRESS_KEY)) === '1';
    if (dirtyProgress) {
      const ok = await syncProgress().catch(() => false);
      if (ok) await markProgressSyncDirty(false);
    }
  })().finally(() => {
    syncInFlight = null;
  });

  return syncInFlight;
}

/**
 * Registers AppState and Network listeners once and schedules the initial startup recovery pass.
 * Returns a cleanup function for React effects.
 */
export function startBackgroundCoordinator(): () => void {
  if (started) return () => undefined;
  started = true;
  log('Starting background coordinator');

  const startupTimer = setTimeout(() => {
    void runBackgroundRecoveryPass('startup');
  }, 2_000);

  const appStateSub = AppState.addEventListener('change', (next) => {
    if (next === 'active') {
      void runBackgroundRecoveryPass('app_active');
    } else if (next === 'background' || next === 'inactive') {
      flushPersistedState();
    }
  });

  let netSub: { remove: () => void } | null = null;
  try {
    netSub = Network.addNetworkStateListener((state) => {
      if (state.isConnected && state.isInternetReachable !== false) {
        void runBackgroundRecoveryPass('network_online');
      }
    });
  } catch {
    // Some test/web environments do not support addNetworkStateListener.
  }

  return () => {
    started = false;
    clearTimeout(startupTimer);
    appStateSub.remove();
    netSub?.remove();
    log('Stopped background coordinator');
  };
}
