import { expect, test } from "@playwright/test";

for (const entry of ["/", "/prizes/"]) {
  test(`shares one state request and socket across public navigation from ${entry}`, async ({
    page,
  }) => {
    const snapshots: string[] = [];
    const sockets: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path === "/api/bingo/state") snapshots.push(path);
    });
    page.on("websocket", (socket) => {
      const path = new URL(socket.url()).pathname;
      if (path === "/api/bingo/socket") sockets.push(path);
    });
    const firstFrame = new Promise<void>((resolve) => {
      page.once("websocket", (socket) => socket.once("framereceived", () => resolve()));
    });

    await page.goto(entry);
    await firstFrame;
    const navigate = (name: string) => page.getByRole("button", { name, exact: true }).click();
    if (entry === "/") await navigate("Prizes");
    await expect(page).toHaveTitle("景品一覧 | NUTFes Bingo");
    await navigate("Back");
    await expect(page).toHaveTitle("ホーム | NUTFes Bingo");
    await navigate("Prizes");
    await expect(page).toHaveTitle("景品一覧 | NUTFes Bingo");
    await page.goBack();
    await expect(page.getByRole("button", { name: "Prizes", exact: true })).toBeVisible();

    expect(snapshots).toHaveLength(1);
    expect(sockets).toHaveLength(1);
  });
}

test("preloads the first prize and retains the HTTP snapshot while the socket is unavailable", async ({
  page,
}) => {
  let requests = 0;
  await page.routeWebSocket("**/api/bingo/socket", (socket) => socket.close());
  await page.route("**/api/bingo/state", async (route) => {
    requests += 1;
    const etag = 'W/"state-fixture"';
    if (route.request().headers()["if-none-match"] === etag) {
      await route.fulfill({ status: 304, headers: { ETag: etag } });
      return;
    }
    await route.fulfill({
      headers: { ETag: etag },
      json: {
        revision: 1,
        appState: { event_id: "initial" },
        numbers: [{ id: 1, number: 73 }],
        prizes: [{ id: 1, name_jp: "先行取得の景品", image_url: "/favicon.ico" }],
      },
    });
  });
  await page.goto("/prizes/");
  await expect(page.getByText("先行取得の景品", { exact: true })).toBeVisible();
  await expect(page.locator("link[data-initial-prize-image]")).toHaveCount(1);
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("main").getByText("73", { exact: true })).toBeVisible();
  expect(requests).toBe(1);
  const fallback = page.waitForResponse((response) => response.url().endsWith("/api/bingo/state"));
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  expect((await fallback).status()).toBe(304);
  await expect(page.getByRole("main").getByText("73", { exact: true })).toBeVisible();
});

test("accepts a restored state on reconnect while viewing prizes", async ({ page }) => {
  const snapshot = (revision: number, number: number) => ({
    revision,
    numbers: [{ id: 1, number }],
    prizes: [{ id: 1, name_jp: `景品 ${number}` }],
    appState: { event_id: "initial" },
  });
  await page.route("**/api/bingo/state", (route) => route.fulfill({ json: snapshot(12, 73) }));
  let initialSocketClosed = false;
  let closeInitialSocket: (() => Promise<void>) | undefined;
  await page.routeWebSocket("**/api/bingo/socket", (socket) => {
    if (initialSocketClosed) {
      socket.send(JSON.stringify({ type: "state", state: snapshot(7, 42) }));
      return;
    }
    socket.send(JSON.stringify({ type: "state", state: snapshot(12, 73) }));
    closeInitialSocket = () => {
      initialSocketClosed = true;
      return socket.close({ code: 1012, reason: "game state recovery" });
    };
  });
  await page.goto("/");
  await expect(page.getByRole("main").getByText("73", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Prizes", exact: true }).click();
  await expect(page.getByText("景品 73", { exact: true })).toBeVisible();
  await expect.poll(() => closeInitialSocket).toBeDefined();
  await closeInitialSocket!();
  await expect(page.getByText("景品 42", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("main").getByText("42", { exact: true })).toBeVisible();
  await expect(page.getByRole("main").getByText("73", { exact: true })).toHaveCount(0);
});

test("keeps the Screen and not-found document on their own entry points", async ({ page }) => {
  const sockets: string[] = [];
  const snapshots: string[] = [];
  page.on("websocket", (socket) => sockets.push(new URL(socket.url()).pathname));
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/state")) snapshots.push(path);
  });
  await page.goto("/screen");
  await expect(page.locator("canvas")).toBeVisible();
  await expect
    .poll(() => sockets)
    .toEqual(expect.arrayContaining(["/screen/api/socket", "/screen/api/stamps/socket"]));
  expect(sockets).not.toContain("/api/bingo/socket");
  expect(snapshots).toEqual(["/screen/api/state"]);
  const missing = await page.goto("/missing-e2e-page");
  expect(missing?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: "ページが見つかりません" })).toBeVisible();
  expect(snapshots).toEqual(["/screen/api/state"]);
});

