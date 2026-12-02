import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { transformCourseWithFiles } from "@/infra/scripts/crypt-course-names";
import { buildTree, DriveItem } from "@/services/drive/buildTree";
import {
  clearDriveProbeCache,
  probeDriveFileFormat,
  streamCdf2DriveFile,
} from "@/services/drive/driveStream";
import {
  CDF2_HEADER_SIZE,
  Cdf2ProgressiveDecryptor,
  createCdf2RangeDecryptStream,
  decryptCdf2Buffer,
  encryptBufferToCdf2,
  GCM_TAG_SIZE,
  inspectLocalCdf2File,
  parseAndVerifyCdf2Header,
  plainRangeToEncryptedChunks,
} from "@/services/drive/fileCrypto";
import {
  decodeCdfManifest,
  ENCRYPTED_MANIFEST_FILENAME,
  getCompactManifestFileName,
} from "@/services/drive/manifestCrypto";
import { extractLocalMediaDurationSeconds } from "@/services/drive/mediaDuration";
import {
  generateDriveCryptoKey,
  hashCompactDriveName,
  isCompactDriveName,
  parseCryptoKey,
} from "@/services/drive/nameCrypto";

function buildSyntheticMp4Buffer(durationSeconds: number, timescale = 1000): Buffer {
  // ftyp box (16 bytes)
  const ftyp = Buffer.alloc(16);
  ftyp.writeUInt32BE(16, 0);
  ftyp.write("ftyp", 4, "ascii");
  ftyp.write("isom", 8, "ascii");

  // mdat box (24 bytes)
  const mdat = Buffer.alloc(24);
  mdat.writeUInt32BE(24, 0);
  mdat.write("mdat", 4, "ascii");

  // mvhd v0 box (108 bytes total)
  const mvhd = Buffer.alloc(108);
  mvhd.writeUInt32BE(108, 0);
  mvhd.write("mvhd", 4, "ascii");
  mvhd.writeUInt8(0, 8); // version 0
  mvhd.writeUInt32BE(timescale, 20);
  mvhd.writeUInt32BE(durationSeconds * timescale, 24);

  // moov box wrapping mvhd
  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write("moov", 4, "ascii");
  mvhd.copy(moov, 8);

  return Buffer.concat([ftyp, mdat, moov]);
}

function collectTransform(stream: NodeJS.ReadWriteStream, input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (d) => chunks.push(Buffer.from(d)));
    stream.on("error", reject);
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.write(input);
    stream.end();
  });
}

