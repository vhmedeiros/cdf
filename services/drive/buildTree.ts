import {
  decryptDriveName,
  hashCompactDriveName,
  isCompactDriveName,
  isEncryptedDriveName,
} from "./nameCrypto";

export type DriveItem = {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  md5Checksum?: string;
  modifiedTime?: string;
  parents?: string[];
  videoMediaMetadata?: {
    durationMillis?: string;
  };
  shortcutDetails?: {
    targetId?: string;
    targetMimeType?: string;
  };
};

export type FilesManifest = {
  name?: string;
  modules?: Array<{
    name: string;
    lessons?: Array<{
      name: string;
      files?: Array<{
        id: string;
        name: string;
        duration?: number;
      }>;
    }>;
  }>;
};

export type MaterialKind =
  | "video"
  | "audio"
  | "pdf"
  | "doc"
  | "image"
  | "link"
  | "markdown"
  | "html"
  | "text"
  | "other";

export type ParsedMaterial = {
  driveFileId: string;
  rawName: string;
  title: string;
  kind: MaterialKind;
  mime: string;
  sizeBytes: number;
  durationSeconds: number;
  md5?: string;
  driveModifiedTime?: string;
  position: number;
};

export type ParsedLesson = {
  driveFolderId?: string | null;
  rawName: string;
  title: string;
  position: number;
  durationSeconds: number;
  materials: ParsedMaterial[];
};

export type ParsedModule = {
  driveFolderId?: string;
  rawName: string;
  title: string;
  position: number;
  lessons: ParsedLesson[];
};

export type ParsedTree = {
  modules: ParsedModule[];
  totalDurationSeconds: number;
  materialsCount: number;
};

export type ManifestPathEntry = {
  durationSeconds?: number;
  sizeBytes?: number;
};

export type BuildTreeOptions = {
  rootFolderId: string;
  strategy?: "auto" | "folders" | "files";
  manifest?: FilesManifest | null;
  manifestNames?: Record<string, string> | null;
  manifestEntries?: Record<string, ManifestPathEntry> | null;
  decryptKeys?: string | Buffer | Array<string | Buffer>;
};

const FOLDER_MIME = "application/vnd.google-apps.folder";
const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";

// Nome do módulo criado para os arquivos soltos na raiz da pasta do curso
const ROOT_MODULE_FLAT = "Aulas"; // curso sem nenhuma subpasta
const ROOT_MODULE_MIXED = "Materiais do curso"; // curso com subpastas + arquivos soltos

const IGNORED_FILENAMES = new Set([
  "index.html",
  "script.js",
  "style.css",
  "files_manifest.json",
  "manifest.cdf",
  "player.html",
  // Arquivos de sistema que o Windows/macOS deixam nas pastas sincronizadas
  "desktop.ini",
  "thumbs.db",
  ".ds_store",
]);

export function cleanTitle(rawName: string, isFolder: boolean = false): string {
  let name = rawName;

  // Se não for pasta, remove extensão comum de arquivo (.mp4, .pdf, .docx, etc.)
  if (!isFolder) {
    name = name.replace(/\.[a-zA-Z0-9]{2,5}$/, "");
  }

  // Se o nome tiver mais de 2 pontos como separadores entre palavras (ex: "Direito.Constitucional.Aula")
  // substitui os pontos intermediários por espaços, preservando formatos como "01. Aula"
  if ((name.match(/\./g) || []).length >= 2) {
    name = name.replace(/\./g, " ");
  }

  // Substitui múltiplos underlines por espaços
  name = name.replace(/_+/g, " ");

  // Normaliza múltiplos espaços e limpa pontas, preservando números da sequência (ex: "001 Aula", "02 - Módulo")
  return name.replace(/\s+/g, " ").trim() || rawName;
}