test("shares the daily stamp backoff across navigation, tabs and reload", async ({
  page,
  context,
}) => {
  await page.clock.install({ time: new Date("2026-11-18T12:00:00+09:00") });
  const second = await context.newPage();
  await second.clock.install({ time: new Date("2026-11-18T12:00:00+09:00") });
  let sent = 0;
  await context.route("**/api/bingo/stamps", async (route) => {
    sent += 1;
    await route.fulfill({
      status: 202,
      json: { reason: "daily_limit", retryAt: "2026-11-18T15:00:00.000Z" },
    });
  });
  await page.goto("/");
  await second.goto("/prizes/");
  const showStamps = async (target: typeof page) => {
    await target.getByRole("button", { name: "Reactions", exact: true }).click();
    return target.getByRole("button", { name: "good icon" });
  };
  const otherStamp = await showStamps(second);
  await expect(otherStamp).toBeEnabled();
  await (await showStamps(page)).click();
  await expect(page.getByText(/本日の上限.*0:00.*日本時間/)).toBeVisible();
  await expect(otherStamp).toBeDisabled();
  await page.getByRole("button", { name: "Prizes", exact: true }).click();
  await expect(await showStamps(page)).toBeDisabled();
  await page.reload();
  const reloadedStamp = await showStamps(page);
  await expect(reloadedStamp).toBeDisabled();
  await page.clock.fastForward(12 * 60 * 60 * 1_000);
  await expect(reloadedStamp).toBeEnabled();
  expect(sent).toBe(1);
});

test("honors stamp Retry-After seconds and dates, and releases sampled stamps quickly", async ({
  page,
}) => {
  const now = new Date("2026-11-18T12:00:00+09:00");
  await page.clock.install({ time: now });
  const results = [
    { status: 429, headers: { "Retry-After": "12" }, json: {} },
    {
      status: 503,
      headers: { "Retry-After": new Date(now.getTime() + 35_000).toUTCString() },
      json: {},
    },
    { status: 202, json: { reason: "sampled" } },
  ];
  let sent = 0;
  await page.route("**/api/bingo/stamps", async (route) => {
    await route.fulfill(results[sent++]);
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Reactions", exact: true }).click();
  const stamp = page.getByRole("button", { name: "good icon" });
  await stamp.click();
  await expect(page.getByText(/少し待ってからスタンプを送信/)).toBeVisible();
  await page.clock.fastForward(5_000);
  await expect(stamp).toBeDisabled();
  await page.clock.fastForward(8_000);
  await stamp.click();
  await expect(page.getByText(/現在混み合っています/)).toBeVisible();
  await page.clock.fastForward(5_000);
  await expect(stamp).toBeDisabled();
  await page.clock.fastForward(20_000);
  await stamp.click();
  await expect(page.getByText(/このスタンプは表示されませんでした/)).toBeVisible();
  await page.clock.fastForward(3_000);
  await expect(stamp).toBeEnabled();
  expect(sent).toBe(3);
});

test("public pages support mobile keyboard navigation", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");

  await expect(page.getByRole("main", { name: "ビンゴコンテンツ" })).toBeVisible();

  const prizesButton = page.getByRole("button", { name: "Prizes", exact: true });
  await prizesButton.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/prizes$/);
  await expect(page.getByRole("button", { name: "Back", exact: true })).toBeVisible();

  const backButton = page.getByRole("button", { name: "Back", exact: true });
  await backButton.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/$/);
  await expect(prizesButton).toBeVisible();

  const settingsButton = page.getByRole("button", { name: "Settings", exact: true });
  await settingsButton.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "SETTINGS", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "SETTINGS", exact: true })).toBeHidden();
  await expect(settingsButton).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "SETTINGS", exact: true })).toBeVisible();
});
