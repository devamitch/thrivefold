/**
 * One-tap & automatic setup of the on-device brain:
 * - Discovers existing valid models in persistent storage before downloading anything.
 * - Deduplicates concurrent setup requests with a single-flight lock.
 * - Uses Android DownloadManager (survives app close/kill) or resumable FileSystem transfers.
 * - Verifies size & SHA-256, records a persistent model registry, and loads the runtime.
 */
import * as FileSystem from 'expo-file-system/legacy';
import { AppState } from 'react-native';

import {
  DurableDownloads,
  LocalAI,
  MODEL_PRESETS,
  SafModelLibrary,
  downloadModelWithProgress,
  ensureModelsDirectory,
  getLocalModelFilePath,
  getRecommendedModel,
  type ModelDownloadHandle,
  type ModelPreset,
  type SafStatus,
} from '../../../modules/local-ai';
import { asyncKeyValueStorage, flushPersistedState } from '../../stores/persistStorage';
import { useRootStore } from '../../stores/useRootStore';
import { ensureLocalModel } from './localModel';
import {
  discoverInstalledModels,
  ensureRuntimeStagedForModel,
  isInstalledModelUsable,
  isPresetFileValid,
  upsertModelRegistryEntry,
} from './modelRegistry';

export type SetupPhase =
  | 'idle'
  | 'downloading'
  | 'paused'
  | 'verifying'
  | 'loading'
  | 'ready'
  | 'failed'
  | 'unsupported';

export interface SetupState {
  phase: SetupPhase;
  model: ModelPreset | null;
  progress: number;
  message: string | null;
  /** True when Android's download service is doing the transfer (it continues if the app closes). */
  durable?: boolean;
}

let state: SetupState = { phase: 'idle', model: null, progress: 0, message: null };
let activeSetupPromise: Promise<boolean> | null = null;
let activeSetupModelId: string | null = null;
let autoRetryCount = 0;
let lastAutoAttemptAt = 0;

function log(msg: string, extra?: unknown) {
  if (extra !== undefined) {
    console.info(`[ModelSetup] ${msg}`, extra);
  } else {
    console.info(`[ModelSetup] ${msg}`);
  }
}

// Android DownloadManager job for the model, remembered so the app can pick it up after a restart.
const DM_KEY = 'thrive.modelDM.v1';
type DmJob = { modelId: string; id: number };
async function readDmJob(): Promise<DmJob | null> {
  try {
    const raw = await asyncKeyValueStorage.getItem(DM_KEY);
    return raw ? (JSON.parse(raw) as DmJob) : null;
  } catch {
    return null;
  }
}
const clearDmJob = () => asyncKeyValueStorage.removeItem(DM_KEY).catch(() => undefined);
let dmTimer: ReturnType<typeof setInterval> | null = null;

function checkStorageForModel(model: ModelPreset, useSaf = false): void {
  try {
    if (useSaf && SafModelLibrary) {
      const saf = SafModelLibrary.getStatus();
      const safRequired = model.sizeBytes + 64 * 1024 * 1024;
      if (saf.availableBytes > 0 && saf.availableBytes < safRequired) {
        const availMb = Math.round(saf.availableBytes / (1024 * 1024));
        const reqMb = Math.round(safRequired / (1024 * 1024));
        throw new Error(`Insufficient shared storage for ${model.name}. Available: ${availMb} MB, Required: ${reqMb} MB.`);
      }
      return;
    }
    const caps = LocalAI.getDeviceCapabilities();
    const required = model.sizeBytes + 128 * 1024 * 1024;
    if (caps.availableStorageBytes > 0 && caps.availableStorageBytes < required) {
      const availMb = Math.round(caps.availableStorageBytes / (1024 * 1024));
      const reqMb = Math.round(required / (1024 * 1024));
      throw new Error(`Insufficient storage space to download ${model.name}. Available: ${availMb} MB, Required: ${reqMb} MB.`);
    }
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('Insufficient')) throw e;
  }
}

export function getPersistentFolderStatus(): SafStatus | null {
  return SafModelLibrary ? SafModelLibrary.getStatus() : null;
}

/**
 * Opens Android's folder picker to connect or reconnect the persistent ThriveFold/AIModels
 * directory, discovers any existing models there, and restores runtime availability.
 */
