import { MODEL_CATALOG } from '../../modules/local-ai/src/modelCatalog';

const mmkvMap = new Map<string, string>();
jest.mock('react-native-mmkv', () => ({
  MMKV: jest.fn().mockImplementation(() => ({
    getString: (k: string) => mmkvMap.get(k),
    set: (k: string, v: string) => mmkvMap.set(k, v),
    delete: (k: string) => mmkvMap.delete(k),
    contains: (k: string) => mmkvMap.has(k),
    getAllKeys: () => Array.from(mmkvMap.keys()),
    clearAll: () => mmkvMap.clear(),
  })),
}));

jest.mock('expo-secure-store', () => ({
  getItem: jest.fn(() => null),
  setItem: jest.fn(),
  deleteItemAsync: jest.fn(async () => undefined),
}));

jest.mock('expo-crypto', () => ({
  getRandomBytes: jest.fn((n: number) => new Uint8Array(n).fill(42)),
}));

jest.mock('expo-document-picker', () => ({
  getDocumentAsync: jest.fn(async () => ({ canceled: true })),
}));

jest.mock('react-native', () => ({
  AppState: { addEventListener: jest.fn(() => ({ remove: jest.fn() })) },
  Platform: { OS: 'android', Version: 35 },
}));

import { ensureLocalModel } from '../../src/services/ai/localModel';
import { discoverInstalledModels, ensureRuntimeStagedForModel, readModelRegistry } from '../../src/services/ai/modelRegistry';
import { connectPersistentModelFolder, setUpBrain } from '../../src/services/ai/modelSetup';
import { useRootStore } from '../../src/stores/useRootStore';

const files = new Map<string, { size: number; content?: string }>();

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///data/',
  getInfoAsync: jest.fn(async (path: string) => {
    const entry = files.get(path);
    if (entry) return { exists: true, isDirectory: false, size: entry.size };
    if (path.endsWith('/')) return { exists: true, isDirectory: true, size: 0 };
    return { exists: false, isDirectory: false, size: 0 };
  }),
  makeDirectoryAsync: jest.fn(async () => undefined),
  readDirectoryAsync: jest.fn(async () => []),
  readAsStringAsync: jest.fn(async (path: string) => files.get(path)?.content ?? ''),
  writeAsStringAsync: jest.fn(async (path: string, content: string) => {
    files.set(path, { size: content.length, content });
  }),
  deleteAsync: jest.fn(async (path: string) => {
    files.delete(path);
  }),
  moveAsync: jest.fn(async ({ from, to }: { from: string; to: string }) => {
    const f = files.get(from);
    if (f) {
      files.set(to, f);
      files.delete(from);
    }
  }),
  copyAsync: jest.fn(async ({ from, to }: { from: string; to: string }) => {
    const f = files.get(from);
    if (f) files.set(to, { ...f });
  }),
}));

jest.mock('expo-network', () => ({
  getNetworkStateAsync: jest.fn(async () => ({ isConnected: true, isInternetReachable: true })),
  addNetworkStateListener: jest.fn(() => ({ remove: jest.fn() })),
}));

const mockLoadModel = jest.fn(async (..._args: unknown[]) => ({ success: true }));
const mockGenerateText = jest.fn(async (..._args: unknown[]) => 'ready');
const mockIsLoaded = jest.fn(() => false);
const mockDownloadModelWithProgress = jest.fn((..._args: unknown[]) => ({
  promise: Promise.resolve(''),
  cancel: async () => undefined,
  pause: async () => null,
}));

const safState = {
  connected: false,
  available: false,
  availableBytes: 10 * 1024 * 1024 * 1024,
  models: [] as Array<{
    modelId: string;
    version: string;
    fileName: string;
    sizeBytes: number;
    expectedSizeBytes: number;
    sha256: string;
    state: string;
    safUri: string;
    fileValid: boolean;
    runtimeStaged: boolean;
    runtimePath: string;
  }>,
};

const mockStageToRuntime = jest.fn(async (_safUri: string, modelId: string, expectedSizeBytes: number) => {
  const path = `file:///data/local_ai_models/${modelId}.gguf`;
  files.set(path, { size: expectedSizeBytes });
  return { filePath: path, sizeBytes: expectedSizeBytes };
});

