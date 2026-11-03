/**
 * What an inline visualization card shows for a reference: a live frame URL
 * or the reason it is unavailable.
 */
import {
  genUiUrl,
  isGenUiSessionId,
  type GenUiErrorCode,
  type GenUiReference,
} from "@pi-desktop/shared";

export type GenUiUnavailableReason = "outside" | GenUiErrorCode;

export type GenUiCardSource =
  | { kind: "live"; url: string }
  | { kind: "unavailable"; reason: GenUiUnavailableReason };

/** The session that renders the message; see `genUiCardSource`. */
export type GenUiOwner = { sessionId: string };

/**
 * The reference path must still name a file under a visualization directory,
 * but the card always loads the owning session's copy: a forked session gets
 * its own copies (with rewritten paths), and a path naming another session
 * must never reach another session's files.
 */
export function genUiCardSource(reference: GenUiReference, owner: GenUiOwner): GenUiCardSource {
  if (!reference.location || !isGenUiSessionId(owner.sessionId)) {
    return { kind: "unavailable", reason: "outside" };
  }
  return { kind: "live", url: genUiUrl({ sessionId: owner.sessionId, fileName: reference.location.fileName }) };
}

const REASON_KEYS = {
  outside: "chat.genUi.unavailableOutside",
  "not-found": "chat.genUi.unavailableNotFound",
  "too-large": "chat.genUi.unavailableTooLarge",
  "not-fragment": "chat.genUi.unavailableNotFragment",
  "runtime-unavailable": "chat.genUi.unavailableRuntime",
} as const satisfies Record<GenUiUnavailableReason, string>;

/** i18n key of the reason line under an unavailable card. */
export function genUiUnavailableReasonKey(reason: GenUiUnavailableReason): (typeof REASON_KEYS)[GenUiUnavailableReason] {
  return REASON_KEYS[reason];
}
