#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import process from "node:process";

const BOOKMARK_PATTERN = /^[A-Za-z0-9-]{16,256}$/;
const EVENT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const RELEASE_SHA_PATTERN = /^[a-f0-9]{40}$/;
const EMPTY_RECEIPT = Symbol("legacy empty receipt");
const PLAN_MAX_AGE_MS = 15 * 60 * 1_000;
const usage = `Usage:
  mise run recover -- prepare --target-time <ISO-8601> --access-jwt-file <mode-600-file> [--output <plan.json>]
  CONFIRM_PITR=<target-bookmark> mise run recover -- restore --plan <plan.json> --access-jwt-file <mode-600-file> [--output <receipt.json>]
  CONFIRM_PITR_UNDO=<undo-bookmark> mise run recover -- undo --receipt <receipt.json> --access-jwt-file <mode-600-file> [--output <undo-receipt.json>]`;

const [command, ...rawOptions] = process.argv.slice(2);
if (command === "--help" || command === "help") {
  console.log(usage);
  process.exit(0);
}
if (!new Set(["prepare", "restore", "undo"]).has(command)) throw new Error(usage);

const options = new Map();
for (let index = 0; index < rawOptions.length; index += 2) {
  const option = rawOptions[index];
  const value = rawOptions[index + 1];
  if (!option?.startsWith("--") || value === undefined) throw new Error(usage);
  const name = option.slice(2);
  if (options.has(name)) throw new Error(`Duplicate option: ${option}`);
  options.set(name, value);
}
const allowed =
  command === "prepare"
    ? new Set(["target-time", "access-jwt-file", "output"])
    : command === "restore"
      ? new Set(["plan", "access-jwt-file", "output"])
      : new Set(["receipt", "access-jwt-file", "output"]);
for (const name of options.keys()) {
  if (!allowed.has(name)) throw new Error(`Unknown ${command} option: --${name}`);
}

process.loadEnvFile("./cloudflare.production.env");
const siteValue = process.env.CLOUDFLARE_PRODUCTION_SITE_URL;
if (!siteValue) throw new Error("CLOUDFLARE_PRODUCTION_SITE_URL is missing");
const site = new URL(siteValue);
if (site.protocol !== "https:" || site.pathname !== "/" || site.search !== "" || site.hash !== "") {
  throw new Error("CLOUDFLARE_PRODUCTION_SITE_URL must be an HTTPS origin");
}
const releaseSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
if (!RELEASE_SHA_PATTERN.test(releaseSha)) throw new Error("Git HEAD is not a full SHA");

const accessJwtFile = options.get("access-jwt-file");
if (!accessJwtFile) throw new Error("--access-jwt-file is required");
await assertPrivateFile(accessJwtFile, "Access JWT");
const accessJwt = (await readFile(accessJwtFile, "utf8")).trim();
if (!/^[A-Za-z0-9._-]+$/.test(accessJwt)) throw new Error("Access JWT is empty or malformed");

const request = async (path, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  headers.set("Cookie", `CF_Authorization=${accessJwt}`);
  headers.set("Origin", site.origin);
  const response = await fetch(new URL(path, site), {
    ...init,
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // The bounded text sample below identifies Access HTML and edge errors.
  }
  if (!response.ok || body === null || typeof body !== "object") {
    throw new Error(
      `${path} returned ${response.status}: ${JSON.stringify(body) ?? text.slice(0, 240)}`,
    );
  }
  return body;
};

const readHealth = async () => {
  const health = await request("/api/ready");
  if (
    health.status !== "ok" ||
    health.releaseSha !== releaseSha ||
    !EVENT_ID_PATTERN.test(health.eventId ?? "") ||
    !Number.isSafeInteger(health.revision) ||
    typeof health.recoveryPending !== "boolean"
  ) {
    throw new Error("Production readiness does not match this Git HEAD and singleton GameState");
  }
  return health;
};

const readRecoveryStatus = async (health) => {
  const status = (await request("/admin/api/recovery")).data;
  if (
    !EVENT_ID_PATTERN.test(status?.eventId ?? "") ||
    status.eventId !== health.eventId ||
    status.revision !== health.revision ||
    !BOOKMARK_PATTERN.test(status?.currentBookmark ?? "") ||
    typeof status?.pitrEarliestAt !== "string" ||
    !Number.isFinite(Date.parse(status.pitrEarliestAt)) ||
    status?.recoveryPending !== health.recoveryPending ||
    (status.recoveryPending &&
      (!BOOKMARK_PATTERN.test(status.pendingTargetBookmark ?? "") ||
        !BOOKMARK_PATTERN.test(status.pendingUndoBookmark ?? "")))
  ) {
    throw new Error("Recovery status does not match public readiness");
  }
  return status;
};

if (command === "prepare") {
  const targetTime = options.get("target-time");
  if (!targetTime) throw new Error("--target-time is required");
  const health = await readHealth();
  if (health.recoveryPending) throw new Error("A PITR recovery is already pending");
  const status = await readRecoveryStatus(health);
  const prepared = (
    await request("/admin/api/recovery/prepare", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetTime, expectedRevision: status.revision }),
    })
  ).data;
  if (
    prepared?.eventId !== status.eventId ||
    prepared?.revision !== status.revision ||
    !BOOKMARK_PATTERN.test(prepared?.targetBookmark ?? "") ||
    prepared?.currentBookmark !== status.currentBookmark ||
    prepared?.pitrEarliestAt !== status.pitrEarliestAt
  ) {
    throw new Error("PITR preparation returned inconsistent bookmarks");
  }

  const plan = {
    schemaVersion: 1,
    command: "pitr-plan",
    siteOrigin: site.origin,
    releaseSha,
    eventId: prepared.eventId,
    revision: prepared.revision,
    targetTime: prepared.targetTime,
    targetBookmark: prepared.targetBookmark,
    currentBookmark: prepared.currentBookmark,
    pitrEarliestAt: prepared.pitrEarliestAt,
    preparedAt: new Date().toISOString(),
  };
  const output =
    options.get("output") ?? `.cloudflare/recovery/pitr-${Date.now().toString(36)}.plan.json`;
  await createPrivateJson(output, plan);
  console.log(`PITR plan written to ${output}. Review it before restore.`);
  process.exit(0);
}

