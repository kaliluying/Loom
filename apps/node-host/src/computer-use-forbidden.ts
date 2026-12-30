import {
  COMPUTER_USE_FORBIDDEN_GROUPS,
  type ComputerUseForbiddenCategorySummary,
  FORBIDDEN_COMPUTER_USE_BUNDLES,
  isForbiddenComputerTarget,
  normalizeComputerUseBundleId,
} from "@loom/shared";
import { PermissionDeniedError } from "./errors.js";

export { FORBIDDEN_COMPUTER_USE_BUNDLES, isForbiddenComputerTarget };

export function assertAllowedComputerTarget(bundleId: string | null | undefined): void {
  const normalized = normalizeComputerUseBundleId(bundleId);
  if (!normalized) return;
  if (FORBIDDEN_COMPUTER_USE_BUNDLES.has(normalized)) {
    throw Object.assign(
      new PermissionDeniedError(`forbidden_target: Computer Use cannot target blocked bundle ${normalized}`),
      { errorCode: "forbidden_target", bundleId: normalized },
    );
  }
}

export function getForbiddenTargetSummary(): ComputerUseForbiddenCategorySummary[] {
  return COMPUTER_USE_FORBIDDEN_GROUPS.map((group) => ({
    category: group.category,
    count: group.bundles.length,
    examples: group.bundles.slice(0, 3),
  }));
}
