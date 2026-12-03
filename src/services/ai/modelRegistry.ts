/**
 * Persistent registry and startup discovery for on-device GGUF models.
 *
 * Models live in `FileSystem.documentDirectory/local_ai_models/` (Android `filesDir`, iOS
 * `Documents/`), which is app-private persistent storage that survives app restarts, OS cache
 * clearing, and app updates. This registry records installed models and validates files on disk
 * before reporting them as ready.
 */
import * as FileSystem from 'expo-file-system/legacy';

import {
  LocalAI,
  MODEL_CATALOG,
  MODEL_PRESETS,
  SafModelLibrary,
  getLocalModelFilePath,
  getModelPresetById,
  type ModelPreset,
} from '@/modules/local-ai';
import { flushPersistedState } from '@/stores/persistStorage';
import { useRootStore } from '@/stores/useRootStore';
import { importedFileOf, importedPath, isImportedId, listImportedModels } from './modelImport';

export type ModelInstallStatus = 'missing' | 'downloading' | 'verifying' | 'installed' | 'failed';

export interface ModelRegistryEntry {
  modelId: string;
  version: string;
  filePath: string;
  safUri?: string | null;
  installState?: string;
  sizeBytes: number;
  expectedSizeBytes: number;
  sha256: string | null;
  status: ModelInstallStatus;
  installedAt: string | null;
  lastVerifiedAt: string | null;
  errorMessage?: string | null;
}

interface RegistryFile {
  schemaVersion: 1;
  models: Record<string, ModelRegistryEntry>;
}

const MODELS_DIR = `${FileSystem.documentDirectory ?? ''}local_ai_models/`;
const REGISTRY_PATH = `${MODELS_DIR}registry.json`;

let memoryRegistry: RegistryFile = { schemaVersion: 1, models: {} };

function log(msg: string, extra?: unknown) {
  if (extra !== undefined) {
    console.info(`[ModelRegistry] ${msg}`, extra);
  } else {
    console.info(`[ModelRegistry] ${msg}`);
  }
}

async function ensureDir(): Promise<void> {
  if (!FileSystem.documentDirectory) return;
  const info = await FileSystem.getInfoAsync(MODELS_DIR);
  if (!info.exists) {
    await FileSystem.makeDirectoryAsync(MODELS_DIR, { intermediates: true });
  }
}

export async function readModelRegistry(): Promise<RegistryFile> {
  if (!FileSystem.documentDirectory) return memoryRegistry;
  try {
    const info = await FileSystem.getInfoAsync(REGISTRY_PATH);
    if (!info.exists) return memoryRegistry;
    const raw = await FileSystem.readAsStringAsync(REGISTRY_PATH);
    const parsed = JSON.parse(raw) as Partial<RegistryFile>;
    if (parsed && typeof parsed.models === 'object' && parsed.models) {
      memoryRegistry = { schemaVersion: 1, models: parsed.models };
    }
  } catch (e) {
    log('Failed to read registry.json; using in-memory state', e instanceof Error ? e.message : String(e));
  }
  return memoryRegistry;
}

async function writeModelRegistry(reg: RegistryFile): Promise<void> {
  memoryRegistry = reg;
  if (!FileSystem.documentDirectory) return;
  try {
    await ensureDir();
    await FileSystem.writeAsStringAsync(REGISTRY_PATH, JSON.stringify(reg, null, 2));
  } catch (e) {
    log('Failed to persist registry.json', e instanceof Error ? e.message : String(e));
  }
}

export async function upsertModelRegistryEntry(entry: ModelRegistryEntry): Promise<void> {
  const reg = await readModelRegistry();
  reg.models[entry.modelId] = entry;
  await writeModelRegistry(reg);
}

export async function removeModelRegistryEntry(modelId: string): Promise<void> {
  const reg = await readModelRegistry();
  if (reg.models[modelId]) {
    delete reg.models[modelId];
    await writeModelRegistry(reg);
  }
}

/** Checks that a preset model file exists on disk and matches its expected catalog size (±1%). */
export async function isPresetFileValid(preset: ModelPreset): Promise<{ valid: boolean; sizeBytes: number; filePath: string }> {
  const filePath = getLocalModelFilePath(preset.id);
  try {
    const info = await FileSystem.getInfoAsync(filePath);
    if (!info.exists || info.isDirectory) {
      return { valid: false, sizeBytes: 0, filePath };
    }
    const size = info.size ?? 0;
    if (size <= 0) {
      return { valid: false, sizeBytes: 0, filePath };
    }
    if (preset.sizeBytes > 0 && Math.abs(size - preset.sizeBytes) > preset.sizeBytes * 0.01) {
      return { valid: false, sizeBytes: size, filePath };
    }
    return { valid: true, sizeBytes: size, filePath };
  } catch {
    return { valid: false, sizeBytes: 0, filePath };
  }
}

