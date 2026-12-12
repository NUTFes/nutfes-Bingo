import {
  env,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SCREEN_EXPIRATION_HEADER } from "../worker/screen-socket-expiration";
import { TURNSTILE_ACTION } from "../worker/turnstile";

type DataEnvelope<T> = { data: T };

const LOCAL_ADMIN_HEADERS = {
  Origin: "http://localhost",
  "X-Local-Admin-Bypass": "true",
} as const;

afterEach(() => {
  vi.restoreAllMocks();
});

function mockSuccessfulTurnstile() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({
      success: true,
      action: TURNSTILE_ACTION,
      hostname: "example.com",
    }),
  );
}

async function adminCommand<T>(command: Record<string, unknown>) {
  const response = await SELF.fetch("http://localhost/admin/api/command", {
    method: "POST",
    headers: {
      ...LOCAL_ADMIN_HEADERS,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
  });
  const body = await response.json<DataEnvelope<T>>();
  return { body, response };
}

async function nextMessage(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("WebSocket message timeout")), 2_000);
    socket.addEventListener(
      "message",
      (event) => {
        clearTimeout(timeout);
        try {
          resolve(JSON.parse(String(event.data)) as Record<string, unknown>);
        } catch (error) {
          reject(error);
        }
      },
      { once: true },
    );
  });
}

async function closeSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, 2_000);
    socket.addEventListener(
      "close",
      () => {
        clearTimeout(timeout);
        resolve();
      },
      { once: true },
    );
    socket.close(1000, "test complete");
  });
}

async function nextClose(socket: WebSocket): Promise<CloseEvent> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("WebSocket close timeout")), 2_000);
    socket.addEventListener(
      "close",
      (event) => {
        clearTimeout(timeout);
        resolve(event);
      },
      { once: true },
    );
  });
}

describe("public Worker routes", () => {
  it("serves static assets and initializes a healthy game", async () => {
    const asset = await SELF.fetch("http://example.com/");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("text/html");

    const health = await SELF.fetch("http://example.com/api/health");
    expect(health.status).toBe(200);
    expect(health.headers.get("strict-transport-security")).toBe("max-age=31536000");
    expect(health.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    await expect(health.json()).resolves.toMatchObject({
      status: "ok",
      releaseSha: "test-release-sha",
      eventId: "initial",
      revision: 0,
    });
  });

  it("returns a weak ETag and a 304 for an unchanged state", async () => {
    const initial = await SELF.fetch("http://example.com/api/bingo/state");
    expect(initial.status).toBe(200);
    const tag = initial.headers.get("etag");
    expect(tag).toMatch(/^W\/"state:[a-f0-9]{64}"$/);

    for (const candidate of [tag!, tag!.slice(2)]) {
      const unchanged = await SELF.fetch("http://example.com/api/bingo/state", {
        headers: { "If-None-Match": candidate },
      });
      expect(unchanged.status).toBe(304);
      expect(unchanged.headers.get("etag")).toBe(tag);
      expect(unchanged.headers.get("cache-control")).toBe("no-cache");
    }
    const game = env.GAME_STATE.getByName("game");
    await expect(game.getConditionalState("public", tag)).resolves.toEqual({
      etag: tag,
      state: null,
    });
  });

  it("returns a new snapshot when a restored state reuses the previous revision", async () => {
    const before = await SELF.fetch("http://example.com/api/bingo/state");
    const previousTag = before.headers.get("etag");
    const { revision } = await before.json<{ revision: number }>();
    const game = env.GAME_STATE.getByName("game");
    await game.createNumber("admin@example.com", 9);
    await runInDurableObject(game, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        "UPDATE game_metadata SET value = ? WHERE key = 'revision'",
        String(revision),
      );
    });
    await evictDurableObject(game);

    const restored = await SELF.fetch("http://example.com/api/bingo/state", {
      headers: { "If-None-Match": previousTag! },
    });
    expect(restored.status).toBe(200);
    expect(restored.headers.get("etag")).not.toBe(previousTag);
    await expect(restored.json()).resolves.toMatchObject({
      revision,
      numbers: [{ number: 9 }],
    });
  });

  it("deduplicates public reach submissions and rejects cross-origin mutation", async () => {
    const siteverify = mockSuccessfulTurnstile();
    const clientId = crypto.randomUUID();
    const first = await SELF.fetch("http://example.com/api/bingo/reach", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://example.com" },
      body: JSON.stringify({ clientId, eventId: "initial", turnstileToken: "fresh-token-1" }),
    });
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toEqual({ data: 1 });
    const stateAfterFirst = await SELF.fetch("http://example.com/api/bingo/state");
    const firstState = await stateAfterFirst.json<{
      latestReachLog: unknown;
      revision: number;
    }>();

    const duplicate = await SELF.fetch("http://example.com/api/bingo/reach", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://example.com" },
      body: JSON.stringify({ clientId, eventId: "initial", turnstileToken: "fresh-token-2" }),
    });
    expect(duplicate.status).toBe(200);
    await expect(duplicate.json()).resolves.toEqual({ data: 1 });
    const stateAfterRetry = await SELF.fetch("http://example.com/api/bingo/state");
    await expect(stateAfterRetry.json()).resolves.toMatchObject({
      latestReachLog: firstState.latestReachLog,
      revision: firstState.revision,
    });

    const crossOrigin = await SELF.fetch("http://example.com/api/bingo/reach", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://attacker.example",
      },
      body: JSON.stringify({
        clientId: crypto.randomUUID(),
        turnstileToken: "cross-origin-token",
      }),
    });
    expect(crossOrigin.status).toBe(403);

    const missingOrigin = await SELF.fetch("http://example.com/api/bingo/reach", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        clientId: crypto.randomUUID(),
        turnstileToken: "missing-origin-token",
      }),
    });
    expect(missingOrigin.status).toBe(403);

    const wrongMediaType = await SELF.fetch("http://example.com/api/bingo/reach", {
      method: "POST",
      headers: { "Content-Type": "text/plain", Origin: "http://example.com" },
      body: JSON.stringify({
        clientId: crypto.randomUUID(),
        turnstileToken: "wrong-media-type-token",
      }),
    });
    expect(wrongMediaType.status).toBe(415);
    expect(siteverify).toHaveBeenCalledTimes(2);
  });

  it("rejects a missing or failed Turnstile challenge without mutating game state", async () => {
    const beforeResponse = await SELF.fetch("http://example.com/api/bingo/state");
    const before = await beforeResponse.json<{ revision: number }>();

    const legacy = await SELF.fetch("http://example.com/api/bingo/reach", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://example.com" },
      body: JSON.stringify({ clientId: crypto.randomUUID(), turnstileToken: "legacy-token" }),
    });
    expect(legacy.status).toBe(400);
    await expect(legacy.json()).resolves.toMatchObject({
      error: expect.stringContaining("再読み込み"),
    });

    const missing = await SELF.fetch("http://example.com/api/bingo/reach", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://example.com" },
      body: JSON.stringify({ clientId: crypto.randomUUID(), eventId: "initial" }),
    });
    expect(missing.status).toBe(400);

    const siteverify = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        Response.json({ success: false, "error-codes": ["invalid-input-response"] }),
      );
    const rejected = await SELF.fetch("http://example.com/api/bingo/reach", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://example.com" },
      body: JSON.stringify({
        clientId: crypto.randomUUID(),
        eventId: "initial",
        turnstileToken: "rejected-token",
      }),
    });
    expect(rejected.status).toBe(403);
    expect(siteverify).toHaveBeenCalledOnce();

    const afterResponse = await SELF.fetch("http://example.com/api/bingo/state");
    await expect(afterResponse.json()).resolves.toMatchObject({ revision: before.revision });
  });

  it("rejects a reach from a page still displaying the previous event", async () => {
    const game = env.GAME_STATE.getByName("game");
    const before = await game.getState();
    const siteverify = mockSuccessfulTurnstile();
    const response = await SELF.fetch("http://example.com/api/bingo/reach", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://example.com" },
      body: JSON.stringify({
        clientId: crypto.randomUUID(),
        eventId: "previous-event",
        turnstileToken: "fresh-token",
      }),
    });
    expect(response.status).toBe(409);
    expect(siteverify).toHaveBeenCalledOnce();
    expect(await game.getState()).toMatchObject({
      revision: before.revision,
      appState: before.appState,
      latestReachLog: before.latestReachLog,
    });
  });
});

