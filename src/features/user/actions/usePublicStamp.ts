import { useEffect, useRef, useState } from "react";

import { sendReactionStamp, type StampBackoff } from "./bingo-public";
import type { StampName } from "@/types/bingo/types";

const BACKOFF_KEY = "bingo.stamp-backoff";
const COOLDOWN_MS = 2_100;

type StampNotice = StampBackoff | { kind: "sampled" | "failed"; until: number };

function readBackoff(): StampBackoff | null {
  try {
    const value = JSON.parse(
      window.localStorage.getItem(BACKOFF_KEY) ?? "null",
    ) as StampBackoff | null;
    if (
      value !== null &&
      (value.kind === "daily_limit" ||
        value.kind === "rate_limited" ||
        value.kind === "overloaded") &&
      Number.isSafeInteger(value.until) &&
      value.until <= 8.64e15 &&
      value.until > Date.now()
    ) {
      return value;
    }
  } catch {
    // Backoff is retained in this document when storage is unavailable.
  }
  return null;
}

function currentBackoff(memory: StampBackoff | null, incoming = readBackoff()) {
  const current = memory && memory.until > Date.now() ? memory : null;
  return incoming !== null && (current === null || incoming.until > current.until)
    ? incoming
    : current;
}

export function usePublicStamp() {
  const [backoff, setBackoff] = useState(readBackoff);
  const [activeName, setActiveName] = useState<StampName | null>(null);
  const [notice, setNotice] = useState<StampNotice | null>(null);
  const backoffRef = useRef(backoff);
  const sendingRef = useRef(false);
  const cooldownTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const refresh = () => {
      const next = currentBackoff(backoffRef.current);
      backoffRef.current = next;
      setBackoff(next);
      setNotice((previous) => (previous && previous.until > Date.now() ? previous : null));
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === BACKOFF_KEY || event.key === null) refresh();
    };
    const deadline = Math.min(backoff?.until ?? Infinity, notice?.until ?? Infinity);
    let timer: number | undefined;
    const scheduleExpiry = () => {
      if (!Number.isFinite(deadline)) return;
      timer = window.setTimeout(
        () => {
          if (Date.now() < deadline) scheduleExpiry();
          else refresh();
        },
        Math.min(2_147_483_647, Math.max(0, deadline - Date.now())),
      );
    };
    scheduleExpiry();
    window.addEventListener("storage", onStorage);
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pageshow", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [backoff, notice]);

  useEffect(() => () => window.clearTimeout(cooldownTimer.current), []);

  const sendStamp = async (name: StampName) => {
    if (sendingRef.current) return;
    const stored = currentBackoff(backoffRef.current);
    if (stored !== null) {
      backoffRef.current = stored;
      setBackoff(stored);
      return;
    }

    sendingRef.current = true;
    setActiveName(name);
    setNotice(null);
    const startedAt = performance.now();
    try {
      const result = await sendReactionStamp(name);
      if ("until" in result && result.until > Date.now()) {
        const next = currentBackoff(currentBackoff(backoffRef.current), result);
        if (next !== null) {
          backoffRef.current = next;
          setBackoff(next);
          try {
            window.localStorage.setItem(BACKOFF_KEY, JSON.stringify(next));
          } catch {
            // Keep the active backoff in memory.
          }
        }
      } else if (result.kind === "sampled") {
        setNotice({ kind: "sampled", until: Date.now() + COOLDOWN_MS });
      }
    } catch (error) {
      setNotice({ kind: "failed", until: Date.now() + 5_000 });
      console.error("リアクション送信に失敗しました。", error);
    } finally {
      const remaining = Math.max(0, COOLDOWN_MS - (performance.now() - startedAt));
      cooldownTimer.current = window.setTimeout(() => {
        sendingRef.current = false;
        setActiveName(null);
      }, remaining);
    }
  };

  return {
    sendStamp,
    activeName,
    disabled: activeName !== null || backoff !== null,
    notice: backoff ?? notice,
  };
}
