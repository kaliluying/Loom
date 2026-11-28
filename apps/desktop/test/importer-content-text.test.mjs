import assert from "node:assert/strict";
import test from "node:test";
import { importerContentText } from "../electron/main/importers/content-text.ts";

test("importer text keeps a string and joins text blocks", () => {
  assert.equal(importerContentText("hello"), "hello");
  assert.equal(
    importerContentText([
      { type: "text", text: "a" },
      { type: "tool", text: "skip" },
      { type: "text", text: "b" },
    ]),
    "a\nb",
  );
  assert.equal(importerContentText(undefined), "");
});
