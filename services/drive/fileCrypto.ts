import crypto from "node:crypto";
import fs from "node:fs";
import { Transform, TransformCallback } from "node:stream";
import { getConfiguredDriveNameKeys, parseCryptoKey } from "./nameCrypto";

export const CDF2_MAGIC = Buffer.from("CDF2", "ascii");
export const CDF2_VERSION = 1;
export const DEFAULT_CHUNK_SIZE = 256 * 1024; // 256 KiB
export const GCM_TAG_SIZE = 16;
export const NONCE_BASE_SIZE = 16;
export const HEADER_MAC_SIZE = 32;
export const CDF2_HEADER_SIZE = 4 + 1 + 4 + NONCE_BASE_SIZE + 8 + HEADER_MAC_SIZE; // 65 bytes

export type Cdf2Header = {
  version: number;
  chunkSize: number;
  nonceBase: Buffer;
  originalSize: number;
  totalChunks: number;
};

export type EncryptedRangePlan = {
  firstChunk: number;
  lastChunk: number;
  encStartByte: number;
  encEndByte: number;
  firstChunkOffset: number;
  requestedLength: number;
};

function deriveFileSubkeys(masterKey: Buffer): { macKey: Buffer; encKey: Buffer } {
  const macKey = crypto.createHmac("sha256", masterKey).update("cdf2:file-mac").digest();
  const encKey = crypto.createHmac("sha256", masterKey).update("cdf2:file-enc").digest();
  return { macKey, encKey };
}

/**
 * Resolves configured keys for CDF2 file encryption/decryption.
 * Uses DRIVE_FILE_KEY (+ DRIVE_FILE_OLD_KEYS) if set, otherwise falls back to DRIVE_NAME_KEY.
 */
export function getConfiguredDriveFileKeys(env: NodeJS.ProcessEnv = process.env): Buffer[] {
  const keys: Buffer[] = [];
  const primary = env.DRIVE_FILE_KEY?.trim();

  if (primary) {
    keys.push(parseCryptoKey(primary));
  }

  const oldKeysRaw = env.DRIVE_FILE_OLD_KEYS?.trim();
  if (oldKeysRaw) {
    for (const entry of oldKeysRaw.split(",")) {
      const trimmed = entry.trim();
      if (trimmed) {
        keys.push(parseCryptoKey(trimmed));
      }
    }
  }

  for (const nameKey of getConfiguredDriveNameKeys(env)) {
    if (!keys.some((existing) => existing.equals(nameKey))) {
      keys.push(nameKey);
    }
  }

  return keys;
}

export function isCdf2Prefix(buffer: Buffer): boolean {
  if (buffer.length < CDF2_MAGIC.length) {
    return false;
  }
  return buffer.subarray(0, CDF2_MAGIC.length).equals(CDF2_MAGIC);
}

export function encodeCdf2Header(
  originalSize: number,
  masterKey: Buffer,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
  nonceBase: Buffer = crypto.randomBytes(NONCE_BASE_SIZE),
): Buffer {
  if (originalSize < 0 || !Number.isSafeInteger(originalSize)) {
    throw new Error("Tamanho original inválido para cabeçalho CDF2.");
  }
  if (chunkSize <= 0 || chunkSize > 16 * 1024 * 1024) {
    throw new Error("chunkSize inválido para cabeçalho CDF2.");
  }
  if (nonceBase.length !== NONCE_BASE_SIZE) {
    throw new Error("nonceBase inválido para cabeçalho CDF2.");
  }

  const headerPrefix = Buffer.alloc(CDF2_HEADER_SIZE - HEADER_MAC_SIZE);
  CDF2_MAGIC.copy(headerPrefix, 0);
  headerPrefix.writeUInt8(CDF2_VERSION, 4);
  headerPrefix.writeUInt32BE(chunkSize, 5);
  nonceBase.copy(headerPrefix, 9);
  headerPrefix.writeBigUInt64BE(BigInt(originalSize), 25);

  const { macKey } = deriveFileSubkeys(masterKey);
  const mac = crypto.createHmac("sha256", macKey).update(headerPrefix).digest();

  return Buffer.concat([headerPrefix, mac]);
}