export function naturalSortCompare(aName: string, bName: string): number {
  return aName.localeCompare(bName, undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

const GENERIC_MIME_TYPES = new Set([
  "",
  "application/octet-stream",
  "binary/octet-stream",
  "application/x-unknown",
]);

const EXTENSION_MIME_MAP: Record<string, string> = {
  // Video
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mkv: "video/x-matroska",
  mov: "video/quicktime",
  avi: "video/x-msvideo",
  // Audio
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  aac: "audio/aac",
  flac: "audio/flac",
  opus: "audio/opus",
  // PDF & Documents
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  odt: "application/vnd.oasis.opendocument.text",
  // Images
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  // Text / Web / Markdown
  md: "text/markdown",
  mdx: "text/markdown",
  html: "text/html",
  htm: "text/html",
  txt: "text/plain",
};

function getFileExtension(rawName?: string): string {
  if (!rawName) return "";
  const match = /\.([a-zA-Z0-9]{1,10})$/.exec(rawName.trim());
  return match ? match[1].toLowerCase() : "";
}

/**
 * Resolves a reliable MIME type using the decoded filename extension when Google Drive
 * returns a generic binary MIME type (e.g. `application/octet-stream` for extensionless files).
 */
export function resolveMimeType(driveMime: string, rawName?: string): string {
  const normalizedMime = (driveMime || "").trim().toLowerCase();
  const ext = getFileExtension(rawName);
  const mappedMime = ext ? EXTENSION_MIME_MAP[ext] : undefined;

  if (mappedMime && GENERIC_MIME_TYPES.has(normalizedMime)) {
    return mappedMime;
  }

  // Google Drive often tags .md and .html files as text/plain
  if (
    normalizedMime === "text/plain" &&
    (ext === "md" || ext === "mdx" || ext === "html" || ext === "htm")
  ) {
    return mappedMime || normalizedMime;
  }

  return driveMime || mappedMime || "application/octet-stream";
}

export function detectKind(mimeType: string, rawName?: string): MaterialKind {
  const resolvedMime = resolveMimeType(mimeType, rawName);

  if (resolvedMime.startsWith("video/")) return "video";
  if (resolvedMime.startsWith("audio/")) return "audio";
  if (resolvedMime === "application/pdf") return "pdf";
  if (
    resolvedMime.startsWith("application/vnd.google-apps.document") ||
    resolvedMime.startsWith("application/vnd.google-apps.presentation") ||
    resolvedMime.startsWith("application/vnd.google-apps.spreadsheet") ||
    resolvedMime.includes("officedocument") ||
    resolvedMime.includes("msword") ||
    resolvedMime === "application/vnd.ms-powerpoint" ||
    resolvedMime === "application/vnd.ms-excel" ||
    resolvedMime === "application/vnd.oasis.opendocument.text"
  ) {
    return "doc";
  }
  if (resolvedMime.startsWith("image/")) return "image";

  // O Drive frequentemente serve .md e .html com text/plain — checar a extensão do nome raw
  const lowerName = rawName?.toLowerCase() ?? "";
  if (resolvedMime === "text/markdown" || lowerName.endsWith(".md") || lowerName.endsWith(".mdx")) {
    return "markdown";
  }
  if (resolvedMime === "text/html" || lowerName.endsWith(".html") || lowerName.endsWith(".htm")) {
    return "html";
  }
  if (resolvedMime === "text/plain" || lowerName.endsWith(".txt")) {
    return "text";
  }

  return "other";
}

/**
 * Decodes `c2_` (manifest-mapped compact names) and `cdf1_` (stateless encrypted names)
 * while leaving plain names untouched.
 */
export function decodeDriveItems(
  items: DriveItem[],
  decryptKeys?: string | Buffer | Array<string | Buffer>,
  manifestNames?: Record<string, string> | null,
): DriveItem[] {
  const keyList = Array.isArray(decryptKeys) ? decryptKeys : decryptKeys ? [decryptKeys] : [];
  const compactManifestNames = new Set(keyList.map((k) => hashCompactDriveName("manifest.cdf", k)));

  return items.map((item) => {
    if (isCompactDriveName(item.name)) {
      if (compactManifestNames.has(item.name)) {
        return { ...item, name: "manifest.cdf" };
      }
      const mapped = manifestNames?.[item.name];
      if (!mapped) {
        throw new Error(
          `Item compacto "${item.name}" encontrado no Google Drive, mas manifest.cdf está ausente ou não contém esse item.`,
        );
      }
      return { ...item, name: mapped };
    }

    if (!isEncryptedDriveName(item.name)) {
      return item;
    }

    const result = decryptDriveName(item.name, decryptKeys);
    if (result.error === "missing_key") {
      throw new Error(
        `Item cifrado encontrado no Google Drive ("${item.name}"), mas DRIVE_NAME_KEY não está configurada.`,
      );
    }
    if (result.error) {
      throw new Error(
        `Não foi possível decifrar o item "${item.name}" do Google Drive. Verifique se DRIVE_NAME_KEY está correta.`,
      );
    }

    return {
      ...item,
      name: result.name,
    };
  });
}

/**
 * Função Pura buildTree:
 * Transforma uma listagem plana de itens do Google Drive em uma árvore
 * Curso -> Módulos -> Aulas -> Materiais, sem nenhum efeito colateral.
 */
export function buildTree(items: DriveItem[], options: BuildTreeOptions): ParsedTree {
  const {
    rootFolderId,
    strategy = "auto",
    manifest,
    manifestNames,
    manifestEntries,
    decryptKeys,
  } = options;

  // 0. Decifra nomes `c2_` e `cdf1_` antes de filtrar, ordenar ou classificar MIME/kind
  const decodedItems = decodeDriveItems(items, decryptKeys, manifestNames);

  // 1. Resolve atalhos do Drive e filtra itens ignorados
  const normalizedItems: DriveItem[] = [];

  for (const item of decodedItems) {
    if (IGNORED_FILENAMES.has(item.name.toLowerCase())) {
      continue;
    }

    if (item.mimeType === SHORTCUT_MIME && item.shortcutDetails?.targetId) {
      normalizedItems.push({
        ...item,
        id: item.shortcutDetails.targetId,
        mimeType: item.shortcutDetails.targetMimeType || "application/octet-stream",
      });
    } else {
      normalizedItems.push(item);
    }
  }

  // 2. Indexa itens por pai para navegação rápida
  const itemsByParent = new Map<string, DriveItem[]>();
  const itemById = new Map<string, DriveItem>();

  for (const item of normalizedItems) {
    itemById.set(item.id, item);
    const parentId = item.parents?.[0] || "root";
    if (!itemsByParent.has(parentId)) {
      itemsByParent.set(parentId, []);
    }
    itemsByParent.get(parentId)!.push(item);
  }

  // Mapa de durações opcionais extraídas do manifest
  const manifestDurations = new Map<string, number>();
  if (manifest?.modules) {
    for (const mod of manifest.modules) {
      for (const les of mod.lessons || []) {
        for (const f of les.files || []) {
          if (f.id && typeof f.duration === "number") {
            manifestDurations.set(f.id, Math.round(f.duration));
          }
        }
      }
    }
  }

  const manifestByPath = new Map<string, ManifestPathEntry>();
  if (manifestEntries) {
    for (const [relPath, entry] of Object.entries(manifestEntries)) {
      const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
      manifestByPath.set(normalized, entry);
    }
  }

  const ctx: BuildContext = {
    rootFolderId,
    itemById,
    itemsByParent,
    manifestDurations,
    manifestByPath,
  };

  // 3. Módulos são as subpastas diretas do rootFolderId
  const directChildren = itemsByParent.get(rootFolderId) || [];
  const moduleFolders = directChildren
    .filter((it) => it.mimeType === FOLDER_MIME)
    .sort((a, b) => naturalSortCompare(a.name, b.name));

  // Arquivos soltos na raiz do curso (ex.: "curso/aula1.mp4", "curso/edital.pdf").
  // Antes eram descartados; agora viram um módulo próprio, montado com a estratégia
  // 'files' (cada vídeo inicia uma aula), já que as subpastas da raiz já são módulos.
  const rootFiles = directChildren.filter((it) => it.mimeType !== FOLDER_MIME);

  const parsedModules: ParsedModule[] = [];

  if (rootFiles.length > 0) {
    const rootLessons = buildLessonsFromFiles(rootFiles, ctx);
    if (rootLessons.length > 0) {
      // Curso "plano" (só arquivos) → módulo "Aulas".
      // Curso com pastas + arquivos soltos → os soltos vão para "Materiais do curso", no topo.
      const rootModuleName = moduleFolders.length > 0 ? ROOT_MODULE_MIXED : ROOT_MODULE_FLAT;
      parsedModules.push({
        // A própria pasta do curso identifica este módulo (chave estável entre syncs)
        driveFolderId: rootFolderId,
        rawName: rootModuleName,
        title: rootModuleName,
        position: 1,
        lessons: rootLessons,
      });
    }
  }

  for (const modFolder of moduleFolders) {
    const moduleChildren = itemsByParent.get(modFolder.id) || [];

    // Se a pasta só tem itens que foram ignorados (ex: pasta "player"), descarta
    if (moduleChildren.length === 0) {
      continue;
    }

    const subFolders = moduleChildren.filter((it) => it.mimeType === FOLDER_MIME);
    const directFiles = moduleChildren.filter((it) => it.mimeType !== FOLDER_MIME);

    // Determina a estratégia do módulo
    const currentStrategy =
      strategy === "auto" ? (subFolders.length > 0 ? "folders" : "files") : strategy;

    const parsedLessons =
      currentStrategy === "folders"
        ? buildLessonsFromFolders(subFolders, directFiles, ctx)
        : buildLessonsFromFiles(directFiles, ctx);

    if (parsedLessons.length > 0) {
      parsedModules.push({
        driveFolderId: modFolder.id,
        rawName: modFolder.name,
        title: cleanTitle(modFolder.name, true),
        position: parsedModules.length + 1,
        lessons: parsedLessons,
      });
    }
  }

  // Totais calculados a partir da árvore final (uma única fonte de verdade)
  let totalDurationSeconds = 0;
  let materialsCount = 0;
  for (const mod of parsedModules) {
    for (const les of mod.lessons) {
      totalDurationSeconds += les.durationSeconds;
      materialsCount += les.materials.length;
    }
  }

  return {
    modules: parsedModules,
    totalDurationSeconds,
    materialsCount,
  };
}

type BuildContext = {
  rootFolderId: string;
  itemById: Map<string, DriveItem>;
  itemsByParent: Map<string, DriveItem[]>;
  manifestDurations: Map<string, number>;
  manifestByPath: Map<string, ManifestPathEntry>;
};

function getRelativePath(file: DriveItem, ctx: BuildContext): string {
  const segments: string[] = [file.name];
  const visited = new Set<string>([file.id]);
  let parentId = file.parents?.[0];

  while (parentId && parentId !== ctx.rootFolderId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = ctx.itemById.get(parentId);
    if (!parent) break;
    segments.unshift(parent.name);
    parentId = parent.parents?.[0];
  }

  return segments.join("/");
}

function getManifestEntry(file: DriveItem, ctx: BuildContext): ManifestPathEntry | undefined {
  if (ctx.manifestByPath.size === 0) return undefined;
  return ctx.manifestByPath.get(getRelativePath(file, ctx));
}

function getDuration(file: DriveItem, ctx: BuildContext): number {
  if (file.videoMediaMetadata?.durationMillis) {
    return Math.round(Number(file.videoMediaMetadata.durationMillis) / 1000);
  }
  const legacyDuration = ctx.manifestDurations.get(file.id);
  if (legacyDuration !== undefined) {
    return legacyDuration;
  }
  const pathEntry = getManifestEntry(file, ctx);
  if (pathEntry && typeof pathEntry.durationSeconds === "number") {
    return Math.round(pathEntry.durationSeconds);
  }
  return 0;
}

function getSizeBytes(file: DriveItem, ctx: BuildContext): number {
  const pathEntry = getManifestEntry(file, ctx);
  if (pathEntry && typeof pathEntry.sizeBytes === "number") {
    return pathEntry.sizeBytes;
  }
  return file.size ? Number(file.size) : 0;
}

function toMaterial(
  file: DriveItem,
  ctx: BuildContext,
  position: number,
  title: string = cleanTitle(file.name),
): ParsedMaterial {
  const resolvedMime = resolveMimeType(file.mimeType, file.name);
  return {
    driveFileId: file.id,
    rawName: file.name,
    title,
    kind: detectKind(resolvedMime, file.name),
    mime: resolvedMime,
    sizeBytes: getSizeBytes(file, ctx),
    durationSeconds: getDuration(file, ctx),
    md5: file.md5Checksum,
    driveModifiedTime: file.modifiedTime,
    position,
  };
}

/**
 * Estratégia 'folders': cada subpasta vira uma aula (com subpastas internas achatadas);
 * arquivos soltos no módulo vão para uma aula "Materiais do módulo".
 */
function buildLessonsFromFolders(
  subFolders: DriveItem[],
  directFiles: DriveItem[],
  ctx: BuildContext,
): ParsedLesson[] {
  const lessons: ParsedLesson[] = [];
  const sortedSubFolders = [...subFolders].sort((a, b) => naturalSortCompare(a.name, b.name));

  for (const subF of sortedSubFolders) {
    const sortedFiles = getAllFilesInFolderRecursive(subF.id, ctx.itemsByParent).sort((a, b) =>
      naturalSortCompare(a.name, b.name),
    );

    const materials = sortedFiles.map((file, idx) => {
      const kind = detectKind(file.mimeType, file.name);
      const cleanedTitle = cleanTitle(file.name);
      const lowerTitle = cleanedTitle.toLowerCase();
      const displayTitle =
        lowerTitle === "ext" && kind === "video"
          ? "Vídeo da Aula"
          : lowerTitle === "content"
            ? "Conteúdo da Aula"
            : cleanedTitle;
      return toMaterial(file, ctx, idx + 1, displayTitle);
    });

    lessons.push({
      driveFolderId: subF.id,
      rawName: subF.name,
      title: cleanTitle(subF.name, true),
      position: lessons.length + 1,
      durationSeconds: materials.reduce((sum, m) => sum + m.durationSeconds, 0),
      materials,
    });
  }

  if (directFiles.length > 0) {
    const sortedDirect = [...directFiles].sort((a, b) => naturalSortCompare(a.name, b.name));
    const materials = sortedDirect.map((file, idx) => toMaterial(file, ctx, idx + 1));

    lessons.push({
      driveFolderId: null,
      rawName: "Materiais do módulo",
      title: "Materiais do módulo",
      position: lessons.length + 1,
      durationSeconds: materials.reduce((sum, m) => sum + m.durationSeconds, 0),
      materials,
    });
  }

  return lessons;
}

/**
 * Estratégia 'files': cada vídeo inicia uma aula; arquivos não-vídeo seguintes são anexados
 * a ela. Arquivos antes do primeiro vídeo formam a aula "Introdução".
 */
function buildLessonsFromFiles(files: DriveItem[], ctx: BuildContext): ParsedLesson[] {
  const lessons: ParsedLesson[] = [];
  const sortedFiles = [...files].sort((a, b) => naturalSortCompare(a.name, b.name));
  let currentLesson: ParsedLesson | null = null;

  for (const file of sortedFiles) {
    if (detectKind(file.mimeType, file.name) === "video") {
      const material = toMaterial(file, ctx, 1);
      currentLesson = {
        driveFolderId: null,
        rawName: file.name,
        title: cleanTitle(file.name),
        position: lessons.length + 1,
        durationSeconds: material.durationSeconds,
        materials: [material],
      };
      lessons.push(currentLesson);
      continue;
    }

    if (!currentLesson) {
      currentLesson = {
        driveFolderId: null,
        rawName: "Introdução",
        title: "Introdução",
        position: lessons.length + 1,
        durationSeconds: 0,
        materials: [],
      };
      lessons.push(currentLesson);
    }

    const material = toMaterial(file, ctx, currentLesson.materials.length + 1);
    currentLesson.materials.push(material);
    currentLesson.durationSeconds += material.durationSeconds;
  }

  return lessons;
}

function getAllFilesInFolderRecursive(
  folderId: string,
  itemsByParent: Map<string, DriveItem[]>,
): DriveItem[] {
  const result: DriveItem[] = [];
  const children = itemsByParent.get(folderId) || [];

  for (const child of children) {
    if (child.mimeType === FOLDER_MIME) {
      result.push(...getAllFilesInFolderRecursive(child.id, itemsByParent));
    } else {
      result.push(child);
    }
  }

  return result;
}
