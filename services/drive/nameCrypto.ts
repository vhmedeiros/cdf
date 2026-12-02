import crypto from "node:crypto";

export const ENCRYPTED_NAME_PREFIX = "cdf1_";
export const COMPACT_NAME_PREFIX = "c2_";

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const SIV_LENGTH = 8;
const COMPACT_HASH_BYTES = 10; // 80 bits -> 16 lowercase base32 chars (+ "c2_" = 19 chars total)
const KEY_LENGTH = 32;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

function encodeBase32(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";

  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;

    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output;
}

export type DecryptNameResult = {
  name: string;
  wasEncrypted: boolean;
  error?: "missing_key" | "invalid_payload" | "invalid_key";
};

function encodeBase64Url(buffer: Buffer): string {
  return buffer.toString("base64url");
}

function decodeBase64Url(input: string): Buffer | null {
  if (!input || !BASE64URL_PATTERN.test(input)) {
    return null;
  }
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padding = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + "=".repeat(padding), "base64");
}

/**
 * Parses a 32-byte key from hex (64 chars) or base64/base64url.
 */
export function parseCryptoKey(rawKey: string | Buffer): Buffer {
  if (Buffer.isBuffer(rawKey)) {
    if (rawKey.length !== KEY_LENGTH) {
      throw new Error(`Chave de criptografia deve ter ${KEY_LENGTH} bytes.`);
    }
    return rawKey;
  }

  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new Error("Chave de criptografia não pode ser vazia.");
  }

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }

  const normalizedB64 = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const decoded = Buffer.from(normalizedB64, "base64");
  if (decoded.length === KEY_LENGTH) {
    return decoded;
  }

  throw new Error(
    "Formato inválido para DRIVE_NAME_KEY. Use 64 caracteres hexadecimais (32 bytes) ou base64 de 32 bytes.",
  );
}

export function generateDriveCryptoKey(): string {
  return crypto.randomBytes(KEY_LENGTH).toString("hex");
}

export function isEncryptedDriveName(name: string): boolean {
  return name.startsWith(ENCRYPTED_NAME_PREFIX);
}

export function isCompactDriveName(name: string): boolean {
  return name.startsWith(COMPACT_NAME_PREFIX);
}

export function isAnyProtectedDriveName(name: string): boolean {
  return isEncryptedDriveName(name) || isCompactDriveName(name);
}

/**
 * Generates a fixed-length 19-character lowercase Base32 identifier (`c2_<16 chars>`)
 * from a plain file or folder name, preventing Windows MAX_PATH overflows on deep trees.
 */
export function hashCompactDriveName(plainName: string, keyInput: string | Buffer): string {
  if (!plainName) {
    throw new Error("O nome para hash compacto não pode ser vazio.");
  }
  const masterKey = parseCryptoKey(keyInput);
  const compactKey = crypto.createHmac("sha256", masterKey).update("cdf2:compact-name").digest();
  const digest = crypto
    .createHmac("sha256", compactKey)
    .update(plainName, "utf8")
    .digest()
    .subarray(0, COMPACT_HASH_BYTES);

  return `${COMPACT_NAME_PREFIX}${encodeBase32(digest)}`;
}

function deriveSubkeys(masterKey: Buffer): { macKey: Buffer; encKey: Buffer } {
  const macKey = crypto.createHmac("sha256", masterKey).update("cdf1:mac-key").digest();
  const encKey = crypto.createHmac("sha256", masterKey).update("cdf1:enc-key").digest();
  return { macKey, encKey };
}

function buildCtrIv(siv: Buffer): Buffer {
  const iv = Buffer.alloc(16, 0);
  siv.copy(iv, 0, 0, SIV_LENGTH);
  return iv;
}

/**
 * Returns configured primary and fallback keys from environment variables.
 */