export async function connectPersistentModelFolder(): Promise<{ connected: boolean; discoveredCount: number }> {
  if (!SafModelLibrary) return { connected: false, discoveredCount: 0 };
  const res = await SafModelLibrary.pickDirectory();
  if (res.cancelled || !res.connected) {
    return { connected: false, discoveredCount: 0 };
  }
  const { installedIds, activeModelId } = await discoverInstalledModels();
  if (activeModelId) {
    await ensureRuntimeStagedForModel(activeModelId).catch(() => null);
    await ensureLocalModel().catch(() => false);
    const preset = MODEL_PRESETS.find((m) => m.id === activeModelId) ?? null;
    if (LocalAI.isLoaded()) {
      emit({ phase: 'ready', model: preset ?? state.model, progress: 1, message: null });
    }
  }
  return { connected: true, discoveredCount: installedIds.length };
}

/** Downloads directly into the user's persistent SAF directory via UIDT (API 34+) or WorkManager (API 26-33). */
async function safDirectDownload(model: ModelPreset): Promise<void> {
  const saf = SafModelLibrary;
  if (!saf) throw new Error('SAF unavailable');
  const version = model.expectedSha256.slice(0, 12);
  checkStorageForModel(model, true);

  emit({ phase: 'downloading', model, durable: true, message: null });
  saf.startDownload(
    model.id,
    version,
    model.downloadUrl,
    model.name,
    model.sizeBytes,
    model.expectedSha256,
  );

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      sub.remove();
      if (pollTimer) clearInterval(pollTimer);
      if (err) reject(err);
      else resolve();
    };

    const handleState = (st: string, bytes: number, total: number, error?: string | null) => {
      const denom = total > 0 ? total : model.sizeBytes;
      if (denom > 0 && bytes > 0) {
        emit({ progress: Math.min(1, bytes / denom) });
      }
      if (st === 'DOWNLOAD_COMPLETE' || st === 'INTEGRITY_VERIFIED') {
        emit({ phase: 'verifying', progress: 1, message: null });
      } else if (st === 'MODEL_REGISTERED' || st === 'READY') {
        finish();
      } else if (st === 'FAILED') {
        finish(new Error(error || 'Persistent download failed. Check connection and try again.'));
      } else if (st === 'INTERRUPTED') {
        finish(new Error('paused'));
      }
    };

    const sub = saf.onDownloadProgress((ev) => {
      if (ev.modelId !== model.id || ev.version !== version) return;
      handleState(ev.state, ev.bytesDownloaded, ev.totalBytes, ev.error);
    });

    pollTimer = setInterval(() => {
      const s = saf.getDownloadStatus(model.id, version);
      handleState(s.state, s.bytesDownloaded, s.totalBytes, s.error);
    }, 1500);
  });
}