/** Checks whether any model ID (preset or imported) is currently valid on disk. */
export async function isInstalledModelUsable(modelId: string | null | undefined): Promise<boolean> {
  if (!modelId) return false;
  if (isImportedId(modelId)) {
    try {
      const info = await FileSystem.getInfoAsync(importedPath(importedFileOf(modelId)));
      return info.exists && !info.isDirectory && (info.size ?? 0) > 0;
    } catch {
      return false;
    }
  }
  const preset = getModelPresetById(modelId);
  if (!preset) return false;
  const check = await isPresetFileValid(preset);
  return check.valid;
}

/**
 * Scans persistent storage for valid GGUF models (presets + imported), updates `registry.json`,
 * and restores `useRootStore.localModelId` if it was lost or points to a missing file.
 */
export async function discoverInstalledModels(): Promise<{
  installedIds: string[];
  activeModelId: string | null;
}> {
  await ensureDir();
  const reg = await readModelRegistry();
  const installedIds: string[] = [];
  const now = new Date().toISOString();
  let dirty = false;

  for (const preset of MODEL_PRESETS) {
    const check = await isPresetFileValid(preset);
    if (check.valid) {
      installedIds.push(preset.id);
      const existing = reg.models[preset.id];
      if (!existing || existing.status !== 'installed' || existing.filePath !== check.filePath || existing.sizeBytes !== check.sizeBytes) {
        reg.models[preset.id] = {
          modelId: preset.id,
          version: preset.expectedSha256.slice(0, 12),
          filePath: check.filePath,
          sizeBytes: check.sizeBytes,
          expectedSizeBytes: preset.sizeBytes,
          sha256: preset.expectedSha256,
          status: 'installed',
          installedAt: existing?.installedAt ?? now,
          lastVerifiedAt: existing?.lastVerifiedAt ?? now,
          errorMessage: null,
        };
        dirty = true;
      }
    } else if (reg.models[preset.id]?.status === 'installed') {
      // File disappeared or was corrupted on disk: mark missing so caller can recover.
      log(`Installed model ${preset.id} is missing or size-mismatched on disk (size=${check.sizeBytes}); marking missing`);
      reg.models[preset.id] = {
        ...reg.models[preset.id],
        status: 'missing',
        sizeBytes: check.sizeBytes,
        errorMessage: 'Model file missing or corrupted on disk',
      };
      dirty = true;
    }
  }

  const imported = await listImportedModels();
  for (const item of imported) {
    if (item.sizeMb > 0) {
      installedIds.push(item.id);
      const path = importedPath(item.fileName);
      if (!reg.models[item.id] || reg.models[item.id].status !== 'installed') {
        reg.models[item.id] = {
          modelId: item.id,
          version: 'imported',
          filePath: path,
          sizeBytes: item.sizeMb * 1048576,
          expectedSizeBytes: item.sizeMb * 1048576,
          sha256: null,
          status: 'installed',
          installedAt: reg.models[item.id]?.installedAt ?? now,
          lastVerifiedAt: now,
          errorMessage: null,
        };
        dirty = true;
      }
    }
  }

  // Reconcile with persistent SAF library (survives uninstall/reinstall).
  if (SafModelLibrary) {
    try {
      const safStatus = SafModelLibrary.getStatus();
      if (safStatus.connected && safStatus.available) {
        const safModels = await SafModelLibrary.scanModels();
        for (const sm of safModels) {
          if (!sm.fileValid || !sm.safUri) continue;
          if (!installedIds.includes(sm.modelId)) {
            installedIds.push(sm.modelId);
          }
          const existing = reg.models[sm.modelId];
          if (
            !existing ||
            existing.status !== 'installed' ||
            existing.safUri !== sm.safUri ||
            existing.version !== sm.version
          ) {
            reg.models[sm.modelId] = {
              modelId: sm.modelId,
              version: sm.version,
              filePath: sm.runtimePath,
              safUri: sm.safUri,
              installState: sm.runtimeStaged ? 'READY' : 'MODEL_REGISTERED',
              sizeBytes: sm.sizeBytes,
              expectedSizeBytes: sm.expectedSizeBytes || sm.sizeBytes,
              sha256: sm.sha256 || null,
              status: 'installed',
              installedAt: existing?.installedAt ?? now,
              lastVerifiedAt: now,
              errorMessage: null,
            };
            dirty = true;
          }
        }

        // Copy-verify-register any existing app-private preset models not yet in SAF (never deletes originals).
        for (const preset of MODEL_PRESETS) {
          const check = await isPresetFileValid(preset);
          if (!check.valid) continue;
          const alreadyInSaf = safModels.some(
            (sm) => sm.modelId === preset.id && sm.fileValid && sm.version === preset.expectedSha256.slice(0, 12),
          );
          if (!alreadyInSaf) {
            try {
              const migrated = await SafModelLibrary.migrateLocalModel(check.filePath, preset.id, preset.expectedSha256);
              reg.models[preset.id] = {
                ...reg.models[preset.id],
                modelId: preset.id,
                version: migrated.version,
                filePath: check.filePath,
                safUri: migrated.safUri,
                installState: 'MODEL_REGISTERED',
                sizeBytes: check.sizeBytes,
                expectedSizeBytes: preset.sizeBytes,
                sha256: preset.expectedSha256,
                status: 'installed',
                installedAt: reg.models[preset.id]?.installedAt ?? now,
                lastVerifiedAt: now,
                errorMessage: null,
              };
              dirty = true;
              log(`Migrated app-private model ${preset.id} to SAF (original retained)`);
            } catch (e) {
              log(`SAF migration skipped/deferred for ${preset.id}`, e instanceof Error ? e.message : String(e));
            }
          }
        }

        // Also copy-verify-register any user-imported GGUF models not yet in SAF (retaining originals).
        for (const item of imported) {
          if (item.sizeMb <= 0) continue;
          const alreadyInSaf = safModels.some((sm) => sm.modelId === item.id && sm.fileValid);
          if (!alreadyInSaf) {
            try {
              const path = importedPath(item.fileName);
              const migrated = await SafModelLibrary.migrateLocalModel(path, item.id, null);
              reg.models[item.id] = {
                ...reg.models[item.id],
                modelId: item.id,
                version: migrated.version,
                filePath: path,
                safUri: migrated.safUri,
                installState: 'MODEL_REGISTERED',
                sizeBytes: item.sizeMb * 1048576,
                expectedSizeBytes: item.sizeMb * 1048576,
                sha256: reg.models[item.id]?.sha256 ?? null,
                status: 'installed',
                installedAt: reg.models[item.id]?.installedAt ?? now,
                lastVerifiedAt: now,
                errorMessage: null,
              };
              dirty = true;
              log(`Migrated imported model ${item.id} to SAF (original retained)`);
            } catch (e) {
              log(`SAF migration skipped/deferred for ${item.id}`, e instanceof Error ? e.message : String(e));
            }
          }
        }
      }
    } catch (e) {
      log('SAF discovery error', e instanceof Error ? e.message : String(e));
    }
  }

  if (dirty) {
    await writeModelRegistry(reg);
  }

  const store = useRootStore.getState();
  let activeModelId = store.localModelId;
  const activeEntry = activeModelId ? reg.models[activeModelId] : undefined;
  const activeUsable =
    (await isInstalledModelUsable(activeModelId)) || Boolean(activeEntry?.status === 'installed' && activeEntry.safUri);

  if (!activeUsable) {
    const restored = installedIds[0] ?? null;
    if (restored !== activeModelId) {
      log(`Restoring localModelId from ${String(activeModelId)} -> ${String(restored)}`);
      store.setLocalModelId(restored);
      flushPersistedState();
      activeModelId = restored;
    }
  }

  log(`Discovery complete: installed=[${installedIds.join(', ')}], active=${String(activeModelId)}, nativeAvailable=${LocalAI.isAvailable()}`);
  return { installedIds, activeModelId };
}

