import type { SessionCapabilities, SessionSummary } from "@pi-desktop/shared";

/** Native sessions may withhold capabilities; omitted values keep legacy behavior. */
export function sessionAllows(
  session: Partial<Pick<SessionSummary, "id" | "source" | "capabilities">> | undefined,
  capability: keyof SessionCapabilities,
): boolean {
  return session?.capabilities?.[capability] !== false;
}
