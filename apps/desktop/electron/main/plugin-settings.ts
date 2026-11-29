/**
 * Whether a plugin setting value matches its declared type.
 * The runtime stores the value; this only accepts or rejects it.
 */
import { apiError } from "./plugin-payloads.js";
import {
  isAllowedKeybinding,
  isReservedKeybinding,
  normalizeKeybinding,
} from "@pi-desktop/shared";
import type { PluginSettingContrib } from "@pi-desktop/plugin-sdk";

export function validatePluginSettingValue(
  setting: PluginSettingContrib,
  value: unknown,
): void {
  switch (setting.type) {
    case "string":
      if (typeof value !== "string") throw apiError("INVALID_ARGUMENT", `setting ${setting.key} must be a string`);
      return;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw apiError("INVALID_ARGUMENT", `setting ${setting.key} must be a finite number`);
      }
      return;
    case "boolean":
      if (typeof value !== "boolean") throw apiError("INVALID_ARGUMENT", `setting ${setting.key} must be a boolean`);
      return;
    case "json":
      try {
        if (JSON.stringify(value) === undefined) {
          throw new Error("not JSON serializable");
        }
      } catch {
        throw apiError("INVALID_ARGUMENT", `setting ${setting.key} must be JSON serializable`);
      }
      return;
    case "select":
      if (!setting.enum?.some((option) => Object.is(option.value, value))) {
        throw apiError("INVALID_ARGUMENT", `setting ${setting.key} has an invalid option`);
      }
      return;
    case "shortcut": {
      if (typeof value !== "string") {
        throw apiError("INVALID_ARGUMENT", `setting ${setting.key} must be a shortcut`);
      }
      const normalized = normalizeKeybinding(value);
      const platform = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";
      if (!normalized || !isAllowedKeybinding(normalized) || isReservedKeybinding(normalized, platform)) {
        throw apiError("INVALID_ARGUMENT", `setting ${setting.key} has an invalid shortcut`);
      }
      return;
    }
    default:
      throw apiError("INVALID_ARGUMENT", `setting ${setting.key} has an unsupported type`);
  }
}