if (command === "restore") {
  const planPath = options.get("plan");
  if (!planPath) throw new Error("--plan is required");
  const plan = await readPrivateJson(planPath, "PITR plan");
  const planAge = Date.now() - Date.parse(plan.preparedAt);
  if (
    plan.schemaVersion !== 1 ||
    plan.command !== "pitr-plan" ||
    plan.siteOrigin !== site.origin ||
    plan.releaseSha !== releaseSha ||
    !EVENT_ID_PATTERN.test(plan.eventId ?? "") ||
    !Number.isSafeInteger(plan.revision) ||
    !BOOKMARK_PATTERN.test(plan.targetBookmark ?? "") ||
    !BOOKMARK_PATTERN.test(plan.currentBookmark ?? "") ||
    !Number.isFinite(planAge) ||
    planAge < 0
  ) {
    throw new Error("PITR plan is invalid");
  }
  if (process.env.CONFIRM_PITR !== plan.targetBookmark) {
    throw new Error(`Set CONFIRM_PITR=${plan.targetBookmark} after two-person review`);
  }
  const output = options.get("output") ?? `${planPath}.receipt.json`;
  await scheduleAndRestart({
    output,
    targetBookmark: plan.targetBookmark,
    expectedCurrentBookmark: plan.currentBookmark,
    expectedRevision: plan.revision,
    expectedEventId: plan.eventId,
    planExpiresAt: Date.parse(plan.preparedAt) + PLAN_MAX_AGE_MS,
    receipt: {
      schemaVersion: 1,
      command: "pitr-restore",
      siteOrigin: site.origin,
      releaseSha,
      sourcePlan: planPath,
      targetBookmark: plan.targetBookmark,
    },
  });
  process.exit(0);
}

const sourceReceiptPath = options.get("receipt");
if (!sourceReceiptPath) throw new Error("--receipt is required");
const sourceReceipt = await readPrivateJson(sourceReceiptPath, "PITR receipt");
if (
  sourceReceipt.schemaVersion !== 1 ||
  !new Set(["pitr-restore", "pitr-undo"]).has(sourceReceipt.command) ||
  sourceReceipt.siteOrigin !== site.origin ||
  sourceReceipt.releaseSha !== releaseSha ||
  !BOOKMARK_PATTERN.test(sourceReceipt.undoBookmark ?? "")
) {
  throw new Error("PITR receipt is invalid or belongs to another release");
}
if (process.env.CONFIRM_PITR_UNDO !== sourceReceipt.undoBookmark) {
  throw new Error(`Set CONFIRM_PITR_UNDO=${sourceReceipt.undoBookmark} after two-person review`);
}
const output = options.get("output") ?? `${sourceReceiptPath}.undo.json`;
await scheduleAndRestart({
  output,
  targetBookmark: sourceReceipt.undoBookmark,
  receipt: {
    schemaVersion: 1,
    command: "pitr-undo",
    siteOrigin: site.origin,
    releaseSha,
    sourceReceipt: sourceReceiptPath,
    targetBookmark: sourceReceipt.undoBookmark,
  },
});

