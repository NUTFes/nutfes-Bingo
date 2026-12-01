import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, SetStateAction } from "react";
import { useMatch } from "react-router";

import BackIcon from "@/components/user/icons/BackIcon";
import Header from "@/components/user/Header";
import NavigationBar from "@/components/user/NavigationBar";
import PrizesIcon from "@/components/user/icons/PrizesIcon";
import ReachIcon from "@/components/user/icons/ReachIcon";
import ReactionsIcon from "@/components/user/icons/ReactionsIcon";
import SettingsIcon from "@/components/user/icons/SettingsIcon";
import { REACTION_IMAGES } from "@/types/bingo/constants";
import type { AppStateRow } from "@/types/bingo/types";
import { BingoLanguageProvider, useBingoLanguage } from "@/utils/i18n/provider";
import { openHttpsUrl } from "@/utils/url";

import styles from "./Layout.module.css";
import {
  persistBooleanPreference,
  usePublicPreferences,
} from "@/components/user/Layout/usePublicPreferences";
import { usePublicInteractions } from "@/components/user/Layout/usePublicInteractions";
import { PUBLIC_PREFERENCE_KEYS } from "@/types/bingo/public-preferences";
import { usePublicSession } from "@/features/user/public-session";

const ReactionStampModal = lazy(
  () => import("@/components/user/ReactionStampModal/ReactionStampModal"),
);
const ReachConfirmationModal = lazy(
  () => import("@/components/user/ReachConfirmationModal/ReachConfirmationModal"),
);
const SurveyPromptModal = lazy(
  () => import("@/components/user/SurveyPromptModal/SurveyPromptModal"),
);
const SettingsModal = lazy(() => import("./SettingsModal"));
const stampTimeOptions = {
  timeZone: "Asia/Tokyo",
  dateStyle: "medium",
  timeStyle: "short",
  hourCycle: "h23",
} satisfies Intl.DateTimeFormatOptions;
const stampTimeFormat = {
  ja: new Intl.DateTimeFormat("ja", stampTimeOptions),
  en: new Intl.DateTimeFormat("en", stampTimeOptions),
};

interface InnerLayoutProps {
  children: ReactNode;
  appState: AppStateRow;
  isSortedAscending?: boolean;
  setIsSortedAscending?: (value: boolean) => void;
}

