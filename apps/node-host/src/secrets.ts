import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { FailedPreconditionError, InvalidArgumentError } from "./errors.js";
import { assertPrivateNonSymlinkDirectory } from "./locks.js";

export const PROVIDER_SECRET_CLEANUP_NS = "internal.provider_secret_cleanup";
const MACHINE_KEY_BYTES = 32;
const GCM_NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;
const MIN_GCM_BLOB_BYTES = GCM_NONCE_BYTES + GCM_TAG_BYTES;
const LEGACY_NONCE_BYTES = 16;
const MIN_LEGACY_BLOB_BYTES = LEGACY_NONCE_BYTES + 32;
const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/** Canonical provider API-key secret reference matching Python `secret_ref_for_provider`. */
export function secretRefForProvider(providerId: string): string {
  return `secret:provider:${providerId}:api_key`;
}

/** Canonical provider OAuth secret reference matching Python `secret_ref_for_provider_oauth`. */
export function secretRefForProviderOauth(providerId: string): string {
  return `secret:provider:${providerId}:oauth`;
}

/** Canonical credential secret reference matching Python `secret_ref_for_credential`. */
export function secretRefForCredential(
  credentialType: string,
  credentialId: string,
  purpose = "",
): string {
  return `secret:credential:${credentialType}:${credentialId}:${purpose || "default"}`;
}

function writeAllSync(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const written = writeSync(fd, data, offset, data.length - offset);
    if (written <= 0) throw new FailedPreconditionError("short write while persisting secret data");
    offset += written;
  }
}

function fsyncDirectory(dirPath: string): void {
  const fd = openSync(
    dirPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_DIRECTORY ?? 0),
  );
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function assertRegularFileOrMissing(filePath: string, label: string): boolean {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new FailedPreconditionError(`${label} is unavailable`);
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new FailedPreconditionError(`${label} cannot be a symlink or non-regular file`);
  }
  return true;
}