async function scheduleAndRestart(input) {
  const reservationPath = `${input.output}.pending`;
  const existing = await readOperationFile(input.output, input.receipt, { allowEmpty: true });
  const legacyEmpty = existing === EMPTY_RECEIPT;
  let receipt = legacyEmpty ? null : existing;
  const reservation = await readOperationFile(reservationPath, input.receipt);
  if (reservation === null && existing === null) assertPlanFresh(input);
  // A retry with a different --output must not lose the original reservation.
  const source = input.receipt.sourcePlan ?? input.receipt.sourceReceipt;
  const outputRecord = { ...input.receipt, output: resolve(input.output) };
  const recordPath = `${source}.operation.json`;
  if (
    (await readOperationFile(recordPath, outputRecord)) === null &&
    !(await publishPrivateJson(recordPath, outputRecord)) &&
    (await readOperationFile(recordPath, outputRecord)) === null
  ) {
    throw new Error("PITR output record disappeared during reservation");
  }

  if (receipt !== null) assertUndoBookmark(receipt);
  if (receipt?.completedAt) {
    if (reservation !== null) await removeIfPresent(reservationPath);
    console.log(`PITR already completed. Keep ${input.output} for undo.`);
    return;
  }

  // A failed read must not look like a schedule request with an unknown outcome.
  const health = await readHealth();
  let status = await readRecoveryStatus(health);
  const expected = receipt ??
    reservation ?? {
      eventId: input.expectedEventId ?? status.eventId,
      revision: input.expectedRevision ?? status.revision,
      currentBookmark: input.expectedCurrentBookmark ?? status.currentBookmark,
    };
  if (
    !EVENT_ID_PATTERN.test(expected.eventId ?? "") ||
    !Number.isSafeInteger(expected.revision) ||
    (receipt === null && !BOOKMARK_PATTERN.test(expected.currentBookmark ?? "")) ||
    (input.expectedEventId !== undefined &&
      (expected.eventId !== input.expectedEventId ||
        expected.revision !== input.expectedRevision ||
        (receipt === null && expected.currentBookmark !== input.expectedCurrentBookmark)))
  ) {
    throw new Error("PITR receipt or reservation does not match the confirmed state");
  }

  if (status.recoveryPending) {
    assertMatchingPending(status, input, expected, receipt);
  } else if (receipt === null) {
    if (reservation !== null || legacyEmpty) {
      throw new Error(
        "PITR outcome unknown: reservation exists without a pending recovery or receipt. GameState may already have restarted. Do not schedule again. Automatic undo is unavailable.",
      );
    }
    if (
      !matchesExpectedState(status, expected) ||
      status.currentBookmark !== expected.currentBookmark
    ) {
      throw new Error("GameState changed after PITR confirmation");
    }
  }

  if (reservation === null && existing === null) {
    // Claim the output after preflight, before scheduling or adopting a pending restore.
    const intent = { ...input.receipt, ...expected };
    if (!(await publishPrivateJson(reservationPath, intent))) {
      throw new Error(
        "Another PITR invocation reserved this output. Resume with the same --output.",
      );
    }
    // A concurrent invocation could have finished and removed its reservation during preflight.
    try {
      if ((await readOperationFile(input.output, input.receipt)) !== null) {
        throw new Error("A PITR receipt appeared during preflight. Resume with the same --output.");
      }
      if (!status.recoveryPending) assertPlanFresh(input);
    } catch (error) {
      await removeIfPresent(reservationPath);
      throw error;
    }
    console.log(`PITR receipt path: ${input.output}. Use the same --output to resume.`);
  }

  if (!status.recoveryPending && receipt === null) {
    let scheduled;
    try {
      scheduled = (
        await request("/admin/api/recovery/schedule", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            targetBookmark: input.targetBookmark,
            currentBookmark: expected.currentBookmark,
            expectedRevision: expected.revision,
          }),
        })
      ).data;
    } catch (error) {
      status = await readRecoveryStatus(await readHealth());
      if (!status.recoveryPending) {
        throw new Error(
          "PITR outcome unknown after schedule. Preserve the reservation and do not schedule again.",
          { cause: error },
        );
      }
      assertMatchingPending(status, input, expected, receipt);
    }
    if (!status.recoveryPending) {
      if (
        !scheduled ||
        !matchesExpectedState(scheduled, expected) ||
        scheduled.targetBookmark !== input.targetBookmark ||
        !BOOKMARK_PATTERN.test(scheduled.undoBookmark ?? "")
      ) {
        throw new Error("PITR scheduling did not return a usable undo bookmark");
      }
      status = { ...status, recoveryPending: true, pendingUndoBookmark: scheduled.undoBookmark };
    }
  }

  if (receipt === null) {
    const scheduledReceipt = {
      ...input.receipt,
      eventId: expected.eventId,
      revision: expected.revision,
      undoBookmark: status.pendingUndoBookmark,
      scheduledAt: new Date().toISOString(),
    };
    assertUndoBookmark(scheduledReceipt);
    // Old CLIs reserved a zero-byte output. Only a matching remote reservation
    // can supply its undo bookmark. Never overwrite a nonempty receipt.
    const replace =
      legacyEmpty &&
      (await readOperationFile(input.output, input.receipt, { allowEmpty: true })) ===
        EMPTY_RECEIPT;
    if (await publishPrivateJson(input.output, scheduledReceipt, { replace })) {
      receipt = scheduledReceipt;
    } else {
      receipt = await readOperationFile(input.output, input.receipt);
      if (
        receipt?.undoBookmark !== scheduledReceipt.undoBookmark ||
        !matchesExpectedState(receipt, expected)
      ) {
        throw new Error("PITR receipt does not match the pending recovery");
      }
    }
  }

  if (receipt.completedAt) return;
  if (status.recoveryPending) {
    // Another invocation may have published the receipt just before this one read it.
    await syncDirectory(dirname(input.output));
    console.log(`Undo bookmark saved in ${input.output}; restarting GameState.`);
    try {
      await request("/admin/api/recovery/restart", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetBookmark: input.targetBookmark }),
      });
    } catch (error) {
      console.log(
        `Restart request ended: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const deadline = Date.now() + 60_000;
  let restored = status.recoveryPending ? null : health;
  while (restored === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    try {
      const candidate = await readHealth();
      if (!candidate.recoveryPending) {
        restored = candidate;
        break;
      }
    } catch {
      // The Durable Object and its WebSockets are restarting.
    }
  }
  if (restored === null) {
    throw new Error(`GameState did not become ready after PITR. Keep receipt ${input.output}`);
  }
  await publishPrivateJson(
    input.output,
    {
      ...receipt,
      completedAt: new Date().toISOString(),
      restoredEventId: restored.eventId,
      restoredRevision: restored.revision,
    },
    { replace: true },
  );
  await removeIfPresent(reservationPath);
  console.log(
    `PITR completed at event ${restored.eventId}, revision ${restored.revision}. Keep ${input.output} for undo.`,
  );
}

function assertPlanFresh(input) {
  if (input.planExpiresAt !== undefined && Date.now() > input.planExpiresAt) {
    throw new Error("PITR plan is older than 15 minutes; prepare a new plan to schedule recovery");
  }
}

function assertUndoBookmark(receipt) {
  if (!BOOKMARK_PATTERN.test(receipt.undoBookmark ?? "")) {
    throw new Error("PITR receipt does not contain a usable undo bookmark");
  }
}

function matchesExpectedState(status, expected) {
  return status.eventId === expected.eventId && status.revision === expected.revision;
}

function assertMatchingPending(status, input, expected, receipt) {
  if (
    !matchesExpectedState(status, expected) ||
    status.pendingTargetBookmark !== input.targetBookmark ||
    (receipt !== null && status.pendingUndoBookmark !== receipt.undoBookmark)
  ) {
    throw new Error("Pending PITR recovery does not match this operation");
  }
}

async function assertPrivateFile(path, label) {
  const fileStats = await stat(path);
  if (!fileStats.isFile() || (fileStats.mode & 0o077) !== 0) {
    throw new Error(`${label} must be a regular file with mode 600`);
  }
}

async function readPrivateJson(path, label) {
  await assertPrivateFile(path, label);
  return JSON.parse(await readFile(path, "utf8"));
}

async function readOperationFile(path, operation, { allowEmpty = false } = {}) {
  try {
    await assertPrivateFile(path, "PITR receipt or reservation");
    const contents = await readFile(path, "utf8");
    if (allowEmpty && contents.length === 0) return EMPTY_RECEIPT;
    const record = JSON.parse(contents);
    if (
      record === null ||
      !Object.entries(operation).every(([key, value]) => record[key] === value)
    ) {
      throw new Error(`PITR output belongs to a different operation: ${path}`);
    }
    return record;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function createPrivateJson(path, value) {
  if (!(await publishPrivateJson(path, value)))
    throw new Error(`PITR output already exists: ${path}`);
}

async function publishPrivateJson(path, value, { replace = false } = {}) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (replace) {
      await rename(temporary, path);
    } else {
      // Publish an initial record only if no other invocation owns this path.
      try {
        await link(temporary, path);
      } catch (error) {
        if (error?.code === "EEXIST") return false;
        throw error;
      }
    }
    await syncDirectory(directory);
    return true;
  } finally {
    await removeIfPresent(temporary);
  }
}

async function syncDirectory(path) {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function removeIfPresent(path) {
  try {
    await unlink(path);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}
