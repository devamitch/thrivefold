import { Ionicons } from '@expo/vector-icons';
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

import {
  LocalAI,
  MODEL_PRESETS,
  deleteLocalModel,
  getRecommendedModel,
  isModelDownloaded,
  type ModelPreset,
} from '../../../../modules/local-ai';
import { anvayFtsStore } from '../../../services/local-ai/search/anvayFtsStore';
import { BrainSetupCard } from '../../../components/assistant/BrainSetupCard';
import { AppHeader } from '../../../components/ui/AppHeader';
import { Badge } from '../../../components/ui/Badge';
import { Button } from '../../../components/ui/Button';
import { Card } from '../../../components/ui/Card';
import { ScreenContainer } from '../../../components/ui/ScreenContainer';
import { askLocal, ensureLocalModel } from '../../../services/ai/localModel';
import { discoverInstalledModels, removeModelRegistryEntry } from '../../../services/ai/modelRegistry';
import { deleteImportedModel, importModelFile, listImportedModels, type ImportedModel } from '../../../services/ai/modelImport';
import {
  cancelSetup,
  connectPersistentModelFolder,
  getPersistentFolderStatus,
  pauseSetup,
  resumeSetup,
  setUpBrain,
  subscribeSetup,
  type SetupState,
} from '../../../services/ai/modelSetup';
import { useRootStore } from '../../../stores/useRootStore';
import { useTheme } from '../../../theme/useTheme';

type StreamProbe = {
  ttftMs: number | null;
  durationMs: number;
  tokenCount: number;
  tokensPerSecond: number;
} | { error: string };

