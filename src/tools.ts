import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  extractZipSafely,
  writeSingleFileOutput,
  zipDirectory,
} from "./archive.js";
import { AnonymizeDataApiError, AnonymizeDataClient, guessContentType } from "./client.js";
import type { V1ScrubPolicy } from "./types.js";

export const ScrubPolicySchema = z
  .object({
    company_names: z.array(z.string()).optional(),
    customer_names: z.array(z.string()).optional(),
    product_names: z.array(z.string()).optional(),
    domains: z.array(z.string()).optional(),
    custom_deny_terms: z.array(z.string()).optional(),
    custom_allow_terms: z.array(z.string()).optional(),
    date_shift_enabled: z.boolean().optional(),
    amount_scale_enabled: z.boolean().optional(),
    scrub_locations: z.boolean().optional(),
    audio_video_policy: z.enum(["quarantine", "metadata_strip_keep"]).optional(),
    include_audit_in_zip: z.boolean().optional(),
  })
  .describe("Optional AnonymizeData scrub policy overrides.");

export const AnonymizeTextInputShape = {
  text: z
    .string()
    .min(1)
    .describe("UTF-8 text to anonymize synchronously (up to 256 KiB)."),
  project_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional project ID for deterministic cross-call surrogates. Omit for an ephemeral key."
    ),
  policy: ScrubPolicySchema.optional(),
};

export const AnonymizeFileInputShape = {
  input_path: z
    .string()
    .min(1)
    .describe("Absolute or workspace-relative path to the local input file."),
  output_path: z
    .string()
    .min(1)
    .describe("Destination path where the anonymized file (or zip) will be written."),
  project_id: z
    .string()
    .min(1)
    .optional()
    .describe("Optional project ID for consistent cross-file pseudonyms."),
  policy: ScrubPolicySchema.optional(),
  wait: z
    .boolean()
    .optional()
    .describe(
      "Wait for anonymization to finish and write output_path (default: true). Set false to return immediately with job_id."
    ),
};

export const AnonymizeDirectoryInputShape = {
  input_dir: z
    .string()
    .min(1)
    .describe("Path to the local directory to anonymize recursively."),
  output_dir: z
    .string()
    .min(1)
    .describe(
      "Destination directory where anonymized files, deid_report.json, and Compliance_Certificate.pdf will be written."
    ),
  project_id: z
    .string()
    .min(1)
    .optional()
    .describe("Optional project ID for consistent cross-file pseudonyms."),
  policy: ScrubPolicySchema.optional(),
  include_hidden: z
    .boolean()
    .optional()
    .describe(
      "Include hidden dotfiles/dot-directories (default: false). .git, node_modules, .DS_Store, __pycache__, .venv, and Thumbs.db are always skipped."
    ),
};

export const GetJobStatusInputShape = {
  job_id: z.string().min(1).describe("The AnonymizeData job ID to inspect."),
};

export const ShredProjectKeyInputShape = {
  project_id: z
    .string()
    .min(1)
    .describe(
      "The project ID whose 256-bit HMAC key and vault pseudonym map will be permanently shredded."
    ),
};

export async function handleAnonymizeText(
  client: AnonymizeDataClient,
  args: {
    text: string;
    project_id?: string;
    policy?: V1ScrubPolicy;
  }
) {
  const res = await client.anonymizeText({
    text: args.text,
    project_id: args.project_id,
    policy: args.policy,
  });

  return {
    request_id: res.request_id,
    anonymized_text: res.anonymized_text,
    replacements_total: res.replacements_total,
    replacements_by_type: res.replacements_by_type,
    project_id: res.project_id,
    release_gate: res.release_gate,
    processing_ms: res.processing_ms,
    cost_cents: res.cost_cents,
    credit_balance_cents: res.credit_balance_cents,
  };
}

