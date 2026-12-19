import type { PythonHostClient } from "./python-host-client.ts";
import type { NetworkProxySettings } from "@loom/shared";
import { PythonHostProcess, type ProcessExitHandler } from "./python-host-process.ts";
import { NodeHostProcess } from "./node-host-process.ts";

export const HOST_LAUNCHER_ENV = "LOOM_HOST_LAUNCHER";

export type LocalHostKind = "python" | "node";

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
  getClient(): PythonHostClient | null;
  killForSupervisionProbe(): boolean;
  start(): Promise<PythonHostClient>;
  dispose(): Promise<void>;
}

/** Keep the Python implementation available as a bounded rollback after Node is selected. */
export class FallbackLocalHostProcess implements LocalHostProcess {
  private readonly primary: LocalHostProcess;
  private readonly fallback: LocalHostProcess;
  private active: LocalHostProcess;
  private fallbackSelected = false;
  private disposing = false;
  private readonly exitHandlers = new Set<ProcessExitHandler>();

  constructor(
    primary: LocalHostProcess,
    fallback: LocalHostProcess,
  ) {
    this.primary = primary;
    this.fallback = fallback;
    this.active = primary;
    this.bindExit(primary);
    this.bindExit(fallback);
  }

  private bindExit(process: LocalHostProcess): void {
    process.onExit((info) => {
      if (this.active !== process || this.disposing) return;
      for (const handler of this.exitHandlers) handler(info);
    });
  }

  isAvailable(): boolean {
    return this.active.isAvailable();
  }

  onExit(handler: ProcessExitHandler): () => void {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  getClient(): PythonHostClient | null {
    return this.active.getClient();
  }

  killForSupervisionProbe(): boolean {
    return this.active.killForSupervisionProbe();
  }

  async start(): Promise<PythonHostClient> {
    this.disposing = false;
    if (this.active.isAvailable()) {
      const client = this.active.getClient();
      if (client) return client;
    }
    if (this.fallbackSelected) {
      return this.fallback.start();
    }
    try {
      const client = await this.primary.start();
      this.active = this.primary;
      return client;
    } catch (primaryError) {
      await this.primary.dispose().catch(() => {});
      this.fallbackSelected = true;
      this.active = this.fallback;
      try {
        return await this.fallback.start();
      } catch (fallbackError) {
        throw new AggregateError(
          [primaryError, fallbackError],
          "Node Local Host failed and Python fallback could not start",
        );
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposing = true;
    await Promise.all([
      this.primary.dispose().catch(() => {}),
      this.fallback.dispose().catch(() => {}),
    ]);
  }
}

/**
 * Resolve which Local Host implementation Electron Main should launch at startup.
 * Defaults to `"python"` until cutover parity and rollback gates are completed (Ticket 23).
 */
export function resolveLocalHostKind(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): LocalHostKind {
  const raw = explicit !== undefined ? explicit : env[HOST_LAUNCHER_ENV];
  const candidate = typeof raw === "string" ? raw.trim() : "";
  if (!candidate || candidate === "python") return "python";
  if (candidate === "node") return "node";
  throw new Error(
    `Unknown Local Host implementation "${candidate}". Available implementations: python, node`,
  );
}

/**
 * Construct the single active Local Host process owner selected at startup (ADR 0349).
 */
export function createLocalHostProcess(
  options: LocalHostProcessOptions,
  explicitKind?: string,
  env: NodeJS.ProcessEnv = process.env,
): LocalHostProcess {
  const kind = resolveLocalHostKind(explicitKind, env);
  if (kind === "node") {
    return new FallbackLocalHostProcess(new NodeHostProcess(options), new PythonHostProcess(options));
  }
  return new PythonHostProcess(options);
}
