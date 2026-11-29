import { describe, expect, it } from "vitest";
import { hostContentBlockText, withoutInlineBinary } from "./tool-result-blocks.js";

describe("tool result blocks", () => {
  it("keeps embedded text and names a resource link", () => {
    expect(hostContentBlockText({ type: "text", text: "body" })).toBe("body");
    expect(
      hostContentBlockText({
        type: "resource",
        resource: { text: "file" },
      }),
    ).toBe("file");
    expect(
      hostContentBlockText({
        type: "resource_link",
        name: "notes",
        uri: "file://notes.md",
      }),
    ).toBe("[resource link] notes: file://notes.md");
    expect(hostContentBlockText({ type: "image", data: "abc" })).toBeUndefined();
  });

  it("strips inline image bytes and resource blobs", () => {
    expect(
      withoutInlineBinary({
        type: "image",
        data: "abc",
        mimeType: "image/png",
      }),
    ).toEqual({ type: "image", mimeType: "image/png" });
    expect(
      withoutInlineBinary({
        type: "resource",
        resource: { uri: "file://a", blob: "zzz", text: "keep" },
      }),
    ).toEqual({
      type: "resource",
      resource: { uri: "file://a", text: "keep" },
    });
  });
});
