import { expect, test } from "@playwright/test";

const projector = new URL("../offline/projector.html", import.meta.url).href;

test.use({ offline: true });

test("projects offline, accepts keyboard draws and preserves the paper log order across reloads", async ({
  page,
}) => {
  await page.goto(projector);
  const input = page.getByRole("spinbutton");
  const current = page.locator("#last-number");
  const history = page.locator(".number");
  await expect(page.getByText("最初の番号をお待ちください")).toBeVisible();
  await input.fill("7");
  await input.press("Enter");
  await page.getByRole("button", { name: "全画面で投影" }).click();
  await expect(input).toBeHidden();
  await page.keyboard.type("42");
  await page.keyboard.press("Enter");
  await expect(current).toHaveText("42");
  await expect(history).toHaveText(["7"]);
  await expect(input).toBeHidden();

  await page.getByRole("button", { name: "番号を入力" }).click();
  await input.fill("7");
  await input.press("Enter");
  await expect(page.getByRole("status")).toContainText("すでに出ています");
  await expect(history).toHaveCount(1);
  await page.getByRole("button", { name: "全画面を終了" }).click();
  await page.reload();
  await expect(current).toHaveText("42");
  await expect(history).toHaveText(["7"]);
  await page.getByRole("button", { name: "1つ戻す" }).click();
  await expect(current).toHaveText("7");

  await page.getByRole("button", { name: "すべて消す" }).click();
  const dialog = page.getByRole("dialog");
  const confirm = dialog.getByRole("button", { name: "すべて消す" });
  await dialog.getByRole("textbox").fill("reset");
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("textbox").fill("RESET");
  await confirm.click();
  await expect(current).toHaveText("—");
  await page.reload();
  await expect(history).toHaveCount(0);
});

test("keeps the first digit typed before fullscreenchange fires", async ({ page }) => {
  await page.goto(projector);
  await page.evaluate(async () => {
    const changed = new Promise((resolve) =>
      document.addEventListener("fullscreenchange", resolve, { once: true }),
    );
    await document.documentElement.requestFullscreen();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "4", cancelable: true }));
    await changed;
  });
  await expect(page.getByRole("spinbutton")).toBeFocused();
  await page.keyboard.press("2");
  await page.keyboard.press("Enter");
  await expect(page.locator("#last-number")).toHaveText("42");
});

test("fits all 99 numbers on widescreen and 4:3 projectors without scrolling", async ({ page }) => {
  await page.goto(projector);
  await page.evaluate(() => {
    const numbers = Array.from({ length: 99 }, (_, i) => i + 1);
    localStorage.setItem("nutfes-bingo-offline-projector-v1", JSON.stringify(numbers));
  });
  await page.reload();
  const history = page.locator(".number");
  await expect(page.locator("#last-number")).toHaveText("99");
  await expect(history).toHaveCount(98);
  await expect(history.first()).toHaveText("98");
  await expect(history.last()).toHaveText("1");
  for (const [width, height] of [
    [1280, 720],
    [1024, 768],
  ]) {
    await page.setViewportSize({ width, height });
    await expect(history.first()).toBeInViewport({ ratio: 1 });
    await expect(history.last()).toBeInViewport({ ratio: 1 });
    await expect(page.locator("#last-number")).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "全画面で投影" })).toBeInViewport({ ratio: 1 });
  }
});
