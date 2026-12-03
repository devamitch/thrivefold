/**
 * The app's one entry point to the on-device language model (llama.cpp through the Llamatik
 * native module). Discovers persisted models on disk, loads the chosen GGUF model lazily on
 * first use, keeps one loaded at a time, and answers with short, grounded replies.
 */
import { LocalAI, getLocalModelFilePath, getModelPresetById } from '../../../modules/local-ai';
import { useRootStore } from '../../stores/useRootStore';
import { importedFileOf, importedPath, isImportedId } from './modelImport';
import { discoverInstalledModels, ensureRuntimeStagedForModel, isInstalledModelUsable } from './modelRegistry';

let loading: Promise<boolean> | null = null;

export const localModelSupported = () => LocalAI.isAvailable();

/** True once the chosen (or discovered) model is loaded into native memory. */
export async function ensureLocalModel(): Promise<boolean> {
  if (!LocalAI.isAvailable()) return false;
  if (LocalAI.isLoaded()) return true;

  if (loading) return loading;

  loading = (async () => {
    try {
      let id = useRootStore.getState().localModelId;
      if (!id || !(await isInstalledModelUsable(id))) {
        const discovered = await discoverInstalledModels();
        id = discovered.activeModelId;
      }
      if (!id) {
        console.info('[LocalModel] No installed local model found on device');
        return false;
      }

      const imported = isImportedId(id);
      if (!imported && !getModelPresetById(id)) {
        console.warn(`[LocalModel] Unknown preset model id: ${id}`);
        return false;
      }

      const stagedPath = await ensureRuntimeStagedForModel(id);
      if (!stagedPath && !(await isInstalledModelUsable(id))) {
        console.warn(`[LocalModel] Model ${id} is not usable on disk or SAF`);
        return false;
      }

      const path = (stagedPath ?? (imported ? importedPath(importedFileOf(id)) : getLocalModelFilePath(id))).replace(/^file:\/\//, '');
      console.info(`[LocalModel] Loading model ${id} from ${path}`);
      const r = await LocalAI.loadModel(path, false, { temperature: 0.4, maxTokens: 220, topP: 0.9, repeatPenalty: 1.1 });
      console.info(`[LocalModel] Load result for ${id}: success=${!!r?.success}`);
      return !!r?.success;
    } catch (e) {
      console.warn('[LocalModel] Failed to load model into native runtime:', e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      loading = null;
    }
  })();

  return loading;
}

/** One answer from the local model, or null when no model is ready. */
export async function askLocal(prompt: string, system: string, context?: string): Promise<string | null> {
  if (!(await ensureLocalModel())) return null;
  try {
    const out = await LocalAI.generateText({ prompt: prompt.slice(0, 2000), system, context: context?.slice(0, 3000) });
    return out.trim() || null;
  } catch (e) {
    console.warn('[LocalModel] generateText failed:', e instanceof Error ? e.message : String(e));
    return null;
  }
}
