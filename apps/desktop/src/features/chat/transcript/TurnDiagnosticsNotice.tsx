import { useTranslation } from "react-i18next";
import {
  CACHE_IDLE_TTL_MS,
  formatCompactTokenCount,
  type MessageDiagnostic,
  type ReasoningDropDiagnostic,
} from "@pi-desktop/shared";
import { IconCircleAlert } from "../../../components/icons";

type Translate = (key: string, options?: Record<string, unknown>) => string;

function formatReasoningReason(reason: string, t: Translate): string {
  if (reason === "model_changed") return t("chat.diagnosticReasonModelChanged");
  if (reason === "missing_signature") return t("chat.diagnosticReasonMissingSignature");
  return reason;
}

function formatReasoningReasonsSuffix(
  reasons: readonly string[] | undefined,
  t: Translate,
): string {
  if (!reasons || reasons.length === 0) return "";
  const formatted = reasons.map((reason) => formatReasoningReason(reason, t));
  return `: ${formatted.join(", ")}`;
}

function formatReasoningDrop(
  diagnostic: ReasoningDropDiagnostic,
  t: Translate,
): string {
  const reasons = formatReasoningReasonsSuffix(diagnostic.reasons, t);
  if (diagnostic.source === "provider") {
    return t("chat.diagnosticReasoningDropProvider", {
      provider: diagnostic.provider ?? "Provider",
      count: diagnostic.count,
      reasons,
    });
  }
  return t("chat.diagnosticReasoningDropTransform", {
    count: diagnostic.count,
    reasons,
  });
}

export function formatMessageDiagnostic(
  diagnostic: MessageDiagnostic,
  t: Translate,
): string {
  if (diagnostic.kind === "reasoning_drop") {
    return formatReasoningDrop(diagnostic, t);
  }
  const tokens = formatCompactTokenCount(diagnostic.missedTokens);
  const cost =
    diagnostic.missedCost >= 0.01
      ? t("chat.diagnosticCacheMissCostSuffix", {
          cost: diagnostic.missedCost.toFixed(2),
        })
      : "";
  if (diagnostic.modelChanged) {
    return t("chat.diagnosticCacheMissModelSwitch", { tokens, cost });
  }
  const effectiveTtlMs = diagnostic.ttlMs ?? CACHE_IDLE_TTL_MS;
  if (diagnostic.idleMs >= effectiveTtlMs) {
    return t("chat.diagnosticCacheMissIdle", {
      minutes: Math.max(1, Math.round(diagnostic.idleMs / 60_000)),
      tokens,
      cost,
    });
  }
  return t("chat.diagnosticCacheMiss", { tokens, cost });
}

export function TurnDiagnosticsNotice({
  diagnostics,
}: {
  diagnostics?: readonly MessageDiagnostic[];
}) {
  const { t } = useTranslation();
  if (!diagnostics || diagnostics.length === 0) return null;

  return (
    <div className="turn-diagnostics-list" role="status" aria-live="polite">
      {diagnostics.map((diagnostic, index) => (
        <div
          key={`${diagnostic.kind}-${index}`}
          className="turn-diagnostic-notice"
          data-kind={diagnostic.kind}
        >
          <span className="turn-diagnostic-icon" aria-hidden="true">
            <IconCircleAlert size={13} />
          </span>
          <span className="turn-diagnostic-text">
            {formatMessageDiagnostic(diagnostic, t)}
          </span>
        </div>
      ))}
    </div>
  );
}
