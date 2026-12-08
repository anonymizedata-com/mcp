import path from "node:path";
import {
  DEFAULT_API_BASE_URL,
  MAX_DIRECT_FILE_UPLOAD_BYTES,
  type ApiErrorEnvelope,
  type V1AnonymizeFileResponse,
  type V1AnonymizeTextRequest,
  type V1AnonymizeTextResponse,
  type V1CreateJobRequest,
  type V1CreateJobResponse,
  type V1Job,
  type V1JobArtifact,
  type V1JobDownloadResponse,
  type V1JobGetResponse,
  type V1ProjectCreateResponse,
  type V1ProjectListResponse,
  type V1ProjectShredResponse,
  type V1ScrubPolicy,
  type V1UploadCompleteRequest,
  type V1UploadCompleteResponse,
  type V1UploadPartRequest,
  type V1UploadPartResponse,
  type V1UploadPresignRequest,
  type V1UploadPresignResponse,
} from "./types.js";

export class AnonymizeDataApiError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(`AnonymizeData API error (${status} ${code}): ${message}`);
    this.name = "AnonymizeDataApiError";
    this.status = status;
    this.code = code;
  }
}

export interface AnonymizeDataClientOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  directFileLimitBytes?: number;
}

const TERMINAL_JOB_STATUSES = new Set([
  "COMPLETED",
  "COMPLETED_WITH_WARNINGS",
  "FAILED",
]);

const CONTENT_TYPES_BY_EXT: Record<string, string> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".xml": "application/xml",
  ".html": "text/html",
  ".zip": "application/zip",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