describe("Durable Object state", () => {
  it("persists mutations, increments revision, and enforces unique numbers", async () => {
    const state = env.GAME_STATE.getByName("game:test-state");
    expect((await state.getState()).revision).toBe(0);

    const created = await state.createNumber("admin@example.com", 42);
    expect(created.number).toBe(42);
    const updated = await state.getState();
    expect(updated.revision).toBe(1);
    expect(updated.numbers).toHaveLength(1);
    expect(updated.numbers[0]?.number).toBe(42);
  });
});

describe("ReactionHub durable state", () => {
  it("allocates consecutive IDs from the first stamp across eviction", async () => {
    const hub = env.REACTION_HUB.getByName("first-stamp");
    await expect(hub.submitStamp("a".repeat(64), "good")).resolves.toMatchObject({
      accepted: true,
      stamp: { id: 1 },
    });
    await evictDurableObject(hub);
    await expect(hub.submitStamp("b".repeat(64), "heart")).resolves.toMatchObject({
      accepted: true,
      stamp: { id: 2 },
    });
  });

  it("includes the next JST midnight in the public daily-limit response", async () => {
    const reactions = env.REACTION_HUB.getByName("reactions");
    await runInDurableObject(reactions, (_instance, ctx) => {
      const day = new Date(Date.now() + 9 * 60 * 60 * 1_000).toISOString().slice(0, 10);
      ctx.storage.sql.exec("INSERT INTO reaction_state VALUES (1, ?, 25000, 25001)", day);
    });
    try {
      const response = await SELF.fetch("http://example.com/api/bingo/stamps", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://example.com" },
        body: JSON.stringify({ clientId: crypto.randomUUID(), stampName: "good" }),
      });
      expect(response.status).toBe(202);
      const result = await response.json<{ reason: string; retryAt: string }>();
      expect(result.reason).toBe("daily_limit");
      expect(result.retryAt).toMatch(/T15:00:00\.000Z$/);
      expect(Date.parse(result.retryAt) - Date.now()).toBeGreaterThan(0);
      expect(Date.parse(result.retryAt) - Date.now()).toBeLessThanOrEqual(86_400_000);
    } finally {
      await runInDurableObject(reactions, (_instance, ctx) => {
        ctx.storage.sql.exec("DELETE FROM reaction_state WHERE id = 1");
      });
      await evictDurableObject(reactions);
    }
  });

  it("preserves an existing daily limit and stamp ID across eviction", async () => {
    const reactions = env.REACTION_HUB.getByName("legacy-reaction-state");
    const fixedNowMs = await runInDurableObject(reactions, (_instance, ctx) => {
      const day = new Date(Date.now() + 9 * 60 * 60 * 1_000).toISOString().slice(0, 10);
      const fixedNowMs = Date.parse(`${day}T12:00:00+09:00`);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS _sql_schema_migrations (
          id INTEGER PRIMARY KEY,
          applied_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS reaction_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          day TEXT NOT NULL,
          daily_count INTEGER NOT NULL CHECK (daily_count >= 0),
          next_id INTEGER NOT NULL CHECK (next_id >= 1)
        );
      `);
      ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO _sql_schema_migrations (id, applied_at) VALUES (1, ?)",
        `${day}T03:00:00.000Z`,
      );
      ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO reaction_state (id, day, daily_count, next_id) VALUES (1, ?, ?, ?)",
        day,
        24_999,
        42_001,
      );
      return fixedNowMs;
    });

    await evictDurableObject(reactions);

    const result = await runInDurableObject(reactions, async (instance) => {
      const actualDateNow = Date.now;
      const fixedDate = new Date(fixedNowMs);
      Date.now = fixedDate.getTime.bind(fixedDate);
      try {
        return {
          accepted: await instance.submitStamp("a".repeat(64), "good"),
          limited: await instance.submitStamp("b".repeat(64), "heart"),
          cachedLimit: await instance.submitStamp("c".repeat(64), "heart"),
        };
      } finally {
        Date.now = actualDateNow;
      }
    });

    expect(result.accepted).toMatchObject({
      accepted: true,
      stamp: { id: 42_001, name: "good" },
    });
    const retryAt = new Date(fixedNowMs + 12 * 60 * 60 * 1_000).toISOString();
    expect(result.limited).toEqual({ accepted: false, reason: "daily_limit", retryAt });
    expect(result.cachedLimit).toEqual(result.limited);
    await runInDurableObject(reactions, async (instance, ctx) => {
      const actualDateNow = Date.now;
      Date.now = () => Date.parse(retryAt);
      try {
        await expect(instance.submitStamp("d".repeat(64), "heart")).resolves.toMatchObject({
          accepted: true,
          stamp: { id: 42_002 },
        });
        expect(
          ctx.storage.sql.exec("SELECT daily_count, next_id FROM reaction_state").one(),
        ).toEqual({ daily_count: 1, next_id: 42_003 });
      } finally {
        Date.now = actualDateNow;
      }
    });
  });
});

describe("admin authorization and mutations", () => {
  it("fails closed on a deployed host and scopes the development bypass to localhost", async () => {
    const wrongHost = await SELF.fetch("http://example.com/admin/api/state", {
      headers: LOCAL_ADMIN_HEADERS,
    });
    expect(wrongHost.status).toBe(401);

    const local = await SELF.fetch("http://localhost/admin/api/state", {
      headers: LOCAL_ADMIN_HEADERS,
    });
    expect(local.status).toBe(200);
  });

  it.each(["/admin/login", "/admin/auth-error"])(
    "does not serve removed authentication UI at %s",
    async (pathname) => {
      const response = await SELF.fetch(`http://localhost${pathname}`, {
        headers: LOCAL_ADMIN_HEADERS,
        redirect: "manual",
      });
      expect(response.status).toBe(404);
      expect(response.headers.get("location")).toBeNull();
    },
  );

  it("runs an admin command and exposes its revision publicly", async () => {
    const { body, response } = await adminCommand<{ number: number }>({
      type: "createNumber",
      command: "deleteNumber",
      number: 55,
    });
    expect(response.status).toBe(200);
    expect(body.data.number).toBe(55);

    const state = await SELF.fetch("http://example.com/api/bingo/state");
    const publicState = await state.json<{ numbers: { number: number }[]; revision: number }>();
    expect(publicState.numbers).toContainEqual(expect.objectContaining({ number: 55 }));
    expect(publicState.revision).toBeGreaterThanOrEqual(1);
  });

  it("rejects missing or invalid command types without mutating the game", async () => {
    const before = await SELF.fetch("http://example.com/api/bingo/state");
    const beforeState = await before.json<{ numbers: unknown[]; revision: number }>();

    for (const command of [
      { number: 55 },
      { command: "createNumber", number: 55 },
      { type: null, command: "createNumber", number: 55 },
      { type: "unknown", command: "createNumber", number: 55 },
    ]) {
      const { response } = await adminCommand(command);
      expect(response.status).toBe(400);
    }

    const after = await SELF.fetch("http://example.com/api/bingo/state");
    const afterState = await after.json<{ numbers: unknown[]; revision: number }>();
    expect(afterState.revision).toBe(beforeState.revision);
    expect(afterState.numbers).toEqual(beforeState.numbers);
  });

  it("stores survey copy through the existing admin command", async () => {
    const { body, response } = await adminCommand<{
      survey_url: string;
      survey_title: string;
      survey_description: string;
      survey_button_label: string;
      is_survey_active: boolean;
    }>({
      type: "saveSurveyState",
      surveyUrl: "https://example.com/survey",
      surveyTitle: "アンケートへのご協力をお願いします",
      surveyDescription: "1行目\n2行目",
      surveyButtonLabel: "回答する",
      isSurveyActive: true,
    });

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({
      survey_url: "https://example.com/survey",
      survey_title: "アンケートへのご協力をお願いします",
      survey_description: "1行目\n2行目",
      survey_button_label: "回答する",
      is_survey_active: true,
    });
  });

  it.each([
    ["URL", "", "タイトル", "説明", "回答する"],
    ["タイトル", "https://example.com/survey", "", "説明", "回答する"],
    ["説明", "https://example.com/survey", "タイトル", "", "回答する"],
    ["ボタン文言", "https://example.com/survey", "タイトル", "説明", ""],
  ] as const)(
    "rejects an active survey with an empty %s",
    async (_label, surveyUrl, surveyTitle, surveyDescription, surveyButtonLabel) => {
      const { response } = await adminCommand({
        type: "saveSurveyState",
        surveyUrl,
        surveyTitle,
        surveyDescription,
        surveyButtonLabel,
        isSurveyActive: true,
      });
      expect(response.status).toBe(400);
    },
  );

  it.each([
    ["タイトル", "a".repeat(201), "説明", "回答する"],
    ["説明", "タイトル", "a".repeat(2_001), "回答する"],
    ["ボタン文言", "タイトル", "説明", "a".repeat(101)],
  ] as const)(
    "rejects overlong survey %s",
    async (_label, surveyTitle, surveyDescription, surveyButtonLabel) => {
      const { response } = await adminCommand({
        type: "saveSurveyState",
        surveyUrl: "https://example.com/survey",
        surveyTitle,
        surveyDescription,
        surveyButtonLabel,
        isSurveyActive: true,
      });
      expect(response.status).toBe(400);
    },
  );

  it("stops a published survey despite invalid unsaved draft fields", async () => {
    const published = await adminCommand({
      type: "saveSurveyState",
      surveyUrl: "https://example.com/live",
      surveyTitle: "回答のお願い",
      surveyDescription: "回答してください",
      surveyButtonLabel: "回答する",
      isSurveyActive: true,
    });
    expect(published.response.status).toBe(200);

    const stopped = await adminCommand<{
      survey_url: string;
      is_survey_active: boolean;
    }>({
      type: "saveSurveyState",
      surveyUrl: "http://example.com/draft",
      surveyTitle: "未保存",
      isSurveyActive: false,
    });
    expect(stopped.response.status).toBe(200);
    expect(stopped.body.data).toMatchObject({
      survey_url: "https://example.com/live",
      is_survey_active: false,
    });
  });

  it("rejects invalid PITR preparation before invoking the remote-only storage API", async () => {
    const state = await SELF.fetch("http://localhost/admin/api/state", {
      headers: LOCAL_ADMIN_HEADERS,
    });
    const revision = (await state.json<DataEnvelope<{ revision: number }>>()).data.revision;
    const response = await SELF.fetch("http://localhost/admin/api/recovery/prepare", {
      method: "POST",
      headers: { ...LOCAL_ADMIN_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({
        targetTime: new Date(Date.now() + 60_000).toISOString(),
        expectedRevision: revision,
      }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/過去30日以内/),
    });
  });

  it("freezes writes after PITR recovery is scheduled", async () => {
    const state = env.GAME_STATE.getByName("game");
    await state.getState();
    await runInDurableObject(state, async (_instance, ctx) => {
      ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO game_metadata (key, value) VALUES ('pitr_pending_target', ?)",
        "0123456789abcdef",
      );
    });

    try {
      const { body, response } = await adminCommand<{ error: string }>({
        type: "incrementReach",
      });
      expect(response.status).toBe(409);
      expect(body).toMatchObject({ error: expect.stringMatching(/PITR recovery中/) });
    } finally {
      await runInDurableObject(state, async (_instance, ctx) => {
        ctx.storage.sql.exec(
          "DELETE FROM game_metadata WHERE key IN " +
            "('pitr_pending_target', 'pitr_pending_undo', 'pitr_pending_actor', 'pitr_pending_at')",
        );
      });
    }
  });

  it("atomically starts a new annual event without weakening the PITR boundary", async () => {
    const state = env.GAME_STATE.getByName("annual-reset");
    await state.createNumber("admin@example.com", 42);
    await state.createPrize("admin@example.com", "景品", "Prize");
    await state.saveSurveyState(
      "admin@example.com",
      "https://example.com/survey",
      "アンケート",
      "回答をお願いします。",
      "回答する",
      true,
    );
    await state.recordPublicReach("a".repeat(64), "initial");
    const before = await state.getState();
    const pitrEarliestAt = await runInDurableObject(
      state,
      async (_instance, ctx) =>
        ctx.storage.sql
          .exec<{ value: string }>("SELECT value FROM game_metadata WHERE key = 'pitr_earliest_at'")
          .one().value,
    );

    await expect(
      state.startAnnualEvent(
        "admin@example.com",
        before.revision,
        before.appState.event_id,
        "2027-nutfes-bingo",
      ),
    ).resolves.toEqual({
      eventId: "2027-nutfes-bingo",
      revision: before.revision + 1,
    });

    const reset = await state.getState();
    expect(reset).toMatchObject({
      revision: before.revision + 1,
      numbers: [],
      prizes: [],
      latestReachLog: null,
      appState: {
        event_id: "2027-nutfes-bingo",
        survey_url: "",
        survey_title: "",
        survey_description: "",
        survey_button_label: "",
        is_survey_active: false,
        reach_count: 0,
      },
    });
    await runInDurableObject(state, async (_instance, ctx) => {
      expect(
        ctx.storage.sql
          .exec<{ value: string }>("SELECT value FROM game_metadata WHERE key = 'pitr_earliest_at'")
          .one().value,
      ).toBe(pitrEarliestAt);
      expect(
        ctx.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM game_metadata WHERE key = 'reach_submission_count'",
          )
          .one().value,
      ).toBe("0");
      expect(
        ctx.storage.sql
          .exec<{ action: string }>("SELECT action FROM audit_log ORDER BY id")
          .toArray(),
      ).toEqual([{ action: "startAnnualEvent" }]);
    });

    await state.createNumber("admin@example.com", 9);
    const retryError = await runInDurableObject(state, async (instance) => {
      try {
        await instance.startAnnualEvent(
          "admin@example.com",
          before.revision,
          before.appState.event_id,
          "2027-nutfes-bingo",
        );
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });
    expect(retryError).toMatch(/revision/);
    await expect(state.getState()).resolves.toMatchObject({
      numbers: [expect.objectContaining({ number: 9 })],
    });
  });

  it("rejects reuse of a retired event ID without clearing the current event", async () => {
    const game = env.GAME_STATE.getByName("retired-event");
    await game.startAnnualEvent("admin@example.com", 0, "initial", "festival");
    await game.createNumber("admin@example.com", 42);
    const before = await game.getState();
    await evictDurableObject(game);
    await runInDurableObject(game, async (instance) => {
      await expect(
        instance.startAnnualEvent("admin@example.com", before.revision, "festival", "INITIAL"),
      ).rejects.toThrow(/過去に使用していない/);
    });
    await expect(game.getState()).resolves.toMatchObject({
      revision: before.revision,
      appState: before.appState,
      numbers: before.numbers,
    });
  });

  it("does not expose removed generation and logical snapshot routes", async () => {
    for (const path of [
      "/admin/api/snapshots",
      "/admin/api/snapshots/restore",
      "/admin/api/generations/activate",
      "/admin/api/import",
    ]) {
      const response = await SELF.fetch(`http://localhost${path}`, {
        method: "POST",
        headers: { ...LOCAL_ADMIN_HEADERS, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(response.status).toBe(404);
    }
  });
});

describe("R2 prize images", () => {
  it("rejects unsupported image types and logs the admin API rejection", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const form = new FormData();
    form.set("file", new File([new Uint8Array([1, 2, 3])], "blocked.gif", { type: "image/gif" }));

    const upload = await SELF.fetch("http://localhost/admin/api/images", {
      method: "POST",
      headers: LOCAL_ADMIN_HEADERS,
      body: form,
    });

    expect(upload.status).toBe(415);
    await expect(upload.json()).resolves.toEqual({
      error: "景品画像は JPEG / PNG / WebP のみ許可します。",
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      message: "admin api request rejected",
      requestId: expect.any(String),
      method: "POST",
      path: "/admin/api/images",
      status: 415,
      error: "景品画像は JPEG / PNG / WebP のみ許可します。",
    });
  });

  it("rejects prize images larger than 5 MiB", async () => {
    const form = new FormData();
    form.set(
      "file",
      new File([new Uint8Array(5 * 1024 * 1024 + 1)], "oversize.png", { type: "image/png" }),
    );

    const upload = await SELF.fetch("http://localhost/admin/api/images", {
      method: "POST",
      headers: LOCAL_ADMIN_HEADERS,
      body: form,
    });

    expect(upload.status).toBe(413);
    await expect(upload.json()).resolves.toEqual({
      error: "景品画像は5 MiB以下にしてください。",
    });
  });

  it("validates, stores, and serves an immutable prize image", async () => {
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00,
    ]);
    const form = new FormData();
    form.set("file", new File([pngBytes], "prize.png", { type: "image/png" }));
    const upload = await SELF.fetch("http://localhost/admin/api/images", {
      method: "POST",
      headers: LOCAL_ADMIN_HEADERS,
      body: form,
    });
    expect(upload.status).toBe(201);
    const uploaded = await upload.json<DataEnvelope<{ image_path: string }>>();
    expect(uploaded.data.image_path).toMatch(/^prizes\/[a-f0-9]{64}\.png$/);
    expect(await env.PRIZE_IMAGES.head(uploaded.data.image_path)).not.toBeNull();

    const image = await SELF.fetch(
      `http://example.com/api/prize-images/${uploaded.data.image_path}`,
    );
    expect(image.status).toBe(200);
    expect(image.headers.get("cache-control")).toContain("immutable");
    const etag = image.headers.get("etag");
    expect(etag).toBeTruthy();

    const cached = await SELF.fetch(
      `http://example.com/api/prize-images/${uploaded.data.image_path}`,
      { headers: { "If-None-Match": etag ?? "" } },
    );
    expect(cached.status).toBe(304);

    await env.PRIZE_IMAGES.put(uploaded.data.image_path, new Uint8Array([1, 2, 3]));
    const corrupted = await SELF.fetch(
      `http://example.com/api/prize-images/${uploaded.data.image_path}`,
    );
    expect(corrupted.status).toBe(500);
    await expect(corrupted.json()).resolves.toMatchObject({
      error: expect.stringMatching(/整合性/),
    });
  });
});

