import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const MP4_EXTENSIONS = new Set([".mp4", ".m4v", ".mov", ".m4a"]);

/**
 * Reads the duration in seconds of an MP4/M4A/MOV file by scanning top-level ISOBMFF boxes
 * until `moov` -> `mvhd`, using O(boxes) seeks in pure Node (no external binaries needed).
 */
export function extractMp4DurationSeconds(filePath: string): number {
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  if (fileSize < 16) return 0;

  const fd = fs.openSync(filePath, "r");
  try {
    const header = Buffer.alloc(16);
    let offset = 0;

    while (offset + 8 <= fileSize) {
      const read = fs.readSync(fd, header, 0, 16, offset);
      if (read < 8) break;

      const size32 = header.readUInt32BE(0);
      const boxType = header.subarray(4, 8).toString("ascii");
      let headerSize = 8;
      let boxSize = size32;

      if (size32 === 1) {
        if (read < 16) break;
        const size64 = Number(header.readBigUInt64BE(8));
        if (!Number.isFinite(size64) || size64 < 16) break;
        boxSize = size64;
        headerSize = 16;
      } else if (size32 === 0) {
        boxSize = fileSize - offset;
      }

      if (boxSize < headerSize) break;

      if (boxType === "moov") {
        // Parse child boxes inside `moov` to find `mvhd`
        const moovContentSize = Math.min(boxSize - headerSize, 16 * 1024 * 1024);
        const moovBuf = Buffer.allocUnsafe(moovContentSize);
        const moovRead = fs.readSync(fd, moovBuf, 0, moovContentSize, offset + headerSize);
        return parseMvhdFromMoov(moovBuf.subarray(0, moovRead));
      }

      offset += boxSize;
    }

    return 0;
  } finally {
    fs.closeSync(fd);
  }
}

function parseMvhdFromMoov(moovBuf: Buffer): number {
  let pos = 0;

  while (pos + 8 <= moovBuf.length) {
    const size32 = moovBuf.readUInt32BE(pos);
    const boxType = moovBuf.subarray(pos + 4, pos + 8).toString("ascii");
    let headerSize = 8;
    let boxSize = size32;

    if (size32 === 1) {
      if (pos + 16 > moovBuf.length) break;
      boxSize = Number(moovBuf.readBigUInt64BE(pos + 8));
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = moovBuf.length - pos;
    }

    if (boxSize < headerSize || pos + boxSize > moovBuf.length) break;

    if (boxType === "mvhd") {
      const mvhdOffset = pos + headerSize;
      if (mvhdOffset + 20 > moovBuf.length) return 0;

      const version = moovBuf.readUInt8(mvhdOffset);
      if (version === 0) {
        if (mvhdOffset + 20 > moovBuf.length) return 0;
        const timescale = moovBuf.readUInt32BE(mvhdOffset + 12);
        const duration = moovBuf.readUInt32BE(mvhdOffset + 16);
        return timescale > 0 ? Math.round(duration / timescale) : 0;
      }

      if (version === 1) {
        if (mvhdOffset + 32 > moovBuf.length) return 0;
        const timescale = moovBuf.readUInt32BE(mvhdOffset + 20);
        const duration = Number(moovBuf.readBigUInt64BE(mvhdOffset + 24));
        return timescale > 0 ? Math.round(duration / timescale) : 0;
      }

      return 0;
    }

    pos += boxSize;
  }

  return 0;
}

/**
 * Extracts media duration (in seconds) for a local video or audio file.
 * Uses pure-Node MP4 `mvhd` parsing first and falls back to `ffprobe` if installed.
 */
export function extractLocalMediaDurationSeconds(filePath: string, hintFileName?: string): number {
  const ext = path.extname(hintFileName || filePath).toLowerCase();

  if (MP4_EXTENSIONS.has(ext)) {
    try {
      const mp4Duration = extractMp4DurationSeconds(filePath);
      if (mp4Duration > 0) {
        return mp4Duration;
      }
    } catch {
      // Fall through to ffprobe if malformed
    }
  }

  const mediaExtensions = new Set([
    ".mp4",
    ".m4v",
    ".mov",
    ".mkv",
    ".webm",
    ".avi",
    ".mp3",
    ".m4a",
    ".wav",
    ".ogg",
    ".oga",
    ".aac",
    ".flac",
    ".opus",
  ]);

  if (!mediaExtensions.has(ext)) {
    return 0;
  }

  try {
    const out = execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        filePath,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 },
    );
    const parsed = Number.parseFloat(out.trim());
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 0;
  } catch {
    return 0;
  }
}