describe("CDF2 block file encryption (fileCrypto)", () => {
  const key = parseCryptoKey(generateDriveCryptoKey());
  const chunkSize = 16 * 1024; // 16 KiB for multi-chunk testing
  const plainData = crypto.randomBytes(100 * 1024 + 321); // 7 chunks (last partial)
  const encryptedData = encryptBufferToCdf2(plainData, key, chunkSize);

  test("roundtrips multi-chunk buffer cleanly", () => {
    const { header } = parseAndVerifyCdf2Header(encryptedData, [key]);
    expect(header.originalSize).toBe(plainData.length);
    expect(header.chunkSize).toBe(chunkSize);
    expect(header.totalChunks).toBe(7);

    const decrypted = decryptCdf2Buffer(encryptedData, [key]);
    expect(decrypted.equals(plainData)).toBe(true);
  });

  test("decrypts arbitrary HTTP Range slices including cross-chunk boundaries", async () => {
    const { header, matchedKey } = parseAndVerifyCdf2Header(encryptedData, [key]);

    const ranges: Array<[number, number]> = [
      [0, 1], // Safari 2-byte probe
      [chunkSize - 10, chunkSize + 10], // Exact boundary between chunk 0 and chunk 1
      [35000, 65000], // Across multiple middle chunks
      [plainData.length - 500, plainData.length - 1], // Tail of file
      [0, plainData.length - 1], // Full file
    ];

    for (const [start, end] of ranges) {
      const plan = plainRangeToEncryptedChunks(start, end, header);
      const encryptedSlice = encryptedData.subarray(plan.encStartByte, plan.encEndByte + 1);
      const stream = createCdf2RangeDecryptStream(header, matchedKey, start, end);
      const out = await collectTransform(stream, encryptedSlice);

      expect(out.length).toBe(end - start + 1);
      expect(out.equals(plainData.subarray(start, end + 1))).toBe(true);
    }
  });

  test("progressive decryptor handles arbitrary incoming stream fragments and plain passthrough", () => {
    const decryptor = new Cdf2ProgressiveDecryptor([key]);
    const out: Buffer[] = [];

    // Feed in awkward tiny slices (e.g. 13, 37, 4099 bytes)
    let pos = 0;
    const stepSizes = [13, 37, 100, 4099, 12345];
    let stepIdx = 0;
    while (pos < encryptedData.length) {
      const step = stepSizes[stepIdx % stepSizes.length];
      stepIdx += 1;
      const slice = encryptedData.subarray(pos, Math.min(pos + step, encryptedData.length));
      out.push(...decryptor.feed(slice));
      pos += slice.length;
    }
    out.push(...decryptor.finish());

    expect(decryptor.isEncrypted).toBe(true);
    expect(Buffer.concat(out).equals(plainData)).toBe(true);

    // Plain passthrough
    const plainOnly = Buffer.from("plain-video-bytes-without-cdf2-header");
    const plainDec = new Cdf2ProgressiveDecryptor([key]);
    const passthrough = [...plainDec.feed(plainOnly), ...plainDec.finish()];
    expect(plainDec.isEncrypted).toBe(false);
    expect(Buffer.concat(passthrough).equals(plainOnly)).toBe(true);
  });

  test("rejects wrong key, missing key, tampered chunk, and swapped chunks", () => {
    const wrongKey = parseCryptoKey(generateDriveCryptoKey());
    expect(() => parseAndVerifyCdf2Header(encryptedData, [])).toThrow(/não está configurada/);
    expect(() => parseAndVerifyCdf2Header(encryptedData, [wrongKey])).toThrow(/autenticar/);

    // Tamper 1 byte inside chunk 0 ciphertext
    const tampered = Buffer.from(encryptedData);
    tampered[CDF2_HEADER_SIZE + 50] ^= 0xff;
    expect(() => decryptCdf2Buffer(tampered, [key])).toThrow();

    // Swap chunk 0 and chunk 1 (each is chunkSize + GCM_TAG_SIZE)
    const stride = chunkSize + GCM_TAG_SIZE;
    const swapped = Buffer.from(encryptedData);
    const c0 = Buffer.from(swapped.subarray(CDF2_HEADER_SIZE, CDF2_HEADER_SIZE + stride));
    const c1 = Buffer.from(
      swapped.subarray(CDF2_HEADER_SIZE + stride, CDF2_HEADER_SIZE + 2 * stride),
    );
    c1.copy(swapped, CDF2_HEADER_SIZE);
    c0.copy(swapped, CDF2_HEADER_SIZE + stride);
    expect(() => decryptCdf2Buffer(swapped, [key])).toThrow();
  });
});