function readRegularFileNoFollow(filePath: string, label: string): Buffer {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new FailedPreconditionError(`${label} is unavailable`);
  }
  try {
    if (!fstatSync(fd).isFile()) {
      throw new FailedPreconditionError(`${label} cannot be a non-regular file`);
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function decodeStrictBase64(rawBytes: Buffer): Buffer {
  for (let index = 0; index < rawBytes.length; index += 1) {
    if (rawBytes[index] > 0x7f) throw new InvalidArgumentError("secret blob is invalid");
  }
  const trimmed = rawBytes.toString("ascii").trim();
  if (!trimmed || trimmed.length % 4 !== 0 || !BASE64_PATTERN.test(trimmed)) {
    throw new InvalidArgumentError("secret blob is invalid");
  }
  return Buffer.from(trimmed, "base64");
}

function decryptLegacyBlob(key: Buffer, blob: Buffer): string {
  if (blob.length < MIN_LEGACY_BLOB_BYTES) throw new InvalidArgumentError("secret blob too short");
  const nonce = blob.subarray(0, LEGACY_NONCE_BYTES);
  const tag = blob.subarray(LEGACY_NONCE_BYTES, MIN_LEGACY_BLOB_BYTES);
  const ciphertext = blob.subarray(MIN_LEGACY_BLOB_BYTES);
  const expectedTag = createHmac("sha256", key)
    .update(Buffer.from("auth:", "ascii"))
    .update(nonce)
    .update(ciphertext)
    .digest();
  if (tag.length !== expectedTag.length || !timingSafeEqual(tag, expectedTag)) {
    throw new InvalidArgumentError("secret authentication failed");
  }
  const plaintext = Buffer.allocUnsafe(ciphertext.length);
  const counterBuf = Buffer.allocUnsafe(4);
  let offset = 0;
  let counter = 0;
  while (offset < ciphertext.length) {
    counterBuf.writeUInt32BE(counter, 0);
    const block = createHmac("sha256", key).update(nonce).update(counterBuf).digest();
    const chunkLen = Math.min(block.length, ciphertext.length - offset);
    for (let index = 0; index < chunkLen; index += 1) {
      plaintext[offset + index] = ciphertext[offset + index] ^ block[index];
    }
    offset += chunkLen;
    counter += 1;
  }
  try {
    return UTF8_DECODER.decode(plaintext);
  } catch {
    throw new InvalidArgumentError("secret authentication failed");
  }
}

function decryptGcmBlob(key: Buffer, blob: Buffer): string {
  const nonce = blob.subarray(0, GCM_NONCE_BYTES);
  const ciphertext = blob.subarray(GCM_NONCE_BYTES, blob.length - GCM_TAG_BYTES);
  const tag = blob.subarray(blob.length - GCM_TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: GCM_TAG_BYTES });
  decipher.setAuthTag(tag);
  return UTF8_DECODER.decode(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
}

/** Encrypted file-based secret store byte-for-byte compatible with legacy Host's `SecretStore`. */
export class NodeSecretStore {
  readonly dir: string;
  private readonly keyPath: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, "secrets");
    this.keyPath = join(this.dir, ".machine-key");
  }

  /** Return the `.bin` path for `secretRef` (`sha256(secretRef).hex + ".bin"`). */
  pathFor(secretRef: string): string {
    const refHash = createHash("sha256").update(secretRef, "utf8").digest("hex");
    return join(this.dir, `${refHash}.bin`);
  }

  private ensureSecretsDirectory(createIfMissing: boolean): boolean {
    let info: ReturnType<typeof lstatSync> | null = null;
    try {
      info = lstatSync(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new FailedPreconditionError("secrets directory is unavailable");
      }
    }
    if (info === null) {
      if (!createIfMissing) return false;
      try {
        assertPrivateNonSymlinkDirectory(this.dir);
      } catch (error) {
        throw new FailedPreconditionError(
          error instanceof Error ? error.message : "secrets directory requires owner-only permissions",
        );
      }
      return true;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new FailedPreconditionError("secrets directory cannot be a symlink or non-directory");
    }
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if ((uid !== null && info.uid !== uid) || (info.mode & 0o077) !== 0) {
      throw new FailedPreconditionError("secrets directory requires owner-only permissions");
    }
    return true;
  }

  private readExistingKey(): Buffer | null {
    let fd: number;
    try {
      fd = openSync(this.keyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new FailedPreconditionError("machine key is unavailable");
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        throw new FailedPreconditionError("machine key cannot be a symlink or non-regular file");
      }
      const uid = typeof process.getuid === "function" ? process.getuid() : null;
      if ((uid !== null && stat.uid !== uid) || (stat.mode & 0o077) !== 0) {
        throw new FailedPreconditionError("machine key requires owner-only permissions");
      }
      if (stat.size !== MACHINE_KEY_BYTES) {
        throw new InvalidArgumentError("invalid machine key length");
      }
      const buf = Buffer.allocUnsafe(MACHINE_KEY_BYTES + 1);
      let total = 0;
      while (total < buf.length) {
        const bytes = readSync(fd, buf, total, buf.length - total, total);
        if (bytes === 0) break;
        total += bytes;
      }
      if (total !== MACHINE_KEY_BYTES) throw new InvalidArgumentError("invalid machine key length");
      return buf.subarray(0, MACHINE_KEY_BYTES);
    } finally {
      closeSync(fd);
    }
  }

  private ensureOrCreateKey(): Buffer {
    this.ensureSecretsDirectory(true);
    const existing = this.readExistingKey();
    if (existing !== null) return existing;

    const generated = randomBytes(MACHINE_KEY_BYTES);
    let fd: number;
    try {
      fd = openSync(
        this.keyPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        const raced = this.readExistingKey();
        if (raced !== null) return raced;
      }
      throw new FailedPreconditionError("machine key is unavailable");
    }

    let written = false;
    try {
      fchmodSync(fd, 0o600);
      writeAllSync(fd, generated);
      fsyncSync(fd);
      written = true;
    } finally {
      closeSync(fd);
      if (!written) {
        try {
          unlinkSync(this.keyPath);
        } catch {
          // Best-effort cleanup of incomplete initial key creation.
        }
      }
    }
    fsyncDirectory(this.dir);
    return generated;
  }

  /** Encrypt and atomically persist `value` for `secretRef` using AES-256-GCM. */
  set(secretRef: string, value: string, durable = false): void {
    if (!secretRef) throw new InvalidArgumentError("secret_ref required");
    if (Buffer.from(value, "utf8").toString("utf8") !== value) {
      throw new InvalidArgumentError("secret value contains invalid UTF-16 surrogates");
    }
    const key = this.ensureOrCreateKey();
    const binPath = this.pathFor(secretRef);
    assertRegularFileOrMissing(binPath, "secret record");
    const tempPath = `${binPath.slice(0, -4)}.tmp`;
    assertRegularFileOrMissing(tempPath, "secret temp record");

    const nonce = randomBytes(GCM_NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(value, "utf8")), cipher.final()]);
    const encoded = Buffer.from(
      Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString("base64"),
      "ascii",
    );

    let fd: number;
    try {
      fd = openSync(
        tempPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
        0o600,
      );
    } catch {
      throw new FailedPreconditionError("secret temp record is unavailable");
    }
    let committed = false;
    try {
      if (!fstatSync(fd).isFile()) {
        throw new FailedPreconditionError("secret temp record cannot be a non-regular file");
      }
      fchmodSync(fd, 0o600);
      writeAllSync(fd, encoded);
      fsyncSync(fd);
      committed = true;
    } finally {
      closeSync(fd);
      if (!committed) {
        try {
          unlinkSync(tempPath);
        } catch {
          // Best-effort cleanup of failed temp write.
        }
      }
    }

    assertRegularFileOrMissing(binPath, "secret record");
    try {
      renameSync(tempPath, binPath);
    } catch (error) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Best-effort cleanup of temp file after failed rename.
      }
      throw error;
    }
    if (durable) fsyncDirectory(this.dir);
  }

  /** Decrypt and return the stored secret for `secretRef`, or `null` if no record exists. */
  get(secretRef: string): string | null {
    if (!secretRef) throw new InvalidArgumentError("secret_ref required");
    if (!this.ensureSecretsDirectory(false)) return null;
    const key = this.readExistingKey();
    const binPath = this.pathFor(secretRef);
    if (!assertRegularFileOrMissing(binPath, "secret record")) return null;
    if (key === null) throw new FailedPreconditionError("machine key is unavailable");

    const blob = decodeStrictBase64(readRegularFileNoFollow(binPath, "secret record"));
    if (blob.length < MIN_GCM_BLOB_BYTES) throw new InvalidArgumentError("secret blob too short");
    try {
      return decryptGcmBlob(key, blob);
    } catch {
      if (blob.length >= MIN_LEGACY_BLOB_BYTES) return decryptLegacyBlob(key, blob);
      throw new InvalidArgumentError("secret authentication failed");
    }
  }

  /** Return whether an encrypted record exists for `secretRef` without decrypting it. */
  has(secretRef: string): boolean {
    if (!secretRef) throw new InvalidArgumentError("secret_ref required");
    if (!this.ensureSecretsDirectory(false)) return false;
    this.readExistingKey();
    return assertRegularFileOrMissing(this.pathFor(secretRef), "secret record");
  }

  /** Delete any stored secret record (and optional `.tmp` when `durable` is true) for `secretRef`. */
  delete(secretRef: string, durable = false): void {
    if (!secretRef) throw new InvalidArgumentError("secret_ref required");
    if (!this.ensureSecretsDirectory(false)) return;
    const binPath = this.pathFor(secretRef);
    if (assertRegularFileOrMissing(binPath, "secret record")) unlinkSync(binPath);
    if (durable) {
      const tempPath = `${binPath.slice(0, -4)}.tmp`;
      if (assertRegularFileOrMissing(tempPath, "secret temp record")) unlinkSync(tempPath);
      fsyncDirectory(this.dir);
    }
  }
}