const mockMigrateLocalModel = jest.fn(async (_localPath: string, modelId: string, sha?: string | null) => ({
  modelId,
  version: (sha ?? '000000000000').slice(0, 12),
  safUri: `content://saf/ThriveFold/AIModels/models/${modelId}/${modelId}.gguf`,
  alreadyPresent: false,
}));

jest.mock('../../modules/local-ai', () => {
  const actual = jest.requireActual('../../modules/local-ai/src/modelCatalog');
  return {
    ...actual,
    DurableDownloads: null,
    SafModelLibrary: {
      getStatus: () => ({
        connected: safState.connected,
        treeUri: safState.connected ? 'content://saf/tree' : null,
        available: safState.available,
        availableBytes: safState.availableBytes,
      }),
      pickDirectory: jest.fn(async () => {
        safState.connected = true;
        safState.available = true;
        return { connected: true, available: true, availableBytes: safState.availableBytes, cancelled: false };
      }),
      scanModels: jest.fn(async () => safState.models),
      stageToRuntime: (...args: unknown[]) => mockStageToRuntime(...(args as [string, string, number])),
      migrateLocalModel: (...args: unknown[]) => mockMigrateLocalModel(...(args as [string, string, string?])),
      startDownload: jest.fn(),
      getDownloadStatus: jest.fn(() => ({ state: 'IDLE', bytesDownloaded: 0, totalBytes: 0 })),
      cancelDownload: jest.fn(() => true),
      onDownloadProgress: jest.fn(() => ({ remove: jest.fn() })),
    },
    ensureModelsDirectory: jest.fn(async () => 'file:///data/local_ai_models/'),
    getLocalModelFilePath: (id: string) => `file:///data/local_ai_models/${id}.gguf`,
    downloadModelWithProgress: (...args: unknown[]) => mockDownloadModelWithProgress(...args),
    LocalAI: {
      isAvailable: () => true,
      isLoaded: () => mockIsLoaded(),
      loadModel: (...args: unknown[]) => mockLoadModel(...args),
      unloadModel: jest.fn(async () => true),
      generateText: (...args: unknown[]) => mockGenerateText(...args),
      verifyModelChecksum: jest.fn(async () => ({ matches: true })),
      getDeviceCapabilities: () => ({
        totalRamMb: 4096,
        availableRamMb: 2048,
        availableStorageBytes: 10 * 1024 * 1024 * 1024,
      }),
      getRuntimeStatus: () => ({ loadedFileName: '' }),
    },
  };
});

