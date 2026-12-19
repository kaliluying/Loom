import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";

function machineIdentity(): string | null {
  if (platform() === "darwin") {
    try {
      const output = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { encoding: "utf8", timeout: 1_000 });
      const match = output.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/u);
      return match?.[1] ?? null;
    } catch {
      return null;
    }
  }
  if (platform() === "win32") {
    try {
      const output = execFileSync("reg", ["query", "HKLM\SOFTWARE\Microsoft\Cryptography", "/v", "MachineGuid"], { encoding: "utf8", timeout: 1_000, windowsHide: true });
      const match = output.match(/MachineGuid\s+REG_SZ\s+(.+)/u);
      return match?.[1]?.trim() || null;
    } catch {
      return null;
    }
  }
  for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id", "/sys/class/dmi/id/product_uuid"]) {
    try {
      const value = readFileSync(path, "utf8").trim();
      if (value) return value;
    } catch {
      // Try the next operating-system identity source.
    }
  }
  return null;
}

export function stablePluginDeviceId(dataDir: string): string {
  const path = join(dataDir, "plugins", "market", "device.json");
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof value === "object" && value !== null && "deviceId" in value && typeof value.deviceId === "string" && /^[a-f0-9]{64}$/u.test(value.deviceId)) return value.deviceId;
  } catch {
    // A missing or damaged cache is replaced below.
  }
  const identity = machineIdentity();
  const deviceId = identity
    ? createHash("sha256").update(`pi-desktop.device.v1:${identity}`).digest("hex")
    : randomBytes(32).toString("hex");
  mkdirSync(join(dataDir, "plugins", "market"), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ deviceId }) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return deviceId;
}
