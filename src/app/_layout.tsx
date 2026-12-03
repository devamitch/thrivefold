import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import React, { useEffect, useLayoutEffect, useState } from 'react';
import { StatusBar, StyleSheet } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { useRootStore } from '../stores/useRootStore';
import { useTheme } from '../theme/useTheme';
import { preloadAllAppImages } from '../utils/imagePreloader';

import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import { CoachProvider } from '../components/assistant/CoachProvider';
import { AnimatedSplash } from '../components/brand/AnimatedSplash';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { AchievementModal } from '../components/ui/AchievementModal';
import { CustomAlert } from '../components/ui/CustomAlert';
import { MindfulNotificationBanner } from '../components/ui/MindfulNotificationBanner';
import { PERSIST_MAX_AGE, queryClient, queryPersister } from '../services/supabase/queryClient';
import { startOtaUpdateMonitor } from '../services/updates/otaUpdateService';
import * as Notifications from 'expo-notifications';

// Global notification handler for alarm-clock style alerts
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
  }),
});

// The animated splash hides the native one once it is drawn on top of it.
SplashScreen.preventAutoHideAsync().catch(() => undefined);

export default function RootLayout() {
  const [splash, setSplash] = useState(true);
  const resetDailyQuotaIfNewDay = useRootStore((s) => s.resetDailyQuotaIfNewDay);

  useLayoutEffect(() => {
    preloadAllAppImages();
  }, []);

  useEffect(() => {
    resetDailyQuotaIfNewDay();
  }, [resetDailyQuotaIfNewDay]);

  useEffect(() => startOtaUpdateMonitor(), []);

  return (
    <PersistQueryClientProvider
      client={queryClient}
      persistOptions={{
        persister: queryPersister,
        maxAge: PERSIST_MAX_AGE,
        // Queries whose data already lives in SQLite opt out with `meta: { persist: false }`.
        dehydrateOptions: {
          shouldDehydrateQuery: (q) => q.state.status === 'success' && q.meta?.persist !== false,
        },
      }}
    >
      <GestureHandlerRootView style={styles.container}>
        <SafeAreaProvider>
          {/* <BlurRoot> */}
          <ErrorBoundary>
            {/* One Anvay coach for the whole app: sheet, voice, knowledge and data routines. */}
            <CoachProvider>
              <ThemedStatusBar />
              <Stack
                screenOptions={{
                  headerShown: false,
                  animation: 'slide_from_right',
                }}
              >
                <Stack.Screen name="index" />
                <Stack.Screen name="(public)" />
                <Stack.Screen name="(auth)" />
                <Stack.Screen name="(onboarding)" />
                <Stack.Screen name="(app)" />
              </Stack>
              <MindfulNotificationBanner />
              <CustomAlert />
              <AchievementModal />
            </CoachProvider>
            {splash ? <AnimatedSplash onDone={() => setSplash(false)} /> : null}
          </ErrorBoundary>
          {/* </BlurRoot> */}
        </SafeAreaProvider>
      </GestureHandlerRootView>
    </PersistQueryClientProvider>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
});

/** One status bar for the whole app: dark icons on light canvases, light on dark. */
function ThemedStatusBar() {
  const { isDark } = useTheme();
  return (
    <StatusBar barStyle={isDark ? 'light-content' : 'dark-content'} />
  );
}