export function parseAndVerifyCdf2Header(
  headerBuf: Buffer,
  candidateKeys: Buffer[],
): { header: Cdf2Header; matchedKey: Buffer } {
  if (headerBuf.length < CDF2_HEADER_SIZE || !isCdf2Prefix(headerBuf)) {
    throw new Error("Cabeçalho CDF2 ausente ou inválido.");
  }

  const version = headerBuf.readUInt8(4);
  if (version !== CDF2_VERSION) {
    throw new Error(`Versão CDF2 não suportada: ${version}.`);
  }

  const chunkSize = headerBuf.readUInt32BE(5);
  if (chunkSize <= 0) {
    throw new Error("chunkSize inválido no cabeçalho CDF2.");
  }

  const nonceBase = Buffer.from(headerBuf.subarray(9, 25));
  const originalSizeBig = headerBuf.readBigUInt64BE(25);
  if (originalSizeBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Tamanho do arquivo excede MAX_SAFE_INTEGER.");
  }
  const originalSize = Number(originalSizeBig);
  const headerPrefix = headerBuf.subarray(0, 33);
  const headerMac = headerBuf.subarray(33, CDF2_HEADER_SIZE);

  if (candidateKeys.length === 0) {
    throw new Error(
      "Arquivo cifrado (CDF2) encontrado, mas DRIVE_FILE_KEY / DRIVE_NAME_KEY não está configurada.",
    );
  }

  for (const key of candidateKeys) {
    const { macKey } = deriveFileSubkeys(key);
    const expectedMac = crypto.createHmac("sha256", macKey).update(headerPrefix).digest();
    if (crypto.timingSafeEqual(headerMac, expectedMac)) {
      return {
        header: {
          version,
          chunkSize,
          nonceBase,
          originalSize,
          totalChunks: originalSize === 0 ? 0 : Math.ceil(originalSize / chunkSize),
        },
        matchedKey: key,
      };
    }
  }

  throw new Error(
    "Não foi possível autenticar o cabeçalho CDF2. Verifique se DRIVE_FILE_KEY / DRIVE_NAME_KEY está correta.",
  );
}

function deriveChunkNonce(nonceBase: Buffer, chunkIndex: number): Buffer {
  const nonce = Buffer.alloc(12);
  nonceBase.copy(nonce, 0, 0, 8);
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(chunkIndex >>> 0, 0);
  for (let i = 0; i < 4; i++) {
    nonce[8 + i] = nonceBase[8 + i] ^ counter[i];
  }
  return nonce;
}

function buildChunkAad(nonceBase: Buffer, chunkIndex: number): Buffer {
  const aad = Buffer.alloc(NONCE_BASE_SIZE + 4);
  nonceBase.copy(aad, 0);
  aad.writeUInt32BE(chunkIndex >>> 0, NONCE_BASE_SIZE);
  return aad;
}

export function encryptChunk(
  plainChunk: Buffer,
  chunkIndex: number,
  nonceBase: Buffer,
  encKey: Buffer,
): Buffer {
  const nonce = deriveChunkNonce(nonceBase, chunkIndex);
  const aad = buildChunkAad(nonceBase, chunkIndex);
  const cipher = crypto.createCipheriv("aes-256-gcm", encKey, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plainChunk), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([ciphertext, tag]);
}

