import { DriveItem, ManifestPathEntry } from "./buildTree";
import { decryptCdf2Buffer, encryptBufferToCdf2, getConfiguredDriveFileKeys } from "./fileCrypto";
import { getDriveFileStream } from "./client";
import {
  decryptDriveName,
  getConfiguredDriveNameKeys,
  hashCompactDriveName,
  isCompactDriveName,
  isEncryptedDriveName,
} from "./nameCrypto";

export const ENCRYPTED_MANIFEST_FILENAME = "manifest.cdf";

export type CdfManifestEntry = ManifestPathEntry;

export type CdfManifest = {
  version: 1 | 2;
  names?: Record<string, string>;
  entries: Record<string, CdfManifestEntry>;
};

export type LoadedManifestData = {
  names: Record<string, string>;
  entries: Record<string, CdfManifestEntry>;
};

export function normalizeManifestPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\/+/, "");
}

export function getCompactManifestFileName(keyInput: string | Buffer): string {
  return hashCompactDriveName(ENCRYPTED_MANIFEST_FILENAME, keyInput);
}

export function isManifestItemName(name: string, nameKeys: Buffer[]): boolean {
  const lower = name.toLowerCase();
  if (lower === ENCRYPTED_MANIFEST_FILENAME) {
    return true;
  }

  if (isEncryptedDriveName(name) && nameKeys.length > 0) {
    const dec = decryptDriveName(name, nameKeys);
    return !dec.error && dec.name.toLowerCase() === ENCRYPTED_MANIFEST_FILENAME;
  }

  if (isCompactDriveName(name) && nameKeys.length > 0) {
    return nameKeys.some((k) => getCompactManifestFileName(k) === name);
  }

  return false;
}

export function encodeCdfManifest(manifest: CdfManifest, masterKey: Buffer): Buffer {
  const json = Buffer.from(JSON.stringify(manifest), "utf8");
  return encryptBufferToCdf2(json, masterKey);
}

export function decodeCdfManifest(encryptedBuffer: Buffer, candidateKeys: Buffer[]): CdfManifest {
  const plain = decryptCdf2Buffer(encryptedBuffer, candidateKeys);
  const parsed = JSON.parse(plain.toString("utf8"));

  if (
    !parsed ||
    (parsed.version !== 1 && parsed.version !== 2) ||
    typeof parsed.entries !== "object" ||
    !parsed.entries
  ) {
    throw new Error("Formato inválido no manifesto cifrado (manifest.cdf).");
  }

  if (parsed.names !== undefined && (typeof parsed.names !== "object" || parsed.names === null)) {
    throw new Error("Mapa de nomes inválido no manifesto cifrado (manifest.cdf).");
  }

  return parsed as CdfManifest;
}

/**
 * Checks if the course root folder on Drive contains a `manifest.cdf` (`plain`, `cdf1_`, or `c2_`)
 * and, if so, downloads and decrypts its name map and entries map. Returns `null` when absent.
 */
export async function loadEncryptedManifestFromDrive(
  items: DriveItem[],
  rootFolderId: string,
  nameKeys: Buffer[] = getConfiguredDriveNameKeys(),
  fileKeys: Buffer[] = getConfiguredDriveFileKeys(),
): Promise<LoadedManifestData | null> {
  const manifestItem = items.find(
    (item) =>
      Boolean(item.parents?.includes(rootFolderId)) && isManifestItemName(item.name, nameKeys),
  );

  if (!manifestItem) {
    return null;
  }

  const res = await getDriveFileStream(manifestItem.id);
  if (!res || !res.ok) {
    throw new Error("Não foi possível baixar o manifesto cifrado (manifest.cdf) do Drive.");
  }

  const rawBuffer = Buffer.from(await res.arrayBuffer());
  const decoded = decodeCdfManifest(rawBuffer, fileKeys);
  return {
    names: decoded.names ?? {},
    entries: decoded.entries,
  };
}
