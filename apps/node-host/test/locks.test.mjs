import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireFileLock } from "../dist/locks.js";

test("Linux locks use inherited descriptors and survive helper exit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nh-lock-descriptor-"));
  const helper = join(dir, "descriptor-helper.sh");
  writeFileSync(helper, '#!/bin/sh\n[ "$#" = 2 ] && [ "$1" = "-n" ] && [ "$2" = "3" ] || exit 42\nprintf descriptor >&3\n', { mode: 0o755 });
  try {
    const lock = await acquireFileLock(join(dir, "probe.lock"), { linuxHelperCommand: helper });
    assert.equal(readFileSync(join(dir, "probe.lock"), "utf8"), "descriptor");
    await lock.release();
    await lock.release();
    await assert.rejects(acquireFileLock(join(dir, "missing.lock"), {
      linuxHelperCommand: join(dir, "missing-helper"),
    }), { code: "ENOENT" });
    if (process.platform !== "linux") return;
    const firstPath = join(dir, "first.lock");
    const first = await acquireFileLock(firstPath);
    let second;
    try {
      second = await acquireFileLock(join(dir, "second.lock"));
      await assert.rejects(acquireFileLock(firstPath), /Unable to acquire lockfile/);
    } finally {
      await second?.release();
      await first.release();
    }
    const reacquired = await acquireFileLock(firstPath);
    await reacquired.release();
    assert.equal(existsSync(join(process.cwd(), "3")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
