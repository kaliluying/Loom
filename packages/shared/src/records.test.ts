import { describe, expect, it } from "vitest";
import { asRecord, isRecord } from "./records.js";

describe("asRecord", () => {
  it("keeps plain objects and rejects arrays and scalars", () => {
    expect(asRecord({ a: 1 })).toEqual({ a: 1 });
    expect(asRecord([])).toBeNull();
    expect(asRecord(null)).toBeNull();
    expect(asRecord("x")).toBeNull();
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord([])).toBe(false);
  });
});