export function decryptChunk(
  encryptedChunk: Buffer,
  chunkIndex: number,
  nonceBase: Buffer,
  encKey: Buffer,
): Buffer {
  if (encryptedChunk.length < GCM_TAG_SIZE) {
    throw new Error(`Bloco cifrado #${chunkIndex} truncado.`);
  }
  const ciphertext = encryptedChunk.subarray(0, encryptedChunk.length - GCM_TAG_SIZE);
  const tag = encryptedChunk.subarray(encryptedChunk.length - GCM_TAG_SIZE);

  const nonce = deriveChunkNonce(nonceBase, chunkIndex);
  const aad = buildChunkAad(nonceBase, chunkIndex);
  const decipher = crypto.createDecipheriv("aes-256-gcm", encKey, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);

  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function getExpectedPlainChunkLength(header: Cdf2Header, chunkIndex: number): number {
  if (chunkIndex < 0 || chunkIndex >= header.totalChunks) {
    throw new Error(`Índice de bloco inválido: ${chunkIndex}`);
  }
  if (chunkIndex < header.totalChunks - 1) {
    return header.chunkSize;
  }
  const rem = header.originalSize % header.chunkSize;
  return rem === 0 ? header.chunkSize : rem;
}

export function getEncryptedFileSize(
  originalSize: number,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): number {
  const totalChunks = originalSize === 0 ? 0 : Math.ceil(originalSize / chunkSize);
  return CDF2_HEADER_SIZE + originalSize + totalChunks * GCM_TAG_SIZE;
}

/**
 * Maps a requested plaintext byte range `[start, end]` (inclusive) into the exact
 * encrypted byte range `[encStartByte, encEndByte]` in a CDF2 file.
 */
export function plainRangeToEncryptedChunks(
  start: number,
  end: number,
  header: Cdf2Header,
): EncryptedRangePlan {
  if (header.originalSize === 0) {
    throw new Error("Arquivo CDF2 vazio não possui intervalo de bytes.");
  }
  if (start < 0 || end < start || end >= header.originalSize) {
    throw new Error(`Intervalo inválido [${start}-${end}] para tamanho ${header.originalSize}.`);
  }

  const firstChunk = Math.floor(start / header.chunkSize);
  const lastChunk = Math.floor(end / header.chunkSize);
  const encChunkStride = header.chunkSize + GCM_TAG_SIZE;

  const encStartByte = CDF2_HEADER_SIZE + firstChunk * encChunkStride;
  const lastPlainLen = getExpectedPlainChunkLength(header, lastChunk);
  const encEndByte =
    CDF2_HEADER_SIZE + lastChunk * encChunkStride + lastPlainLen + GCM_TAG_SIZE - 1;

  return {
    firstChunk,
    lastChunk,
    encStartByte,
    encEndByte,
    firstChunkOffset: start - firstChunk * header.chunkSize,
    requestedLength: end - start + 1,
  };
}

/**
 * Creates a Transform stream that decrypts encrypted chunks from `[encStartByte, encEndByte]`
 * and emits only the exact plaintext slice `[start, end]`.
 */
export function createCdf2RangeDecryptStream(
  header: Cdf2Header,
  masterKey: Buffer,
  start: number,
  end: number,
): Transform {
  const plan = plainRangeToEncryptedChunks(start, end, header);
  const { encKey } = deriveFileSubkeys(masterKey);

  let currentChunkIndex = plan.firstChunk;
  let pending: Buffer = Buffer.alloc(0);
  let emittedBytes = 0;

  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      try {
        pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);

        while (currentChunkIndex <= plan.lastChunk) {
          const expectedPlainLen = getExpectedPlainChunkLength(header, currentChunkIndex);
          const expectedEncLen = expectedPlainLen + GCM_TAG_SIZE;

          if (pending.length < expectedEncLen) {
            break;
          }

          const encBlock = pending.subarray(0, expectedEncLen);
          pending = pending.subarray(expectedEncLen);

          const plainBlock = decryptChunk(encBlock, currentChunkIndex, header.nonceBase, encKey);

          let sliceStart = 0;
          if (currentChunkIndex === plan.firstChunk) {
            sliceStart = plan.firstChunkOffset;
          }

          const remainingNeeded = plan.requestedLength - emittedBytes;
          const available = plainBlock.length - sliceStart;
          const take = Math.min(available, remainingNeeded);

          if (take > 0) {
            this.push(plainBlock.subarray(sliceStart, sliceStart + take));
            emittedBytes += take;
          }

          currentChunkIndex += 1;
        }

        callback();
      } catch (err: any) {
        callback(err);
      }
    },
    flush(callback: TransformCallback) {
      if (currentChunkIndex <= plan.lastChunk || emittedBytes !== plan.requestedLength) {
        callback(
          new Error(
            `Stream CDF2 incompleto: esperados ${plan.requestedLength} bytes, recebidos ${emittedBytes}.`,
          ),
        );
        return;
      }
      callback();
    },
  });
}

export function encryptBufferToCdf2(
  plainBuffer: Buffer,
  masterKey: Buffer,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): Buffer {
  const nonceBase = crypto.randomBytes(NONCE_BASE_SIZE);
  const header = encodeCdf2Header(plainBuffer.length, masterKey, chunkSize, nonceBase);
  const { encKey } = deriveFileSubkeys(masterKey);

  const parts: Buffer[] = [header];
  let chunkIndex = 0;
  for (let offset = 0; offset < plainBuffer.length; offset += chunkSize) {
    const slice = plainBuffer.subarray(offset, Math.min(offset + chunkSize, plainBuffer.length));
    parts.push(encryptChunk(slice, chunkIndex, nonceBase, encKey));
    chunkIndex += 1;
  }

  return Buffer.concat(parts);
}

