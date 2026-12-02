import fs from "node:fs";
import path from "node:path";
import { ServerResponse } from "node:http";
import { getAccessToken } from "./client";
import { Cdf2ProgressiveDecryptor, getConfiguredDriveFileKeys } from "./fileCrypto";

const CACHE_DIR = path.join(process.cwd(), ".cache", "media");

// Limite máximo de armazenamento do cache local em disco (padrão 25 GB)
const MAX_CACHE_SIZE_BYTES = (Number(process.env.MEDIA_CACHE_MAX_GB) || 25) * 1024 * 1024 * 1024;

// Mapeia downloads em andamento para não duplicar requisições para o mesmo arquivo
const activeDownloads = new Map<string, Promise<string>>();

/**
 * Atualiza o timestamp de acesso do arquivo para manter os mais assistidos no cache
 */
export function touchCacheFile(filePath: string): void {
  try {
    const now = new Date();
    fs.utimesSync(filePath, now, now);
  } catch {}
}

/**
 * Remove arquivos menos recentemente usados (LRU) se o diretório de cache ultrapassar o teto.
 * Também remove downloads incompletos (`.downloading`) antigos, de processos que morreram.
 */
export function evictOldCacheFiles(bytesToReserve: number = 0): void {
  if (!fs.existsSync(CACHE_DIR)) return;

  try {
    const now = Date.now();
    const staleDownloadThreshold = 6 * 60 * 60 * 1000;
    const entries = fs.readdirSync(CACHE_DIR);

    for (const name of entries) {
      if (!name.endsWith(".downloading")) continue;
      const fullPath = path.join(CACHE_DIR, name);
      try {
        const stat = fs.statSync(fullPath);
        if (now - Math.max(stat.mtimeMs, stat.ctimeMs) > staleDownloadThreshold) {
          fs.unlinkSync(fullPath);
        }
      } catch {}
    }

    const files = entries
      .filter((name) => !name.endsWith(".downloading"))
      .map((name) => {
        const fullPath = path.join(CACHE_DIR, name);
        try {
          const stat = fs.statSync(fullPath);
          return {
            path: fullPath,
            size: stat.size,
            time: stat.mtimeMs || stat.ctimeMs || 0,
          };
        } catch {
          return null;
        }
      })
      .filter(Boolean) as Array<{ path: string; size: number; time: number }>;

    const totalCurrentSize = files.reduce((acc, f) => acc + f.size, 0);

    // Se o tamanho total + o download novo ultrapassar o teto configurado
    if (totalCurrentSize + bytesToReserve > MAX_CACHE_SIZE_BYTES) {
      // Ordena pelos mais antigos primeiro (LRU - Least Recently Used)
      files.sort((a, b) => a.time - b.time);

      // Meta: reduzir até 80% do limite máximo para não ficar limpando a cada pequeno chunk
      const targetSize = MAX_CACHE_SIZE_BYTES * 0.8;
      let currentSize = totalCurrentSize;

      for (const file of files) {
        if (currentSize + bytesToReserve <= targetSize) break;
        try {
          fs.unlinkSync(file.path);
          currentSize -= file.size;
        } catch {}
      }
    }
  } catch (err) {
    console.error("Aviso: Falha na limpeza de cache LRU:", err);
  }
}

export function getExtensionFromMime(mimeType: string): string {
  const normalized = (mimeType || "").split(";")[0].trim().toLowerCase();
  if (normalized === "video/webm") return "webm";
  if (normalized === "video/x-matroska") return "mkv";
  if (normalized === "video/quicktime") return "mov";
  if (normalized === "video/x-msvideo") return "avi";
  if (normalized.includes("mp4") && normalized.startsWith("audio/")) return "m4a";
  if (normalized.includes("mp4")) return "mp4";
  if (normalized.includes("mpeg") || normalized.includes("mp3")) return "mp3";
  if (normalized.includes("wav")) return "wav";
  if (normalized.includes("ogg")) return "ogg";
  if (normalized.includes("flac")) return "flac";
  if (normalized.includes("aac")) return "aac";
  if (normalized.includes("opus")) return "opus";
  if (normalized.includes("pdf")) return "pdf";
  if (normalized === "image/png") return "png";
  if (normalized === "image/jpeg") return "jpg";
  if (normalized === "image/webp") return "webp";
  if (normalized === "image/gif") return "gif";
  if (normalized === "image/svg+xml") return "svg";
  if (normalized === "text/markdown") return "md";
  if (normalized === "text/html") return "html";
  if (normalized === "text/plain") return "txt";
  return "bin";
}

export function getCachePath(driveFileId: string, mimeType: string = "video/mp4"): string {
  const ext = getExtensionFromMime(mimeType);
  return path.join(CACHE_DIR, `${driveFileId}.${ext}`);
}

