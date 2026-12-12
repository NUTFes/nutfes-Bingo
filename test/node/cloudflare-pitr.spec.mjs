import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../scripts/cloudflare-pitr.mjs", import.meta.url));
const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
  encoding: "utf8",
}).trim();
const releaseSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const siteOrigin = "https://pitr.example.test";
const targetBookmark = "target-bookmark-0001";
const undoBookmark = "undo-bookmark-000001";
const currentBookmark = "current-bookmark-001";

// Run the real CLI in another process so a crash can leave its on-disk state as-is.
const mockFetch = `
import { readFileSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
if (process.env.PITR_TEST_CRASH === "completion") {
  fs.rename = async () => { throw new Error("Simulated completion write failure"); };
  syncBuiltinESMExports();
}
globalThis.fetch = async (url, init) => {
  if (url.origin !== ${JSON.stringify(siteOrigin)}) throw new Error("Unexpected origin");
  const state = JSON.parse(readFileSync("remote.json", "utf8"));
  const status = { eventId: "initial", revision: state.revision, recoveryPending: state.pending };
  switch (url.pathname) {
    case "/api/ready":
      return Response.json({ ...status, status: "ok", releaseSha: ${JSON.stringify(releaseSha)} });
    case "/admin/api/recovery":
      if (process.env.PITR_TEST_CRASH === "status") return new Response(null, { status: 503 });
      return Response.json({ data: { ...status,
        currentBookmark: ${JSON.stringify(currentBookmark)},
        pitrEarliestAt: "2026-01-01T00:00:00Z",
        pendingTargetBookmark: state.target,
        pendingUndoBookmark: ${JSON.stringify(undoBookmark)},
      } });
    case "/admin/api/recovery/schedule": {
      const { targetBookmark, currentBookmark, expectedRevision } = JSON.parse(init.body);
      if (state.pending || currentBookmark !== ${JSON.stringify(currentBookmark)} ||
          expectedRevision !== state.revision) throw new Error("Invalid schedule");
      writeFileSync("remote.json", JSON.stringify({
        ...state, pending: true, target: targetBookmark, schedules: state.schedules + 1,
      }));
      if (process.env.PITR_TEST_CRASH === "schedule") process.exit(70);
      return Response.json({ data: { ...status, targetBookmark, undoBookmark: ${JSON.stringify(undoBookmark)} } });
    }
    case "/admin/api/recovery/restart": {
      const receipt = JSON.parse(readFileSync("output.json", "utf8"));
      if (!state.pending || JSON.parse(init.body).targetBookmark !== state.target ||
          receipt.undoBookmark !== ${JSON.stringify(undoBookmark)}) throw new Error("Invalid restart");
      writeFileSync("remote.json", JSON.stringify({
        ...state, pending: false, revision: 1, restarts: state.restarts + 1,
      }));
      if (process.env.PITR_TEST_CRASH === "restart") process.exit(71);
      return Response.json({});
    }
    default:
      throw new Error("Unexpected URL " + url);
  }
};
`;

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "bingo-pitr-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (file, data) => writeFileSync(join(cwd, file), data, { mode: 0o600 });
  const json = (file) => JSON.parse(readFileSync(join(cwd, file), "utf8"));
  const identity = { schemaVersion: 1, siteOrigin, releaseSha };
  const plan = (age) =>
    write(
      "plan.json",
      JSON.stringify({
        ...identity,
        command: "pitr-plan",
        eventId: "initial",
        revision: 2,
        currentBookmark,
        targetBookmark,
        preparedAt: new Date(Date.now() - age).toISOString(),
      }),
    );
  write("mock.mjs", mockFetch);
  write("cloudflare.production.env", `CLOUDFLARE_PRODUCTION_SITE_URL=${siteOrigin}\n`);
  write("access.jwt", "local-test-jwt");
  write("remote.json", JSON.stringify({ pending: false, revision: 2, schedules: 0, restarts: 0 }));
  write(
    "source.json",
    JSON.stringify({ ...identity, command: "pitr-restore", undoBookmark: targetBookmark }),
  );
  plan(0);

  return {
    cwd,
    json,
    write,
    expirePlan: () => plan(16 * 60 * 1_000),
    run(command, crash = "", output = "output.json") {
      const source = command === "restore" ? ["--plan", "plan.json"] : ["--receipt", "source.json"];
      return spawnSync(
        process.execPath,
        [
          "--import",
          "./mock.mjs",
          script,
          command,
          ...source,
          "--access-jwt-file",
          "access.jwt",
          "--output",
          output,
        ],
        {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_DIR: gitDir,
            CLOUDFLARE_PRODUCTION_SITE_URL: siteOrigin,
            CONFIRM_PITR: targetBookmark,
            CONFIRM_PITR_UNDO: targetBookmark,
            PITR_TEST_CRASH: crash,
          },
        },
      );
    },
  };
}

const posix = { skip: process.platform === "win32" };

