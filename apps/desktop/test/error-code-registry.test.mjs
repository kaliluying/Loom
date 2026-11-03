import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ErrorCodes } from "@pi-desktop/shared";

/**
 * Keeps the three places an error code lives from drifting apart:
 * `ErrorCodes` (source of truth) and the 08-error-codes spec.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (relative) => readFileSync(join(root, relative), "utf8");

const errorCodesDoc = read("docs/spec/03-runtime/08-error-codes.md");
const documented = new Set(
  [...errorCodesDoc.matchAll(/`([A-Z][A-Z0-9_]{3,})`/g)].map((m) => m[1]),
);

test("every registered error code is documented in 08-error-codes.md", () => {
  const missing = Object.keys(ErrorCodes).filter((code) => !documented.has(code));
  assert.deepEqual(missing, []);
});