describe("venue Screen authorization", () => {
  it("fails closed off localhost and allows the explicit local development bypass", async () => {
    const deployedScreenHtml = await SELF.fetch("http://example.com/screen");
    expect(deployedScreenHtml.status).toBe(401);

    const deployedHost = await SELF.fetch("http://example.com/screen/api/state");
    expect(deployedHost.status).toBe(401);

    const local = await SELF.fetch("http://localhost/screen/api/state");
    expect(local.status).toBe(200);
    const screenState = await local.json();
    expect(screenState).toMatchObject({ appState: { event_id: "initial" } });
    expect(screenState).not.toHaveProperty("prizes");
    const tag = local.headers.get("etag")!;
    const conditional = { headers: { "If-None-Match": tag } };
    const cached = await SELF.fetch("http://localhost/screen/api/state", conditional);
    expect(cached.status).toBe(304);
    expect(cached.headers.get("etag")).toBe(tag);
    expect((await SELF.fetch("http://example.com/screen/api/state", conditional)).status).toBe(401);
    expect((await SELF.fetch("http://localhost/api/bingo/state", conditional)).status).toBe(200);
  });

  it("does not expose legacy Screen and reaction-consumer API routes", async () => {
    const legacyState = await SELF.fetch("http://example.com/api/bingo/screen");
    expect(legacyState.status).toBe(404);

    const legacyReactionSocket = await SELF.fetch("http://example.com/api/bingo/stamps/socket", {
      headers: { Upgrade: "websocket" },
    });
    expect(legacyReactionSocket.status).toBe(404);
  });
});