/** Downloads with Android's DownloadManager, verifies size + SHA-256 and atomically installs. */
async function durableDownload(model: ModelPreset): Promise<void> {
  if (!DurableDownloads) throw new Error('unavailable');
  let job = await readDmJob();
  const existingStatus = job && job.modelId === model.id ? DurableDownloads.query(job.id).status : 'missing';

  if (!job || job.modelId !== model.id || existingStatus === 'missing' || existingStatus === 'failed') {
    if (job && existingStatus === 'failed') {
      DurableDownloads.remove(job.id);
      await clearDmJob();
    }
    checkStorageForModel(model);
    const id = DurableDownloads.enqueue(model.downloadUrl, `${model.id}.gguf.part`, `Thrivefold AI: ${model.name}`);
    job = { modelId: model.id, id };
    await asyncKeyValueStorage.setItem(DM_KEY, JSON.stringify(job)).catch(() => undefined);
    log(`Enqueued DownloadManager job id=${id} for ${model.id}`);
  } else {
    log(`Reattaching to existing DownloadManager job id=${job.id} status=${existingStatus} for ${model.id}`);
  }

  const jobId = job.id;
  emit({ phase: 'downloading', model, durable: true, message: null });

  const localUri = await new Promise<string>((resolve, reject) => {
    const poll = () => {
      const q = DurableDownloads!.query(jobId);
      if (q.total && q.total > 0) {
        emit({ progress: Math.min(1, (q.bytes ?? 0) / q.total) });
      }
      if (q.status === 'paused') {
        emit({ message: 'Waiting for a network connection…' });
      } else if (state.message) {
        emit({ message: null });
      }
      if (q.status === 'done' && q.localUri) {
        if (dmTimer) clearInterval(dmTimer);
        dmTimer = null;
        resolve(q.localUri);
      } else if (q.status === 'failed' || q.status === 'missing') {
        if (dmTimer) clearInterval(dmTimer);
        dmTimer = null;
        reject(new Error(`Download failed (status=${q.status}, reason=${q.reason ?? 'unknown'}). Check connection and try again.`));
      }
    };

    if (dmTimer) clearInterval(dmTimer);
    poll();
    if (DurableDownloads!.query(jobId).status !== 'done') {
      dmTimer = setInterval(poll, 1000);
    }
  });

  emit({ phase: 'verifying', progress: 1, message: null });
  log(`Verifying DownloadManager output for ${model.id} at ${localUri}`);

  if (DurableDownloads.installModel) {
    await DurableDownloads.installModel(localUri, model.id, model.sizeBytes, model.expectedSha256);
    DurableDownloads.remove(jobId);
    await clearDmJob();
    return;
  }

  // Fallback for older native builds without dmInstallModel
  const path = localUri.replace(/^file:\/\//, '');
  const info = await FileSystem.getInfoAsync(localUri);
  const size = info.exists ? (info.size ?? 0) : 0;
  const okSize = size > 0 && Math.abs(size - model.sizeBytes) <= model.sizeBytes * 0.01;
  const okHash = okSize && (await LocalAI.verifyModelChecksum(path, model.expectedSha256).catch(() => ({ matches: false }))).matches;
  if (!okHash) {
    DurableDownloads.remove(jobId);
    await clearDmJob();
    throw new Error('Model SHA-256 integrity check failed. File has been removed.');
  }
  await ensureModelsDirectory();
  const dest = getLocalModelFilePath(model.id);
  await FileSystem.deleteAsync(dest, { idempotent: true });
  try {
    await FileSystem.moveAsync({ from: localUri, to: dest });
  } catch {
    await FileSystem.copyAsync({ from: localUri, to: dest });
    await FileSystem.deleteAsync(localUri, { idempotent: true });
  }
  DurableDownloads.remove(jobId);
  await clearDmJob();
}

let handle: ModelDownloadHandle | null = null;

// A paused download is remembered so it continues where it stopped, even after the app restarts.
const RESUME_KEY = 'thrive.modelDownload.v1';
type Saved = { modelId: string; resumeData: string; progress: number };
async function readSaved(): Promise<Saved | null> {
  try {
    const raw = await asyncKeyValueStorage.getItem(RESUME_KEY);
    return raw ? (JSON.parse(raw) as Saved) : null;
  } catch {
    return null;
  }
}
const clearSaved = () => asyncKeyValueStorage.removeItem(RESUME_KEY).catch(() => undefined);
const listeners = new Set<(s: SetupState) => void>();

const emit = (patch: Partial<SetupState>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l(state));
};

export const getSetupState = () => state;

export function subscribeSetup(fn: (s: SetupState) => void): () => void {
  listeners.add(fn);
  fn(state);
  return () => {
    listeners.delete(fn);
  };
}

/** The model this phone should use, or null when the native engine is missing. */
export function recommendedModel(): ModelPreset | null {
  if (!LocalAI.isAvailable()) return null;
  return getRecommendedModel(LocalAI.getDeviceCapabilities().totalRamMb);
}

/** True when a valid model is installed on disk (even before loading into RAM). */
export async function hasInstalledModel(): Promise<boolean> {
  const { activeModelId } = await discoverInstalledModels();
  return !!activeModelId && (await isInstalledModelUsable(activeModelId));
}

/** True when a model is discovered/chosen, valid on disk, and loaded in native memory. */
export async function brainReady(): Promise<boolean> {
  if (!LocalAI.isAvailable()) return false;
  const { activeModelId } = await discoverInstalledModels();
  if (!activeModelId) return false;
  if (!(await isInstalledModelUsable(activeModelId))) return false;
  const loaded = await ensureLocalModel();
  if (loaded && state.phase !== 'ready') {
    const preset = MODEL_PRESETS.find((m) => m.id === activeModelId) ?? null;
    emit({ phase: 'ready', model: preset ?? state.model, progress: 1, message: null });
  }
  return loaded;
}

