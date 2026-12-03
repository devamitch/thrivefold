jest.mock('expo-network', () => ({
  getNetworkStateAsync: jest.fn(),
  addNetworkStateListener: jest.fn(() => ({ remove: jest.fn() })),
}));

jest.mock('react-native', () => ({
  AppState: { addEventListener: jest.fn(() => ({ remove: jest.fn() })) },
}));

const mockStoreMap = new Map<string, string>();
const mockFlush = jest.fn();
jest.mock('../../src/stores/persistStorage', () => ({
  asyncKeyValueStorage: {
    getItem: jest.fn(async (k: string) => mockStoreMap.get(k) ?? null),
    setItem: jest.fn(async (k: string, v: string) => {
      mockStoreMap.set(k, v);
    }),
    removeItem: jest.fn(async (k: string) => {
      mockStoreMap.delete(k);
    }),
  },
  flushPersistedState: () => mockFlush(),
}));

const mockRestoreBrain = jest.fn(async () => undefined);
jest.mock('../../src/services/ai/modelSetup', () => ({
  restoreOrAutoSetupBrain: () => mockRestoreBrain(),
}));

const mockPushProfile = jest.fn(async () => true);
jest.mock('../../src/services/account/profileSync', () => ({
  pushProfile: () => mockPushProfile(),
}));

const mockSyncProgress = jest.fn(async () => true);
jest.mock('../../src/services/account/progressSync', () => ({
  syncProgress: () => mockSyncProgress(),
}));

const mockFlushProgression = jest.fn(async () => ({ sent: 0, pending: 0 }));
jest.mock('../../src/services/sync/progressionSync', () => ({
  flushProgressionSync: () => mockFlushProgression(),
}));

const mockEnqueueWeeks = jest.fn(() => 0);
const mockFlushSummary = jest.fn(async () => 0);
jest.mock('../../src/services/sync/summaryOutbox', () => ({
  enqueueFinishedWeeks: () => mockEnqueueWeeks(),
  flushSummaryOutbox: () => mockFlushSummary(),
}));

import * as Network from 'expo-network';
import {
  markProfileSyncDirty,
  markProgressSyncDirty,
  runBackgroundRecoveryPass,
} from '../../src/services/sync/backgroundCoordinator';

describe('backgroundCoordinator', () => {
  beforeEach(() => {
    mockStoreMap.clear();
    jest.clearAllMocks();
    (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue({
      isConnected: true,
      isInternetReachable: true,
    });
  });

  it('defers cloud flushes when offline while still restoring local AI and queueing weeks', async () => {
    (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue({
      isConnected: false,
      isInternetReachable: false,
    });

    await runBackgroundRecoveryPass('startup');
    expect(mockRestoreBrain).toHaveBeenCalledTimes(1);
    expect(mockEnqueueWeeks).toHaveBeenCalledTimes(1);
    expect(mockFlushProgression).not.toHaveBeenCalled();
    expect(mockFlushSummary).not.toHaveBeenCalled();
  });

  it('flushes dirty profile and progress flags when online and clears them on success', async () => {
    await markProfileSyncDirty(true);
    await markProgressSyncDirty(true);

    await runBackgroundRecoveryPass('startup');
    expect(mockFlushProgression).toHaveBeenCalledTimes(1);
    expect(mockFlushSummary).toHaveBeenCalledTimes(1);
    expect(mockPushProfile).toHaveBeenCalledTimes(1);
    expect(mockSyncProgress).toHaveBeenCalledTimes(1);
    expect(mockStoreMap.has('thrive.sync.dirtyProfile.v1')).toBe(false);
    expect(mockStoreMap.has('thrive.sync.dirtyProgress.v1')).toBe(false);
  });

  it('keeps dirty flags when sync fails so next recovery pass retries', async () => {
    await markProfileSyncDirty(true);
    mockPushProfile.mockResolvedValueOnce(false);

    await runBackgroundRecoveryPass('startup');
    expect(mockStoreMap.get('thrive.sync.dirtyProfile.v1')).toBe('1');
  });
});
