import { useLayoutEffect, useSyncExternalStore, useState } from "react";

import {
  applyPublicTheme,
  DEFAULT_PUBLIC_PREFERENCES,
  PUBLIC_PREFERENCE_KEYS,
  readPublicPreference,
  parseBooleanPreference,
  resolveDarkModePreference,
} from "@/types/bingo/public-preferences";

import { hasConfirmedReach } from "@/features/user/actions/bingo-public";

function subscribeReach(update: () => void) {
  window.addEventListener("reach-confirmed", update);
  window.addEventListener("storage", update);
  return () => {
    window.removeEventListener("reach-confirmed", update);
    window.removeEventListener("storage", update);
  };
}

export type PublicPreferenceState = {
  isSortOrderActive: boolean;
  isDarkMode: boolean;
};

export const persistBooleanPreference = (key: string, value: boolean) => {
  try {
    window.localStorage.setItem(key, value.toString());
  } catch {
    // Keep the page's in-memory preference when storage is unavailable.
  }
};

export function usePublicPreferences(
  eventId: string,
  setIsSortedAscending?: (value: boolean) => void,
) {
  const isReachIconVisible = useSyncExternalStore(
    subscribeReach,
    () => eventId !== "" && !hasConfirmedReach(eventId),
  );
  const [preferences, setPreferences] = useState<PublicPreferenceState>(() => ({
    isSortOrderActive: DEFAULT_PUBLIC_PREFERENCES.isSortedAscending,
    isDarkMode: resolveDarkModePreference(DEFAULT_PUBLIC_PREFERENCES.isDarkMode),
  }));

  useLayoutEffect(() => {
    try {
      window.localStorage.removeItem(PUBLIC_PREFERENCE_KEYS.legacyReachIconVisible);
      document.cookie = `${PUBLIC_PREFERENCE_KEYS.legacyReachIconVisible}=; path=/; max-age=0; samesite=lax`;
    } catch {
      // Privacy modes may disable persistent storage and cookies.
    }
  }, []);

  useLayoutEffect(() => {
    const nextSortOrder = parseBooleanPreference(
      readPublicPreference(PUBLIC_PREFERENCE_KEYS.sortedAscending) ?? undefined,
      DEFAULT_PUBLIC_PREFERENCES.isSortedAscending,
    );
    setIsSortedAscending?.(nextSortOrder);
    persistBooleanPreference(PUBLIC_PREFERENCE_KEYS.sortedAscending, nextSortOrder);

    const nextDarkMode = resolveDarkModePreference(DEFAULT_PUBLIC_PREFERENCES.isDarkMode);
    persistBooleanPreference(PUBLIC_PREFERENCE_KEYS.darkMode, nextDarkMode);

    setPreferences((previous) => ({
      ...previous,
      isSortOrderActive: nextSortOrder,
      isDarkMode: nextDarkMode,
    }));
  }, [setIsSortedAscending]);

  useLayoutEffect(() => {
    applyPublicTheme(preferences.isDarkMode);
  }, [preferences.isDarkMode]);

  return {
    preferences: { ...preferences, isReachIconVisible },
    setPreferences,
    persistBooleanPreference,
  };
}
