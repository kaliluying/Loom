import type { BrowserWindow, MessageBoxOptions, MessageBoxReturnValue } from "electron";
import { catalogs, resolveLocale } from "@pi-desktop/i18n";

/**
 * Host-owned source metadata for external migration scan consent.
 *
 * A plugin supplies only source identifiers from this allowlist; the dialog
 * renders host-owned directory descriptions so a malicious plugin cannot
 * relabel a sensitive directory as something harmless.
 */
export const KNOWN_MIGRATION_SOURCES: Record<string, { label: string; location: string }> = {
  "claude-code": { label: "Claude Code", location: "~/.claude" },
  "claude-desktop": {
    label: "Claude Desktop",
    location: "~/Library/Application Support/Claude / ~/.config/Claude",
  },
  codex: { label: "Codex", location: "~/.codex" },
  opencode: {
    label: "OpenCode",
    location: "~/.config/opencode, ~/.local/share/opencode",
  },
  pi: { label: "Pi", location: "~/.pi, ~/.agents" },
  cursor: { label: "Cursor", location: "~/.cursor" },
  "chatgpt-desktop": { label: "ChatGPT Desktop", location: "ChatGPT Desktop config" },
  "cc-switch": { label: "CC Switch", location: "~/.cc-switch" },
};

export type PluginMigrationConsentRequest = {
  pluginId: string;
  pluginName: string;
  sources: string[];
};

export function migrationConsentDialogOptions(
  request: PluginMigrationConsentRequest,
  locale: string,
): MessageBoxOptions {
  const strings = catalogs[resolveLocale(locale)].pluginMigrationConsent;
  const sourceLines = request.sources
    .map((id) => {
      const entry = KNOWN_MIGRATION_SOURCES[id];
      return entry ? `• ${entry.label} (${entry.location})` : `• ${id}`;
    })
    .join("\n");
  return {
    type: "warning",
    message: strings.message.replace("{name}", request.pluginName),
    detail: [
      strings.sourcesLabel.replace("{sources}", sourceLines),
      strings.detail,
    ].join("\n\n"),
    buttons: [strings.deny, strings.allowSession],
    // Escape and window-close always land on Deny.
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

export function migrationConsentGrantedFromResponse(response: number): boolean {
  return response === 1;
}

export function createMigrationConsentService(deps: {
  getWindow: () => BrowserWindow | null;
  getLocale: () => string;
  showMessageBox: (
    options: MessageBoxOptions,
    window?: BrowserWindow | null,
  ) => Promise<MessageBoxReturnValue>;
}): (request: PluginMigrationConsentRequest) => Promise<boolean> {
  return async (request) => {
    const options = migrationConsentDialogOptions(request, deps.getLocale());
    const window = deps.getWindow();
    const result =
      window && !window.isDestroyed()
        ? await deps.showMessageBox(options, window)
        : await deps.showMessageBox(options);
    return migrationConsentGrantedFromResponse(result.response);
  };
}
