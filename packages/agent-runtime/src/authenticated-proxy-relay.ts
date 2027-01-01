/**
 * Local unauthenticated SOCKS5 listener that injects upstream proxy
 * credentials. Chromium `proxyRules` cannot contain userinfo and SOCKS5
 * username/password is not a Chromium proxy-auth scheme, so Electron main
 * points sessions at this loopback relay (issue #490).
 */
import { pipeSockets, readSocksAddress, startLoopbackTcpServer, writeSocksFailure } from "./proxy-socket-pipe.js";
import type { Socket } from "node:net";
import type { ParsedProxyUrl } from "@loom/shared";
import { connectViaProxy, SocketReader } from "./socks5.js";

export type AuthenticatedProxyRelay = {
  port: number;
  url: string;
  close(): Promise<void>;
};

export async function startAuthenticatedProxyRelay(
  upstream: ParsedProxyUrl,
): Promise<AuthenticatedProxyRelay> {
  const { port, close } = await startLoopbackTcpServer(
    (client) => void handleClient(client, upstream),
    () => {
      // Accept errors are surfaced per-connection; listen() uses the callback.
    },
    "proxy relay did not bind a TCP port",
  );
  return { port, url: `socks5://127.0.0.1:${port}`, close };
}

async function handleClient(
  client: Socket,
  upstream: ParsedProxyUrl,
): Promise<void> {
  const reader = new SocketReader(client);
  try {
    const dest = await acceptSocks5Connect(reader, client);
    const remote = await connectViaProxy(upstream, dest.host, dest.port);
    reader.dispose();
    client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
    pipeSockets(client, remote);
  } catch {
    reader.dispose();
    if (!client.destroyed) {
      writeSocksFailure(client);
      client.destroy();
    }
  }
}

async function acceptSocks5Connect(
  reader: SocketReader,
  client: Socket,
): Promise<{ host: string; port: number }> {
  const hello = await reader.readExact(2);
  if (hello[0] !== 0x05) throw new Error("SOCKS5: invalid version");
  const nmethods = hello[1];
  if (nmethods > 0) await reader.readExact(nmethods);
  client.write(Buffer.from([0x05, 0x00]));

  const header = await reader.readExact(4);
  if (header[0] !== 0x05 || header[1] !== 0x01) {
    throw new Error("SOCKS5: only CONNECT is supported");
  }
  const host = await readSocksAddress(reader, header[3]);
  const portBuf = await reader.readExact(2);
  return { host, port: portBuf.readUInt16BE(0) };
}