async function probe(): Promise<boolean> {
  try {
    const out = await LocalAI.generateText({ prompt: 'Reply with the single word: ready', system: 'Answer briefly.' });
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

/** Downloads (if needed), verifies, loads and probes the recommended model. Safe to call concurrently. */
export async function setUpBrain(model: ModelPreset | null = recommendedModel()): Promise<boolean> {
  if (!model) {
    emit({ phase: 'unsupported', message: 'On-device AI is not available on this phone.' });
    return false;
  }
  if (activeSetupPromise && activeSetupModelId === model.id) {
    log(`Deduplicating concurrent setUpBrain call for ${model.id}`);
    return activeSetupPromise;
  }
  if (activeSetupPromise) {
    log(`Setup already in progress for ${activeSetupModelId}; ignoring ${model.id}`);
    return false;
  }

  activeSetupModelId = model.id;
  activeSetupPromise = (async () => {
    const saved = await readSaved();
    const setId = useRootStore.getState().setLocalModelId;
    try {
      await discoverInstalledModels();
      let diskCheck = await isPresetFileValid(model);

      const safStatus = SafModelLibrary?.getStatus();
      const safReady = Boolean(safStatus?.connected && safStatus?.available);

      if (!diskCheck.valid) {
        await upsertModelRegistryEntry({
          modelId: model.id,
          version: model.expectedSha256.slice(0, 12),
          filePath: diskCheck.filePath,
          sizeBytes: 0,
          expectedSizeBytes: model.sizeBytes,
          sha256: model.expectedSha256,
          status: 'downloading',
          installedAt: null,
          lastVerifiedAt: null,
          errorMessage: null,
        });

        if (safReady) {
          await safDirectDownload(model);
          await discoverInstalledModels();
          await ensureRuntimeStagedForModel(model.id);
        } else if (DurableDownloads) {
          await durableDownload(model);
        } else {
          const resume = saved?.modelId === model.id ? saved.resumeData : null;
          emit({ phase: 'downloading', model, durable: false, progress: resume ? (saved?.progress ?? 0) : 0, message: null });
          const caps = LocalAI.getDeviceCapabilities();
          let lastPctLog = -1;
          handle = downloadModelWithProgress(
            model,
            caps.availableStorageBytes,
            (p) => {
              const ratio = p.progress ?? 0;
              const pct10 = Math.floor(ratio * 10);
              if (pct10 > lastPctLog) {
                lastPctLog = pct10;
                log(`Download progress ${model.id}: ${pct10 * 10}% (${p.totalBytesWritten}/${p.totalBytesExpected})`);
              }
              emit({ progress: ratio, phase: ratio >= 1 ? 'verifying' : 'downloading' });
            },
            (path, hash) => LocalAI.verifyModelChecksum(path, hash),
            resume,
          );

          // Save resumable state if the app is backgrounded mid-transfer.
          const bgSub = AppState.addEventListener('change', (next) => {
            if (next !== 'active' && handle) {
              void pauseSetup();
            }
          });
          try {
            await handle.promise;
          } finally {
            bgSub.remove();
          }
          handle = null;
          void clearSaved();
        }

        diskCheck = await isPresetFileValid(model);
        if (!diskCheck.valid) {
          throw new Error('Model installation could not be verified on disk.');
        }

        const now = new Date().toISOString();
        await upsertModelRegistryEntry({
          modelId: model.id,
          version: model.expectedSha256.slice(0, 12),
          filePath: diskCheck.filePath,
          sizeBytes: diskCheck.sizeBytes,
          expectedSizeBytes: model.sizeBytes,
          sha256: model.expectedSha256,
          status: 'installed',
          installedAt: now,
          lastVerifiedAt: now,
          errorMessage: null,
        });
        log(`Model ${model.id} verified and registered at ${diskCheck.filePath}`);
      } else {
        log(`Model ${model.id} already valid on disk (${diskCheck.sizeBytes} bytes); skipping download`);
      }

      // Persist selected model immediately so force-close never loses it.
      setId(model.id);
      flushPersistedState();

      emit({ phase: 'loading', model, progress: 1, message: null });
      if (LocalAI.isLoaded()) {
        const rt = LocalAI.getRuntimeStatus();
        if (!rt.loadedFileName.includes(model.id)) {
          await LocalAI.unloadModel();
        }
      }

      if (!(await ensureLocalModel()) || !(await probe())) {
        // Keep localModelId set! The file is valid on disk; only runtime load failed.
        emit({
          phase: 'failed',
          model,
          progress: 1,
          message: 'Model is saved on this device, but could not start in memory. Close other apps and try again.',
        });
        return false;
      }

      autoRetryCount = 0;
      emit({ phase: 'ready', model, progress: 1, message: null });
      log(`Model ${model.id} loaded and ready`);
      return true;
    } catch (e) {
      handle = null;
      if (e instanceof Error && e.message === 'paused') {
        log(`Download paused for ${model.id}`);
        return false;
      }
      const msg = e instanceof Error ? e.message : 'Download failed. Try again on Wi-Fi.';
      log(`setUpBrain failed for ${model.id}: ${msg}`);
      await upsertModelRegistryEntry({
        modelId: model.id,
        version: model.expectedSha256.slice(0, 12),
        filePath: getLocalModelFilePath(model.id),
        sizeBytes: 0,
        expectedSizeBytes: model.sizeBytes,
        sha256: model.expectedSha256,
        status: 'failed',
        installedAt: null,
        lastVerifiedAt: null,
        errorMessage: msg,
      }).catch(() => undefined);
      emit({ phase: 'failed', model, message: msg });
      return false;
    } finally {
      activeSetupPromise = null;
      activeSetupModelId = null;
    }
  })();

  return activeSetupPromise;
}

export async function cancelSetup(): Promise<void> {
  if (SafModelLibrary && state.model) {
    SafModelLibrary.cancelDownload(state.model.id, state.model.expectedSha256.slice(0, 12));
  }
  const job = await readDmJob();
  if (job && DurableDownloads) DurableDownloads.remove(job.id);
  void clearDmJob();
  if (dmTimer) clearInterval(dmTimer);
  dmTimer = null;
  await handle?.cancel();
  handle = null;
  void clearSaved();
  autoRetryCount = 0;
  emit({ phase: 'idle', progress: 0, message: null });
}

/** Pauses the download and remembers where it stopped. */
export async function pauseSetup(): Promise<void> {
  const model = state.model;
  const data = await handle?.pause();
  handle = null;
  if (model && data) {
    await asyncKeyValueStorage
      .setItem(RESUME_KEY, JSON.stringify({ modelId: model.id, resumeData: data, progress: state.progress }))
      .catch(() => undefined);
  }
  emit({ phase: 'paused' });
}

/** Continues a paused download (also used when the app opens). */
export async function resumeSetup(): Promise<boolean> {
  const job = await readDmJob();
  const saved = await readSaved();
  const id = job?.modelId ?? saved?.modelId;
  const model = id ? (MODEL_PRESETS.find((m) => m.id === id) ?? null) : (state.model ?? recommendedModel());
  return setUpBrain(model);
}

/** A download paused earlier (or cut off when the app closed), if any. */
export async function pendingDownload(): Promise<{ model: ModelPreset; progress: number } | null> {
  const job = await readDmJob();
  const dmModel = job ? MODEL_PRESETS.find((m) => m.id === job.modelId) : undefined;
  if (job && dmModel) return { model: dmModel, progress: 0 };
  const saved = await readSaved();
  const model = saved ? MODEL_PRESETS.find((m) => m.id === saved.modelId) : undefined;
  return saved && model ? { model, progress: saved.progress } : null;
}

/**
 * Restores any installed model on startup/foreground, or automatically resumes/starts
 * downloading the recommended model when online (with backoff on failures).
 */
export async function restoreOrAutoSetupBrain(): Promise<void> {
  if (!LocalAI.isAvailable()) return;
  if (activeSetupPromise) return;

  const { activeModelId } = await discoverInstalledModels();
  if (activeModelId && (await isInstalledModelUsable(activeModelId))) {
    // Model is already on disk — restore runtime availability without downloading.
    const preset = MODEL_PRESETS.find((m) => m.id === activeModelId) ?? null;
    if (LocalAI.isLoaded()) {
      emit({ phase: 'ready', model: preset ?? state.model, progress: 1, message: null });
      return;
    }
    const loaded = await ensureLocalModel();
    if (loaded) {
      emit({ phase: 'ready', model: preset ?? state.model, progress: 1, message: null });
    }
    return;
  }

  // No valid model on disk: resume pending download or auto-start recommended model if online.
  const pending = await pendingDownload();
  if (pending) {
    log(`Resuming pending download for ${pending.model.id}`);
    void resumeSetup();
    return;
  }

  const now = Date.now();
  const backoffMs = Math.min(300_000, 10_000 * 2 ** autoRetryCount);
  if (state.phase === 'failed' && now - lastAutoAttemptAt < backoffMs) {
    return;
  }

  try {
    // Lazy require keeps Jest tests importing modelSetup out of expo-network ESM transform issues.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Network = require('expo-network') as typeof import('expo-network');
    const net = await Network.getNetworkStateAsync();
    if (!net.isConnected || net.isInternetReachable === false) {
      log('Skipping auto-download while offline; will retry when network connects');
      return;
    }
  } catch {
    // If Network check fails, proceed and let DownloadManager/FileSystem handle connectivity.
  }

  if (autoRetryCount >= 4) {
    log('Auto-download retry cap reached for this session; user can retry manually');
    return;
  }

  lastAutoAttemptAt = now;
  autoRetryCount += 1;
  const model = recommendedModel();
  if (model) {
    log(`Auto-starting download for recommended model ${model.id} (attempt ${autoRetryCount})`);
    void setUpBrain(model);
  }
}