describe("Direct CDF2 Drive streaming (driveStream)", () => {
  afterEach(() => {
    clearDriveProbeCache();
    jest.restoreAllMocks();
  });

  test("probes CDF2 header and streams decrypted HTTP 206 Range from mocked Drive", async () => {
    const key = parseCryptoKey(generateDriveCryptoKey());
    const plain = crypto.randomBytes(80 * 1024);
    const encrypted = encryptBufferToCdf2(plain, key, 16 * 1024);

    const mockFetchStream = jest.fn(async (_fileId: string, rangeHeader?: string) => {
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader || "");
      if (!match) {
        return new Response(new Uint8Array(encrypted), { status: 200 });
      }
      const s = Number(match[1]);
      const e = Math.min(Number(match[2]), encrypted.length - 1);
      const slice = encrypted.subarray(s, e + 1);
      return new Response(new Uint8Array(slice), {
        status: 206,
        headers: {
          "content-range": `bytes ${s}-${e}/${encrypted.length}`,
          "content-length": String(slice.length),
          "content-type": "application/octet-stream",
        },
      });
    });

    const probe = await probeDriveFileFormat("drive-file-1", [key], mockFetchStream);
    expect(probe?.isEncrypted).toBe(true);
    if (!probe || !probe.isEncrypted) return;

    const req = new EventEmitter() as any;
    const bodyChunks: Buffer[] = [];
    let statusCode = 0;
    let headers: Record<string, any> = {};

    const res: any = new EventEmitter();
    res.writableEnded = false;
    res.setHeader = (k: string, v: any) => {
      headers[k.toLowerCase()] = v;
    };
    res.writeHead = (code: number, h: Record<string, any>) => {
      statusCode = code;
      for (const [k, v] of Object.entries(h)) {
        headers[k.toLowerCase()] = v;
      }
    };
    res.write = (chunk: Buffer) => {
      bodyChunks.push(Buffer.from(chunk));
      return true;
    };
    res.end = (chunk?: Buffer) => {
      if (chunk) bodyChunks.push(Buffer.from(chunk));
      res.writableEnded = true;
      res.emit("finish");
    };

    const done = new Promise<void>((resolve) => res.on("finish", resolve));

    const streamed = await streamCdf2DriveFile({
      driveFileId: "drive-file-1",
      header: probe.header,
      matchedKey: probe.matchedKey,
      mimeType: "video/mp4",
      isPdf: false,
      rangeHeader: "bytes=16000-20000",
      req,
      res,
      fetchStream: mockFetchStream,
    });

    expect(streamed).toBe(true);
    await done;

    expect(statusCode).toBe(206);
    expect(headers["content-type"]).toBe("video/mp4");
    expect(headers["content-range"]).toBe(`bytes 16000-20000/${plain.length}`);
    expect(headers["content-length"]).toBe(4001);
    expect(Buffer.concat(bodyChunks).equals(plain.subarray(16000, 20001))).toBe(true);
    expect(mockFetchStream).toHaveBeenCalledTimes(2); // 1 probe + 1 encrypted range fetch
  });
});