function InnerLayout({
  children,
  appState,
  isSortedAscending,
  setIsSortedAscending,
}: InnerLayoutProps) {
  const isPrizePage = useMatch("/prizes") !== null;
  const { language, t } = useBingoLanguage();

  const interactions = usePublicInteractions(appState);
  const { preferences, setPreferences, markReachConfirmed } = usePublicPreferences(
    appState.event_id,
    setIsSortedAscending,
  );
  const [navBarHeight, setNavBarHeight] = useState<string>();
  const { modalState } = interactions;
  const { stamp } = usePublicSession();
  const navRef = useRef<HTMLDivElement>(null);
  const { isReactionModalOpen, isSettingsModalOpen, isReachModalOpen, isSurveyModalOpen } =
    modalState;
  const { isReachIconVisible, isSortOrderActive, isDarkMode } = preferences;
  const setIsReactionModalOpen = (value: SetStateAction<boolean>) =>
    interactions.setReactionModalOpen(
      typeof value === "function" ? value(modalState.isReactionModalOpen) : value,
    );
  const setIsSettingsModalOpen = (value: SetStateAction<boolean>) =>
    interactions.setSettingsModalOpen(
      typeof value === "function" ? value(modalState.isSettingsModalOpen) : value,
    );
  const setIsReachModalOpen = (value: SetStateAction<boolean>) =>
    interactions.setReachModalOpen(
      typeof value === "function" ? value(modalState.isReachModalOpen) : value,
    );
  const setIsSurveyModalOpen = (value: SetStateAction<boolean>) =>
    interactions.setSurveyModalOpen(
      typeof value === "function" ? value(modalState.isSurveyModalOpen) : value,
    );
  const position = isReachIconVisible ? "29%" : "50%";

  useLayoutEffect(() => {
    if (navRef.current) {
      const navHeight = navRef.current.getBoundingClientRect().height;
      setNavBarHeight(navHeight.toString());
    }
  }, []);

  const stampStatus =
    stamp.notice?.kind === "daily_limit"
      ? t.stamp.daily_limit.replace(
          "{{time}}",
          stampTimeFormat[language].format(stamp.notice.until),
        )
      : stamp.notice
        ? t.stamp[stamp.notice.kind]
        : "";

  const toggleSortOrder = () => {
    if (!setIsSortedAscending) {
      return;
    }

    const next = !isSortedAscending;
    persistBooleanPreference(PUBLIC_PREFERENCE_KEYS.sortedAscending, next);
    setIsSortedAscending(next);
    setPreferences((prev) => ({ ...prev, isSortOrderActive: next }));
  };

  const toggleDarkMode = () => {
    const next = !isDarkMode;
    setPreferences((prev) => ({ ...prev, isDarkMode: next }));
    persistBooleanPreference(PUBLIC_PREFERENCE_KEYS.darkMode, next);
  };

  const handleAnswerSurvey = () => {
    if (appState.survey_url) {
      openHttpsUrl(appState.survey_url);
      setIsSurveyModalOpen(false);
    }
  };

  const iconElements = [
    isPrizePage ? (
      <BackIcon key="back" id="BackIcon" />
    ) : (
      <PrizesIcon key="prize" id="PrizesIcon" />
    ),
    <ReactionsIcon
      key="reaction"
      isOpen={isReactionModalOpen}
      setIsReactionModalOpen={setIsReactionModalOpen}
      id="ReactionsIcon"
    />,
    isReachIconVisible ? (
      <ReachIcon
        key="reach"
        isOpen={isReachModalOpen}
        setIsReachModalOpen={setIsReachModalOpen}
        id="ReachIcon"
      />
    ) : null,
    <SettingsIcon
      key="settings"
      isOpen={isSettingsModalOpen}
      setIsSettingsModalOpen={setIsSettingsModalOpen}
      id="SettingsIcon"
    />,
  ].filter(Boolean);

  return (
    <div className={styles.layoutWrapper}>
      <Suspense fallback={null}>
        {isReactionModalOpen && (
          <ReactionStampModal
            position={position}
            height={navBarHeight}
            images={[...REACTION_IMAGES]}
            disabled={stamp.disabled}
            activeName={stamp.activeName ?? undefined}
            status={stampStatus}
            onClick={stamp.sendStamp}
          />
        )}
        {isSurveyModalOpen && (
          <SurveyPromptModal
            isOpened
            setIsOpened={setIsSurveyModalOpen}
            surveyTitle={appState.survey_title}
            surveyDescription={appState.survey_description}
            surveyButtonLabel={appState.survey_button_label}
            onAnswer={handleAnswerSurvey}
          />
        )}
        {isReachModalOpen && (
          <ReachConfirmationModal
            key={appState.event_id}
            eventId={appState.event_id}
            copy={t.reachModal}
            language={language}
            onClose={() => setIsReachModalOpen(false)}
            onConfirmed={markReachConfirmed}
          />
        )}
        {isSettingsModalOpen && (
          <SettingsModal
            appState={appState}
            isDarkMode={isDarkMode}
            isSortOrderActive={isSortOrderActive}
            setIsOpened={setIsSettingsModalOpen}
            onToggleDarkMode={toggleDarkMode}
            onToggleSortOrder={setIsSortedAscending ? toggleSortOrder : undefined}
            onAnswerSurvey={handleAnswerSurvey}
          />
        )}
      </Suspense>
      <Header />
      <main className={styles.content} tabIndex={0} aria-label="ビンゴコンテンツ">
        {children}
      </main>
      <NavigationBar ref={navRef} isCentered={iconElements.length <= 3}>
        {iconElements}
      </NavigationBar>
    </div>
  );
}

interface LayoutProps extends InnerLayoutProps {}

const Layout = (props: LayoutProps) => {
  return (
    <BingoLanguageProvider>
      <InnerLayout {...props} />
    </BingoLanguageProvider>
  );
};

export default Layout;
