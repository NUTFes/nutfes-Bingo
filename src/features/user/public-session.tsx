import { useEffect, useRef } from "react";
import { Outlet, useLocation, useOutletContext } from "react-router";

import Loading from "@/components/user/Loading";
import { RouteErrorBoundary } from "@/entry/AppErrorBoundary";
import { usePublicStamp } from "@/features/user/actions/usePublicStamp";
import { useBingoState } from "@/lib/realtime";
import type { BingoUnifiedState } from "@/types/bingo/realtime";

export function PublicSession() {
  const { state, updatesStopped, retry } = useBingoState("public");
  const { key } = useLocation();
  const previousKey = useRef(key);
  useEffect(() => {
    if (previousKey.current !== key && updatesStopped) retry.current();
    previousKey.current = key;
  }, [key, updatesStopped, retry]);
  const stamp = usePublicStamp();

  return (
    <RouteErrorBoundary area="public">
      {updatesStopped && (
        <aside
          role="status"
          style={{
            position: "fixed",
            top: 0,
            insetInline: 0,
            zIndex: 1000,
            background: "Canvas",
            color: "CanvasText",
            textAlign: "center",
          }}
        >
          更新が停止しています / Updates paused{" "}
          {updatesStopped === "offline" ? (
            <span>オフラインです。接続後に自動で再開します / Reconnecting when online</span>
          ) : (
            <button type="button" onClick={() => retry.current()}>
              再試行 / Retry
            </button>
          )}
        </aside>
      )}
      {state.appState.event_id !== "" ? <Outlet context={{ state, stamp }} /> : <Loading />}
    </RouteErrorBoundary>
  );
}

export function usePublicSession() {
  return useOutletContext<{ state: BingoUnifiedState; stamp: ReturnType<typeof usePublicStamp> }>();
}
