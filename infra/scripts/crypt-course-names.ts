import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import dotenvExpand from "dotenv-expand";
import {
  decryptFileToFile,
  encryptFileToFile,
  getConfiguredDriveFileKeys,
  inspectLocalCdf2File,
} from "../../services/drive/fileCrypto";
import {
  CdfManifestEntry,
  decodeCdfManifest,
  encodeCdfManifest,
  ENCRYPTED_MANIFEST_FILENAME,
  getCompactManifestFileName,
  isManifestItemName,
  normalizeManifestPath,
} from "../../services/drive/manifestCrypto";
import { extractLocalMediaDurationSeconds } from "../../services/drive/mediaDuration";
import {
  decryptDriveName,
  encryptDriveName,
  generateDriveCryptoKey,
  getConfiguredDriveNameKeys,
  hashCompactDriveName,
  isCompactDriveName,
  isEncryptedDriveName,
  parseCryptoKey,
} from "../../services/drive/nameCrypto";

const OS_JUNK_FILES = new Set(["desktop.ini", "thumbs.db", ".ds_store"]);
const WINDOWS_SAFE_PATH_LIMIT = 255;

export type TransformMode = "encrypt" | "decrypt";
export type NameFormat = "compact" | "stateless";

export type PlannedRename = {
  fromPath: string;
  toPath: string;
  fromName: string;
  toName: string;
  isDirectory: boolean;
};

export type TransformPlan = {
  rootPath: string;
  mode: TransformMode;
  format: NameFormat;
  renames: PlannedRename[];
  junkToDelete: string[];
  skippedAlreadyTarget: number;
  skippedJunk: number;
  longPaths: string[];
  generatedNames: Record<string, string>;
};

export type PlanOptions = {
  mode: TransformMode;
  keys: Buffer[];
  format?: NameFormat;
  manifestNames?: Record<string, string>;
  includeRoot?: boolean;
  cleanJunk?: boolean;
  allowLongPaths?: boolean;
};

function toFsPath(targetPath: string): string {
  if (process.platform === "win32" && targetPath.length >= WINDOWS_SAFE_PATH_LIMIT) {
    const resolved = path.resolve(targetPath);
    if (!resolved.startsWith("\\\\?\\")) {
      return `\\\\?\\${resolved}`;
    }
  }
  return targetPath;
}

/**
 * Builds a bottom-up rename plan (deepest children first, root last) and runs preflight checks
 * before any filesystem mutation happens.
 */
