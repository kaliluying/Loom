import type { NetworkProxySettings } from "@loom/shared";
import type { LocalHostClient } from "./local-host-client.ts";
import { NodeHostProcess } from "./node-host-process.ts";

export type ProcessExitHandler = (info: {
  code: number | null;
  signal: NodeJS.Signals | null;
  intentional: boolean;
}) => void;

export type LocalHostProcessOptions = {
  dataDir: string;
  onStderr?: (text: string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  resolveNetworkProxy?: () => Promise<{
    settings: NetworkProxySettings;
    systemProxyRelayUrl?: string;
  }>;
};

export interface LocalHostProcess {
  isAvailable(): boolean;
  onExit(handler: ProcessExitHandler): () => void;
  getClient(): LocalHostClient | null;
  killForSupervisionProbe(): boolean;
  start(): Promise<LocalHostClient>;
  dispose(): Promise<void>;
}

export function createLocalHostProcess(options: LocalHostProcessOptions): LocalHostProcess {
  return new NodeHostProcess(options);
}
