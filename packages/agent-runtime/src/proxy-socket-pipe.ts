import { createServer, type Server, type Socket } from "node:net";
import type { SocketReader } from "./socks5.js";

/** Copy bytes both ways and close the other side when either socket ends. */
export function pipeSockets(left: Socket, right: Socket): void {
  const closeBoth = () => {
    left.destroy();
    right.destroy();
  };
  left.once("error", closeBoth);
  right.once("error", closeBoth);
  left.once("close", () => right.destroy());
  right.once("close", () => left.destroy());
  left.pipe(right);
  right.pipe(left);
}

/** Start a loopback TCP server tracking active clients for clean shutdown. */
export async function startLoopbackTcpServer(
  onClient: (client: Socket) => void,
  onError: (error: Error) => void,
  bindErrorMessage: string,
): Promise<{ port: number; close(): Promise<void> }> {
  const clients = new Set<Socket>();
  const server = createServer((client) => {
    clients.add(client);
    const forget = () => clients.delete(client);
    client.once("close", forget);
    client.once("error", forget);
    onClient(client);
  });
  server.on("error", onError);
  const port = await listenLoopback(server, bindErrorMessage);
  return {
    port,
    close: () =>
      new Promise((resolve) => {
        for (const client of clients) client.destroy();
        clients.clear();
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      }),
  };
}

function listenLoopback(server: Server, bindErrorMessage: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("error", onError);
      reject(error);
    };
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error(bindErrorMessage));
        return;
      }
      resolve(address.port);
    });
  });
}

/** Read a SOCKS5 destination address (IPv4, domain, or IPv6) from a reader. */
export async function readSocksAddress(
  reader: SocketReader,
  addressType: number,
  unknownTypeMessage = "SOCKS5: unknown address type",
): Promise<string> {
  if (addressType === 0x01) return [...(await reader.readExact(4))].join(".");
  if (addressType === 0x03) {
    const length = await reader.readExact(1);
    return (await reader.readExact(length[0])).toString("utf8");
  }
  if (addressType === 0x04) {
    const bytes = await reader.readExact(16);
    const parts: string[] = [];
    for (let i = 0; i < 16; i += 2) parts.push(bytes.readUInt16BE(i).toString(16));
    return parts.join(":");
  }
  throw new Error(unknownTypeMessage);
}

/** Best-effort SOCKS5 general-failure reply before closing a client socket. */
export function writeSocksFailure(client: Socket): void {
  try {
    client.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
  } catch {
    // The client may already be closed.
  }
}
