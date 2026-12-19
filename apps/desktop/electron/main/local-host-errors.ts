export class NodeHostStartupRejectedError extends Error {
  constructor() {
    super("Node Host rejected its profile during startup; refusing fallback");
    this.name = "NodeHostStartupRejectedError";
  }
}