describe("Hibernation WebSockets", () => {
  it("sends the current state over the state socket", async () => {
    const response = await SELF.fetch("http://example.com/api/bingo/socket", {
      headers: { Upgrade: "websocket" },
    });
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    expect(socket).not.toBeNull();
    socket?.accept();
    await expect(nextMessage(socket as WebSocket)).resolves.toMatchObject({
      type: "state",
      state: { appState: { event_id: "initial" } },
    });
    await closeSocket(socket as WebSocket);
  });

  it("logs public state-socket connection changes and ignores Screen sockets", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const metricEvents = () =>
      log.mock.calls
        .map(([entry]) => entry)
        .filter(
          (entry) =>
            typeof entry === "object" &&
            entry !== null &&
            "metric" in entry &&
            entry.metric === "public_websocket_connections",
        );
    const sockets: WebSocket[] = [];

    try {
      const firstResponse = await SELF.fetch("http://example.com/api/bingo/socket", {
        headers: { Upgrade: "websocket" },
      });
      expect(firstResponse.status).toBe(101);
      const firstSocket = firstResponse.webSocket as WebSocket;
      firstSocket.accept();
      sockets.push(firstSocket);
      await nextMessage(firstSocket);

      const secondResponse = await SELF.fetch("http://example.com/api/bingo/socket", {
        headers: { Upgrade: "websocket" },
      });
      expect(secondResponse.status).toBe(101);
      const secondSocket = secondResponse.webSocket as WebSocket;
      secondSocket.accept();
      sockets.push(secondSocket);
      await nextMessage(secondSocket);

      await evictDurableObject(env.GAME_STATE.getByName("game"));
      await closeSocket(firstSocket);
      await closeSocket(secondSocket);

      const screenResponse = await SELF.fetch("http://localhost/screen/api/socket", {
        headers: { Upgrade: "websocket" },
      });
      expect(screenResponse.status).toBe(101);
      const screenSocket = screenResponse.webSocket as WebSocket;
      screenSocket.accept();
      sockets.push(screenSocket);
      await nextMessage(screenSocket);
      await closeSocket(screenSocket);

      expect(metricEvents()).toEqual([
        { metric: "public_websocket_connections", cause: "open", connections: 1 },
        { metric: "public_websocket_connections", cause: "open", connections: 2 },
        { metric: "public_websocket_connections", cause: "close", connections: 1 },
        { metric: "public_websocket_connections", cause: "close", connections: 0 },
      ]);
    } finally {
      await Promise.all(sockets.map(closeSocket));
    }
  });

  it("routes the protected Screen socket explicitly and ignores the legacy view query", async () => {
    const publicSockets: WebSocket[] = [];
    try {
      for (let index = 0; index < 17; index += 1) {
        const publicResponse = await SELF.fetch("http://example.com/api/bingo/socket?view=screen", {
          headers: { Upgrade: "websocket" },
        });
        expect(publicResponse.status).toBe(101);
        const publicSocket = publicResponse.webSocket as WebSocket;
        publicSocket.accept();
        await expect(nextMessage(publicSocket)).resolves.toMatchObject({
          type: "state",
          state: { prizes: expect.any(Array) },
        });
        publicSockets.push(publicSocket);
      }

      const screenResponse = await SELF.fetch("http://localhost/screen/api/socket", {
        headers: { Upgrade: "websocket" },
      });
      expect(screenResponse.status).toBe(101);
      const screenSocket = screenResponse.webSocket as WebSocket;
      screenSocket.accept();
      await expect(nextMessage(screenSocket)).resolves.toMatchObject({ type: "state" });
      await closeSocket(screenSocket);
    } finally {
      await Promise.all(publicSockets.map(closeSocket));
    }

    const protectedOnDeployedHost = await SELF.fetch("http://example.com/screen/api/socket", {
      headers: { Upgrade: "websocket" },
    });
    expect(protectedOnDeployedHost.status).toBe(401);
  });

  it("enforces the Screen state-socket cap and releases capacity after close", async () => {
    const sockets: WebSocket[] = [];
    try {
      for (let index = 0; index < 16; index += 1) {
        const response = await SELF.fetch("http://localhost/screen/api/socket", {
          headers: { Upgrade: "websocket" },
        });
        expect(response.status).toBe(101);
        const socket = response.webSocket as WebSocket;
        socket.accept();
        await expect(nextMessage(socket)).resolves.toMatchObject({ type: "state" });
        sockets.push(socket);
      }

      const rejected = await SELF.fetch("http://localhost/screen/api/socket", {
        headers: { Upgrade: "websocket" },
      });
      expect(rejected.status).toBe(503);
      expect(rejected.headers.get("retry-after")).toBe("30");

      await closeSocket(sockets.shift() as WebSocket);
      const resumed = await SELF.fetch("http://localhost/screen/api/socket", {
        headers: { Upgrade: "websocket" },
      });
      expect(resumed.status).toBe(101);
      const resumedSocket = resumed.webSocket as WebSocket;
      resumedSocket.accept();
      await expect(nextMessage(resumedSocket)).resolves.toMatchObject({ type: "state" });
      sockets.push(resumedSocket);
    } finally {
      await Promise.all(sockets.map(closeSocket));
    }
  });

  it("reserves state-socket capacity for Screen when the public pool is full", async () => {
    const state = env.GAME_STATE.getByName("screen-reserved-capacity");
    await state.getState();

    const statuses = await runInDurableObject(state, async (instance, ctx) => {
      for (let index = 0; index < 1_984; index += 1) {
        const pair = new WebSocketPair();
        ctx.acceptWebSocket(pair[1], ["state", "public"]);
      }
      try {
        const publicResponse = await instance.fetch(
          new Request("http://internal/api/bingo/socket", {
            headers: {
              Upgrade: "websocket",
              "X-Bingo-View": "public",
            },
          }),
        );
        const screenResponse = await instance.fetch(
          new Request("http://internal/screen/api/socket", {
            headers: {
              Upgrade: "websocket",
              "X-Bingo-View": "screen",
              [SCREEN_EXPIRATION_HEADER]: String(Date.now() + 60_000),
            },
          }),
        );
        return { public: publicResponse.status, screen: screenResponse.status };
      } finally {
        for (const socket of ctx.getWebSockets("state")) socket.close(1000, "test complete");
      }
    });

    expect(statuses).toEqual({ public: 503, screen: 101 });
  }, 20_000);

  it("schedules both venue sockets at the earlier of the signed JWT expiration and 30 minutes", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
    const jwk = { ...(await exportJWK(publicKey)), kid: "screen-test-key", alg: "RS256" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ keys: [jwk] }));
    const state = env.GAME_STATE.getByName("game");
    const reactions = env.REACTION_HUB.getByName("reactions");
    for (const duration of [3_600, 120, -1]) {
      const expiration = Math.floor(Date.now() / 1_000) + duration;
      const assertion = await new SignJWT({ email: "screen@example.com", sub: "screen-operator" })
        .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
        .setIssuer(env.ACCESS_TEAM_DOMAIN)
        .setAudience(env.SCREEN_ACCESS_AUD)
        .setExpirationTime(expiration)
        .sign(privateKey);
      const headers = {
        Upgrade: "websocket",
        "Cf-Access-Jwt-Assertion": assertion,
        [SCREEN_EXPIRATION_HEADER]: String(Date.now() - 60_000),
      };
      const before = Date.now();
      for (const [path, stub, tag] of [
        ["socket", state, "screen"],
        ["stamps/socket", reactions, "stamps"],
      ] as const) {
        const response = await SELF.fetch(`https://example.com/screen/api/${path}`, { headers });
        if (duration < 0) {
          expect(response.status).toBe(401);
          continue;
        }
        expect(response.status).toBe(101);
        const client = response.webSocket!;
        client.accept();
        try {
          await nextMessage(client);
          const deadline = await runInDurableObject(stub, async (_instance, ctx) => {
            const socket = ctx.getWebSockets(tag)[0]!;
            const attachment = socket.deserializeAttachment() as { expires_at: number };
            const alarm = await ctx.storage.getAlarm();
            expect(alarm).not.toBeNull();
            expect(alarm!).toBeLessThanOrEqual(attachment.expires_at);
            return attachment.expires_at;
          });
          if (duration < 1_800) {
            expect(deadline).toBe(expiration * 1_000);
          } else {
            expect(deadline).toBeGreaterThanOrEqual(before + 1_800_000);
            expect(deadline).toBeLessThanOrEqual(Date.now() + 1_800_000);
          }
        } finally {
          await closeSocket(client);
        }
      }
    }
  }, 20_000);

  for (const type of ["state", "reach", "stamp"] as const) {
    it(`checks expiry before sending ${type} even when the alarm has not run`, async () => {
      const game = env.GAME_STATE.getByName(`expiry-${type}`);
      const hub = env.REACTION_HUB.getByName("expiry-stamp");
      const stub = type === "stamp" ? hub : game;
      const tag = type === "stamp" ? "stamps" : "screen";
      const connect = async () => {
        const response = await stub.fetch("http://internal/socket", {
          headers: {
            Upgrade: "websocket",
            "X-Bingo-View": "screen",
            [SCREEN_EXPIRATION_HEADER]: String(Date.now() + 60_000),
          },
        });
        const client = response.webSocket!;
        client.accept();
        const initial = await nextMessage(client);
        if (type !== "stamp") {
          expect(initial).toMatchObject({ type: "state", state: { numbers: [] } });
          expect(initial.state).not.toHaveProperty("prizes");
        }
        return client;
      };
      const expired = await connect();
      // Mark the first connection without relying on getWebSockets ordering.
      await runInDurableObject(stub, (_instance, ctx) => {
        const socket = ctx.getWebSockets(tag)[0]!;
        socket.serializeAttachment({ ...socket.deserializeAttachment(), expireBeforeSend: true });
      });
      const live = await connect();
      try {
        await runInDurableObject(stub, (_instance, ctx) => {
          for (const socket of ctx.getWebSockets(tag)) {
            const attachment = socket.deserializeAttachment();
            if (attachment.expireBeforeSend) {
              socket.serializeAttachment({ ...attachment, expires_at: Date.now() });
            }
          }
        });
        const unexpected = vi.fn();
        expired.addEventListener("message", unexpected);
        const closed = nextClose(expired);
        const received = nextMessage(live);
        if (type === "stamp") await hub.submitStamp("a".repeat(64), "good");
        else if (type === "reach") await game.recordPublicReach("a".repeat(64), "initial");
        else await game.createNumber("admin@example.com", 42);
        const [frame, close] = await Promise.all([received, closed]);
        expect(close.code).toBe(1012);
        expect(unexpected).not.toHaveBeenCalled();
        expect(frame.type).toBe(type);
        if (type === "state") {
          expect(frame.state).toMatchObject({ numbers: [{ number: 42 }] });
          expect(frame.state).not.toHaveProperty("prizes");
        }
      } finally {
        await Promise.all([closeSocket(expired), closeSocket(live)]);
      }
    });
  }

  it("hard-closes venue sockets after their authorization window", async () => {
    const stateResponse = await SELF.fetch("http://localhost/screen/api/socket", {
      headers: { Upgrade: "websocket" },
    });
    const stateSocket = stateResponse.webSocket as WebSocket;
    stateSocket.accept();
    await nextMessage(stateSocket);

    const reactionResponse = await SELF.fetch("http://localhost/screen/api/stamps/socket", {
      headers: { Upgrade: "websocket" },
    });
    const reactionSocket = reactionResponse.webSocket as WebSocket;
    reactionSocket.accept();
    await nextMessage(reactionSocket);

    const stateClose = nextClose(stateSocket);
    const reactionClose = nextClose(reactionSocket);
    const expiredAt = Date.now() - 1;
    const state = env.GAME_STATE.getByName("game");
    const reactions = env.REACTION_HUB.getByName("reactions");

    await runInDurableObject(state, async (_instance, ctx) => {
      expect(await ctx.storage.getAlarm()).not.toBeNull();
      for (const socket of ctx.getWebSockets("screen")) {
        const attachment = socket.deserializeAttachment() as Record<string, unknown>;
        socket.serializeAttachment({ ...attachment, expires_at: expiredAt });
      }
    });
    await runInDurableObject(reactions, async (_instance, ctx) => {
      expect(await ctx.storage.getAlarm()).not.toBeNull();
      for (const socket of ctx.getWebSockets("stamps")) {
        const attachment = socket.deserializeAttachment() as Record<string, unknown>;
        socket.serializeAttachment({ ...attachment, expires_at: expiredAt });
      }
    });

    await expect(runDurableObjectAlarm(state)).resolves.toBe(true);
    await expect(runDurableObjectAlarm(reactions)).resolves.toBe(true);
    await expect(stateClose).resolves.toMatchObject({ code: 1012 });
    await expect(reactionClose).resolves.toMatchObject({ code: 1012 });
  });

  it("broadcasts loss-tolerant stamps on the separate reaction socket", async () => {
    const response = await SELF.fetch("http://localhost/screen/api/stamps/socket", {
      headers: { Upgrade: "websocket" },
    });
    expect(response.status).toBe(101);
    const socket = response.webSocket as WebSocket;
    socket.accept();
    await expect(nextMessage(socket)).resolves.toMatchObject({
      type: "ready",
    });

    const stampMessage = nextMessage(socket);
    const stamp = await SELF.fetch("http://example.com/api/bingo/stamps", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://example.com" },
      body: JSON.stringify({ clientId: crypto.randomUUID(), stampName: "good" }),
    });
    expect(stamp.status).toBe(201);
    await expect(stampMessage).resolves.toMatchObject({
      type: "stamp",
      stamp: { name: "good" },
    });
    await closeSocket(socket);
  });

  it("rejects reaction sockets over capacity and accepts one after a close", async () => {
    const sockets: WebSocket[] = [];
    try {
      for (let index = 0; index < 16; index += 1) {
        const response = await SELF.fetch("http://localhost/screen/api/stamps/socket", {
          headers: { Upgrade: "websocket" },
        });
        expect(response.status).toBe(101);
        const socket = response.webSocket as WebSocket;
        socket.accept();
        await expect(nextMessage(socket)).resolves.toMatchObject({ type: "ready" });
        sockets.push(socket);
      }

      const rejected = await SELF.fetch("http://localhost/screen/api/stamps/socket", {
        headers: { Upgrade: "websocket" },
      });
      expect(rejected.status).toBe(503);
      expect(rejected.headers.get("retry-after")).toBe("30");

      await closeSocket(sockets.shift() as WebSocket);
      const resumed = await SELF.fetch("http://localhost/screen/api/stamps/socket", {
        headers: { Upgrade: "websocket" },
      });
      expect(resumed.status).toBe(101);
      const resumedSocket = resumed.webSocket as WebSocket;
      resumedSocket.accept();
      await expect(nextMessage(resumedSocket)).resolves.toMatchObject({ type: "ready" });
      sockets.push(resumedSocket);
    } finally {
      await Promise.all(sockets.map(closeSocket));
    }
  });
});