describe("End-to-end Fase 2: CLI file encryption + MP4 duration + manifest + buildTree + decrypt", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cdf-fase2-test-"));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test("encrypts names & contents, extracts MP4 duration into manifest.cdf, feeds buildTree, and decrypts back", () => {
    const courseDir = path.join(tempRoot, "Curso Fase 2");
    const modDir = path.join(courseDir, "001. Modulo Teste");
    const lesDir = path.join(modDir, "01. Aula MP4");
    fs.mkdirSync(lesDir, { recursive: true });

    const mp4Bytes = buildSyntheticMp4Buffer(315); // 5m15s = 315s
    const pdfBytes = Buffer.from("%PDF-1.4 synthetic pdf content for testing");
    fs.writeFileSync(path.join(lesDir, "001. Video.mp4"), mp4Bytes);
    fs.writeFileSync(path.join(lesDir, "002. Apostila.pdf"), pdfBytes);
    fs.writeFileSync(path.join(modDir, "desktop.ini"), "junk");

    expect(extractLocalMediaDurationSeconds(path.join(lesDir, "001. Video.mp4"))).toBe(315);

    const nameKeyHex = generateDriveCryptoKey();
    const fileKeyHex = generateDriveCryptoKey();
    const nameKey = parseCryptoKey(nameKeyHex);
    const fileKey = parseCryptoKey(fileKeyHex);

    // 1. Encrypt names + files
    const { filesSummary } = transformCourseWithFiles(courseDir, {
      mode: "encrypt",
      nameKeys: [nameKey],
      fileKeys: [fileKey],
      cleanJunk: true,
    });

    expect(filesSummary.processedFiles).toBe(2);
    expect(filesSummary.durationsDetected).toBe(1);
    expect(filesSummary.manifestEntriesCount).toBe(2);
    expect(filesSummary.manifestPath).toBeTruthy();

    // Check manifest.cdf is encrypted on disk with compact 19-char filename
    const manifestName = path.basename(filesSummary.manifestPath!);
    expect(manifestName).toBe(getCompactManifestFileName(nameKey));
    const decodedManifest = decodeCdfManifest(fs.readFileSync(filesSummary.manifestPath!), [
      fileKey,
    ]);
    expect(decodedManifest.version).toBe(2);
    expect(decodedManifest.names?.[manifestName]).toBe(ENCRYPTED_MANIFEST_FILENAME);
    expect(decodedManifest.entries["001. Modulo Teste/01. Aula MP4/001. Video.mp4"]).toEqual({
      sizeBytes: mp4Bytes.length,
      durationSeconds: 315,
    });

    // Check files on disk are compact c2_ (19 chars) and CDF2 encrypted
    const encModName = hashCompactDriveName("001. Modulo Teste", nameKey);
    const encLesName = hashCompactDriveName("01. Aula MP4", nameKey);
    const encVidName = hashCompactDriveName("001. Video.mp4", nameKey);
    const encPdfName = hashCompactDriveName("002. Apostila.pdf", nameKey);
    expect(isCompactDriveName(encModName)).toBe(true);
    expect(encVidName).toHaveLength(19);

    const encVidPath = path.join(courseDir, encModName, encLesName, encVidName);
    expect(inspectLocalCdf2File(encVidPath, [fileKey])?.header.originalSize).toBe(mp4Bytes.length);

    // 2. Simulate Drive listing (no extensions, application/octet-stream, NO videoMediaMetadata)
    const simulatedDriveItems: DriveItem[] = [
      {
        id: "manifest-id",
        name: manifestName,
        mimeType: "application/octet-stream",
        parents: ["root"],
      },
      {
        id: "mod-id",
        name: encModName,
        mimeType: "application/vnd.google-apps.folder",
        parents: ["root"],
      },
      {
        id: "les-id",
        name: encLesName,
        mimeType: "application/vnd.google-apps.folder",
        parents: ["mod-id"],
      },
      {
        id: "vid-id",
        name: encVidName,
        mimeType: "application/octet-stream",
        size: "999999",
        parents: ["les-id"],
      },
      {
        id: "pdf-id",
        name: encPdfName,
        mimeType: "application/octet-stream",
        size: "888888",
        parents: ["les-id"],
      },
    ];

    const tree = buildTree(simulatedDriveItems, {
      rootFolderId: "root",
      decryptKeys: [nameKey],
      manifestNames: decodedManifest.names,
      manifestEntries: decodedManifest.entries,
    });

    expect(tree.materialsCount).toBe(2); // manifest.cdf ignored
    expect(tree.totalDurationSeconds).toBe(315);
    const [vidMat, pdfMat] = tree.modules[0].lessons[0].materials;
    expect(vidMat).toMatchObject({
      title: "001. Video",
      kind: "video",
      mime: "video/mp4",
      durationSeconds: 315,
      sizeBytes: mp4Bytes.length,
    });
    expect(pdfMat).toMatchObject({
      title: "002. Apostila",
      kind: "pdf",
      mime: "application/pdf",
      sizeBytes: pdfBytes.length,
    });

    // 3. Decrypt everything back to exact original bytes & names
    const decResult = transformCourseWithFiles(courseDir, {
      mode: "decrypt",
      nameKeys: [nameKey],
      fileKeys: [fileKey],
    });
    expect(decResult.filesSummary.processedFiles).toBe(2);
    expect(fs.existsSync(filesSummary.manifestPath!)).toBe(false);
    expect(fs.readFileSync(path.join(lesDir, "001. Video.mp4")).equals(mp4Bytes)).toBe(true);
    expect(fs.readFileSync(path.join(lesDir, "002. Apostila.pdf")).equals(pdfBytes)).toBe(true);
  });
});
