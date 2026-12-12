import { WifiOff, RefreshCw } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import { Outlet, useLocation, useMatch, useOutletContext } from "react-router";

import Loading from "@/components/user/Loading";
import { RouteErrorBoundary } from "@/entry/AppErrorBoundary";
import { usePublicStamp } from "@/features/user/actions/usePublicStamp";
import { useBingoState } from "@/lib/realtime";
import type { BingoUnifiedState } from "@/types/bingo/realtime";
import { useBingoLanguage } from "@/utils/i18n/provider";
import styles from "./public-session.module.css";

export function PublicSession() {
  const { state, updatesStopped, retry } = useBingoState("public");
  const {
    t: { connection },
  } = useBingoLanguage();
  const isPrizes = useMatch("/prizes") !== null;
  const { key } = useLocation();
  const previousKey = useRef(key);
  useEffect(() => {
    if (previousKey.current !== key && updatesStopped === "exhausted") retry.current();
    previousKey.current = key;
  }, [key, updatesStopped, retry]);
  const stamp = usePublicStamp();
  const checking = updatesStopped === "checking";
  const offline = updatesStopped === "offline";
  const Icon = checking ? RefreshCw : WifiOff;
  const notice = (
    <div className={styles.notice}>
      <Icon aria-hidden="true" size={22} className={styles.icon} />
      <div role="status" aria-atomic="true">
        <strong>
          {checking ? connection.checking : isPrizes ? connection.prizes : connection.numbers}
        </strong>
        {!isPrizes && <p>{connection.venue}</p>}
        {offline && <p>{connection.offline}</p>}
      </div>
      {!offline && !checking && (
        <button type="button" onClick={() => retry.current()}>
          <RefreshCw aria-hidden="true" size={16} />
          {connection.retry}
        </button>
      )}
    </div>
  );

  return (
    <RouteErrorBoundary area="public">
      {state.appState.event_id !== "" ? (
        <Outlet context={{ state, stamp, notice: updatesStopped && notice }} />
      ) : updatesStopped ? (
        <div className={styles.initial}>{notice}</div>
      ) : (
        <Loading label={connection.loading} timeoutFallback={notice} />
      )}
    </RouteErrorBoundary>
  );
}

export function usePublicSession() {
  return useOutletContext<{
    state: BingoUnifiedState;
    stamp: ReturnType<typeof usePublicStamp>;
    notice: ReactNode;
  }>();
}