export async function handleAnonymizeFile(
  client: AnonymizeDataClient,
  args: {
    input_path: string;
    output_path: string;
    project_id?: string;
    policy?: V1ScrubPolicy;
    wait?: boolean;
  }
) {
  const resolvedInput = path.resolve(args.input_path);
  const stat = await fs.stat(resolvedInput).catch(() => null);
  if (!stat || !stat.isFile()) {
    throw new Error(`Input file does not exist or is not a regular file: ${args.input_path}`);
  }
  if (stat.size === 0) {
    throw new Error(`Input file is empty (0 bytes): ${args.input_path}`);
  }

  const fileBuffer = await fs.readFile(resolvedInput);
  const filename = path.basename(resolvedInput);
  const wait = args.wait ?? true;

  // <= 4 MiB fast path: direct multipart POST /anonymize/file
  if (stat.size <= client.directFileLimitBytes) {
    const { status, data } = await client.anonymizeFileDirect({
      fileBuffer,
      filename,
      projectId: args.project_id,
      policy: args.policy,
      wait,
    });

    if (status === 200 && data.download_url) {
      const downloaded = await client.downloadUrl(data.download_url);
      const written = await writeSingleFileOutput({
        buffer: downloaded.buffer,
        outputPath: args.output_path,
        contentType: downloaded.contentType,
        expectedFilename: filename,
      });

      return {
        job_id: data.job.id,
        project_id: data.job.project_id,
        status: data.job.status,
        release_gate: data.job.release_gate,
        upload_mode: "direct",
        output_path: written.outputPath,
        bytes_written: written.bytesWritten,
        extracted_from_zip: written.extractedFromZip,
        cost_cents: data.cost_cents,
        credit_balance_cents: data.credit_balance_cents,
        report_summary: data.job.report_summary,
      };
    }

    if (!wait) {
      return {
        job_id: data.job.id,
        project_id: data.job.project_id,
        status: data.job.status,
        release_gate: data.job.release_gate,
        upload_mode: "direct",
        output_path: null,
        cost_cents: data.cost_cents,
        credit_balance_cents: data.credit_balance_cents,
        message:
          "Job queued asynchronously. Poll with get_job_status or re-run with wait=true.",
      };
    }

    // 202 Accepted (queued or wait window elapsed) -> poll until terminal, then download zip
    const finalJob = await client.waitForJob(data.job.id);
    const dl = await client.getJobDownload(finalJob.id, "zip");
    const downloaded = await client.downloadUrl(dl.url);
    const written = await writeSingleFileOutput({
      buffer: downloaded.buffer,
      outputPath: args.output_path,
      contentType: downloaded.contentType,
      expectedFilename: filename,
    });

    return {
      job_id: finalJob.id,
      project_id: finalJob.project_id,
      status: finalJob.status,
      release_gate: finalJob.release_gate,
      upload_mode: "direct",
      output_path: written.outputPath,
      bytes_written: written.bytesWritten,
      extracted_from_zip: written.extractedFromZip,
      cost_cents: data.cost_cents,
      credit_balance_cents: data.credit_balance_cents,
      report_summary: finalJob.report_summary,
    };
  }

  // > 4 MiB automatic presigned fallback (single PUT or multipart -> POST /jobs)
  const projectId = await client.resolveOrCreateProjectId(
    args.project_id,
    `MCP File: ${filename}`
  );
  const uploadResult = await client.uploadBufferToR2({
    projectId,
    filename,
    contentType: guessContentType(filename),
    buffer: fileBuffer,
  });

  const created = await client.createJob({
    project_id: projectId,
    r2_key: uploadResult.r2Key,
    source_label: filename,
    policy: args.policy,
  });

  if (!wait) {
    return {
      job_id: created.job.id,
      project_id: created.job.project_id,
      status: created.job.status,
      release_gate: created.job.release_gate,
      upload_mode: `presigned_${uploadResult.mode}`,
      parts_uploaded: uploadResult.partsUploaded,
      output_path: null,
      cost_cents: created.cost_cents,
      credit_balance_cents: created.credit_balance_cents,
      message:
        "Large file uploaded via presigned R2 fallback and queued. Poll with get_job_status.",
    };
  }

  const finalJob = await client.waitForJob(created.job.id);
  const dl = await client.getJobDownload(finalJob.id, "zip");
  const downloaded = await client.downloadUrl(dl.url);
  const written = await writeSingleFileOutput({
    buffer: downloaded.buffer,
    outputPath: args.output_path,
    contentType: downloaded.contentType,
    expectedFilename: filename,
  });

  return {
    job_id: finalJob.id,
    project_id: finalJob.project_id,
    status: finalJob.status,
    release_gate: finalJob.release_gate,
    upload_mode: `presigned_${uploadResult.mode}`,
    parts_uploaded: uploadResult.partsUploaded,
    output_path: written.outputPath,
    bytes_written: written.bytesWritten,
    extracted_from_zip: written.extractedFromZip,
    cost_cents: created.cost_cents,
    credit_balance_cents: created.credit_balance_cents,
    report_summary: finalJob.report_summary,
  };
}

