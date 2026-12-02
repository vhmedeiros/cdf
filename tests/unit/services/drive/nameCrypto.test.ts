import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyCourseNameTransform,
  planCourseNameTransform,
} from "@/infra/scripts/crypt-course-names";
import {
  decryptDriveName,
  encryptDriveName,
  generateDriveCryptoKey,
  getConfiguredDriveNameKeys,
  hashCompactDriveName,
  isCompactDriveName,
  isEncryptedDriveName,
  parseCryptoKey,
} from "@/services/drive/nameCrypto";

describe("Drive name encryption (nameCrypto)", () => {
  const keyHex = generateDriveCryptoKey();

  test("encrypts deterministically using compact Base64URL without extensions", () => {
    const original = "001. Direito Constitucional - Aula 01.mp4";
    const encrypted1 = encryptDriveName(original, keyHex);
    const encrypted2 = encryptDriveName(original, keyHex);

    expect(encrypted1).toBe(encrypted2);
    expect(isEncryptedDriveName(encrypted1)).toBe(true);
    expect(encrypted1).toMatch(/^cdf1_[A-Za-z0-9_-]+$/);
    expect(encrypted1).not.toContain(".mp4");

    const decrypted = decryptDriveName(encrypted1, keyHex);
    expect(decrypted).toEqual({
      name: original,
      wasEncrypted: true,
    });
  });

  test("is idempotent when encrypting an already encrypted name with the same key", () => {
    const encrypted = encryptDriveName("002. Resumo.pdf", keyHex);
    const encryptedAgain = encryptDriveName(encrypted, keyHex);
    expect(encryptedAgain).toBe(encrypted);
  });

  test("preserves plain (unencrypted) names unchanged", () => {
    const result = decryptDriveName("01. Módulo Normal", keyHex);
    expect(result).toEqual({
      name: "01. Módulo Normal",
      wasEncrypted: false,
    });
  });

  test("returns explicit errors when key is missing, wrong, or payload is invalid", () => {
    const encrypted = encryptDriveName("Aula Secreta.mp4", keyHex);
    const otherKey = generateDriveCryptoKey();

    expect(decryptDriveName(encrypted)).toEqual({
      name: encrypted,
      wasEncrypted: true,
      error: "missing_key",
    });

    expect(decryptDriveName(encrypted, otherKey)).toEqual({
      name: encrypted,
      wasEncrypted: true,
      error: "invalid_key",
    });

    expect(decryptDriveName("cdf1_notvalid!!!", keyHex)).toEqual({
      name: "cdf1_notvalid!!!",
      wasEncrypted: true,
      error: "invalid_payload",
    });
  });

  test("supports key rotation via old keys array and base64 key format", () => {
    const oldKeyB64 = Buffer.from(keyHex, "hex").toString("base64");
    const newKeyHex = generateDriveCryptoKey();
    const encryptedWithOld = encryptDriveName("Apostila.pdf", oldKeyB64);

    const keys = getConfiguredDriveNameKeys({
      NODE_ENV: "test",
      DRIVE_NAME_KEY: newKeyHex,
      DRIVE_NAME_OLD_KEYS: oldKeyB64,
    });

    expect(keys).toHaveLength(2);
    expect(decryptDriveName(encryptedWithOld, keys)).toEqual({
      name: "Apostila.pdf",
      wasEncrypted: true,
    });
    expect(() => parseCryptoKey("short-key")).toThrow();
  });

  test("generates fixed 19-char lowercase Base32 compact names regardless of input length", () => {
    const hugeTitle =
      "001. Direito Administrativo - Atos Administrativos - Extinção, Anulação, Revogação e Convalidação com Questões Comentadas.mp4";
    const compact1 = hashCompactDriveName(hugeTitle, keyHex);
    const compact2 = hashCompactDriveName("a.mp4", keyHex);

    expect(isCompactDriveName(compact1)).toBe(true);
    expect(compact1).toMatch(/^c2_[a-z2-7]{16}$/);
    expect(compact1).toHaveLength(19);
    expect(compact2).toHaveLength(19);
    expect(compact1).toBe(hashCompactDriveName(hugeTitle, keyHex));
  });
});

