import type { AssistantActivityItem } from "./assistant-turns";

/** A settled ordinary group stays open up to this many visible rows. */
export const ACTIVITY_GROUP_AUTO_OPEN_MAX_ITEMS = 4;

/** Completed reasoning blocks exceeding either threshold fold by default. */
export const THINKING_FOLD_CHAR_THRESHOLD = 400;
export const THINKING_FOLD_LINE_THRESHOLD = 6;

/**
 * Whether a completed reasoning block is long enough to fold by default so
 * `flat` mode and expanded turn processes stay scannable.
 */
export function isLongThinkingText(text: string): boolean {
  if (!text) return false;
  if (text.length > THINKING_FOLD_CHAR_THRESHOLD) return true;
  const normalized = text.replace(/\r\n?/g, "\n").trimEnd();
  if (!normalized) return false;
  let lines = 1;
  for (let index = 0; index < normalized.length; index += 1) {
    if (normalized.charCodeAt(index) === 10) {
      lines += 1;
      if (lines > THINKING_FOLD_LINE_THRESHOLD) return true;
    }
  }
  return false;
}

/**
 * Default open state for a single ThinkingRow.
 *
 * Live reasoning (or any thinking inside a still-active turn) stays open so
 * the reader can follow the stream; once settled, short thoughts stay open
 * while long reasoning folds behind its toggle header.
 */
export function thinkingRowStartsOpen({
  autoOpen,
  streaming,
  active = false,
  text,
}: {
  autoOpen: boolean;
  streaming: boolean;
  active?: boolean;
  text: string;
}): boolean {
  if (!autoOpen) return false;
  if (streaming || active) return true;
  return !isLongThinkingText(text);
}

/** Single-line excerpt shown in a folded ThinkingRow header. */
export function thinkingPreviewExcerpt(text: string, maxChars = 120): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Whether a rendered activity group starts open.
 *
 * Folding is decided once per state, not per row: work the turn still owns stays
 * visible, reader-requested reasoning stays visible, and only a settled group of
 * plain tool rows falls back to the small-group rule. Explicit user choices are
 * applied on top of this default and are never derived from it.
 */
export function activityGroupStartsOpen(
  visibleItems: readonly AssistantActivityItem[],
  state: {
    /** Task fan-out is its own topology and keeps its released open default. */
    subagentTopology: boolean;
    /** The assistant turn is still running. */
    turnActive: boolean;
    /** This group still owns live work, including running delegations. */
    groupActive: boolean;
  },
): boolean {
  // `visibleItems` already excludes reasoning hidden by the preference, so a
  // remaining Thinking row is content the reader asked to see. Folding it away
  // would make `Show thinking` look broken.
  const visibleReasoning = visibleItems.some((item) => item.kind === "thinking");
  return (
    state.subagentTopology ||
    state.turnActive ||
    state.groupActive ||
    visibleReasoning ||
    visibleItems.length <= ACTIVITY_GROUP_AUTO_OPEN_MAX_ITEMS
  );
}
