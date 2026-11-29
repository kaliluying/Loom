import { describe, expect, it } from "vitest";
import { escapeHtml } from "./html-escape.js";

describe("escapeHtml", () => {
  it("escapes markup and quotes", () => {
    expect(escapeHtml(`a<b>&"c`)).toBe("a&lt;b&gt;&amp;&quot;c");
    // Single quotes stay. Callers wrap attributes in double quotes.
    expect(escapeHtml("Tom's")).toBe("Tom's");
  });
});
