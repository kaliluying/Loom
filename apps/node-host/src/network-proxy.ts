import { applyNodeNetworkProxy } from "@loom/agent-runtime/node-proxy";
import {
  parseProxyUrl,
  validateNetworkProxy,
  type NetworkProxySettings,
} from "@loom/shared";
import { InvalidArgumentError } from "./errors.js";
import type { HostControlModule } from "./rpc-registry.js";

export type NodeHostNetworkProxyConfig = {
  settings: NetworkProxySettings;
  systemProxyRelayUrl?: string;
};

function isLoopbackHost(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/gu, "").toLowerCase();
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

/** Apply the Main-owned network policy without exposing proxy credentials in env or logs. */
export function applyNodeHostNetworkProxy(config: NodeHostNetworkProxyConfig): void {
  const validated = validateNetworkProxy(config.settings);
  if (!validated.ok) {
    throw new Error("Invalid Node Host network proxy: " + validated.error);
  }

  const relayUrl = config.systemProxyRelayUrl;
  if (validated.value.mode === "system") {
    if (typeof relayUrl !== "string") {
      throw new Error("Node Host system proxy relay is unavailable");
    }
    const relay = parseProxyUrl(relayUrl);
    if (!relay.ok || !relay.value.isSocks || !isLoopbackHost(relay.value.host)) {
      throw new Error("Node Host system proxy relay is invalid");
    }
  }

  applyNodeNetworkProxy(validated.value, process.env, relayUrl);
}

export const registerNodeHostNetworkProxyModule: HostControlModule = (registry) => {
  registry.registerDesktopMethod("network.configureProxy", (params) => {
    if (!params.settings || typeof params.settings !== "object") {
      throw new InvalidArgumentError("Node Host network proxy settings are required");
    }
    try {
      applyNodeHostNetworkProxy({
        settings: params.settings as NetworkProxySettings,
        systemProxyRelayUrl:
          typeof params.systemProxyRelayUrl === "string"
            ? params.systemProxyRelayUrl
            : undefined,
      });
    } catch (error) {
      throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
    }
    return { ok: true };
  });
};