function runStreamProbe(prompt: string, index: number): Promise<StreamProbe> {
  const turnId = `ai-diagnostic-${Date.now()}-${index}`;
  const startedAt = Date.now();
  let ttftMs: number | null = null;

  return new Promise((resolve) => {
    let settled = false;
    let subscriptions: { remove: () => void }[] = [];
    const finish = (result: StreamProbe) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      subscriptions.forEach((subscription) => subscription.remove());
      resolve(result);
    };
    const watchdog = setTimeout(() => {
      LocalAI.cancelGeneration();
      finish({ error: 'Timed out after 45 seconds.' });
    }, 45_000);

    subscriptions = [
      LocalAI.onToken((event) => {
        if (event.turnId === turnId && ttftMs === null) ttftMs = Date.now() - startedAt;
      }),
      LocalAI.onStreamComplete((event) => {
        if (event.turnId !== turnId) return;
        finish({
          ttftMs,
          durationMs: event.durationMs,
          tokenCount: event.tokenCount,
          tokensPerSecond: event.tokensPerSecond,
        });
      }),
      LocalAI.onStreamError((event) => {
        if (event.turnId === turnId) finish({ error: event.error });
      }),
    ];

    try {
      if (!LocalAI.startStream(turnId, prompt, undefined, 'Reply in one brief sentence.')) {
        finish({ error: 'Native inference did not start.' });
      }
    } catch (error) {
      finish({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}

/**
 * On-device AI: download a language model once (Wi-Fi recommended), and Thrive Coach, global
 * search and meal plans answer on the phone with llama.cpp. Files are checked against their
 * published SHA-256 before use.
 */
export default function ModelStatusScreen() {
  const { colors, typography, spacing } = useTheme();
  const chosen = useRootStore((s) => s.localModelId);
  const setChosen = useRootStore((s) => s.setLocalModelId);
  const [have, setHave] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'testing'>(LocalAI.isLoaded() ? 'ready' : 'idle');
  const [reply, setReply] = useState<string | null>(null);
  const [diagnostic, setDiagnostic] = useState<string | null>(null);
  const [diagnosticRunning, setDiagnosticRunning] = useState(false);
  const supported = LocalAI.isAvailable();
  const caps = supported ? LocalAI.getDeviceCapabilities() : null;
  const recommended = getRecommendedModel(caps?.totalRamMb ?? 4000);

  const [imported, setImported] = useState<ImportedModel[]>([]);
  const [importing, setImporting] = useState(false);
  const [safStatus, setSafStatus] = useState(() => getPersistentFolderStatus());
  const refresh = async () => {
    setSafStatus(getPersistentFolderStatus());
    await discoverInstalledModels();
    const out: Record<string, boolean> = {};
    for (const m of MODEL_PRESETS) out[m.id] = await isModelDownloaded(m.id);
    setHave(out);
    setImported(await listImportedModels());
  };
  const importModel = async () => {
    setError(null);
    setImporting(true);
    try {
      const id = await importModelFile();
      if (id) {
        await refresh();
        setChosen(id);
        await load();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not import this file.');
    } finally {
      setImporting(false);
    }
  };
  useEffect(() => {
    void refresh();
  }, []);

  // Every download goes through the one setup service: real progress, pause / resume (also after
  // the app restarts), checksum, load and a test answer before the model is used.
  const [setup, setSetup] = useState<SetupState | null>(null);
  useEffect(() => subscribeSetup(setSetup), []);
  useEffect(() => {
    if (setup?.phase === 'ready' || setup?.phase === 'failed') {
      void refresh();
      if (setup.phase === 'ready') setState('ready');
      if (setup.phase === 'failed') setError(setup.message);
    }
  }, [setup?.phase]); // eslint-disable-line react-hooks/exhaustive-deps
  const download = (m: ModelPreset) => {
    setError(null);
    void setUpBrain(m);
  };

  const load = async () => {
    setState('loading');
    if (LocalAI.isLoaded()) await LocalAI.unloadModel();
    const ok = await ensureLocalModel();
    setState(ok ? 'ready' : 'idle');
    if (!ok) setError('The model could not load. Close other apps to free memory and try again.');
  };

  const test = async () => {
    setState('testing');
    const out = await askLocal(
      'Say hello in one short, friendly sentence and suggest one healthy habit for today.',
      'You are Thrive, a brief, warm wellbeing coach.',
    );
    setReply(out ?? 'No answer.');
    setState('ready');
  };

  const runDiagnostics = async () => {
    if (diagnosticRunning || LocalAI.isGenerating()) return;
    setDiagnosticRunning(true);
    setDiagnostic('Running local diagnostics…');
    const ownerId = `codex-diagnostic-${Date.now()}`;
    const sourceId = `natural-query-${Date.now()}`;
    let ftsPassed = false;
    let embeddingResult = 'skipped: model not loaded';
    let promptResults: StreamProbe[] = [];
    let ramBefore = 'unavailable';
    let ramAfter = 'unavailable';
    let ftsLatencyMs = 0;
    let runtimeSummary = `${LocalAI.getRuntimeStatus().nativeEngine}; loaded=${LocalAI.isLoaded()}`;

    try {
      try {
        ramBefore = `${Math.round(LocalAI.getDeviceCapabilities().availableRamMb)} MB available before probes`;
      } catch (error) {
        ramBefore = `unavailable: ${error instanceof Error ? error.message : String(error)}`;
      }
      const startedAt = Date.now();
      anvayFtsStore.upsertEntry({
        sourceTable: 'rag_documents',
        sourceId,
        ownerId,
        domain: 'knowledge',
        sourceType: 'diagnostic',
        title: 'Sleep quality diagnostic',
        content: 'A steady bedtime routine can improve sleep quality and support better rest.',
      });
      ftsPassed = anvayFtsStore.search('how do I improve my sleep quality', {
        ownerId,
        sourceType: 'diagnostic',
        limit: 5,
      }).some((hit) => hit.sourceId === sourceId);
      ftsLatencyMs = Date.now() - startedAt;

      if (LocalAI.isLoaded()) {
        try {
          const embedding = await LocalAI.embed('local AI diagnostic embedding');
          embeddingResult = `${embedding.length} dimensions`;
        } catch (error) {
          embeddingResult = `failed: ${error instanceof Error ? error.message : String(error)}`;
        }

        const prompts = [
          'Say hello in one sentence.',
          'Name one gentle way to relax.',
          'Explain what a routine is in one sentence.',
        ];
        promptResults = [];
        for (let i = 0; i < prompts.length; i += 1) {
          const result = await runStreamProbe(prompts[i], i);
          promptResults.push(result);
          if ('error' in result) break;
        }
      }

      try {
        ramAfter = `${Math.round(LocalAI.getDeviceCapabilities().availableRamMb)} MB available after probes`;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ramAfter = 'unavailable';
      }
      runtimeSummary = `${LocalAI.getRuntimeStatus().nativeEngine}; loaded=${LocalAI.isLoaded()}`;

      const latencyLines = promptResults.length
        ? promptResults.map((result, index) =>
            'error' in result
              ? `Prompt ${index + 1}: ${result.error}`
              : `Prompt ${index + 1}: TTFT ${result.ttftMs ?? 'no token'} ms · ${result.tokensPerSecond.toFixed(2)} tokens/s · ${result.durationMs} ms total`,
          )
        : ['Streaming probes: skipped because no model is loaded.'];
      setDiagnostic([
        `FTS5 natural query: ${ftsPassed ? 'PASS' : 'FAIL'} · ${ftsLatencyMs} ms`,
        `Embedding: ${embeddingResult}`,
        `Runtime: ${runtimeSummary}`,
        `RAM: ${ramBefore}; ${ramAfter}`,
        ...latencyLines,
      ].join('\n'));
    } catch (error) {
      setDiagnostic(`Diagnostics failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      try {
        anvayFtsStore.deleteEntry('rag_documents', sourceId, null, ownerId);
      } catch {
        // A failed FTS initialization is already reported in the diagnostic result.
      }
      setDiagnosticRunning(false);
    }
  };

  return (
    <ScreenContainer
      scrollable
      header={
        <AppHeader eyebrow="AI" title="On-device AI" subtitle="A language model that runs on this phone" showBack />
      }
    >
      <View style={{ marginTop: 12 }}>
        <BrainSetupCard />
      </View>
      <Card style={styles.card}>
        <View style={styles.row}>
          <Ionicons name="hardware-chip-outline" size={22} color={colors.primary} />
          <View style={styles.flex}>
            <Text style={[typography.bodyBold, { color: colors.text.primary }]}>
              {supported ? 'llama.cpp engine ready' : 'Not available on this device'}
            </Text>
            <Text style={[typography.caption, { color: colors.text.secondary }]}>
              {caps
                ? `${Math.round(caps.totalRamMb / 1024)} GB RAM · ${Math.round(caps.availableStorageMb / 1024)} GB free storage`
                : ''}
            </Text>
          </View>
          <Badge
            label={state === 'ready' ? 'Loaded' : state === 'loading' ? 'Loading' : 'Not loaded'}
            variant={state === 'ready' ? 'success' : 'neutral'}
          />
        </View>
        <Text style={[typography.caption, { color: colors.text.muted, marginTop: 8 }]}>
          Thrive Coach, global search and meal plans use it. Without a model, commands and today&apos;s numbers still
          work.
        </Text>
      </Card>

      <Card style={styles.card}>
        <View style={styles.row}>
          <Ionicons name="folder-outline" size={20} color={colors.primary} />
          <View style={styles.flex}>
            <Text style={[typography.bodyBold, { color: colors.text.primary }]}>Persistent AI Model Folder</Text>
            <Text style={[typography.caption, { color: colors.text.secondary }]}>
              {safStatus?.connected
                ? `Connected (${Math.round((safStatus.availableBytes ?? 0) / (1024 * 1024 * 1024))} GB free). Models here survive app uninstall and reinstall.`
                : 'Choose a folder on your device so downloaded AI models survive uninstalls and can be reconnected after reinstall.'}
            </Text>
          </View>
          <Badge
            label={safStatus?.connected ? 'Persistent' : 'Not set'}
            variant={safStatus?.connected ? 'success' : 'neutral'}
          />
        </View>
        <Button
          label={safStatus?.connected ? 'Reconnect / Change Folder' : 'Connect Persistent Folder'}
          size="sm"
          variant={safStatus?.connected ? 'outline' : 'primary'}
          style={{ marginTop: 10 }}
          onPress={async () => {
            try {
              setError(null);
              const res = await connectPersistentModelFolder();
              if (res.connected) {
                await refresh();
                setReply(
                  res.discoveredCount > 0
                    ? `Persistent folder connected. Restored ${res.discoveredCount} model(s) without re-downloading.`
                    : 'Persistent folder connected. Future downloads will be saved here.',
                );
              }
            } catch (e) {
              setError(e instanceof Error ? e.message : 'Could not connect persistent folder.');
            }
          }}
        />
      </Card>

      <Card style={styles.card}>
        <Text style={[typography.bodyBold, { color: colors.text.primary }]}>Your own model</Text>
        <Text style={[typography.caption, { color: colors.text.secondary }]}>
          Import a .gguf model file from this phone (llama.cpp format). It is copied once into the app and works offline.
        </Text>
        {imported.map((m) => (
          <View key={m.id} style={[styles.row, { marginTop: 10 }]}>
            <View style={styles.flex}>
              <Text style={[typography.body, { color: colors.text.primary }]} numberOfLines={1}>
                {m.fileName}
              </Text>
              <Text style={[typography.caption, { color: colors.text.muted }]}>{m.sizeMb} MB · imported</Text>
            </View>
            <Button
              label={chosen === m.id && state === 'ready' ? 'In use' : 'Use'}
              size="sm"
              disabled={chosen === m.id && state === 'ready'}
              onPress={() => {
                setChosen(m.id);
                void load();
              }}
            />
            <Button
              label="Delete"
              size="sm"
              variant="ghost"
              onPress={async () => {
                if (chosen === m.id) {
                  await LocalAI.unloadModel().catch(() => false);
                  setChosen(null);
                  setState('idle');
                }
                await deleteImportedModel(m.id);
                void refresh();
              }}
            />
          </View>
        ))}
        <View style={{ marginTop: 10 }}>
          <Button label={importing ? 'Copying…' : 'Import a model file'} size="sm" variant="outline" disabled={importing} onPress={() => void importModel()} />
        </View>
      </Card>

      {MODEL_PRESETS.map((m) => {
        const active = setup?.model?.id === m.id && (setup.phase === 'downloading' || setup.phase === 'paused' || setup.phase === 'verifying' || setup.phase === 'loading');
        const pct = active ? (setup?.progress ?? 0) : undefined;
        const downloaded = have[m.id];
        return (
          <Card key={m.id} style={styles.card}>
            <View style={styles.row}>
              <View style={styles.flex}>
                <Text style={[typography.bodyBold, { color: colors.text.primary }]}>{m.name}</Text>
                <Text style={[typography.caption, { color: colors.text.secondary }]}>{m.description}</Text>
                <Text style={[typography.caption, { color: colors.text.muted, marginTop: 2 }]}>
                  {m.sizeMb} MB · needs about {Math.round(m.minRamMb / 1024)} GB RAM · {m.license}
                </Text>
                {m.needsNewerRuntime ? (
                  <Text style={[typography.caption, { color: colors.warning, marginTop: 2 }]}>
                    New architecture: may not start on this app&apos;s current AI engine. It is tested right after download.
                  </Text>
                ) : null}
              </View>
              {m.id === recommended.id ? <Badge label="Best for this phone" variant="gold" /> : null}
            </View>
            {pct !== undefined ? (
              <View style={{ marginTop: 10 }}>
                <View style={[styles.track, { backgroundColor: colors.surface1 }]}>
                  <View
                    style={[
                      styles.fill,
                      {
                        width: `${Math.round(pct * 100)}%`,
                        backgroundColor: colors.primary,
                      },
                    ]}
                  />
                </View>
                <View style={[styles.row, { marginTop: 6 }]}>
                  <Text style={[typography.caption, styles.flex, { color: colors.text.secondary }]}>
                    {setup?.phase === 'paused'
                      ? `Paused at ${Math.round(pct * 100)}%`
                      : setup?.phase === 'verifying'
                        ? 'Checking the file…'
                        : setup?.phase === 'loading'
                          ? 'Starting it up…'
                          : `Downloading ${Math.round(pct * 100)}%`}
                  </Text>
                  {setup?.phase === 'downloading' && !setup.durable ? (
                    <Button label="Pause" size="sm" variant="outline" onPress={() => void pauseSetup()} />
                  ) : setup?.phase === 'paused' ? (
                    <Button label="Resume" size="sm" onPress={() => void resumeSetup()} />
                  ) : null}
                  <Button label="Cancel" size="sm" variant="ghost" onPress={() => void cancelSetup()} />
                </View>
              </View>
            ) : downloaded ? (
              <View style={[styles.row, { marginTop: 10 }]}>
                <Button
                  label={chosen === m.id && state === 'ready' ? 'In use' : 'Use this model'}
                  size="sm"
                  disabled={chosen === m.id && state === 'ready'}
                  onPress={() => {
                    setChosen(m.id);
                    void load();
                  }}
                />
                <Button
                  label="Delete"
                  size="sm"
                  variant="ghost"
                  onPress={async () => {
                    if (chosen === m.id) {
                      await LocalAI.unloadModel();
                      setChosen(null);
                      setState('idle');
                    }
                    await deleteLocalModel(m.id);
                    await removeModelRegistryEntry(m.id);
                    void refresh();
                  }}
                />
              </View>
            ) : (
              <Button
                label={`Download ${m.sizeMb} MB`}
                size="sm"
                variant="outline"
                disabled={!supported}
                onPress={() => download(m)}
                style={{ marginTop: 10, alignSelf: 'flex-start' }}
              />
            )}
          </Card>
        );
      })}

      {error ? <Text style={[typography.caption, { color: colors.error, marginTop: 10 }]}>{error}</Text> : null}
      {state === 'loading' || state === 'testing' ? (
        <ActivityIndicator color={colors.primary} style={{ marginTop: 12 }} />
      ) : null}
      {state === 'ready' ? (
        <Button label="Try it" variant="outline" onPress={() => void test()} style={{ marginTop: 12 }} />
      ) : null}
      {reply ? <Text style={[typography.body, { color: colors.text.primary, marginTop: 10 }]}>{reply}</Text> : null}
      {__DEV__ ? (
        <Card style={styles.card}>
          <Text style={[typography.bodyBold, { color: colors.text.primary }]}>Local AI diagnostics</Text>
          <Text style={[typography.caption, { color: colors.text.secondary, marginTop: 4 }]}>
            Checks a temporary FTS5 entry, embeddings and three streamed prompts when a model is loaded.
          </Text>
          <Button
            label={diagnosticRunning ? 'Running diagnostics…' : 'Run local diagnostics'}
            size="sm"
            variant="outline"
            disabled={diagnosticRunning || LocalAI.isGenerating()}
            onPress={() => void runDiagnostics()}
            style={{ marginTop: 10, alignSelf: 'flex-start' }}
          />
          {diagnostic ? (
            <Text selectable style={[typography.caption, { color: colors.text.primary, marginTop: 10 }]}>
              {diagnostic}
            </Text>
          ) : null}
        </Card>
      ) : null}
      <Text style={[typography.caption, { color: colors.text.muted, marginTop: 12 }]}>
        Models come from Qwen (Apache-2.0) on Hugging Face and are checked against their published SHA-256. Answers are
        general guidance, not medical advice.
      </Text>
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  card: { marginTop: 12 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  track: { height: 8, borderRadius: 4, overflow: 'hidden' },
  fill: { height: '100%' },
});