export function getConfiguredDriveNameKeys(env: NodeJS.ProcessEnv = process.env): Buffer[] {
  const keys: Buffer[] = [];
  const primary = env.DRIVE_NAME_KEY?.trim();

  if (primary) {
    keys.push(parseCryptoKey(primary));
  }

  const oldKeysRaw = env.DRIVE_NAME_OLD_KEYS?.trim();
  if (oldKeysRaw) {
    for (const entry of oldKeysRaw.split(",")) {
      const trimmed = entry.trim();
      if (trimmed) {
        keys.push(parseCryptoKey(trimmed));
      }
    }
  }

  return keys;
}

/**
 * Deterministically encrypts a Drive file or folder name using an authenticated SIV construction
 * (8-byte HMAC-SHA256 synthetic IV/tag + AES-256-CTR) encoded as compact Base64URL.
 * Idempotent: names already encrypted with the same key are returned unchanged.
 */
export function encryptDriveName(plainName: string, keyInput: string | Buffer): string {
  if (!plainName) {
    throw new Error("O nome para criptografia não pode ser vazio.");
  }

  const masterKey = parseCryptoKey(keyInput);

  if (isEncryptedDriveName(plainName)) {
    const check = decryptDriveName(plainName, masterKey);
    if (check.wasEncrypted && !check.error) {
      return plainName;
    }
  }

  const { macKey, encKey } = deriveSubkeys(masterKey);
  const plainBuffer = Buffer.from(plainName, "utf8");
  const siv = crypto
    .createHmac("sha256", macKey)
    .update(plainBuffer)
    .digest()
    .subarray(0, SIV_LENGTH);

  const cipher = crypto.createCipheriv("aes-256-ctr", encKey, buildCtrIv(siv));
  const ciphertext = Buffer.concat([cipher.update(plainBuffer), cipher.final()]);

  const payload = Buffer.concat([siv, ciphertext]);
  return `${ENCRYPTED_NAME_PREFIX}${encodeBase64Url(payload)}`;
}

function tryDecryptWithKey(payload: Buffer, masterKey: Buffer): string | null {
  if (payload.length <= SIV_LENGTH) {
    return null;
  }

  const siv = payload.subarray(0, SIV_LENGTH);
  const ciphertext = payload.subarray(SIV_LENGTH);
  const { macKey, encKey } = deriveSubkeys(masterKey);

  const decipher = crypto.createDecipheriv("aes-256-ctr", encKey, buildCtrIv(siv));
  const plainBuffer = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  const expectedSiv = crypto
    .createHmac("sha256", macKey)
    .update(plainBuffer)
    .digest()
    .subarray(0, SIV_LENGTH);

  if (!crypto.timingSafeEqual(siv, expectedSiv)) {
    return null;
  }

  return plainBuffer.toString("utf8");
}

/**
 * Decrypts a `cdf1_` Drive name using one or more candidate keys.
 * Plain (unencrypted) names are returned as-is with `wasEncrypted: false`.
 */
export function decryptDriveName(
  rawName: string,
  keyInput?: string | Buffer | Array<string | Buffer>,
): DecryptNameResult {
  if (!isEncryptedDriveName(rawName)) {
    return { name: rawName, wasEncrypted: false };
  }

  const keyList = (Array.isArray(keyInput) ? keyInput : keyInput ? [keyInput] : []).map((k) =>
    parseCryptoKey(k),
  );

  if (keyList.length === 0) {
    return { name: rawName, wasEncrypted: true, error: "missing_key" };
  }

  const encoded = rawName.slice(ENCRYPTED_NAME_PREFIX.length);
  const payload = decodeBase64Url(encoded);
  if (!payload || payload.length <= SIV_LENGTH) {
    return { name: rawName, wasEncrypted: true, error: "invalid_payload" };
  }

  for (const key of keyList) {
    const plaintext = tryDecryptWithKey(payload, key);
    if (plaintext !== null) {
      return { name: plaintext, wasEncrypted: true };
    }
  }

  return { name: rawName, wasEncrypted: true, error: "invalid_key" };
}
