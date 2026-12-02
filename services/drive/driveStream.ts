import { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { getDriveFileStream } from "./client";
import {
  CDF2_HEADER_SIZE,
  Cdf2Header,
  createCdf2RangeDecryptStream,
  getConfiguredDriveFileKeys,
  isCdf2Prefix,
  parseAndVerifyCdf2Header,
  plainRangeToEncryptedChunks,
} from "./fileCrypto";
import { parseRangeHeader } from "./mediaCache";

export type DriveFileProbeResult =
  | { isEncrypted: false }
  | { isEncrypted: true; header: Cdf2Header; matchedKey: Buffer };

const MAX_PROBE_CACHE_ENTRIES = 500;
const probeCache = new Map<string, DriveFileProbeResult>();

function setProbeCache(driveFileId: string, result: DriveFileProbeResult): void {
  if (probeCache.size >= MAX_PROBE_CACHE_ENTRIES) {
    const oldestKey = probeCache.keys().next().value;
    if (oldestKey) {
      probeCache.delete(oldestKey);
    }
  }
  probeCache.set(driveFileId, result);
}

export function clearDriveProbeCache(): void {
  probeCache.clear();
}

/**
 * Probes the first 65 bytes of a Drive file to determine whether it uses CDF2 block encryption.
 * Returns `null` when Drive is unreachable/unauthenticated (e.g. offline dev mode).
 */
export async function probeDriveFileFormat(
  driveFileId: string,
  candidateKeys: Buffer[] = getConfiguredDriveFileKeys(),
  fetchStream: typeof getDriveFileStream = getDriveFileStream,
): Promise<DriveFileProbeResult | null> {
  const cached = probeCache.get(driveFileId);
  if (cached) {
    return cached;
  }

  const probeRes = await fetchStream(driveFileId, `bytes=0-${CDF2_HEADER_SIZE - 1}`);
  if (!probeRes || (!probeRes.ok && probeRes.status !== 206)) {
    return null;
  }

  const headerBuf = Buffer.from(await probeRes.arrayBuffer());
  if (!isCdf2Prefix(headerBuf)) {
    const plainResult: DriveFileProbeResult = { isEncrypted: false };
    setProbeCache(driveFileId, plainResult);
    return plainResult;
  }

  const { header, matchedKey } = parseAndVerifyCdf2Header(headerBuf, candidateKeys);
  const encryptedResult: DriveFileProbeResult = {
    isEncrypted: true,
    header,
    matchedKey,
  };
  setProbeCache(driveFileId, encryptedResult);
  return encryptedResult;
}

/**
 * Streams a CDF2-encrypted Drive file directly to the HTTP response, translating any browser
 * `Range` header into the exact encrypted byte chunks and decrypting on the fly.
 */
export async function streamCdf2DriveFile(params: {
  driveFileId: string;
  header: Cdf2Header;
  matchedKey: Buffer;
  mimeType: string;
  isPdf: boolean;
  rangeHeader?: string;
  req: IncomingMessage;
  res: ServerResponse;
  fetchStream?: typeof getDriveFileStream;
}): Promise<boolean> {
  const {
    driveFileId,
    header,
    matchedKey,
    mimeType,
    isPdf,
    rangeHeader,
    req,
    res,
    fetchStream = getDriveFileStream,
  } = params;
  const totalSize = header.originalSize;

  if (isPdf) {
    res.setHeader("Content-Disposition", 'inline; filename="documento.pdf"');
  }

  if (totalSize === 0) {
    res.writeHead(200, {
      "Content-Type": mimeType,
      "Content-Length": 0,
      "Accept-Ranges": "bytes",
    });
    res.end();
    return true;
  }

  let start = 0;
  let end = totalSize - 1;
  let statusCode = 200;

  if (rangeHeader) {
    const parsedRange = parseRangeHeader(rangeHeader, totalSize);
    if (parsedRange === "unsatisfiable") {
      res.writeHead(416, {
        "Content-Range": `bytes */${totalSize}`,
      });
      res.end();
      return true;
    }

    if (parsedRange) {
      start = parsedRange.start;
      end = parsedRange.end;
      statusCode = 206;
    }
  }

  const chunkPlan = plainRangeToEncryptedChunks(start, end, header);
  const driveRes = await fetchStream(
    driveFileId,
    `bytes=${chunkPlan.encStartByte}-${chunkPlan.encEndByte}`,
  );

  if (!driveRes || (!driveRes.ok && driveRes.status !== 206) || !driveRes.body) {
    return false;
  }

  const headers: Record<string, string | number> = {
    "Content-Type": mimeType,
    "Accept-Ranges": "bytes",
    "Content-Length": chunkPlan.requestedLength,
  };

  if (statusCode === 206) {
    headers["Content-Range"] = `bytes ${start}-${end}/${totalSize}`;
  }
  if (isPdf) {
    headers["Content-Disposition"] = 'inline; filename="documento.pdf"';
  }

  res.writeHead(statusCode, headers);

  const nodeStream = Readable.fromWeb(driveRes.body as any);
  const decryptStream = createCdf2RangeDecryptStream(header, matchedKey, start, end);

  const cleanup = () => {
    nodeStream.destroy();
    decryptStream.destroy();
  };

  req.on("close", cleanup);
  decryptStream.on("error", (err) => {
    console.error(`Erro ao decifrar stream CDF2 (${driveFileId}):`, err);
    cleanup();
    if (!res.writableEnded) {
      res.end();
    }
  });

  nodeStream.pipe(decryptStream).pipe(res);
  return true;
}