export async function handleAnonymizeDirectory(
  client: AnonymizeDataClient,
  args: {
    input_dir: string;
    output_dir: string;
    project_id?: string;
    policy?: V1ScrubPolicy;
    include_hidden?: boolean;
  }
) {
  const resolvedInputDir = path.resolve(args.input_dir);
  const resolvedOutputDir = path.resolve(args.output_dir);
  const dirBasename = path.basename(resolvedInputDir) || "directory";

  const zipped = await zipDirectory(resolvedInputDir, {
    includeHidden: args.include_hidden ?? false,
  });

  const projectId = await client.resolveOrCreateProjectId(
    args.project_id,
    `MCP Directory: ${dirBasename}`
  );

  const archiveFilename = `${dirBasename}.zip`;
  const uploadResult = await client.uploadBufferToR2({
    projectId,
    filename: archiveFilename,
    contentType: "application/zip",
    buffer: zipped.buffer,
  });

  const created = await client.createJob({
    project_id: projectId,
    r2_key: uploadResult.r2Key,
    source_label: archiveFilename,
    policy: args.policy,
  });

  const finalJob = await client.waitForJob(created.job.id);

  // Download & safely extract clean archive (Zip Slip defended)
  const zipDownload = await client.getJobDownload(finalJob.id, "zip");
  const zipPayload = await client.downloadUrl(zipDownload.url);
  const extracted = await extractZipSafely(zipPayload.buffer, resolvedOutputDir);

  // Also download deid_report.json and Compliance_Certificate.pdf into output_dir
  let reportPath: string | null = null;
  let certificatePath: string | null = null;
  const warnings: string[] = [];

  try {
    const reportDl = await client.getJobDownload(finalJob.id, "report");
    const reportPayload = await client.downloadUrl(reportDl.url);
    reportPath = path.join(resolvedOutputDir, "deid_report.json");
    await fs.writeFile(reportPath, reportPayload.buffer);
  } catch (err) {
    if (err instanceof AnonymizeDataApiError && err.status === 404) {
      warnings.push("deid_report.json artifact was not available for this job.");
    } else {
      throw err;
    }
  }

  try {
    const certDl = await client.getJobDownload(finalJob.id, "certificate");
    const certPayload = await client.downloadUrl(certDl.url);
    certificatePath = path.join(resolvedOutputDir, "Compliance_Certificate.pdf");
    await fs.writeFile(certificatePath, certPayload.buffer);
  } catch (err) {
    if (err instanceof AnonymizeDataApiError && err.status === 404) {
      warnings.push("Compliance_Certificate.pdf artifact was not available for this job.");
    } else {
      throw err;
    }
  }

  return {
    job_id: finalJob.id,
    project_id: finalJob.project_id,
    status: finalJob.status,
    release_gate: finalJob.release_gate,
    upload_mode: `presigned_${uploadResult.mode}`,
    parts_uploaded: uploadResult.partsUploaded,
    input_files_count: zipped.fileCount,
    input_bytes: zipped.totalBytes,
    output_dir: extracted.outputDir,
    extracted_files: extracted.extractedFiles,
    report_path: reportPath,
    certificate_path: certificatePath,
    cost_cents: created.cost_cents,
    credit_balance_cents: created.credit_balance_cents,
    report_summary: finalJob.report_summary,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function handleGetJobStatus(
  client: AnonymizeDataClient,
  args: { job_id: string }
) {
  const { job } = await client.getJob(args.job_id);
  return {
    job_id: job.id,
    project_id: job.project_id,
    status: job.status,
    stage: job.stage,
    source_label: job.source_label,
    input_bytes: job.input_bytes,
    amount_cents: job.amount_cents,
    release_gate: job.release_gate,
    progress: job.progress,
    report_summary: job.report_summary,
    error_message: job.error_message,
    created_at: job.created_at,
    updated_at: job.updated_at,
    completed_at: job.completed_at,
  };
}

export async function handleShredProjectKey(
  client: AnonymizeDataClient,
  args: { project_id: string }
) {
  const res = await client.shredProjectKey(args.project_id);
  return {
    shredded: res.shredded,
    project_id: res.project_id,
    key_fingerprint_sha256: res.key_fingerprint_sha256,
    shredded_at: res.shredded_at,
    audit_id: res.audit_id,
    vault_object_deleted: res.vault_object_deleted,
  };
}

function formatToolSuccess(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function formatToolError(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: message }, null, 2),
      },
    ],
  };
}

