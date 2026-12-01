import { Outlet, useOutletContext } from "react-router";

import Loading from "@/components/user/Loading";
import { RouteErrorBoundary } from "@/entry/AppErrorBoundary";
import { usePublicStamp } from "@/features/user/actions/usePublicStamp";
import { useBingoState } from "@/lib/realtime";
import type { BingoUnifiedState } from "@/types/bingo/realtime";

export function PublicSession() {
  const state = useBingoState("public");
  const stamp = usePublicStamp();
  if (state.appState.event_id === "") return <Loading />;
  return (
    <RouteErrorBoundary area="public">
      <Outlet context={{ state, stamp }} />
    </RouteErrorBoundary>
  );
}

export function usePublicSession() {
  return useOutletContext<{ state: BingoUnifiedState; stamp: ReturnType<typeof usePublicStamp> }>();
}
