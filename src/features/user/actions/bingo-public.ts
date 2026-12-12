import { PUBLIC_PREFERENCE_KEYS, shouldShowReachIcon } from "@/types/bingo/public-preferences";
import { STAMP_NAMES, type StampName } from "@/types/bingo/types";

const PUBLIC_CLIENT_ID_KEY = "nutfes-bingo:public-client-id:v1";
const PUBLIC_ACTION_TIMEOUT_MS = 8_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let memoryClientId: string | null = null;

function isStampName(value: string): value is StampName {
  return (STAMP_NAMES as readonly string[]).includes(value);
}

function getPublicClientId() {
  try {
    const stored = window.localStorage.getItem(PUBLIC_CLIENT_ID_KEY);
    if (stored && UUID_PATTERN.test(stored)) {
      return stored;
    }
  } catch {
    // Some privacy modes disable localStorage. A page-lifetime ID still keeps retries idempotent.
  }

  const clientId = memoryClientId ?? crypto.randomUUID();
  memoryClientId = clientId;
  try {
    window.localStorage.setItem(PUBLIC_CLIENT_ID_KEY, clientId);
  } catch {
    // Continue with the in-memory ID when persistence is unavailable.
  }
  return clientId;
}

async function postPublicAction(url: string, body: Record<string, unknown>, fallback: string) {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      cache: "no-store",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(PUBLIC_ACTION_TIMEOUT_MS),
    });
  } catch {
    throw new Error(fallback);
  }
  return response;
}

export type StampBackoff = {
  kind: "daily_limit" | "rate_limited" | "overloaded";
  until: number;
};

function readRetryDeadline(header: string | null, now: number): number | null {
  if (header === null) return null;
  const value = header.trim();
  const deadline = /^\d+$/.test(value) ? now + Number(value) * 1_000 : Date.parse(value);
  return Number.isSafeInteger(deadline) && deadline <= 8.64e15 ? deadline : null;
}

export async function sendReactionStamp(
  name: StampName,
): Promise<{ kind: "accepted" | "sampled" } | StampBackoff> {
  if (!isStampName(name)) {
    throw new Error("リアクションの種類が不正です。");
  }

  const response = await postPublicAction(
    "/api/bingo/stamps",
    { clientId: getPublicClientId(), stampName: name },
    "リアクション送信に失敗しました。",
  );
  const now = Date.now();
  const retryDeadline = readRetryDeadline(response.headers.get("Retry-After"), now);
  if (response.status === 429 || response.status === 503) {
    return {
      kind: response.status === 429 ? "rate_limited" : "overloaded",
      until: Math.max(now, retryDeadline ?? now + 2_100),
    };
  }
  if (response.status === 202) {
    const result = (await response.json().catch(() => null)) as {
      reason?: unknown;
      retryAt?: unknown;
    } | null;
    if (result?.reason === "sampled") return { kind: "sampled" };
    if (result?.reason === "daily_limit" && typeof result.retryAt === "string") {
      const until = Date.parse(result.retryAt);
      if (Number.isFinite(until)) return { kind: "daily_limit", until };
    }
  }
  if (response.status === 201) return { kind: "accepted" };
  throw new Error("リアクション送信に失敗しました。");
}

const confirmedEvents = new Set<string>();
const reachKey = (eventId: string) => `nutfes-bingo:reach:${eventId}`;

export function hasConfirmedReach(eventId: string) {
  if (confirmedEvents.has(eventId)) return true;
  try {
    return (
      localStorage.getItem(reachKey(eventId)) === "true" ||
      !shouldShowReachIcon(eventId, localStorage.getItem(PUBLIC_PREFERENCE_KEYS.lastReachedEventId))
    );
  } catch {
    return false;
  }
}

export async function recordPublicReach(eventId: string, turnstileToken: string) {
  if (
    turnstileToken.length === 0 ||
    turnstileToken.length > 2_048 ||
    turnstileToken.trim() !== turnstileToken
  ) {
    throw new Error("本人確認tokenが不正です。");
  }
  const fallback = "リーチ送信に失敗しました。";
  const response = await postPublicAction(
    "/api/bingo/reach",
    { clientId: getPublicClientId(), eventId, turnstileToken },
    fallback,
  );
  if (!response.ok) {
    const result = (await response.json().catch(() => null)) as { error?: unknown } | null;
    throw new Error(typeof result?.error === "string" ? result.error : fallback);
  }
  confirmedEvents.add(eventId);
  try {
    localStorage.setItem(reachKey(eventId), "true");
  } catch {
    // Remember confirmation for the lifetime of this tab.
  }
  window.dispatchEvent(new Event("reach-confirmed"));
}