export function decryptCdf2Buffer(encryptedBuffer: Buffer, candidateKeys: Buffer[]): Buffer {
  const { header, matchedKey } = parseAndVerifyCdf2Header(encryptedBuffer, candidateKeys);
  if (header.originalSize === 0) {
    return Buffer.alloc(0);
  }

  const { encKey } = deriveFileSubkeys(matchedKey);
  const outParts: Buffer[] = [];
  let offset = CDF2_HEADER_SIZE;

  for (let i = 0; i < header.totalChunks; i++) {
    const expectedPlainLen = getExpectedPlainChunkLength(header, i);
    const expectedEncLen = expectedPlainLen + GCM_TAG_SIZE;
    if (offset + expectedEncLen > encryptedBuffer.length) {
      throw new Error(`Buffer CDF2 truncado no bloco #${i}.`);
    }
    const encBlock = encryptedBuffer.subarray(offset, offset + expectedEncLen);
    outParts.push(decryptChunk(encBlock, i, header.nonceBase, encKey));
    offset += expectedEncLen;
  }

  return Buffer.concat(outParts);
}

/**
 * Checks if a local file starts with a valid CDF2 header. Returns parsed header or null if plain.
 * Throws if the file starts with CDF2 magic but cannot be authenticated with candidateKeys.
 */
