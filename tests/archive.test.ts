import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import JSZip from "jszip";
import {
  ZipSlipError,
  extractZipSafely,
  safeResolveArchivePath,
  writeSingleFileOutput,
  zipDirectory,
} from "../src/archive.js";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("archive utilities & Zip Slip defense", () => {
  it("zips a directory while excluding .git, node_modules, .DS_Store, __pycache__, .venv, Thumbs.db, and hidden files by default", async () => {
    const tmp = await makeTempDir("ad-mcp-zip-");
    try {
      await fs.mkdir(path.join(tmp, ".git"), { recursive: true });
      await fs.mkdir(path.join(tmp, "node_modules/pkg"), { recursive: true });
      await fs.mkdir(path.join(tmp, "__pycache__"), { recursive: true });
      await fs.mkdir(path.join(tmp, ".venv/bin"), { recursive: true });
      await fs.mkdir(path.join(tmp, "docs/nested"), { recursive: true });

      await fs.writeFile(path.join(tmp, ".git/config"), "git config");
      await fs.writeFile(path.join(tmp, "node_modules/pkg/index.js"), "module.exports = {}");
      await fs.writeFile(path.join(tmp, ".DS_Store"), "finder");
      await fs.writeFile(path.join(tmp, "__pycache__/mod.pyc"), "bytecode");
      await fs.writeFile(path.join(tmp, ".venv/bin/python"), "py");
      await fs.writeFile(path.join(tmp, "Thumbs.db"), "thumbs");
      await fs.writeFile(path.join(tmp, ".env.sample"), "SECRET=placeholder");
      await fs.writeFile(path.join(tmp, "docs/readme.txt"), "Contact jane.doe@acme.example");
      await fs.writeFile(path.join(tmp, "docs/nested/data.csv"), "name,email\nJane Doe,jane.doe@acme.example\n");

      const defaultRes = await zipDirectory(tmp);
      assert.deepEqual(defaultRes.relativePaths, [
        "docs/nested/data.csv",
        "docs/readme.txt",
      ]);
      assert.equal(defaultRes.fileCount, 2);

      // With includeHidden: true, dotfiles like .env.sample are included,
      // while .git, node_modules, .DS_Store, __pycache__, .venv, Thumbs.db remain excluded.
      const hiddenRes = await zipDirectory(tmp, { includeHidden: true });
      assert.deepEqual(hiddenRes.relativePaths, [
        ".env.sample",
        "docs/nested/data.csv",
        "docs/readme.txt",
      ]);

      // Round-trip extraction preserves exact contents
      const outDir = await makeTempDir("ad-mcp-out-");
      try {
        const extracted = await extractZipSafely(defaultRes.buffer, outDir);
        assert.deepEqual(extracted.extractedFiles, [
          "docs/nested/data.csv",
          "docs/readme.txt",
        ]);
        const content = await fs.readFile(path.join(outDir, "docs/readme.txt"), "utf8");
        assert.equal(content, "Contact jane.doe@acme.example");
      } finally {
        await fs.rm(outDir, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("blocks Zip Slip path traversal patterns in safeResolveArchivePath", () => {
    const outDir = path.resolve("/tmp/safe-output");
    const maliciousEntries = [
      "../escape.txt",
      "../../etc/passwd",
      "subdir/../../escape.txt",
      "/etc/passwd",
      "\\windows\\system32\\cmd.exe",
      "..\\..\\escape.txt",
      "C:\\Users\\evil.txt",
      "valid/file\0.txt",
    ];

    for (const entry of maliciousEntries) {
      assert.throws(
        () => safeResolveArchivePath(outDir, entry),
        (err: unknown) => err instanceof ZipSlipError,
        `Expected ZipSlipError for entry: ${entry}`
      );
    }

    const safe = safeResolveArchivePath(outDir, "reports/q4/summary.csv");
    assert.equal(safe, path.join(outDir, "reports", "q4", "summary.csv"));
  });

  it("rejects malicious ZIP archives before writing any files to disk", async () => {
    const outDir = await makeTempDir("ad-mcp-zipslip-");
    try {
      // Craft a real Zip Slip archive by patching the raw local & central directory headers
      // with "../outside.txt" (same 14-byte length as "aaaaaaaaaa.txt"), bypassing JSZip's
      // write-time normalization so extractZipSafely receives an authentic attack archive.
      const zip = new JSZip();
      zip.file("good/clean.txt", "safe content");
      zip.file("aaaaaaaaaa.txt", "malicious payload");
      const zipBuf = await zip.generateAsync({ type: "nodebuffer" });
      const placeholder = Buffer.from("aaaaaaaaaa.txt", "utf8");
      const traversal = Buffer.from("../outside.txt", "utf8");
      assert.equal(placeholder.length, traversal.length);
      let idx = 0;
      let patchedCount = 0;
      while ((idx = zipBuf.indexOf(placeholder, idx)) !== -1) {
        traversal.copy(zipBuf, idx);
        idx += traversal.length;
        patchedCount += 1;
      }
      assert.ok(patchedCount >= 2, "expected both local and central directory headers patched");

      await assert.rejects(
        () => extractZipSafely(zipBuf, outDir),
        (err: unknown) => err instanceof ZipSlipError
      );

      // Ensure neither the malicious file nor partial good files were written
      const entries = await fs.readdir(outDir);
      assert.deepEqual(entries, []);
    } finally {
      await fs.rm(outDir, { recursive: true, force: true });
    }
  });

  it("extracts a single scrubbed file from a zip response or writes raw/zip per output_path", async () => {
    const tmp = await makeTempDir("ad-mcp-single-");
    try {
      // 1. Zip containing a single scrubbed file + deid_report.json -> extracts the scrubbed file
      const zip = new JSZip();
      zip.file("scrubbed/contract.txt", "Agreement with [ORG_1] signed by [PERSON_1].");
      zip.file("deid_report.json", JSON.stringify({ replacements_total: 2 }));
      const zipBuf = await zip.generateAsync({ type: "nodebuffer" });

      const outTxt = path.join(tmp, "contract.clean.txt");
      const res1 = await writeSingleFileOutput({
        buffer: zipBuf,
        outputPath: outTxt,
        contentType: "application/zip",
        expectedFilename: "contract.txt",
      });
      assert.equal(res1.extractedFromZip, true);
      assert.equal(
        await fs.readFile(outTxt, "utf8"),
        "Agreement with [ORG_1] signed by [PERSON_1]."
      );

      // 2. When outputPath ends with .zip, writes the zip directly
      const outZip = path.join(tmp, "contract.clean.zip");
      const res2 = await writeSingleFileOutput({
        buffer: zipBuf,
        outputPath: outZip,
        contentType: "application/zip",
      });
      assert.equal(res2.extractedFromZip, false);
      const savedZip = await fs.readFile(outZip);
      assert.equal(savedZip.byteLength, zipBuf.byteLength);

      // 3. Raw non-zip payload written verbatim
      const outRaw = path.join(tmp, "raw.csv");
      const rawBuf = Buffer.from("email\n[EMAIL_1]\n", "utf8");
      const res3 = await writeSingleFileOutput({
        buffer: rawBuf,
        outputPath: outRaw,
        contentType: "text/csv",
      });
      assert.equal(res3.extractedFromZip, false);
      assert.equal(await fs.readFile(outRaw, "utf8"), "email\n[EMAIL_1]\n");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