describe("Local CLI course folder transformer (crypt-course-names)", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cdf-crypt-test-"));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test("recursively encrypts bottom-up, skips OS junk, stays idempotent, and decrypts back", () => {
    const courseDir = path.join(tempRoot, "Curso Teste");
    const modDir = path.join(courseDir, "001. Módulo Inicial");
    const lessonDir = path.join(modDir, "01. Boas-vindas");
    fs.mkdirSync(lessonDir, { recursive: true });

    fs.writeFileSync(path.join(lessonDir, "001. Vídeo.mp4"), "video-bytes");
    fs.writeFileSync(path.join(lessonDir, "002. Material.pdf"), "pdf-bytes");
    fs.writeFileSync(path.join(modDir, "desktop.ini"), "junk");

    const key = parseCryptoKey(generateDriveCryptoKey());

    // 1. Encrypt contents in stateless mode (default keeps root folder name on disk)
    const encPlan = planCourseNameTransform(courseDir, {
      mode: "encrypt",
      keys: [key],
      format: "stateless",
      cleanJunk: true,
    });

    expect(encPlan.junkToDelete).toHaveLength(1);
    expect(encPlan.renames).toHaveLength(4); // 2 files + 2 folders
    applyCourseNameTransform(encPlan);

    expect(fs.existsSync(path.join(courseDir, "001. Módulo Inicial"))).toBe(false);

    const encryptedEntries = fs.readdirSync(courseDir);
    expect(encryptedEntries).toHaveLength(1);
    expect(isEncryptedDriveName(encryptedEntries[0])).toBe(true);

    // 2. Re-running encrypt is idempotent
    const secondEncPlan = planCourseNameTransform(courseDir, {
      mode: "encrypt",
      keys: [key],
      format: "stateless",
    });
    expect(secondEncPlan.renames).toHaveLength(0);
    expect(secondEncPlan.skippedAlreadyTarget).toBe(4);

    // 3. Decrypt restores the exact directory tree and file contents
    const decPlan = planCourseNameTransform(courseDir, {
      mode: "decrypt",
      keys: [key],
    });
    expect(decPlan.renames).toHaveLength(4);
    applyCourseNameTransform(decPlan);

    expect(fs.readFileSync(path.join(lessonDir, "001. Vídeo.mp4"), "utf8")).toBe("video-bytes");
    expect(fs.readFileSync(path.join(lessonDir, "002. Material.pdf"), "utf8")).toBe("pdf-bytes");
  });

  test("compact c2_ mode keeps 6-level deep course with huge titles safely under Windows MAX_PATH", () => {
    const courseDir = path.join(tempRoot, "Curso Profundo");
    const seg1 = "001. Modulo Muito Longo Sobre Administracao Publica e Direito Constitucional";
    const seg2 = "002. Submodulo Com Nome Extenso de Legislacao Aplicada ao Setor Publico";
    const seg3 = "003. Aula Completa Com Demonstracao Pratica e Resolucao de Exercicios";
    const seg4 = "004. Materiais Complementares de Revisao Para Provas de Concurso";
    const seg5 = "005. Anexos Finais e Comentarios do Professor Sobre a Banca Examinadora";
    const deepDir = path.join(courseDir, seg1, seg2, seg3, seg4, seg5);
    fs.mkdirSync(deepDir, { recursive: true });
    fs.writeFileSync(
      path.join(deepDir, "001. Videoaula Completa Em Alta Definicao Com Transcricao.mp4"),
      "deep-video",
    );

    const key = parseCryptoKey(generateDriveCryptoKey());
    const compactPlan = planCourseNameTransform(courseDir, {
      mode: "encrypt",
      keys: [key],
      format: "compact",
    });

    expect(compactPlan.longPaths).toHaveLength(0);
    expect(compactPlan.renames).toHaveLength(6);
    for (const r of compactPlan.renames) {
      expect(r.toName).toMatch(/^c2_[a-z2-7]{16}$/);
    }
    applyCourseNameTransform(compactPlan);

    const decPlan = planCourseNameTransform(courseDir, {
      mode: "decrypt",
      keys: [key],
      manifestNames: compactPlan.generatedNames,
      allowLongPaths: true,
    });
    applyCourseNameTransform(decPlan);
    const restoredFile = path.join(
      deepDir,
      "001. Videoaula Completa Em Alta Definicao Com Transcricao.mp4",
    );
    const readablePath =
      process.platform === "win32" && restoredFile.length >= 255
        ? `\\\\?\\${restoredFile}`
        : restoredFile;
    expect(fs.readFileSync(readablePath, "utf8")).toBe("deep-video");
  });
});
