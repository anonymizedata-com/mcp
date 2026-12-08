import fs from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";

/**
 * Entries always excluded when walking a local directory unless explicitly overridden.
 */
export const DEFAULT_EXCLUDED_ENTRIES = new Set([
  ".git",
  "node_modules",
  ".DS_Store",
  "__pycache__",
  ".venv",
  "Thumbs.db",
]);

export class ZipSlipError extends Error {
  public readonly entryName: string;

  constructor(entryName: string, reason: string) {
    super(`Blocked unsafe archive entry "${entryName}": ${reason}`);
    this.name = "ZipSlipError";
    this.entryName = entryName;
  }
}

export interface DirectoryZipResult {
  buffer: Buffer;
  fileCount: number;
  totalBytes: number;
  relativePaths: string[];
}

export interface CollectedFile {
  absolutePath: string;
  relativePath: string;
  sizeBytes: number;
}

/**
 * Recursively collect files in `inputDir`.
 * Excludes `.git`, `node_modules`, `.DS_Store`, `__pycache__`, `.venv`, `Thumbs.db`
 * and skips symlinks. When `includeHidden` is false (default), dotfiles and dot-directories
 * are also skipped.
 */
export async function collectDirectoryFiles(
  inputDir: string,
  options?: { includeHidden?: boolean }
): Promise<CollectedFile[]> {
  const includeHidden = options?.includeHidden ?? false;
  const resolvedRoot = path.resolve(inputDir);
  const rootStat = await fs.stat(resolvedRoot).catch(() => null);
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Input directory does not exist or is not a directory: ${inputDir}`);
  }

  const collected: CollectedFile[] = [];

  async function walk(currentDir: string): Promise<void> {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }

      if (DEFAULT_EXCLUDED_ENTRIES.has(entry.name)) {
        continue;
      }

      if (!includeHidden && entry.name.startsWith(".")) {
        continue;
      }

      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const stat = await fs.stat(fullPath);
        const relPosix = path
          .relative(resolvedRoot, fullPath)
          .split(path.sep)
          .join("/");
        collected.push({
          absolutePath: fullPath,
          relativePath: relPosix,
          sizeBytes: stat.size,
        });
      }
    }
  }

  await walk(resolvedRoot);
  return collected;
}

/**
 * Zip all eligible files from `inputDir` into an in-memory ZIP buffer.
 */
export async function zipDirectory(
  inputDir: string,
  options?: { includeHidden?: boolean }
): Promise<DirectoryZipResult> {
  const files = await collectDirectoryFiles(inputDir, options);
  if (files.length === 0) {
    throw new Error(`No eligible files found in directory: ${inputDir}`);
  }

  const zip = new JSZip();
  let totalBytes = 0;

  for (const file of files) {
    const data = await fs.readFile(file.absolutePath);
    totalBytes += data.byteLength;
    zip.file(file.relativePath, data, { compression: "DEFLATE" });
  }

  const buffer = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });

  return {
    buffer,
    fileCount: files.length,
    totalBytes,
    relativePaths: files.map((f) => f.relativePath),
  };
}

/**
 * Check ZIP magic header bytes (`PK\x03\x04`, `PK\x05\x06`, or `PK\x07\x08`).
 */
export function isZipBuffer(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  if (buf[0] !== 0x50 || buf[1] !== 0x4b) return false;
  return (
    (buf[2] === 0x03 && buf[3] === 0x04) ||
    (buf[2] === 0x05 && buf[3] === 0x06) ||
    (buf[2] === 0x07 && buf[3] === 0x08)
  );
}

/**
 * Strictly validate an archive entry path against Zip Slip path traversal
 * and resolve it inside `outputDir`.
 */
export function safeResolveArchivePath(outputDir: string, entryName: string): string {
  if (!entryName || typeof entryName !== "string") {
    throw new ZipSlipError(String(entryName), "empty entry name");
  }
  if (entryName.includes("\0")) {
    throw new ZipSlipError(entryName, "contains null byte");
  }

  // Normalize Windows backslashes so "..\\" traversal is always caught on POSIX too.
  const posixName = entryName.replace(/\\/g, "/");

  if (
    posixName.startsWith("/") ||
    path.isAbsolute(entryName) ||
    /^[a-zA-Z]:/.test(posixName)
  ) {
    throw new ZipSlipError(entryName, "absolute path is not allowed");
  }

  const segments = posixName.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  for (const seg of segments) {
    if (seg === "..") {
      throw new ZipSlipError(entryName, "parent directory traversal (..) is not allowed");
    }
  }

  if (segments.length === 0) {
    throw new ZipSlipError(entryName, "entry resolves to root directory");
  }

  const baseDir = path.resolve(outputDir);
  const targetPath = path.resolve(baseDir, ...segments);

  if (targetPath !== baseDir && !targetPath.startsWith(baseDir + path.sep)) {
    throw new ZipSlipError(entryName, "resolved path escapes output directory");
  }

  return targetPath;
}

/**
 * Parse raw filenames directly from the ZIP Central Directory (`PK\x01\x02`) and
 * Local File Headers (`PK\x03\x04`) BEFORE JSZip normalizes or strips `../` prefixes.
 */
export function readRawZipEntryNames(zipBuffer: Buffer): string[] {
  const names: string[] = [];

  // 1. Locate End of Central Directory (EOCD: 0x06054b50) scanning backwards (max comment 65535)
  const minEocdOffset = Math.max(0, zipBuffer.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minEocdOffset; i--) {
    if (
      zipBuffer[i] === 0x50 &&
      zipBuffer[i + 1] === 0x4b &&
      zipBuffer[i + 2] === 0x05 &&
      zipBuffer[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset !== -1) {
    const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
    const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
    if (cdOffset + cdSize <= zipBuffer.length) {
      let pos = cdOffset;
      const cdEnd = cdOffset + cdSize;
      while (pos + 46 <= cdEnd) {
        if (
          zipBuffer[pos] !== 0x50 ||
          zipBuffer[pos + 1] !== 0x4b ||
          zipBuffer[pos + 2] !== 0x01 ||
          zipBuffer[pos + 3] !== 0x02
        ) {
          break;
        }
        const nameLen = zipBuffer.readUInt16LE(pos + 28);
        const extraLen = zipBuffer.readUInt16LE(pos + 30);
        const commentLen = zipBuffer.readUInt16LE(pos + 32);
        const nameStart = pos + 46;
        const nameEnd = nameStart + nameLen;
        if (nameEnd > cdEnd) break;
        names.push(zipBuffer.subarray(nameStart, nameEnd).toString("utf8"));
        pos = nameEnd + extraLen + commentLen;
      }
    }
  }

  // 2. Also scan Local File Headers (0x04034b50) to catch header-mismatch tricks
  let scanPos = 0;
  while (scanPos + 30 <= zipBuffer.length) {
    const idx = zipBuffer.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), scanPos);
    if (idx === -1 || idx + 30 > zipBuffer.length) break;
    const nameLen = zipBuffer.readUInt16LE(idx + 26);
    const nameStart = idx + 30;
    const nameEnd = nameStart + nameLen;
    if (nameLen > 0 && nameEnd <= zipBuffer.length) {
      names.push(zipBuffer.subarray(nameStart, nameEnd).toString("utf8"));
    }
    scanPos = idx + 4;
  }

  return names;
}

/**
 * Assert that no raw ZIP header entry attempts Zip Slip traversal.
 */
export function assertSafeRawZipHeaders(zipBuffer: Buffer, baseDir: string): void {
  const rawNames = readRawZipEntryNames(zipBuffer);
  for (const rawName of rawNames) {
    const normalized = rawName.replace(/\\/g, "/");
    if (
      normalized === "" ||
      normalized === "/" ||
      normalized === "./" ||
      normalized.startsWith("__MACOSX/")
    ) {
      continue;
    }
    safeResolveArchivePath(baseDir, rawName);
  }
}

export interface ExtractZipResult {
  extractedFiles: string[];
  outputDir: string;
}

/**
 * Safely extract a ZIP archive into `outputDir`, rejecting any Zip Slip attempts
 * before writing anything for that entry.
 */
export async function extractZipSafely(
  zipBuffer: Buffer,
  outputDir: string
): Promise<ExtractZipResult> {
  const baseDir = path.resolve(outputDir);

  // Inspect raw ZIP headers BEFORE JSZip can normalize away "../" prefixes.
  assertSafeRawZipHeaders(zipBuffer, baseDir);

  const zip = await JSZip.loadAsync(zipBuffer);

  // First pass: validate EVERY entry path before writing any file to disk.
  const entries = Object.values(zip.files);
  const validated: Array<{
    entry: JSZip.JSZipObject;
    targetPath: string;
    relPath: string;
  }> = [];

  for (const entry of entries) {
    const normalized = entry.name.replace(/\\/g, "/");
    if (normalized === "" || normalized === "/" || normalized === "./") {
      continue;
    }
    if (normalized.startsWith("__MACOSX/")) {
      continue;
    }
    const targetPath = safeResolveArchivePath(baseDir, entry.name);
    const relPath = path.relative(baseDir, targetPath).split(path.sep).join("/");
    validated.push({ entry, targetPath, relPath });
  }

  await fs.mkdir(baseDir, { recursive: true });

  const extractedFiles: string[] = [];
  for (const { entry, targetPath, relPath } of validated) {
    if (entry.dir) {
      await fs.mkdir(targetPath, { recursive: true });
      continue;
    }
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    const content = await entry.async("nodebuffer");
    await fs.writeFile(targetPath, content);
    extractedFiles.push(relPath);
  }

  extractedFiles.sort();
  return {
    extractedFiles,
    outputDir: baseDir,
  };
}

const AUDIT_META_FILENAMES = new Set([
  "deid_report.json",
  "compliance_certificate.pdf",
  "manifest.json",
]);

export interface SingleFileWriteResult {
  outputPath: string;
  bytesWritten: number;
  extractedFromZip: boolean;
  sourceArchiveEntry?: string;
}

/**
 * Write a downloaded single-file anonymization output to `outputPath`.
 * - If the caller wants a `.zip` output (`outputPath` ends with `.zip`) OR the payload is not a zip,
 *   writes the raw downloaded buffer directly.
 * - If the payload is a zip archive containing the single scrubbed file (optionally alongside audit
 *   metadata), validates all archive paths against Zip Slip and extracts the single scrubbed file
 *   directly to `outputPath`.
 */
export async function writeSingleFileOutput(params: {
  buffer: Buffer;
  outputPath: string;
  contentType?: string | null;
  expectedFilename?: string;
}): Promise<SingleFileWriteResult> {
  const resolvedOut = path.resolve(params.outputPath);
  await fs.mkdir(path.dirname(resolvedOut), { recursive: true });

  const wantsZip = resolvedOut.toLowerCase().endsWith(".zip");
  const isZip =
    isZipBuffer(params.buffer) ||
    Boolean(params.contentType && params.contentType.toLowerCase().includes("zip"));

  if (!isZip || wantsZip) {
    await fs.writeFile(resolvedOut, params.buffer);
    return {
      outputPath: resolvedOut,
      bytesWritten: params.buffer.byteLength,
      extractedFromZip: false,
    };
  }

  const dummyRoot = path.dirname(resolvedOut);
  assertSafeRawZipHeaders(params.buffer, dummyRoot);

  const zip = await JSZip.loadAsync(params.buffer);
  const fileEntries = Object.values(zip.files).filter((entry) => {
    if (entry.dir) return false;
    const normalized = entry.name.replace(/\\/g, "/");
    return !normalized.startsWith("__MACOSX/");
  });

  // Validate all archive paths against Zip Slip even for single-file archives.
  for (const entry of fileEntries) {
    safeResolveArchivePath(dummyRoot, entry.name);
  }

  const nonMetaEntries = fileEntries.filter((entry) => {
    const base = path.posix.basename(entry.name.replace(/\\/g, "/")).toLowerCase();
    return !AUDIT_META_FILENAMES.has(base);
  });

  let selected: JSZip.JSZipObject | undefined;
  if (nonMetaEntries.length === 1) {
    selected = nonMetaEntries[0];
  } else if (fileEntries.length === 1) {
    selected = fileEntries[0];
  } else if (params.expectedFilename) {
    const targetLower = path.basename(params.expectedFilename).toLowerCase();
    selected = nonMetaEntries.find(
      (entry) =>
        path.posix.basename(entry.name.replace(/\\/g, "/")).toLowerCase() === targetLower
    );
  }

  if (selected) {
    const content = await selected.async("nodebuffer");
    await fs.writeFile(resolvedOut, content);
    return {
      outputPath: resolvedOut,
      bytesWritten: content.byteLength,
      extractedFromZip: true,
      sourceArchiveEntry: selected.name,
    };
  }

  // Fallback: archive contains multiple scrubbed files and caller gave a non-.zip path — preserve intact.
  await fs.writeFile(resolvedOut, params.buffer);
  return {
    outputPath: resolvedOut,
    bytesWritten: params.buffer.byteLength,
    extractedFromZip: false,
  };
}