export function planCourseNameTransform(rootDir: string, options: PlanOptions): TransformPlan {
  const rootPath = path.resolve(rootDir);
  if (!fs.existsSync(rootPath)) {
    throw new Error(`Pasta não encontrada: ${rootPath}`);
  }
  const rootStat = fs.statSync(rootPath);
  if (!rootStat.isDirectory()) {
    throw new Error(`O caminho informado não é uma pasta: ${rootPath}`);
  }
  if (options.keys.length === 0) {
    throw new Error(
      "Nenhuma chave encontrada. Configure DRIVE_NAME_KEY no .env ou informe --key <chave>.",
    );
  }

  const primaryKey = options.keys[0];
  const format: NameFormat = options.format ?? "compact";
  const manifestNames = options.manifestNames ?? {};
  const generatedNames: Record<string, string> = { ...manifestNames };
  const renames: PlannedRename[] = [];
  const junkToDelete: string[] = [];
  let skippedAlreadyTarget = 0;
  let skippedJunk = 0;

  function transformName(currentName: string): { nextName: string | null; reason?: string } {
    if (options.mode === "encrypt") {
      if (isCompactDriveName(currentName)) {
        if (generatedNames[currentName]) {
          return { nextName: null, reason: "already_compact" };
        }
        throw new Error(
          `Item compacto "${currentName}" já existe na pasta, mas não foi encontrado no manifest.cdf.`,
        );
      }

      if (isEncryptedDriveName(currentName)) {
        const existing = decryptDriveName(currentName, options.keys);
        if (!existing.error) {
          if (format === "stateless") {
            return { nextName: null, reason: "already_encrypted" };
          }
          // Migrate cdf1_ -> c2_ compact name if encrypting in compact mode
          const compact = hashCompactDriveName(existing.name, primaryKey);
          generatedNames[compact] = existing.name;
          return { nextName: compact };
        }
        throw new Error(
          `Item "${currentName}" já possui prefixo cdf1_, mas não pôde ser validado com a chave informada.`,
        );
      }

      if (format === "compact") {
        const compact = hashCompactDriveName(currentName, primaryKey);
        const existingMapped = generatedNames[compact];
        if (existingMapped && existingMapped !== currentName) {
          throw new Error(
            `Colisão rara de hash compacto (${compact}) entre "${existingMapped}" e "${currentName}".`,
          );
        }
        generatedNames[compact] = currentName;
        return { nextName: compact };
      }

      return { nextName: encryptDriveName(currentName, primaryKey) };
    }

    // mode === "decrypt" (supports both c2_ via manifest and cdf1_ stateless)
    if (isCompactDriveName(currentName)) {
      const plain = manifestNames[currentName];
      if (!plain) {
        throw new Error(`Falha ao decifrar "${currentName}": item não encontrado no manifest.cdf.`);
      }
      return { nextName: plain };
    }

    if (!isEncryptedDriveName(currentName)) {
      return { nextName: null, reason: "already_plain" };
    }
    const decrypted = decryptDriveName(currentName, options.keys);
    if (decrypted.error) {
      throw new Error(
        `Falha ao decifrar "${currentName}". Verifique se DRIVE_NAME_KEY está correta.`,
      );
    }
    return { nextName: decrypted.name };
  }

  // Computes the simulated final path of each node after parent folders are renamed,
  // so Windows MAX_PATH and collision checks reflect the real final paths.
  function walk(dirPath: string, simulatedDirPath: string, isRoot: boolean): void {
    const entries = fs.readdirSync(toFsPath(dirPath), { withFileTypes: true });

    // Sort deterministically for clean dry-run output
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }

      const fullPath = path.join(dirPath, entry.name);
      const lowerName = entry.name.toLowerCase();

      if (!entry.isDirectory() && OS_JUNK_FILES.has(lowerName)) {
        if (options.cleanJunk) {
          junkToDelete.push(fullPath);
        } else {
          skippedJunk += 1;
        }
        continue;
      }

      if (!entry.isDirectory() && isRoot && isManifestItemName(entry.name, options.keys)) {
        continue;
      }

      if (!entry.isDirectory() && entry.name.endsWith(".cdf_tmp")) {
        continue;
      }

      const { nextName } = transformName(entry.name);
      const effectiveName = nextName ?? entry.name;
      const simulatedChildPath = path.join(simulatedDirPath, effectiveName);

      if (entry.isDirectory()) {
        walk(fullPath, simulatedChildPath, false);
      }

      if (nextName === null) {
        skippedAlreadyTarget += 1;
        continue;
      }

      renames.push({
        fromPath: fullPath,
        toPath: path.join(dirPath, nextName),
        fromName: entry.name,
        toName: nextName,
        isDirectory: entry.isDirectory(),
      });
    }

    if (isRoot && options.includeRoot) {
      const rootName = path.basename(dirPath);
      const { nextName } = transformName(rootName);
      if (nextName === null) {
        skippedAlreadyTarget += 1;
      } else {
        renames.push({
          fromPath: dirPath,
          toPath: path.join(path.dirname(dirPath), nextName),
          fromName: rootName,
          toName: nextName,
          isDirectory: true,
        });
      }
    }
  }

  const rootBaseName = path.basename(rootPath);
  const isProtectedRoot = isEncryptedDriveName(rootBaseName) || isCompactDriveName(rootBaseName);
  const simulatedRootName =
    options.includeRoot &&
    ((options.mode === "encrypt" && (!isProtectedRoot || format === "compact")) ||
      (options.mode === "decrypt" && isProtectedRoot))
      ? (transformName(rootBaseName).nextName ?? rootBaseName)
      : rootBaseName;
  const simulatedRootPath = path.join(path.dirname(rootPath), simulatedRootName);

  walk(rootPath, simulatedRootPath, true);

  // Preflight 1: detect target collisions within the same directory
  const plannedTargets = new Set<string>();
  const longPaths: string[] = [];

  // Reconstruct simulated full path for length checks
  const pathRewriteMap = new Map<string, string>();
  for (const item of renames) {
    pathRewriteMap.set(item.fromPath, item.toName);
  }

  function computeFinalPath(originalPath: string): string {
    const rel = path.relative(rootPath, originalPath);
    if (!rel) {
      return simulatedRootPath;
    }
    const parts = rel.split(path.sep);
    let cursor = rootPath;
    const mappedParts: string[] = [];
    for (const part of parts) {
      cursor = path.join(cursor, part);
      mappedParts.push(pathRewriteMap.get(cursor) ?? part);
    }
    return path.join(simulatedRootPath, ...mappedParts);
  }

  for (const item of renames) {
    const normalizedTargetKey =
      process.platform === "win32" ? item.toPath.toLowerCase() : item.toPath;

    if (plannedTargets.has(normalizedTargetKey)) {
      throw new Error(`Conflito de destino detectado para "${item.toPath}".`);
    }
    plannedTargets.add(normalizedTargetKey);

    if (item.fromPath !== item.toPath && fs.existsSync(toFsPath(item.toPath))) {
      throw new Error(
        `O destino "${item.toPath}" já existe no disco. Abortando para evitar sobrescrita.`,
      );
    }

    const finalPath = computeFinalPath(item.fromPath);
    if (process.platform === "win32" && finalPath.length >= WINDOWS_SAFE_PATH_LIMIT) {
      longPaths.push(`${finalPath.length} chars: ${finalPath}`);
    }
  }

  if (longPaths.length > 0 && !options.allowLongPaths) {
    throw new Error(
      `${longPaths.length} caminho(s) ultrapassam ${WINDOWS_SAFE_PATH_LIMIT} caracteres no Windows (exemplo: ${longPaths[0]}). ` +
        "Encurte o caminho base da pasta ou use --allow-long-paths para forçar a renomeação.",
    );
  }

  return {
    rootPath,
    mode: options.mode,
    format,
    renames,
    junkToDelete,
    skippedAlreadyTarget,
    skippedJunk,
    longPaths,
    generatedNames,
  };
}

