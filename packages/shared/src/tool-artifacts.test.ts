import { describe, expect, it } from "vitest";
import { IPC, IPC_WHITELIST } from "./protocol.js";
import {
  isToolArtifactMetadata,
  isToolArtifactReadInput,
  isToolArtifactReadResult,
} from "./tool-artifacts.js";

const artifact = {
  id: "artifact-a", sessionId: "message-session", size: 3,
  sha256: "a".repeat(64), mediaType: "text/plain; charset=utf-8",
};
const input = { sessionId: artifact.sessionId, artifactId: artifact.id, offset: 0, length: 65_536 };
const response = { artifact, offset: 0, dataBase64: "YWJj", eof: true };

describe("tool artifact IPC contract", () => {
  it("exposes only the additive preload channel", () => {
    expect(IPC.invoke.toolReadArtifact).toBe("pi-desktop/tool/readArtifact");
    expect(IPC_WHITELIST.has(IPC.invoke.toolReadArtifact)).toBe(true);
  });

  it("rejects malformed metadata before it can become a retrieval capability", () => {
    expect(isToolArtifactMetadata(artifact)).toBe(true);
    for (const invalid of [
      null, [], { ...artifact, id: "" }, { ...artifact, sessionId: " " },
      { ...artifact, id: "a\nb" }, { ...artifact, sessionId: 42 },
      { ...artifact, size: -1 }, { ...artifact, size: 0.5 },
      { ...artifact, size: Number.MAX_SAFE_INTEGER + 1 },
      { ...artifact, sha256: "bad" }, { ...artifact, mediaType: "text/html\n" },
      { ...artifact, mediaType: "" },
    ]) expect(isToolArtifactMetadata(invalid)).toBe(false);
  });

  it("accepts only safe nonnegative offsets and reads up to 65536 bytes", () => {
    expect(isToolArtifactReadInput(input)).toBe(true);
    for (const invalid of [
      { ...input, length: 65_537 }, { ...input, length: 0 },
      { ...input, offset: -1 }, { ...input, offset: Infinity },
      { ...input, length: 1.5 }, { ...input, artifactId: "" },
      { ...input, sessionId: null },
    ]) expect(isToolArtifactReadInput(invalid)).toBe(false);
  });

  it("rejects cross-session, wrong-offset, oversized and non-progressing responses", () => {
    expect(isToolArtifactReadResult(response, input)).toBe(true);
    for (const invalid of [
      { ...response, artifact: { ...artifact, sessionId: "active-session" } },
      { ...response, artifact: { ...artifact, id: "other" } },
      { ...response, offset: 1 }, { ...response, dataBase64: "<html>" },
      { ...response, dataBase64: "YWJjZA==" },
      { ...response, dataBase64: "a".repeat(87_388) },
      { ...response, eof: false },
      { ...response, dataBase64: "", eof: false },
      { ...response, artifact: { ...artifact, size: 0 }, dataBase64: "YQ==" },
    ]) expect(isToolArtifactReadResult(invalid, input)).toBe(false);
    expect(isToolArtifactReadResult({
      ...response, artifact: { ...artifact, size: 0 }, dataBase64: "",
    }, input)).toBe(true);
    expect(isToolArtifactReadResult(response, { ...input, length: 2 })).toBe(false);
  });
});
