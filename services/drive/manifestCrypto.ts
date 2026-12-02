import { getDriveFileStream } from "./client";
import { DriveItem } from "./buildTree";
import { decryptCdf2Buffer, encryptBufferToCdf2, getConfiguredDriveFileKeys } from "./fileCrypto";
import { decryptDriveName, getConfiguredDriveNameKeys, isEncryptedDriveName } from "./nameCrypto";

export const ENCRYPTED_MANIFEST_FILENAME = "manifest.cdf";

export type CdfManifestEntry = {
  durationSeconds?: number;
  sizeBytes?: number;
};

export type CdfManifest = {
  version: 1;
  entries: Record<string, CdfManifestEntry>;
};

export function normalizeManifestPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\/+/, "");
}

export function encodeCdfManifest(manifest: CdfManifest, masterKey: Buffer): Buffer {
  const json = Buffer.from(JSON.stringify(manifest), "utf8");
  return encryptBufferToCdf2(json, masterKey);
}

export function decodeCdfManifest(encryptedBuffer: Buffer, candidateKeys: Buffer[]): CdfManifest {
  const plain = decryptCdf2Buffer(encryptedBuffer, candidateKeys);
  const parsed = JSON.parse(plain.toString("utf8"));

  if (!parsed || parsed.version !== 1 || typeof parsed.entries !== "object" || !parsed.entries) {
    throw new Error("Formato inválido no manifesto cifrado (manifest.cdf).");
  }

  return parsed as CdfManifest;
}

/**
 * Checks if the course root folder on Drive contains a `manifest.cdf` (plain or `cdf1_`-named)
 * and, if so, downloads and decrypts its entries map. Returns `null` when absent.
 */
export async function loadEncryptedManifestFromDrive(
  items: DriveItem[],
  rootFolderId: string,
  nameKeys: Buffer[] = getConfiguredDriveNameKeys(),
  fileKeys: Buffer[] = getConfiguredDriveFileKeys(),
): Promise<Record<string, CdfManifestEntry> | null> {
  const manifestItem = items.find((item) => {
    if (!item.parents?.includes(rootFolderId)) return false;

    const lower = item.name.toLowerCase();
    if (lower === ENCRYPTED_MANIFEST_FILENAME) {
      return true;
    }

    if (isEncryptedDriveName(item.name) && nameKeys.length > 0) {
      const dec = decryptDriveName(item.name, nameKeys);
      return !dec.error && dec.name.toLowerCase() === ENCRYPTED_MANIFEST_FILENAME;
    }

    return false;
  });

  if (!manifestItem) {
    return null;
  }

  const res = await getDriveFileStream(manifestItem.id);
  if (!res || !res.ok) {
    throw new Error("Não foi possível baixar o manifesto cifrado (manifest.cdf) do Drive.");
  }

  const rawBuffer = Buffer.from(await res.arrayBuffer());
  const decoded = decodeCdfManifest(rawBuffer, fileKeys);
  return decoded.entries;
}
