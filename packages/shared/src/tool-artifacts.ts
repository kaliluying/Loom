export const TOOL_ARTIFACT_CHUNK_MAX_BYTES = 65_536;
export const TOOL_ARTIFACT_PREVIEW_MAX_BYTES = 8_192;

export type ToolArtifactMetadata = {
  id: string;
  sessionId: string;
  size: number;
  sha256: string;
  mediaType: string;
};

export type ToolArtifactReadInput = {
  sessionId: string;
  artifactId: string;
  offset: number;
  length: number;
};

export type ToolArtifactReadResult = {
  artifact: ToolArtifactMetadata;
  offset: number;
  dataBase64: string;
  eof: boolean;
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 &&
    value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value);
}

function byteOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isToolArtifactMetadata(value: unknown): value is ToolArtifactMetadata {
  const item = record(value);
  return !!item && identifier(item.id) && identifier(item.sessionId) &&
    byteOffset(item.size) && typeof item.sha256 === "string" &&
    /^[a-fA-F0-9]{64}$/.test(item.sha256) &&
    typeof item.mediaType === "string" && item.mediaType.length <= 256 &&
    /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(?:[ \t]*;[^\r\n\u0000-\u001f]*)?$/.test(item.mediaType);
}

export function isToolArtifactReadInput(value: unknown): value is ToolArtifactReadInput {
  const input = record(value);
  return !!input && identifier(input.sessionId) && identifier(input.artifactId) &&
    byteOffset(input.offset) && byteOffset(input.length) &&
    input.length > 0 && input.length <= TOOL_ARTIFACT_CHUNK_MAX_BYTES;
}

/** Validate the response against the requested scope and byte window before decoding. */
export function isToolArtifactReadResult(
  value: unknown,
  input: ToolArtifactReadInput,
): value is ToolArtifactReadResult {
  const result = record(value);
  if (!result || !isToolArtifactMetadata(result.artifact) ||
    result.artifact.id !== input.artifactId ||
    result.artifact.sessionId !== input.sessionId ||
    result.offset !== input.offset || typeof result.eof !== "boolean" ||
    typeof result.dataBase64 !== "string" ||
    result.dataBase64.length > Math.ceil(input.length / 3) * 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(result.dataBase64)) {
    return false;
  }
  const padding = result.dataBase64.endsWith("==") ? 2 : result.dataBase64.endsWith("=") ? 1 : 0;
  const bytes = result.dataBase64.length / 4 * 3 - padding;
  const end = input.offset + bytes;
  return bytes <= input.length && end <= result.artifact.size &&
    result.eof === (end === result.artifact.size) && (bytes > 0 || result.eof);
}