export function applyCourseNameTransform(plan: TransformPlan): string {
  for (const junkPath of plan.junkToDelete) {
    fs.unlinkSync(toFsPath(junkPath));
  }

  let finalRootPath = plan.rootPath;

  // `renames` is already ordered bottom-up (children before parent directories)
  for (const item of plan.renames) {
    fs.renameSync(toFsPath(item.fromPath), toFsPath(item.toPath));
    if (item.fromPath === plan.rootPath) {
      finalRootPath = item.toPath;
    }
  }

  return finalRootPath;
}

export type FileContentTransformSummary = {
  processedFiles: number;
  skippedFiles: number;
  manifestEntriesCount: number;
  durationsDetected: number;
  manifestPath: string | null;
};

function isManifestFileName(name: string, nameKeys: Buffer[]): boolean {
  const lower = name.toLowerCase();
  if (lower === ENCRYPTED_MANIFEST_FILENAME) return true;
  if (isEncryptedDriveName(name) && nameKeys.length > 0) {
    const dec = decryptDriveName(name, nameKeys);
    return !dec.error && dec.name.toLowerCase() === ENCRYPTED_MANIFEST_FILENAME;
  }
  return false;
}

function loadLocalManifestData(
  rootDir: string,
  nameKeys: Buffer[],
  fileKeys: Buffer[],
): { names: Record<string, string>; entries: Record<string, CdfManifestEntry>; paths: string[] } {
  const names: Record<string, string> = {};
  const entries: Record<string, CdfManifestEntry> = {};
  const paths = findManifestPathsOnDisk(rootDir, nameKeys);

  for (const manifestPath of paths) {
    try {
      const raw = fs.readFileSync(toFsPath(manifestPath));
      const decoded = decodeCdfManifest(raw, fileKeys);
      if (decoded.names) {
        Object.assign(names, decoded.names);
      }
      Object.assign(entries, decoded.entries);
    } catch {
      // Ignore unreadable stale manifest
    }
  }

  return { names, entries, paths };
}