describe('AI model persistence and setup', () => {
  const preset = MODEL_CATALOG['qwen2.5-0.5b-instruct'];
  const presetPath = `file:///data/local_ai_models/${preset.id}.gguf`;

  beforeEach(() => {
    files.clear();
    mmkvMap.clear();
    safState.connected = false;
    safState.available = false;
    safState.models = [];
    jest.clearAllMocks();
    mockIsLoaded.mockReturnValue(false);
    mockLoadModel.mockResolvedValue({ success: true });
    mockGenerateText.mockResolvedValue('ready');
    useRootStore.getState().setLocalModelId(null);
  });

  it('discovers a valid model on disk and restores localModelId after restart', async () => {
    files.set(presetPath, { size: preset.sizeBytes });
    const res = await discoverInstalledModels();
    expect(res.installedIds).toContain(preset.id);
    expect(res.activeModelId).toBe(preset.id);
    expect(useRootStore.getState().localModelId).toBe(preset.id);

    const reg = await readModelRegistry();
    expect(reg.models[preset.id]?.status).toBe('installed');
  });

  it('marks a truncated/corrupted model file on disk as missing', async () => {
    files.set(presetPath, { size: preset.sizeBytes });
    await discoverInstalledModels();

    // Simulate file corruption / truncation
    files.set(presetPath, { size: 128 });
    const res = await discoverInstalledModels();
    expect(res.installedIds).not.toContain(preset.id);
    expect(res.activeModelId).toBeNull();

    const reg = await readModelRegistry();
    expect(reg.models[preset.id]?.status).toBe('missing');
  });

  it('ensureLocalModel discovers and loads an installed model even when localModelId was null', async () => {
    files.set(presetPath, { size: preset.sizeBytes });
    const ok = await ensureLocalModel();
    expect(ok).toBe(true);
    expect(mockLoadModel).toHaveBeenCalledTimes(1);
    expect(useRootStore.getState().localModelId).toBe(preset.id);
  });

  it('setUpBrain skips downloading when a valid model is already on disk', async () => {
    files.set(presetPath, { size: preset.sizeBytes });
    const ok = await setUpBrain(preset);
    expect(ok).toBe(true);
    expect(mockDownloadModelWithProgress).not.toHaveBeenCalled();
    expect(mockLoadModel).toHaveBeenCalledTimes(1);
  });

  it('setUpBrain deduplicates concurrent calls for the same model', async () => {
    mockDownloadModelWithProgress.mockImplementation(() => ({
      promise: (async () => {
        await new Promise((r) => setTimeout(r, 20));
        files.set(presetPath, { size: preset.sizeBytes });
        return presetPath;
      })(),
      cancel: async () => undefined,
      pause: async () => null,
    }));

    const [a, b] = await Promise.all([setUpBrain(preset), setUpBrain(preset)]);
    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(mockDownloadModelWithProgress).toHaveBeenCalledTimes(1);
  });

  it('preserves localModelId when runtime load fails on an installed model', async () => {
    files.set(presetPath, { size: preset.sizeBytes });
    mockLoadModel.mockResolvedValue({ success: false });

    const ok = await setUpBrain(preset);
    expect(ok).toBe(false);
    expect(useRootStore.getState().localModelId).toBe(preset.id);
  });

  it('reconnects SAF folder after reinstall, discovers existing model, stages to runtime, and skips download', async () => {
    safState.models = [
      {
        modelId: preset.id,
        version: preset.expectedSha256.slice(0, 12),
        fileName: `${preset.id}.gguf`,
        sizeBytes: preset.sizeBytes,
        expectedSizeBytes: preset.sizeBytes,
        sha256: preset.expectedSha256,
        state: 'MODEL_REGISTERED',
        safUri: `content://saf/ThriveFold/AIModels/models/${preset.id}/${preset.expectedSha256.slice(0, 12)}/${preset.id}.gguf`,
        fileValid: true,
        runtimeStaged: false,
        runtimePath: presetPath,
      },
    ];

    const res = await connectPersistentModelFolder();
    expect(res.connected).toBe(true);
    expect(res.discoveredCount).toBe(1);
    expect(mockStageToRuntime).toHaveBeenCalledTimes(1);
    expect(mockDownloadModelWithProgress).not.toHaveBeenCalled();
    expect(useRootStore.getState().localModelId).toBe(preset.id);
  });

  it('migrates existing app-private model to SAF without deleting original', async () => {
    files.set(presetPath, { size: preset.sizeBytes });
    safState.connected = true;
    safState.available = true;

    const res = await discoverInstalledModels();
    expect(res.installedIds).toContain(preset.id);
    expect(mockMigrateLocalModel).toHaveBeenCalledWith(presetPath, preset.id, preset.expectedSha256);
    expect(files.has(presetPath)).toBe(true);
  });

  it('stages SAF model on demand when ensureRuntimeStagedForModel is called', async () => {
    safState.connected = true;
    safState.available = true;
    safState.models = [
      {
        modelId: preset.id,
        version: preset.expectedSha256.slice(0, 12),
        fileName: `${preset.id}.gguf`,
        sizeBytes: preset.sizeBytes,
        expectedSizeBytes: preset.sizeBytes,
        sha256: preset.expectedSha256,
        state: 'MODEL_REGISTERED',
        safUri: `content://saf/models/${preset.id}.gguf`,
        fileValid: true,
        runtimeStaged: false,
        runtimePath: presetPath,
      },
    ];

    await discoverInstalledModels();
    const staged = await ensureRuntimeStagedForModel(preset.id);
    expect(staged).toBe(presetPath);
    expect(mockStageToRuntime).toHaveBeenCalledTimes(1);
  });
});
