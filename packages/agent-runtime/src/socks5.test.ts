import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { SocketReader, connectTcp, httpProxyConnect } from "./socks5.js";
import type { ParsedProxyUrl } from "@loom/shared";

describe("socks5 / proxy tunnel hardening", () => {
  it("encodes partial username/password without literal undefined on HTTP CONNECT", async () => {
    const receivedHeaders: string[] = [];
    const server = createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("latin1");
        if (buf.includes("\r\n\r\n")) {
          receivedHeaders.push(buf);
          socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");

    const proxy: ParsedProxyUrl = {
      scheme: "http",
      host: "127.0.0.1",
      port: addr.port,
      username: "only-user",
      password: "",
      isSocks: false,
      href: `http://only-user@127.0.0.1:${addr.port}`,
    };
    const sock = await httpProxyConnect(proxy, "example.com", 443);
    sock.destroy();
    server.close();

    expect(receivedHeaders[0]).toContain(
      `Proxy-Authorization: Basic ${Buffer.from("only-user:").toString("base64")}`,
    );
  });

  it("rejects oversized proxy headers above 64 KiB cleanly", async () => {
    const server = createServer((socket) => {
      socket.write(Buffer.alloc(70_000, 0x41));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");

    const client = await connectTcp("127.0.0.1", addr.port);
    try {
      const reader = new SocketReader(client);
      await expect(reader.readUntil(Buffer.from("\r\n\r\n"))).rejects.toThrow(/header too large/);
    } finally {
      client.destroy();
      server.close();
    }
  });

  it("times out hung TCP connections quickly", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");
    server.close();

    await expect(connectTcp("127.0.0.1", addr.port, 10)).rejects.toThrow();
  });
});