function collectLocalFiles(
  rootDir: string,
  nameKeys: Buffer[],
  manifestNames: Record<string, string> = {},
): Array<{ fullPath: string; plainRelPath: string; decodedName: string }> {
  const results: Array<{ fullPath: string; plainRelPath: string; decodedName: string }> = [];

  function walk(currentDir: string, plainPrefix: string) {
    const entries = fs.readdirSync(toFsPath(currentDir), { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(currentDir, entry.name);
      const lower = entry.name.toLowerCase();
      if (!entry.isDirectory() && OS_JUNK_FILES.has(lower)) continue;
      if (!entry.isDirectory() && entry.name.endsWith(".cdf_tmp")) continue;
      if (!entry.isDirectory() && isManifestItemName(entry.name, nameKeys)) continue;

      let decodedName = entry.name;
      if (isCompactDriveName(entry.name) && manifestNames[entry.name]) {
        decodedName = manifestNames[entry.name];
      } else if (isEncryptedDriveName(entry.name)) {
        const decoded = decryptDriveName(entry.name, nameKeys);
        if (!decoded.error) {
          decodedName = decoded.name;
        }
      }

      const plainRelPath = plainPrefix ? `${plainPrefix}/${decodedName}` : decodedName;

      if (entry.isDirectory()) {
        walk(fullPath, plainRelPath);
      } else {
        results.push({ fullPath, plainRelPath: normalizeManifestPath(plainRelPath), decodedName });
      }
    }
  }

  walk(rootDir, "");
  return results;
}

function findManifestPathsOnDisk(rootDir: string, nameKeys: Buffer[]): string[] {
  const entries = fs.readdirSync(toFsPath(rootDir), { withFileTypes: true });
  return entries
    .filter((entry) => !entry.isDirectory() && isManifestItemName(entry.name, nameKeys))
    .map((entry) => path.join(rootDir, entry.name));
}

function writeManifestToDisk(
  rootDir: string,
  format: NameFormat,
  nameKey: Buffer,
  fileKey: Buffer,
  names: Record<string, string>,
  entries: Record<string, CdfManifestEntry>,
): string {
  for (const oldManifest of findManifestPathsOnDisk(rootDir, [nameKey])) {
    fs.unlinkSync(toFsPath(oldManifest));
  }

  const manifestName =
    format === "compact"
      ? getCompactManifestFileName(nameKey)
      : encryptDriveName(ENCRYPTED_MANIFEST_FILENAME, nameKey);
  const manifestPath = path.join(rootDir, manifestName);

  const finalNames =
    format === "compact" ? { ...names, [manifestName]: ENCRYPTED_MANIFEST_FILENAME } : undefined;

  const manifestBuf = encodeCdfManifest(
    {
      version: 2,
      ...(finalNames ? { names: finalNames } : {}),
      entries,
    },
    fileKey,
  );
  fs.writeFileSync(toFsPath(manifestPath), manifestBuf);
  return manifestPath;
}

/**
 * Encrypts or decrypts course names AND file contents (CDF2 chunked AES-256-GCM + encrypted manifest.cdf).
 */
export function transformCourseWithFiles(
  rootDir: string,
  options: {
    mode: TransformMode;
    nameKeys: Buffer[];
    fileKeys: Buffer[];
    format?: NameFormat;
    includeRoot?: boolean;
    cleanJunk?: boolean;
    allowLongPaths?: boolean;
    dryRun?: boolean;
  },
): { namePlan: TransformPlan; filesSummary: FileContentTransformSummary } {
  const {
    mode,
    nameKeys,
    fileKeys,
    format = "compact",
    includeRoot,
    cleanJunk,
    allowLongPaths,
    dryRun,
  } = options;

  if (fileKeys.length === 0) {
    throw new Error(
      "Nenhuma chave encontrada para arquivos. Configure DRIVE_FILE_KEY ou DRIVE_NAME_KEY no .env.",
    );
  }

  const rootPath = path.resolve(rootDir);
  const existingManifest = loadLocalManifestData(rootPath, nameKeys, fileKeys);

  if (mode === "encrypt") {
    // 1. Collect metadata (original size + duration) before or regardless of name encryption
    const preFiles = collectLocalFiles(rootPath, nameKeys, existingManifest.names);
    const manifestEntries: Record<string, CdfManifestEntry> = {};
    let durationsDetected = 0;
    let toEncryptCount = 0;
    let skippedFiles = 0;

    for (const f of preFiles) {
      const cdf2Info = inspectLocalCdf2File(toFsPath(f.fullPath), fileKeys);
      if (cdf2Info) {
        skippedFiles += 1;
        const prev = existingManifest.entries[f.plainRelPath];
        const durationSeconds = prev?.durationSeconds ?? 0;
        if (durationSeconds > 0) durationsDetected += 1;
        manifestEntries[f.plainRelPath] = {
          sizeBytes: cdf2Info.header.originalSize,
          ...(durationSeconds > 0 ? { durationSeconds } : {}),
        };
      } else {
        toEncryptCount += 1;
        const sizeBytes = fs.statSync(toFsPath(f.fullPath)).size;
        const durationSeconds = extractLocalMediaDurationSeconds(
          toFsPath(f.fullPath),
          f.decodedName,
        );
        if (durationSeconds > 0) durationsDetected += 1;
        manifestEntries[f.plainRelPath] = {
          sizeBytes,
          ...(durationSeconds > 0 ? { durationSeconds } : {}),
        };
      }
    }

    // 2. Plan name renames (excluding manifest.cdf; it will be written after renames)
    const namePlan = planCourseNameTransform(rootPath, {
      mode: "encrypt",
      keys: nameKeys,
      format,
      manifestNames: existingManifest.names,
      includeRoot,
      cleanJunk,
      allowLongPaths: allowLongPaths || dryRun,
    });

    if (dryRun) {
      return {
        namePlan,
        filesSummary: {
          processedFiles: toEncryptCount,
          skippedFiles,
          manifestEntriesCount: Object.keys(manifestEntries).length,
          durationsDetected,
          manifestPath: null,
        },
      };
    }

    // 3. Apply name renames bottom-up first
    const finalRootPath = applyCourseNameTransform(namePlan);

    // 4. Encrypt file contents atomically via .cdf_tmp
    const primaryFileKey = fileKeys[0];
    const postFiles = collectLocalFiles(finalRootPath, nameKeys, namePlan.generatedNames);
    let processedFiles = 0;
    let postSkipped = 0;

    for (const f of postFiles) {
      const targetFsPath = toFsPath(f.fullPath);
      const alreadyCdf2 = inspectLocalCdf2File(targetFsPath, fileKeys);
      if (alreadyCdf2) {
        postSkipped += 1;
        continue;
      }

      const tempFsPath = toFsPath(`${f.fullPath}.cdf_tmp`);
      try {
        encryptFileToFile(targetFsPath, tempFsPath, primaryFileKey);
        fs.renameSync(tempFsPath, targetFsPath);
        processedFiles += 1;
      } catch (err) {
        if (fs.existsSync(tempFsPath)) {
          fs.unlinkSync(tempFsPath);
        }
        throw err;
      }
    }

    // 5. Write encrypted manifest.cdf (v2 with compact name map + size/duration entries)
    const manifestPath = writeManifestToDisk(
      finalRootPath,
      format,
      nameKeys[0],
      primaryFileKey,
      namePlan.generatedNames,
      manifestEntries,
    );

    return {
      namePlan,
      filesSummary: {
        processedFiles,
        skippedFiles: postSkipped,
        manifestEntriesCount: Object.keys(manifestEntries).length,
        durationsDetected,
        manifestPath,
      },
    };
  }

  // mode === "decrypt"
  const preFiles = collectLocalFiles(rootPath, nameKeys, existingManifest.names);
  const manifestsOnDisk = existingManifest.paths;
  let toDecryptCount = 0;
  let skippedFiles = 0;

  for (const f of preFiles) {
    const info = inspectLocalCdf2File(toFsPath(f.fullPath), fileKeys);
    if (info) {
      toDecryptCount += 1;
    } else {
      skippedFiles += 1;
    }
  }

  const manifestSet = new Set(manifestsOnDisk.map((p) => path.resolve(p)));
  const rawNamePlan = planCourseNameTransform(rootPath, {
    mode: "decrypt",
    keys: nameKeys,
    manifestNames: existingManifest.names,
    includeRoot,
    cleanJunk,
    allowLongPaths: allowLongPaths || dryRun,
  });
  const namePlan: TransformPlan = {
    ...rawNamePlan,
    renames: rawNamePlan.renames.filter((r) => !manifestSet.has(path.resolve(r.fromPath))),
  };

  if (dryRun) {
    return {
      namePlan,
      filesSummary: {
        processedFiles: toDecryptCount,
        skippedFiles,
        manifestEntriesCount: 0,
        durationsDetected: 0,
        manifestPath: manifestsOnDisk[0] ?? null,
      },
    };
  }

  // 1. Decrypt file contents back to original plaintext bytes
  let processedFiles = 0;
  let postSkipped = 0;
  for (const f of preFiles) {
    const targetFsPath = toFsPath(f.fullPath);
    const info = inspectLocalCdf2File(targetFsPath, fileKeys);
    if (!info) {
      postSkipped += 1;
      continue;
    }

    const tempFsPath = toFsPath(`${f.fullPath}.cdf_tmp`);
    try {
      decryptFileToFile(targetFsPath, tempFsPath, fileKeys);
      fs.renameSync(tempFsPath, targetFsPath);
      processedFiles += 1;
    } catch (err) {
      if (fs.existsSync(tempFsPath)) {
        fs.unlinkSync(tempFsPath);
      }
      throw err;
    }
  }

  // 2. Remove manifest.cdf before restoring folder names
  for (const manifestFile of manifestsOnDisk) {
    if (fs.existsSync(toFsPath(manifestFile))) {
      fs.unlinkSync(toFsPath(manifestFile));
    }
  }

  // 3. Decrypt all folder and file names back to original names + extensions
  applyCourseNameTransform(namePlan);

  return {
    namePlan,
    filesSummary: {
      processedFiles,
      skippedFiles: postSkipped,
      manifestEntriesCount: 0,
      durationsDetected: 0,
      manifestPath: null,
    },
  };
}

function loadEnvFiles() {
  for (const envFile of [".env.development", ".env", ".env.local"]) {
    if (fs.existsSync(envFile)) {
      dotenvExpand.expand(dotenv.config({ path: envFile }));
    }
  }
}

function printUsage() {
  console.log(`
Uso:
  npx tsx infra/scripts/crypt-course-names.ts --gen-key
  npx tsx infra/scripts/crypt-course-names.ts <pasta-do-curso> --encrypt [opções]
  npx tsx infra/scripts/crypt-course-names.ts <pasta-do-curso> --decrypt [opções]

Opções:
  --encrypt          Cifra recursivamente nomes (padrão compacto c2_ de 19 chars + manifest.cdf)
  --decrypt          Decifra recursivamente de volta para os nomes originais
  --files            (Fase 2) Também cifra/decifra o CONTEÚDO dos arquivos (CDF2)
  --stateless        Usa formato cdf1_ sem manifest.cdf (nomes maiores, atenção ao MAX_PATH)
  --dry-run          Apenas simula e exibe as alterações, sem modificar o disco
  --include-root     Também cifra/decifra o nome da própria pasta raiz informada
  --clean-junk       Remove desktop.ini, Thumbs.db e .DS_Store em vez de apenas ignorá-los
  --allow-long-paths Permite caminhos >= 255 chars no Windows usando prefixo \\\\?\\
  --key <chave>      Chave hex (64 chars) ou base64 (senão usa DRIVE_NAME_KEY do .env)
  --file-key <chave> Chave opcional separada para conteúdo CDF2 (senão usa DRIVE_FILE_KEY ou --key)
`);
}

function main() {
  const args = process.argv.slice(2);

  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    printUsage();
    process.exit(0);
  }

  if (args.includes("--gen-key")) {
    const newKey = generateDriveCryptoKey();
    console.log("\nChave gerada (adicione no .env.development / .env.production):\n");
    console.log(`DRIVE_NAME_KEY=${newKey}\n`);
    process.exit(0);
  }

  loadEnvFiles();

  const isEncrypt = args.includes("--encrypt");
  const isDecrypt = args.includes("--decrypt");
  if (isEncrypt === isDecrypt) {
    console.error("Erro: informe exatamente um modo (--encrypt ou --decrypt).");
    printUsage();
    process.exit(1);
  }

  const dryRun = args.includes("--dry-run");
  const includeRoot = args.includes("--include-root");
  const cleanJunk = args.includes("--clean-junk");
  const allowLongPaths = args.includes("--allow-long-paths");
  const withFiles = args.includes("--files");
  const format: NameFormat = args.includes("--stateless") ? "stateless" : "compact";

  let cliKey: string | undefined;
  let cliFileKey: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--key") {
      cliKey = args[i + 1];
      if (!cliKey) {
        console.error("Erro: --key exige um valor.");
        process.exit(1);
      }
      i += 1;
      continue;
    }
    if (arg === "--file-key") {
      cliFileKey = args[i + 1];
      if (!cliFileKey) {
        console.error("Erro: --file-key exige um valor.");
        process.exit(1);
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) continue;
    positional.push(arg);
  }

  const folderArg = positional[0];
  if (!folderArg) {
    console.error("Erro: informe o caminho da pasta do curso.");
    printUsage();
    process.exit(1);
  }

  const keys = cliKey ? [parseCryptoKey(cliKey)] : getConfiguredDriveNameKeys();
  const fileKeys = cliFileKey
    ? [parseCryptoKey(cliFileKey)]
    : cliKey
      ? keys
      : getConfiguredDriveFileKeys();
  const mode: TransformMode = isEncrypt ? "encrypt" : "decrypt";

  if (withFiles) {
    const { namePlan, filesSummary } = transformCourseWithFiles(folderArg, {
      mode,
      nameKeys: keys,
      fileKeys,
      format,
      includeRoot,
      cleanJunk,
      allowLongPaths,
      dryRun,
    });

    console.log(`\nPasta: ${namePlan.rootPath}`);
    console.log(
      `Modo:  ${mode} (${format === "compact" ? "c2_ compacto" : "cdf1_ stateless"}) + CONTEÚDO CDF2${dryRun ? " (DRY-RUN)" : ""}`,
    );
    console.log(`Nomes a renomear: ${namePlan.renames.length}`);
    console.log(
      `Arquivos de conteúdo a ${mode === "encrypt" ? "cifrar" : "decifrar"}: ${filesSummary.processedFiles} (já prontos/pulados: ${filesSummary.skippedFiles})`,
    );
    if (mode === "encrypt") {
      console.log(
        `Manifesto: ${filesSummary.manifestEntriesCount} entrada(s) (${filesSummary.durationsDetected} duração(ões) extraída(s))`,
      );
    }

    if (namePlan.renames.length > 0) {
      console.log("\nPreview dos nomes:");
      const previewLimit = dryRun ? namePlan.renames.length : Math.min(namePlan.renames.length, 20);
      for (let i = 0; i < previewLimit; i++) {
        const item = namePlan.renames[i];
        const kindLabel = item.isDirectory ? "[PASTA]" : "[ARQ]  ";
        console.log(`  ${kindLabel} ${item.fromName}  ->  ${item.toName}`);
      }
      if (!dryRun && namePlan.renames.length > previewLimit) {
        console.log(`  ... e mais ${namePlan.renames.length - previewLimit} item(ns).`);
      }
    }

    if (dryRun) {
      if (namePlan.longPaths.length > 0 && !allowLongPaths) {
        console.log(
          `\n⚠️  Aviso (Windows MAX_PATH >= ${WINDOWS_SAFE_PATH_LIMIT} chars): ${namePlan.longPaths.length} caminho(s) longo(s) detectado(s):`,
        );
        for (const lp of namePlan.longPaths.slice(0, 10)) {
          console.log(`   - ${lp}`);
        }
      }
      console.log("\nSimulação concluída. Nenhum arquivo foi alterado.");
      return;
    }

    if (filesSummary.manifestPath) {
      console.log(`Manifesto cifrado gerado em: ${path.basename(filesSummary.manifestPath)}`);
    }
    console.log("\nOperação concluída com sucesso.");
    return;
  }

  const resolvedRoot = path.resolve(folderArg);
  const effectiveFileKeys = fileKeys.length > 0 ? fileKeys : keys;
  const existingManifest = loadLocalManifestData(resolvedRoot, keys, effectiveFileKeys);

  if (mode === "decrypt" && effectiveFileKeys.length > 0) {
    const localFiles = collectLocalFiles(resolvedRoot, keys, existingManifest.names);
    const hasCdf2Files = localFiles.some((f) =>
      Boolean(inspectLocalCdf2File(toFsPath(f.fullPath), effectiveFileKeys)),
    );
    if (hasCdf2Files) {
      throw new Error(
        "Existem arquivos com conteúdo cifrado (CDF2) nesta pasta. Adicione --files para decifrar os nomes e o conteúdo juntos.",
      );
    }
  }

  const plan = planCourseNameTransform(folderArg, {
    mode,
    keys,
    format,
    manifestNames: existingManifest.names,
    includeRoot,
    cleanJunk,
    allowLongPaths: allowLongPaths || dryRun,
  });

  console.log(`\nPasta: ${plan.rootPath}`);
  console.log(
    `Modo:  ${mode} (${format === "compact" ? "c2_ compacto" : "cdf1_ stateless"})${dryRun ? " (DRY-RUN)" : ""}`,
  );
  console.log(`Itens a renomear: ${plan.renames.length}`);
  console.log(`Itens já no estado alvo (ignorados): ${plan.skippedAlreadyTarget}`);
  if (plan.junkToDelete.length > 0) {
    console.log(`Arquivos de sistema a remover: ${plan.junkToDelete.length}`);
  } else if (plan.skippedJunk > 0) {
    console.log(`Arquivos de sistema preservados sem cifrar: ${plan.skippedJunk}`);
  }

  if (plan.renames.length > 0) {
    console.log("\nPreview das alterações:");
    const previewLimit = dryRun ? plan.renames.length : Math.min(plan.renames.length, 20);
    for (let i = 0; i < previewLimit; i++) {
      const item = plan.renames[i];
      const kindLabel = item.isDirectory ? "[PASTA]" : "[ARQ]  ";
      console.log(`  ${kindLabel} ${item.fromName}  ->  ${item.toName}`);
    }
    if (!dryRun && plan.renames.length > previewLimit) {
      console.log(`  ... e mais ${plan.renames.length - previewLimit} item(ns).`);
    }
  }

  if (dryRun) {
    if (plan.longPaths.length > 0 && !allowLongPaths) {
      console.log(
        `\n⚠️  Aviso (Windows MAX_PATH >= ${WINDOWS_SAFE_PATH_LIMIT} chars): ${plan.longPaths.length} caminho(s) longo(s) detectado(s):`,
      );
      for (const lp of plan.longPaths.slice(0, 10)) {
        console.log(`   - ${lp}`);
      }
      if (plan.longPaths.length > 10) {
        console.log(`   ... e mais ${plan.longPaths.length - 10}.`);
      }
      console.log(
        "   Dica: ao executar de verdade, encurte o caminho da pasta ou adicione --allow-long-paths (NTFS suporta; só o Windows Explorer pode reclamar ao arrastar).",
      );
    }
    console.log("\nSimulação concluída. Nenhum arquivo foi alterado.");
    return;
  }

  const finalRootPath = applyCourseNameTransform(plan);
  if (mode === "encrypt" && format === "compact") {
    const manifestPath = writeManifestToDisk(
      finalRootPath,
      "compact",
      keys[0],
      effectiveFileKeys[0],
      plan.generatedNames,
      existingManifest.entries,
    );
    console.log(`Manifesto cifrado gerado em: ${path.basename(manifestPath)}`);
  } else if (mode === "decrypt") {
    for (const oldManifest of existingManifest.paths) {
      if (fs.existsSync(toFsPath(oldManifest))) {
        fs.unlinkSync(toFsPath(oldManifest));
      }
    }
  }
  console.log("\nOperação concluída com sucesso.");
}

if (require.main === module) {
  try {
    main();
  } catch (err: any) {
    console.error(`\nErro: ${err?.message || err}`);
    process.exit(1);
  }
}