export function inspectLocalCdf2File(
  filePath: string,
  candidateKeys: Buffer[],
): { header: Cdf2Header; matchedKey: Buffer } | null {
  const fd = fs.openSync(filePath, "r");
  try {
    const head = Buffer.alloc(CDF2_HEADER_SIZE);
    const bytesRead = fs.readSync(fd, head, 0, CDF2_HEADER_SIZE, 0);
    if (bytesRead < CDF2_MAGIC.length || !isCdf2Prefix(head.subarray(0, bytesRead))) {
      return null;
    }
    return parseAndVerifyCdf2Header(head.subarray(0, bytesRead), candidateKeys);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Streams a local plaintext file into a CDF2-encrypted file in constant memory.
 */
export function encryptFileToFile(
  srcPath: string,
  destPath: string,
  masterKey: Buffer,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): { originalSize: number; encryptedSize: number } {
  const stat = fs.statSync(srcPath);
  const originalSize = stat.size;
  const nonceBase = crypto.randomBytes(NONCE_BASE_SIZE);
  const header = encodeCdf2Header(originalSize, masterKey, chunkSize, nonceBase);
  const { encKey } = deriveFileSubkeys(masterKey);

  const inFd = fs.openSync(srcPath, "r");
  const outFd = fs.openSync(destPath, "w");

  try {
    fs.writeSync(outFd, header);
    const readBuf = Buffer.allocUnsafe(chunkSize);
    let chunkIndex = 0;
    let totalRead = 0;

    while (totalRead < originalSize) {
      const bytesRead = fs.readSync(inFd, readBuf, 0, chunkSize, totalRead);
      if (bytesRead <= 0) break;

      const plainChunk = readBuf.subarray(0, bytesRead);
      const encChunk = encryptChunk(plainChunk, chunkIndex, nonceBase, encKey);
      fs.writeSync(outFd, encChunk);

      totalRead += bytesRead;
      chunkIndex += 1;
    }

    if (totalRead !== originalSize) {
      throw new Error(`Leitura incompleta ao cifrar ${srcPath}: ${totalRead}/${originalSize}.`);
    }

    return {
      originalSize,
      encryptedSize: getEncryptedFileSize(originalSize, chunkSize),
    };
  } finally {
    fs.closeSync(inFd);
    fs.closeSync(outFd);
  }
}

/**
 * Streams a local CDF2 file back into plaintext in constant memory, verifying every chunk's GCM tag.
 */
export function decryptFileToFile(
  srcPath: string,
  destPath: string,
  candidateKeys: Buffer[],
): { originalSize: number } {
  const inFd = fs.openSync(srcPath, "r");
  const outFd = fs.openSync(destPath, "w");

  try {
    const headerBuf = Buffer.alloc(CDF2_HEADER_SIZE);
    const headerRead = fs.readSync(inFd, headerBuf, 0, CDF2_HEADER_SIZE, 0);
    const { header, matchedKey } = parseAndVerifyCdf2Header(
      headerBuf.subarray(0, headerRead),
      candidateKeys,
    );
    const { encKey } = deriveFileSubkeys(matchedKey);

    let fileOffset = CDF2_HEADER_SIZE;
    let totalWritten = 0;
    const readBuf = Buffer.allocUnsafe(header.chunkSize + GCM_TAG_SIZE);

    for (let i = 0; i < header.totalChunks; i++) {
      const expectedPlainLen = getExpectedPlainChunkLength(header, i);
      const expectedEncLen = expectedPlainLen + GCM_TAG_SIZE;
      const bytesRead = fs.readSync(inFd, readBuf, 0, expectedEncLen, fileOffset);

      if (bytesRead !== expectedEncLen) {
        throw new Error(`Arquivo CDF2 truncado no bloco #${i}.`);
      }

      const plainChunk = decryptChunk(
        readBuf.subarray(0, expectedEncLen),
        i,
        header.nonceBase,
        encKey,
      );
      fs.writeSync(outFd, plainChunk);

      fileOffset += expectedEncLen;
      totalWritten += plainChunk.length;
    }

    if (totalWritten !== header.originalSize) {
      throw new Error(
        `Tamanho decifrado divergente (${totalWritten} vs ${header.originalSize}) em ${srcPath}.`,
      );
    }

    return { originalSize: header.originalSize };
  } finally {
    fs.closeSync(inFd);
    fs.closeSync(outFd);
  }
}

/**
 * Progressive stream/chunk handler that auto-detects CDF2 vs plain files from the first 65 bytes
 * and yields decrypted plaintext buffers as chunks arrive.
 */
export class Cdf2ProgressiveDecryptor {
  private readonly candidateKeys: Buffer[];
  private headerBuf: Buffer = Buffer.alloc(0);
  private mode: "undecided" | "plain" | "cdf2" = "undecided";
  private header: Cdf2Header | null = null;
  private encKey: Buffer | null = null;
  private pending: Buffer = Buffer.alloc(0);
  private currentChunkIndex = 0;
  private decryptedBytes = 0;

  constructor(candidateKeys: Buffer[]) {
    this.candidateKeys = candidateKeys;
  }

  get isEncrypted(): boolean | null {
    if (this.mode === "undecided") return null;
    return this.mode === "cdf2";
  }

  feed(chunk: Buffer): Buffer[] {
    if (chunk.length === 0) return [];

    if (this.mode === "plain") {
      return [chunk];
    }

    if (this.mode === "undecided") {
      this.headerBuf = this.headerBuf.length === 0 ? chunk : Buffer.concat([this.headerBuf, chunk]);

      if (this.headerBuf.length >= CDF2_MAGIC.length && !isCdf2Prefix(this.headerBuf)) {
        this.mode = "plain";
        const out = this.headerBuf;
        this.headerBuf = Buffer.alloc(0);
        return [out];
      }

      if (this.headerBuf.length < CDF2_HEADER_SIZE) {
        return [];
      }

      const { header, matchedKey } = parseAndVerifyCdf2Header(
        this.headerBuf.subarray(0, CDF2_HEADER_SIZE),
        this.candidateKeys,
      );
      this.mode = "cdf2";
      this.header = header;
      this.encKey = deriveFileSubkeys(matchedKey).encKey;
      this.pending = this.headerBuf.subarray(CDF2_HEADER_SIZE);
      this.headerBuf = Buffer.alloc(0);
    } else {
      this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    }

    const outputs: Buffer[] = [];
    while (this.header && this.currentChunkIndex < this.header.totalChunks) {
      const expectedPlainLen = getExpectedPlainChunkLength(this.header, this.currentChunkIndex);
      const expectedEncLen = expectedPlainLen + GCM_TAG_SIZE;

      if (this.pending.length < expectedEncLen) {
        break;
      }

      const encBlock = this.pending.subarray(0, expectedEncLen);
      this.pending = this.pending.subarray(expectedEncLen);

      const plainBlock = decryptChunk(
        encBlock,
        this.currentChunkIndex,
        this.header.nonceBase,
        this.encKey!,
      );
      this.decryptedBytes += plainBlock.length;
      this.currentChunkIndex += 1;
      outputs.push(plainBlock);
    }

    return outputs;
  }

  finish(): Buffer[] {
    if (this.mode === "undecided") {
      if (this.headerBuf.length >= CDF2_MAGIC.length && isCdf2Prefix(this.headerBuf)) {
        throw new Error("Arquivo CDF2 truncado no cabeçalho.");
      }
      this.mode = "plain";
      const out = this.headerBuf;
      this.headerBuf = Buffer.alloc(0);
      return out.length > 0 ? [out] : [];
    }

    if (this.mode === "plain") {
      return [];
    }

    if (
      !this.header ||
      this.currentChunkIndex !== this.header.totalChunks ||
      this.decryptedBytes !== this.header.originalSize ||
      this.pending.length > 0
    ) {
      throw new Error(
        `Download CDF2 incompleto ou corrompido: decifrados ${this.decryptedBytes} de ${this.header?.originalSize ?? 0} bytes.`,
      );
    }

    return [];
  }
}