for (const command of ["restore", "undo"]) {
  test(`${command} retries a failed status check before scheduling`, posix, (t) => {
    const fixture = setup(t);
    const failed = fixture.run(command, "status");
    assert.match(failed.stderr, /returned 503/);
    assert.equal(fixture.json("remote.json").schedules, 0);
    assert.throws(() => fixture.json("output.json.pending"), { code: "ENOENT" });
    const retry = fixture.run(command);
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(fixture.json("remote.json").schedules, 1);
    assert.equal(fixture.json("remote.json").restarts, 1);
  });

  test(
    `${command} recovers a legacy empty receipt only with a matching reservation`,
    posix,
    (t) => {
      const fixture = setup(t);
      fixture.write("output.json", "");
      const remote = fixture.json("remote.json");
      assert.match(fixture.run(command).stderr, /outcome unknown/);
      assert.deepEqual(fixture.json("remote.json"), remote);
      const pending = { ...remote, pending: true, schedules: 1, target: "another-bookmark-001" };
      fixture.write("remote.json", JSON.stringify(pending));
      assert.match(fixture.run(command).stderr, /does not match/);
      assert.deepEqual(fixture.json("remote.json"), pending);
      assert.equal(statSync(join(fixture.cwd, "output.json")).size, 0);
      fixture.write("remote.json", JSON.stringify({ ...pending, target: targetBookmark }));
      fixture.expirePlan();
      const result = fixture.run(command);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fixture.json("output.json").undoBookmark, undoBookmark);
      assert.equal(fixture.json("remote.json").schedules, 1);
      assert.equal(fixture.json("remote.json").restarts, 1);
    },
  );
}

test("never replaces a corrupt nonempty receipt", posix, (t) => {
  const fixture = setup(t);
  const pending = {
    ...fixture.json("remote.json"),
    pending: true,
    schedules: 1,
    target: targetBookmark,
  };
  fixture.write("remote.json", JSON.stringify(pending));
  fixture.write("output.json", "{");
  assert.notEqual(fixture.run("restore").status, 0);
  assert.equal(readFileSync(join(fixture.cwd, "output.json"), "utf8"), "{");
  assert.deepEqual(fixture.json("remote.json"), pending);
});

test("an expired plan resumes an existing reservation without scheduling twice", posix, (t) => {
  const fixture = setup(t);
  assert.equal(fixture.run("restore", "schedule").status, 70);
  assert.equal(fixture.json("output.json.pending").targetBookmark, targetBookmark);
  fixture.expirePlan();
  const result = fixture.run("restore");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fixture.json("output.json").undoBookmark, undoBookmark);
  assert.equal(fixture.json("output.json").restoredRevision, 1);
  assert.equal(statSync(join(fixture.cwd, "output.json")).mode & 0o777, 0o600);
  assert.throws(() => fixture.json("output.json.pending"), { code: "ENOENT" });
  assert.equal(fixture.json("remote.json").schedules, 1);
  assert.equal(fixture.json("remote.json").restarts, 1);
});

test("undo resumes after restart and preserves its undo bookmark", posix, (t) => {
  const fixture = setup(t);
  assert.equal(fixture.run("undo", "restart").status, 71);
  const pending = fixture.json("output.json");
  assert.equal(pending.undoBookmark, undoBookmark);
  assert.equal(pending.completedAt, undefined);
  const failedCompletion = fixture.run("undo", "completion");
  assert.notEqual(failedCompletion.status, 0);
  assert.match(failedCompletion.stderr, /Simulated completion write failure/);
  assert.deepEqual(fixture.json("output.json"), pending);
  const result = fixture.run("undo");
  assert.equal(result.status, 0, result.stderr);
  const { completedAt, restoredEventId, restoredRevision, ...receipt } =
    fixture.json("output.json");
  assert.ok(completedAt);
  assert.equal(restoredEventId, "initial");
  assert.equal(restoredRevision, 1);
  assert.deepEqual(receipt, pending);
  assert.equal(fixture.run("undo").status, 0);
  assert.equal(fixture.json("remote.json").schedules, 1);
  assert.equal(fixture.json("remote.json").restarts, 1);
});

test("an expired plan cannot reserve or schedule a new restore", posix, (t) => {
  const fixture = setup(t);
  fixture.expirePlan();
  const result = fixture.run("restore");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /older than 15 minutes/);
  assert.throws(() => fixture.json("output.json.pending"), { code: "ENOENT" });
  assert.equal(fixture.json("remote.json").schedules, 0);
});

for (const revision of [1, 2]) {
  test(`fails closed after an unobserved restart at revision ${revision}`, posix, (t) => {
    const fixture = setup(t);
    assert.equal(fixture.run("restore", "schedule").status, 70);
    const state = { ...fixture.json("remote.json"), pending: false, restarts: 1, revision };
    writeFileSync(join(fixture.cwd, "remote.json"), JSON.stringify(state));
    const result = fixture.run("restore");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /PITR outcome unknown/);
    const changedOutput = fixture.run("restore", "", "another.json");
    assert.notEqual(changedOutput.status, 0);
    assert.match(changedOutput.stderr, /different operation/);
    assert.deepEqual(fixture.json("remote.json"), state);
    assert.throws(() => fixture.json("output.json"), { code: "ENOENT" });
    assert.equal(fixture.json("output.json.pending").targetBookmark, targetBookmark);
  });
}
