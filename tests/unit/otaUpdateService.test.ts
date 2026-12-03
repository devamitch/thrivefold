import * as Updates from 'expo-updates';

jest.mock('react-native', () => ({
  AppState: { addEventListener: jest.fn(() => ({ remove: jest.fn() })) },
}));

jest.mock('@/services/ai/modelSetup', () => ({
  getSetupState: jest.fn(),
}));

import {
  checkForUpdateInteractive,
  getOtaDiagnostics,
  isOtaReloadSafe,
  setOtaCriticalOperationActive,
} from '@/services/updates/otaUpdateService';
import * as modelSetup from '@/services/ai/modelSetup';

jest.mock('expo-updates', () => ({
  isEnabled: true,
  channel: 'preview',
  runtimeVersion: '1.0.9',
  updateId: 'test-update-id',
  isEmbeddedLaunch: false,
  createdAt: new Date('2026-12-04T00:00:00Z'),
  checkForUpdateAsync: jest.fn(),
  fetchUpdateAsync: jest.fn(),
  reloadAsync: jest.fn(),
}));

describe('otaUpdateService', () => {
  const originalDev = (global as unknown as { __DEV__: boolean }).__DEV__;

  beforeEach(() => {
    jest.clearAllMocks();
    (global as unknown as { __DEV__: boolean }).__DEV__ = false;
    setOtaCriticalOperationActive('workout', false);
    jest.spyOn(modelSetup, 'getSetupState').mockReturnValue({
      phase: 'idle',
      model: null,
      progress: 0,
      message: null,
    });
  });

  afterAll(() => {
    (global as unknown as { __DEV__: boolean }).__DEV__ = originalDev;
  });

  it('blocks reload when a critical operation or model download is active', () => {
    expect(isOtaReloadSafe()).toBe(true);

    setOtaCriticalOperationActive('workout', true);
    expect(isOtaReloadSafe()).toBe(false);
    setOtaCriticalOperationActive('workout', false);
    expect(isOtaReloadSafe()).toBe(true);

    jest.spyOn(modelSetup, 'getSetupState').mockReturnValue({
      phase: 'downloading',
      model: null,
      progress: 0.1,
      message: 'Downloading...',
    });
    expect(isOtaReloadSafe()).toBe(false);
  });

  it('defers reload during interactive check when critical operation is active', async () => {
    (Updates.checkForUpdateAsync as jest.Mock).mockResolvedValue({ isAvailable: true });
    (Updates.fetchUpdateAsync as jest.Mock).mockResolvedValue({ isNew: true });
    setOtaCriticalOperationActive('workout', true);

    const result = await checkForUpdateInteractive();
    expect(result.status).toBe('downloaded_deferred');
    expect(Updates.reloadAsync).not.toHaveBeenCalled();
  });

  it('reloads during interactive check when idle and update is available', async () => {
    (Updates.checkForUpdateAsync as jest.Mock).mockResolvedValue({ isAvailable: true });
    (Updates.fetchUpdateAsync as jest.Mock).mockResolvedValue({ isNew: true });
    (Updates.reloadAsync as jest.Mock).mockResolvedValue(undefined);

    const result = await checkForUpdateInteractive();
    expect(result.status).toBe('reloading');
    expect(Updates.reloadAsync).toHaveBeenCalledTimes(1);
  });

  it('returns diagnostics from expo-updates', () => {
    const diag = getOtaDiagnostics();
    expect(diag.isEnabled).toBe(true);
    expect(diag.channel).toBe('preview');
    expect(diag.runtimeVersion).toBe('1.0.9');
  });
});
