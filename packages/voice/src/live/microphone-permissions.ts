import type { BrowserWindow, Session, WebContents } from "electron";
import { GEN_UI_SCHEME } from "@pi-desktop/shared";
import { liveOwnerFromWebContents, type LiveRendererTarget } from "./owner.js";
import type { LiveOwner } from "./call-service-internals.js";

type PermissionDecision = {
  permission: string;
  ownerValid: boolean;
  leaseActive: boolean;
  requestKind: "request" | "check";
  mediaTypes?: readonly string[];
  mediaType?: string;
};

export function allowsLiveMicrophonePermission(input: PermissionDecision): boolean {
  if (input.permission !== "media" || !input.ownerValid || !input.leaseActive) return false;
  if (input.requestKind === "request") {
    return Boolean(input.mediaTypes?.length) && input.mediaTypes?.every((type) => type === "audio") === true;
  }
  return input.mediaType === "audio" || input.mediaType === "unknown";
}

const GEN_UI_PREFIX = `${GEN_UI_SCHEME}:`;

/**
 * Visualization frames (ADR gen-ui-inline-visualization) run model-written
 * code in this same session. They get no permission at all — not even the
 * ones this handler otherwise leaves to the platform default. The frame is
 * sandboxed without `allow-same-origin`, so its origin may read as "null";
 * the frame URL still carries the scheme, so both are checked.
 */
export function isGenUiPermissionRequester(...urls: ReadonlyArray<string | undefined>): boolean {
  return urls.some((url) => typeof url === "string" && url.toLowerCase().startsWith(GEN_UI_PREFIX));
}

export function installLiveMicrophonePermissionHandlers(input: {
  targetSession: Session;
  getMainWindow: () => BrowserWindow | null;
  rendererTarget: LiveRendererTarget;
  hasReservation: (owner: LiveOwner) => boolean;
  otherPermissions?: {
    request?: NonNullable<Parameters<Session["setPermissionRequestHandler"]>[0]>;
    check?: NonNullable<Parameters<Session["setPermissionCheckHandler"]>[0]>;
  };
}): () => void {
  const { targetSession, otherPermissions } = input;
  let mediaPolicy: Pick<typeof input, "getMainWindow" | "rendererTarget" | "hasReservation"> | null = {
    getMainWindow: input.getMainWindow,
    rendererTarget: input.rendererTarget,
    hasReservation: input.hasReservation,
  };
  targetSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (!details.isMainFrame || isGenUiPermissionRequester(details.requestingUrl)) {
      callback(false);
      return;
    }
    if (permission !== "media") {
      if (otherPermissions?.request) otherPermissions.request(contents, permission, callback, details);
      else callback(false);
      return;
    }
    const policy = mediaPolicy;
    const owner = policy && requestOwner(policy.getMainWindow(), contents, details.requestingUrl, details.isMainFrame, policy.rendererTarget);
    const allowed = allowsLiveMicrophonePermission({
      permission,
      ownerValid: owner !== null,
      leaseActive: Boolean(policy && owner && policy.hasReservation(owner)),
      requestKind: "request",
      mediaTypes: "mediaTypes" in details ? details.mediaTypes : undefined,
    });
    callback(allowed);
  });

  targetSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    if (isGenUiPermissionRequester(requestingOrigin, details.requestingUrl, details.embeddingOrigin)) return false;
    // Chromium always reports isMainFrame=false for fileSystem checks. Leave
    // origin-scoped checks to the host policy when Electron reports no embedder.
    if (!details.isMainFrame && (permission !== "fileSystem" || details.embeddingOrigin || !requestingOrigin || requestingOrigin === "null")) return false;
    if (permission !== "media") return otherPermissions?.check?.(contents, permission, requestingOrigin, details) ?? false;
    const policy = mediaPolicy;
    const owner = contents && policy ? checkOwner(policy.getMainWindow(), contents, requestingOrigin, policy.rendererTarget) : null;
    return allowsLiveMicrophonePermission({
      permission,
      ownerValid: owner !== null,
      leaseActive: Boolean(policy && owner && policy.hasReservation(owner)),
      requestKind: "check",
      mediaType: details.mediaType,
    });
  });
  return () => { mediaPolicy = null; };
}

function requestOwner(
  window: BrowserWindow | null,
  contents: WebContents,
  requestingUrl: string,
  isMainFrame: boolean,
  target: LiveRendererTarget,
): LiveOwner | null {
  if (!isMainFrame) return null;
  const owner = liveOwnerFromWebContents(window, contents, target);
  return owner && owner.url === requestingUrl ? owner : null;
}

function checkOwner(window: BrowserWindow | null, contents: WebContents, requestingOrigin: string, target: LiveRendererTarget): LiveOwner | null {
  const owner = liveOwnerFromWebContents(window, contents, target);
  if (!owner) return null;
  let protocol: string;
  let origin: string;
  try {
    const parsed = new URL(owner.url);
    protocol = parsed.protocol;
    origin = parsed.origin;
  } catch {
    return null;
  }
  const validOrigin = protocol === "file:"
    ? requestingOrigin === "file://" || requestingOrigin === "null"
    : requestingOrigin === origin;
  return validOrigin ? owner : null;
}