export function guessContentType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return CONTENT_TYPES_BY_EXT[ext] ?? "application/octet-stream";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class AnonymizeDataClient {
  public readonly baseUrl: string;
  public readonly directFileLimitBytes: number;
  public readonly pollIntervalMs: number;
  public readonly pollTimeoutMs: number;
  private readonly apiKey?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AnonymizeDataClientOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.ANONYMIZEDATA_API_KEY;
    const rawUrl =
      options.baseUrl ?? process.env.ANONYMIZEDATA_API_URL ?? DEFAULT_API_BASE_URL;
    this.baseUrl = rawUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.pollIntervalMs = options.pollIntervalMs ?? 1500;
    this.pollTimeoutMs = options.pollTimeoutMs ?? 15 * 60 * 1000;
    this.directFileLimitBytes =
      options.directFileLimitBytes ?? MAX_DIRECT_FILE_UPLOAD_BYTES;
  }

  private requireApiKey(): string {
    const key = (this.apiKey ?? process.env.ANONYMIZEDATA_API_KEY ?? "").trim();
    if (!key) {
      throw new Error(
        "Missing ANONYMIZEDATA_API_KEY environment variable. Create an API key at https://anonymizedata.com/dashboard/api-keys and set ANONYMIZEDATA_API_KEY in your MCP server configuration."
      );
    }
    return key;
  }

  private async requestJson<T>(
    method: string,
    endpointPath: string,
    body?: unknown
  ): Promise<{ status: number; data: T }> {
    const key = this.requireApiKey();
    const url = `${this.baseUrl}${endpointPath}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
    };
    let serialized: string | undefined;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      serialized = JSON.stringify(body);
    }

    const res = await this.fetchImpl(url, {
      method,
      headers,
      body: serialized,
    });

    const parsed = await this.parseResponseBody(res);
    if (!res.ok) {
      throw this.toApiError(res.status, parsed);
    }
    return { status: res.status, data: parsed as T };
  }

  private async parseResponseBody(res: Response): Promise<unknown> {
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  private toApiError(status: number, body: unknown): AnonymizeDataApiError {
    if (
      body &&
      typeof body === "object" &&
      "error" in body &&
      body.error &&
      typeof body.error === "object"
    ) {
      const env = body as ApiErrorEnvelope;
      return new AnonymizeDataApiError(
        status,
        String(env.error.code || "API_ERROR"),
        String(env.error.message || `HTTP ${status}`)
      );
    }
    const fallbackMessage =
      typeof body === "string" && body.trim()
        ? body.trim().slice(0, 300)
        : `Unexpected HTTP ${status} response`;
    return new AnonymizeDataApiError(status, "HTTP_ERROR", fallbackMessage);
  }

  // -------------------------------------------------------------------
  // Projects
  // -------------------------------------------------------------------

  async listProjects(): Promise<V1ProjectListResponse> {
    const { data } = await this.requestJson<V1ProjectListResponse>("GET", "/projects");
    return data;
  }

  async createProject(req: {
    name: string;
    description?: string;
  }): Promise<V1ProjectCreateResponse> {
    const { data } = await this.requestJson<V1ProjectCreateResponse>(
      "POST",
      "/projects",
      req
    );
    return data;
  }

  async resolveOrCreateProjectId(
    projectId?: string,
    defaultName = "MCP Anonymization Project"
  ): Promise<string> {
    if (projectId && projectId.trim()) {
      return projectId.trim();
    }
    const created = await this.createProject({
      name: defaultName.slice(0, 120),
      description: "Auto-created by @anonymizedata/mcp",
    });
    return created.project.id;
  }

  async shredProjectKey(projectId: string): Promise<V1ProjectShredResponse> {
    const { data } = await this.requestJson<V1ProjectShredResponse>(
      "POST",
      `/projects/${encodeURIComponent(projectId)}/shred`
    );
    return data;
  }

  // -------------------------------------------------------------------
  // Synchronous Text Scrub
  // -------------------------------------------------------------------

  async anonymizeText(req: V1AnonymizeTextRequest): Promise<V1AnonymizeTextResponse> {
    const { data } = await this.requestJson<
      V1AnonymizeTextResponse & {
        total_replacements?: number;
        entity_counts?: Record<string, number>;
      }
    >("POST", "/anonymize/text", req);

    // Normalize in case an older endpoint returned legacy field names.
    const replacements_total =
      typeof data.replacements_total === "number"
        ? data.replacements_total
        : (data.total_replacements ?? 0);
    const replacements_by_type =
      data.replacements_by_type ?? data.entity_counts ?? {};

    return {
      request_id: data.request_id,
      anonymized_text: data.anonymized_text,
      project_id: data.project_id,
      replacements_total,
      replacements_by_type,
      release_gate: data.release_gate,
      processing_ms: data.processing_ms,
      cost_cents: data.cost_cents,
      credit_balance_cents: data.credit_balance_cents,
    };
  }

  // -------------------------------------------------------------------
  // Direct Single-File Scrub (<= 4 MiB)
  // -------------------------------------------------------------------

  async anonymizeFileDirect(params: {
    fileBuffer: Buffer;
    filename: string;
    contentType?: string;
    projectId?: string;
    policy?: V1ScrubPolicy;
    wait?: boolean;
  }): Promise<{ status: number; data: V1AnonymizeFileResponse }> {
    const key = this.requireApiKey();
    const waitFlag = params.wait ?? true;
    const url = `${this.baseUrl}/anonymize/file?wait=${waitFlag ? "true" : "false"}`;

    const form = new FormData();
    const contentType = params.contentType ?? guessContentType(params.filename);
    const blob = new Blob([new Uint8Array(params.fileBuffer)], { type: contentType });
    form.append("file", blob, params.filename);

    if (params.projectId) {
      form.append("project_id", params.projectId);
    }
    if (params.policy) {
      form.append("policy", JSON.stringify(params.policy));
    }
    form.append("wait", waitFlag ? "true" : "false");

    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "application/json",
      },
      body: form,
    });

    const parsed = await this.parseResponseBody(res);
    if (!res.ok) {
      throw this.toApiError(res.status, parsed);
    }
    return {
      status: res.status,
      data: parsed as V1AnonymizeFileResponse,
    };
  }

  // -------------------------------------------------------------------
  // Presigned Single / Multipart Uploads
  // -------------------------------------------------------------------

  async presignUpload(req: V1UploadPresignRequest): Promise<V1UploadPresignResponse> {
    const { data } = await this.requestJson<V1UploadPresignResponse>(
      "POST",
      "/uploads/presign",
      req
    );
    return data;
  }

  async getUploadParts(req: V1UploadPartRequest): Promise<V1UploadPartResponse> {
    const { data } = await this.requestJson<V1UploadPartResponse>(
      "POST",
      "/uploads/part",
      req
    );
    return data;
  }

  async completeUpload(req: V1UploadCompleteRequest): Promise<V1UploadCompleteResponse> {
    const { data } = await this.requestJson<V1UploadCompleteResponse>(
      "POST",
      "/uploads/complete",
      req
    );
    return data;
  }

  /**
   * Upload a Buffer directly to R2 via `/uploads/presign`, transparently handling
   * both single PUT uploads and multipart uploads (`/uploads/part` + `/uploads/complete`).
   */
  async uploadBufferToR2(params: {
    projectId: string;
    filename: string;
    contentType?: string;
    buffer: Buffer;
  }): Promise<{ r2Key: string; mode: "single" | "multipart"; partsUploaded: number }> {
    const contentType = params.contentType ?? guessContentType(params.filename);
    const presign = await this.presignUpload({
      project_id: params.projectId,
      filename: params.filename,
      content_type: contentType,
      size_bytes: params.buffer.byteLength,
    });

    if (presign.mode === "single") {
      const putRes = await this.fetchImpl(presign.upload_url, {
        method: "PUT",
        headers: {
          "Content-Type": contentType,
        },
        body: new Uint8Array(params.buffer),
      });
      if (!putRes.ok) {
        const text = await putRes.text().catch(() => "");
        throw new Error(
          `Direct R2 PUT upload failed (${putRes.status}): ${text.slice(0, 200)}`
        );
      }
      return { r2Key: presign.r2_key, mode: "single", partsUploaded: 1 };
    }

    // Multipart upload flow
    const partUrls: Record<number, string> = {};
    for (const [k, v] of Object.entries(presign.initial_part_urls || {})) {
      const num = Number.parseInt(k, 10);
      if (Number.isInteger(num) && num >= 1) {
        partUrls[num] = v;
      }
    }

    const missingPartNumbers: number[] = [];
    for (let partNum = 1; partNum <= presign.total_parts; partNum++) {
      if (!partUrls[partNum]) {
        missingPartNumbers.push(partNum);
      }
    }

    // Fetch missing presigned part URLs in batches of up to 50
    const batchSize = 50;
    for (let i = 0; i < missingPartNumbers.length; i += batchSize) {
      const chunk = missingPartNumbers.slice(i, i + batchSize);
      const partRes = await this.getUploadParts(
        chunk.length === 1
          ? {
              r2_key: presign.r2_key,
              upload_id: presign.upload_id,
              part_number: chunk[0],
            }
          : {
              r2_key: presign.r2_key,
              upload_id: presign.upload_id,
              part_numbers: chunk,
            }
      );

      if ("url" in partRes && chunk.length === 1) {
        partUrls[chunk[0]] = partRes.url;
      } else if ("urls" in partRes) {
        for (const [k, v] of Object.entries(partRes.urls)) {
          const num = Number.parseInt(k, 10);
          if (Number.isInteger(num) && num >= 1) {
            partUrls[num] = v;
          }
        }
      }
    }

    const completedParts: Array<{ etag: string; part_number: number }> = [];
    for (let partNum = 1; partNum <= presign.total_parts; partNum++) {
      const url = partUrls[partNum];
      if (!url) {
        throw new Error(`Missing presigned URL for multipart part ${partNum}`);
      }
      const start = (partNum - 1) * presign.part_size_bytes;
      const end = Math.min(start + presign.part_size_bytes, params.buffer.byteLength);
      const slice = params.buffer.subarray(start, end);

      const putRes = await this.fetchImpl(url, {
        method: "PUT",
        body: new Uint8Array(slice),
      });
      if (!putRes.ok) {
        const text = await putRes.text().catch(() => "");
        throw new Error(
          `Multipart upload part ${partNum}/${presign.total_parts} failed (${putRes.status}): ${text.slice(0, 200)}`
        );
      }
      const rawEtag = putRes.headers.get("etag") ?? putRes.headers.get("ETag");
      if (!rawEtag) {
        throw new Error(`Upload part ${partNum} response did not include an ETag header`);
      }
      completedParts.push({
        etag: rawEtag,
        part_number: partNum,
      });
    }

    await this.completeUpload({
      r2_key: presign.r2_key,
      upload_id: presign.upload_id,
      parts: completedParts,
    });

    return {
      r2Key: presign.r2_key,
      mode: "multipart",
      partsUploaded: completedParts.length,
    };
  }

  // -------------------------------------------------------------------
  // Jobs & Artifact Downloads
  // -------------------------------------------------------------------

  async createJob(req: V1CreateJobRequest): Promise<V1CreateJobResponse> {
    const { data } = await this.requestJson<V1CreateJobResponse>("POST", "/jobs", req);
    return data;
  }

  async getJob(jobId: string): Promise<V1JobGetResponse> {
    const { data } = await this.requestJson<V1JobGetResponse>(
      "GET",
      `/jobs/${encodeURIComponent(jobId)}`
    );
    return data;
  }

  async getJobDownload(
    jobId: string,
    artifact: V1JobArtifact = "zip"
  ): Promise<V1JobDownloadResponse> {
    const { data } = await this.requestJson<V1JobDownloadResponse>(
      "GET",
      `/jobs/${encodeURIComponent(jobId)}/download?artifact=${encodeURIComponent(artifact)}`
    );
    return data;
  }

  async waitForJob(
    jobId: string,
    options?: { pollIntervalMs?: number; timeoutMs?: number }
  ): Promise<V1Job> {
    const pollIntervalMs = options?.pollIntervalMs ?? this.pollIntervalMs;
    const timeoutMs = options?.timeoutMs ?? this.pollTimeoutMs;
    const deadline = Date.now() + timeoutMs;

    while (true) {
      const { job } = await this.getJob(jobId);
      if (TERMINAL_JOB_STATUSES.has(job.status)) {
        if (job.status === "FAILED") {
          throw new Error(
            `Anonymization job ${job.id} failed: ${job.error_message || "Unknown worker error"}`
          );
        }
        return job;
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for job ${jobId} after ${Math.round(timeoutMs / 1000)}s (last status: ${job.status}). Use get_job_status to continue checking.`
        );
      }

      await sleep(pollIntervalMs);
    }
  }

  async downloadUrl(url: string): Promise<{ buffer: Buffer; contentType: string | null }> {
    const res = await this.fetchImpl(url, { method: "GET" });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `Artifact download failed (${res.status}): ${text.slice(0, 200)}`
      );
    }
    const arrayBuf = await res.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuf),
      contentType: res.headers.get("content-type"),
    };
  }
}
