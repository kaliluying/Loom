import { isIP } from "node:net";

type AddressFamily = 4 | 6;
type AddressRange = { family: AddressFamily; base: bigint; prefix: number };

function ipv4Value(address: string): bigint {
  return address.split(".").reduce((value, part) => (value << 8n) | BigInt(Number(part)), 0n);
}

function ipv6Value(address: string): bigint {
  let normalized = address.toLowerCase();
  if (normalized.includes(".")) {
    const boundary = normalized.lastIndexOf(":");
    const ipv4 = ipv4Value(normalized.slice(boundary + 1));
    normalized = `${normalized.slice(0, boundary + 1)}${(ipv4 >> 16n).toString(16)}:${(ipv4 & 0xffffn).toString(16)}`;
  }
  const halves = normalized.split("::");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length > 1 && halves[1] ? halves[1].split(":") : [];
  const words = halves.length > 1
    ? [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right]
    : left;
  return words.reduce((value, word) => (value << 16n) | BigInt(`0x${word || "0"}`), 0n);
}

function range(address: string, prefix: number): AddressRange {
  const family = isIP(address) as AddressFamily;
  return { family, base: family === 4 ? ipv4Value(address) : ipv6Value(address), prefix };
}

const SPECIAL_RANGES = [
  range("0.0.0.0", 8),
  range("10.0.0.0", 8),
  range("100.64.0.0", 10),
  range("127.0.0.0", 8),
  range("169.254.0.0", 16),
  range("172.16.0.0", 12),
  range("192.0.0.0", 24),
  range("192.0.2.0", 24),
  range("192.88.99.0", 24),
  range("192.168.0.0", 16),
  range("198.18.0.0", 15),
  range("198.51.100.0", 24),
  range("203.0.0.0", 24),
  range("203.0.113.0", 24),
  range("224.0.0.0", 4),
  range("240.0.0.0", 4),
  range("::", 128),
  range("::1", 128),
  range("::ffff:0:0", 96),
  range("64:ff9b::", 96),
  range("64:ff9b:1::", 48),
  range("100::", 64),
  range("2001::", 23),
  range("2001:db8::", 32),
  range("2002::", 16),
  range("3fff::", 20),
  range("fc00::", 7),
  range("fe80::", 10),
  range("ff00::", 8),
] as const;

function matchesRange(value: bigint, family: AddressFamily, candidate: AddressRange): boolean {
  if (family !== candidate.family) return false;
  const width = family === 4 ? 32n : 128n;
  return (value >> (width - BigInt(candidate.prefix))) === (candidate.base >> (width - BigInt(candidate.prefix)));
}

function parsedAddress(address: string): { family: AddressFamily; value: bigint } | null {
  const normalized = address.replace(/^\[|\]$/g, "").toLowerCase();
  const family = isIP(normalized);
  if (family !== 4 && family !== 6) return null;
  return { family, value: family === 4 ? ipv4Value(normalized) : ipv6Value(normalized) };
}

export function isGlobalAddress(address: string): boolean {
  const parsed = parsedAddress(address);
  if (!parsed) return false;
  if (parsed.family === 4) {
    return !SPECIAL_RANGES.some((candidate) => matchesRange(parsed.value, 4, candidate));
  }
  const globalUnicast = parsed.value >> (128n - 3n) === 1n;
  return globalUnicast && !SPECIAL_RANGES.some((candidate) => matchesRange(parsed.value, 6, candidate));
}

export function isLoopbackAddress(address: string): boolean {
  const parsed = parsedAddress(address);
  if (!parsed) return false;
  if (parsed.family === 4) {
    return matchesRange(parsed.value, 4, { family: 4, base: ipv4Value("127.0.0.0"), prefix: 8 });
  }
  return parsed.value === 1n;
}

export type DnsAnswerVerdict = "empty" | "too-many" | "non-global" | "allowed";

export function classifyDnsAnswers(
  addresses: readonly string[],
  loopbackExplicitlyAllowed: boolean,
  maxAddresses: number,
): DnsAnswerVerdict {
  if (addresses.length === 0) return "empty";
  if (addresses.length > maxAddresses) return "too-many";
  if (addresses.some((address) =>
    !isGlobalAddress(address) && !(loopbackExplicitlyAllowed && isLoopbackAddress(address)),
  )) return "non-global";
  return "allowed";
}
