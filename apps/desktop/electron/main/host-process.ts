/**
 * The local host port consumed by Electron Main.
 *
 * The implementation is PythonHostBridge. Keeping this structural type in a
 * small module avoids making every consumer depend on the transport details.
 */
export type HostNotificationHandler = (method: string, params: unknown) => void;

export type ProcessExitHandler = (info: {
  code: number | null;
  signal: NodeJS.Signals | null;
  intentional: boolean;
  stderrTail?: string[];
}) => void;

export type HostProcess = {
  readonly binaryPath: string;
  readonly generation: string;
  isAvailable(): boolean;
  onNotification(handler: HostNotificationHandler): () => void;
  onExit(handler: ProcessExitHandler): () => void;
  call<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  handshake(): Promise<{ generation: string; protocolVersion: number }>;
  dispose(): Promise<void>;
};
