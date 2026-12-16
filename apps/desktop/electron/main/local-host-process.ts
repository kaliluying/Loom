import type { PythonHostClient } from "./python-host-client.ts";
import { PythonHostProcess, type ProcessExitHandler } from "./python-host-process.ts";
import { NodeHostProcess } from "./node-host-process.ts";

export const HOST_LAUNCHER_ENV = "LOOM_HOST_LAUNCHER";

export type LocalHostKind = "python" | "node";

export type LocalHostProcessOptions = {
  dataDir: string;
  onStderr?: (text: string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
};

export interface LocalHostProcess {
  isAvailable(): boolean;
  onExit(handler: ProcessExitHandler): () => void;
  getClient(): PythonHostClient | null;
  killForSupervisionProbe(): boolean;
  start(): Promise<PythonHostClient>;
  dispose(): Promise<void>;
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
    return new NodeHostProcess(options);
  }
  return new PythonHostProcess(options);
}