export function isMediaCached(driveFileId: string, mimeType: string = "video/mp4"): boolean {
  const filePath = getCachePath(driveFileId, mimeType);
  return fs.existsSync(filePath);
}

/**
 * Garante que o arquivo esteja em cache no disco local.
 * Se já estiver, retorna imediatamente o caminho.
 * Se não estiver, baixa do Google Drive em alta velocidade e salva.
 */
export async function ensureMediaCached(
  driveFileId: string,
  mimeType: string = "video/mp4",
): Promise<string> {
  if (!fs.existsSync(CACHE_DIR)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
  }

  // Aproveita a chamada para limpar downloads interrompidos e respeitar o teto.
  evictOldCacheFiles(0);

  const finalPath = getCachePath(driveFileId, mimeType);

  // Se já existe e tem tamanho maior que zero, retorna direto
  if (fs.existsSync(finalPath)) {
    const stat = fs.statSync(finalPath);
    if (stat.size > 0) {
      return finalPath;
    }
  }

  // Se já tem um download em andamento para este mesmo arquivo, aguarda ele
  if (activeDownloads.has(driveFileId)) {
    return activeDownloads.get(driveFileId)!;
  }

  const downloadPromise = (async () => {
    const tempPath = `${finalPath}.downloading`;
    const token = await getAccessToken();

    if (!token) {
      throw new Error("Não foi possível autenticar com o Google Drive para baixar a mídia.");
    }

    const url = `https://www.googleapis.com/drive/v3/files/${driveFileId}?alt=media&supportsAllDrives=true`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!res.ok) {
      throw new Error(
        `Google Drive API retornou status ${res.status} ao baixar arquivo ${driveFileId}`,
      );
    }

    if (!res.body) {
      throw new Error("Resposta do Drive sem body.");
    }

    const reader = res.body.getReader();
    const decryptor = new Cdf2ProgressiveDecryptor(getConfiguredDriveFileKeys());
    const outFd = fs.openSync(tempPath, "w");

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const plainBuffers = decryptor.feed(Buffer.from(value));
        for (const buf of plainBuffers) {
          fs.writeSync(outFd, buf);
        }
      }

      for (const buf of decryptor.finish()) {
        fs.writeSync(outFd, buf);
      }

      fs.closeSync(outFd);

      // Garante espaço no limite LRU antes de mover o arquivo para o cache definitivo
      try {
        const tempStat = fs.statSync(tempPath);
        evictOldCacheFiles(tempStat.size);
      } catch {}

      // Renomeia o arquivo temporário para o final atômico
      fs.renameSync(tempPath, finalPath);
      touchCacheFile(finalPath);
      return finalPath;
    } catch (err) {
      try {
        fs.closeSync(outFd);
      } catch {}
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
      throw err;
    } finally {
      activeDownloads.delete(driveFileId);
    }
  })();

  activeDownloads.set(driveFileId, downloadPromise);
  return downloadPromise;
}

/**
 * Interpreta um header Range simples (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`).
 * Retorna `null` para sintaxe inválida/multi-range e `"unsatisfiable"` quando o range
 * não pode ser atendido.
 */
export function parseRangeHeader(
  rangeHeader: string,
  totalSize: number,
): { start: number; end: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return null;

  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return null;

  let start: number;
  let end: number;

  if (!startStr) {
    const suffixLength = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return null;
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    end = endStr ? Number.parseInt(endStr, 10) : totalSize - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start > end || start >= totalSize) return "unsatisfiable";

  return { start, end: Math.min(end, totalSize - 1) };
}

/**
 * Serve um arquivo local do disco com suporte completo a Range Requests (HTTP 206)
 */
export function streamLocalFile(
  filePath: string,
  rangeHeader: string | undefined,
  mimeType: string,
  res: ServerResponse,
): void {
  touchCacheFile(filePath);
  const stat = fs.statSync(filePath);
  const totalSize = stat.size;

  res.setHeader("Content-Type", mimeType);
  res.setHeader("Accept-Ranges", "bytes");

  if (rangeHeader) {
    const parsedRange = parseRangeHeader(rangeHeader, totalSize);

    if (parsedRange === "unsatisfiable") {
      res.writeHead(416, {
        "Content-Range": `bytes */${totalSize}`,
      });
      res.end();
      return;
    }

    if (parsedRange) {
      const { start, end } = parsedRange;
      const chunkSize = end - start + 1;

      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${totalSize}`,
        "Accept-Ranges": "bytes",
        "Content-Length": chunkSize,
        "Content-Type": mimeType,
      });

      const stream = fs.createReadStream(filePath, { start, end });
      stream.pipe(res);
      return;
    }
  }

  res.writeHead(200, {
    "Content-Length": totalSize,
    "Content-Type": mimeType,
    "Accept-Ranges": "bytes",
  });

  const stream = fs.createReadStream(filePath);
  stream.pipe(res);
}