export function registerAnonymizeDataTools(
  server: McpServer,
  client: AnonymizeDataClient
): void {
  server.registerTool(
    "anonymize_text",
    {
      title: "Anonymize Text",
      description:
        "Synchronously anonymize raw UTF-8 text (up to 256 KiB) using AnonymizeData.com's local zero-LLM ONNX engine. Returns anonymized text, replacement counts, project ID, and cost in cents.",
      inputSchema: AnonymizeTextInputShape,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
      },
    },
    async (args) => {
      try {
        const result = await handleAnonymizeText(client, args);
        return formatToolSuccess(result);
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "anonymize_file",
    {
      title: "Anonymize File",
      description:
        "Anonymize a local file (PDF, DOCX, XLSX, CSV, JSON, TXT, ZIP, etc.) and write the clean output to output_path. Files <= 4 MiB use direct multipart upload; files > 4 MiB automatically fall back to presigned/multipart R2 upload.",
      inputSchema: AnonymizeFileInputShape,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
      },
    },
    async (args) => {
      try {
        const result = await handleAnonymizeFile(client, args);
        return formatToolSuccess(result);
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "anonymize_directory",
    {
      title: "Anonymize Directory",
      description:
        "Recursively archive a local directory (excluding .git, node_modules, .DS_Store, __pycache__, .venv, Thumbs.db), upload & anonymize it via AnonymizeData.com, and extract clean files plus deid_report.json and Compliance_Certificate.pdf into output_dir with Zip Slip protection.",
      inputSchema: AnonymizeDirectoryInputShape,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
      },
    },
    async (args) => {
      try {
        const result = await handleAnonymizeDirectory(client, args);
        return formatToolSuccess(result);
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "get_job_status",
    {
      title: "Get Job Status",
      description:
        "Check the current status, stage, progress, release gate, and summary report of an AnonymizeData anonymization job.",
      inputSchema: GetJobStatusInputShape,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
      },
    },
    async (args) => {
      try {
        const result = await handleGetJobStatus(client, args);
        return formatToolSuccess(result);
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "shred_project_key",
    {
      title: "Shred Project Key",
      description:
        "Permanently and cryptographically shred a project's 256-bit HMAC key and vault pseudonym map per NIST SP 800-88 Rev. 1, returning the immutable destruction audit ID.",
      inputSchema: ShredProjectKeyInputShape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async (args) => {
      try {
        const result = await handleShredProjectKey(client, args);
        return formatToolSuccess(result);
      } catch (err) {
        return formatToolError(err);
      }
    }
  );
}
