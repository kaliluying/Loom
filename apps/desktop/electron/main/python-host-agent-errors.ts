export function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as { code?: unknown; errorCode?: unknown };
  return typeof candidate.errorCode === "string"
    ? candidate.errorCode
    : typeof candidate.code === "string"
      ? candidate.code
      : undefined;
}

export function grpcToolError(error: unknown): { errorCode: string; content: string } {
  if (!error || typeof error !== "object") {
    return { errorCode: "TOOL_FAILED", content: "Workspace tool failed" };
  }
  const value = error as { code?: unknown; details?: unknown };
  const details = typeof value.details === "string" ? value.details : "";
  const code = value.code === 7 ? "PERMISSION_DENIED"
    : value.code === 9 && details === "TURN_CANCELLED" ? "TOOL_TURN_CANCELLED"
      : value.code === 9 && details === "LEASE_EXPIRED" ? "TOOL_LEASE_EXPIRED"
        : value.code === 9 && details === "TURN_INTERRUPTED" ? "TOOL_TURN_INTERRUPTED"
          : value.code === 9 && details === "TURN_LEASE" ? "TOOL_LEASE_INVALID"
            : value.code === 9 && details === "RUNTIME_GENERATION" ? "TOOL_RUNTIME_REPLACED"
              : value.code === 9 && details === "TURN_OWNER" ? "TOOL_TURN_OWNER_INVALID"
                : value.code === 9 ? "TOOL_TURN_INVALID"
                  : value.code === 6 ? "TOOL_IDEMPOTENCY_CONFLICT"
                    : value.code === 5 ? "TOOL_NOT_FOUND"
                      : value.code === 3 ? "INVALID_ARGUMENT"
                        : "TOOL_FAILED";
  const prefixed = /^([A-Z][A-Z0-9_]+):\s*(.*)$/.exec(details);
  return {
    errorCode: prefixed?.[1] ?? code,
    content: prefixed?.[2] || details || "Workspace tool failed",
  };
}