/**
 * Ensures a discovered model (from app-private storage or SAF) has a verified local POSIX file
 * ready for `llama_mmap` in `filesDir/local_ai_models/`.
 */
export async function ensureRuntimeStagedForModel(modelId: string): Promise<string | null> {
  if (isImportedId(modelId)) {
    const path = importedPath(importedFileOf(modelId));
    const info = await FileSystem.getInfoAsync(path);
    return info.exists && !info.isDirectory && (info.size ?? 0) > 0 ? path : null;
  }

  const preset = getModelPresetById(modelId);
  if (preset) {
    const check = await isPresetFileValid(preset);
    if (check.valid) return check.filePath;
  }

  const reg = await readModelRegistry();
  const entry = reg.models[modelId];
  if (entry?.safUri && SafModelLibrary) {
    log(`Staging model ${modelId} from SAF into runtime directory`);
    const staged = await SafModelLibrary.stageToRuntime(
      entry.safUri,
      modelId,
      entry.expectedSizeBytes || preset?.sizeBytes || 0,
      entry.sha256 || preset?.expectedSha256 || '',
    );
    await upsertModelRegistryEntry({
      ...entry,
      filePath: staged.filePath,
      installState: 'RUNTIME_VALIDATED',
      lastVerifiedAt: new Date().toISOString(),
    });
    return staged.filePath;
  }
  return null;
}

/** Returns the catalog preset for an ID if it exists. */
export function presetFor(id: string | null | undefined): ModelPreset | null {
  if (!id) return null;
  return MODEL_CATALOG[id] ?? null;
}
