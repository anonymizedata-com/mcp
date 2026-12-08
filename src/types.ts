export const DEFAULT_API_BASE_URL = "https://anonymizedata.com/api/v1";

/** 256 KiB UTF-8 limit for POST /anonymize/text */
export const MAX_TEXT_SCRUB_BYTES = 262_144;

/** 4 MiB limit for direct multipart POST /anonymize/file */
export const MAX_DIRECT_FILE_UPLOAD_BYTES = 4 * 1024 * 1024;

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
  };
}

export interface V1ScrubPolicy {
  company_names?: string[];
  customer_names?: string[];
  product_names?: string[];
  domains?: string[];
  custom_deny_terms?: string[];
  custom_allow_terms?: string[];
  date_shift_enabled?: boolean;
  amount_scale_enabled?: boolean;
  scrub_locations?: boolean;
  audio_video_policy?: "quarantine" | "metadata_strip_keep";
  include_audit_in_zip?: boolean;
}

export type ReleaseGate = "pass" | "warn" | "fail";

export type V1JobStatus =
  | "AWAITING_PAYMENT"
  | "QUEUED"
  | "RUNNING"
  | "COMPLETED"
  | "COMPLETED_WITH_WARNINGS"
  | "FAILED";

export type V1JobArtifact = "zip" | "report" | "certificate";

export interface V1Project {
  id: string;
  name: string;
  description: string | null;
  key_fingerprint_sha256: string;
  key_shredded_at: string | null;
  has_vault_map: boolean;
  job_count?: number;
  created_at: string;
}

export interface V1ProjectCreateResponse {
  project: V1Project;
}

export interface V1ProjectListResponse {
  projects: V1Project[];
}

export interface V1ProjectShredResponse {
  shredded: true;
  project_id: string;
  key_fingerprint_sha256: string;
  shredded_at: string;
  audit_id: string;
  vault_object_deleted: boolean;
}

export interface V1AnonymizeTextRequest {
  text: string;
  project_id?: string;
  policy?: V1ScrubPolicy;
}

export interface V1AnonymizeTextResponse {
  request_id: string;
  anonymized_text: string;
  project_id: string | null;
  replacements_total: number;
  replacements_by_type: Record<string, number>;
  release_gate: ReleaseGate;
  processing_ms: number;
  cost_cents: number;
  credit_balance_cents: number;
}

export interface V1Job {
  id: string;
  project_id: string;
  status: V1JobStatus;
  stage: string;
  source_label: string;
  input_bytes: number;
  amount_cents: number;
  release_gate: string | null;
  progress: unknown;
  report_summary: unknown;
  error_message: string | null;
  webhook_url: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface V1AnonymizeFileResponse {
  job: V1Job;
  cost_cents: number;
  credit_balance_cents: number;
  webhook_secret?: string;
  download_url?: string;
  report_url?: string;
  certificate_url?: string;
}

export interface V1UploadPresignRequest {
  project_id: string;
  filename: string;
  content_type?: string;
  size_bytes: number;
}

export type V1UploadPresignResponse =
  | {
      mode: "single";
      r2_key: string;
      upload_url: string;
      expires_in_seconds: number;
    }
  | {
      mode: "multipart";
      r2_key: string;
      upload_id: string;
      part_size_bytes: number;
      total_parts: number;
      initial_part_urls: Record<string, string>;
      expires_in_seconds: number;
    };

export type V1UploadPartRequest =
  | {
      r2_key: string;
      upload_id: string;
      part_number: number;
    }
  | {
      r2_key: string;
      upload_id: string;
      part_numbers: number[];
    };

export type V1UploadPartResponse =
  | { url: string; expires_in_seconds: number }
  | { urls: Record<string, string>; expires_in_seconds: number };

export interface V1UploadCompleteRequest {
  r2_key: string;
  upload_id: string;
  parts: Array<{
    etag: string;
    part_number: number;
  }>;
}

export interface V1UploadCompleteResponse {
  completed: true;
  r2_key: string;
  size_bytes: number;
}

export interface V1CreateJobRequest {
  project_id: string;
  r2_key: string;
  source_label?: string;
  policy?: V1ScrubPolicy;
  webhook_url?: string;
  webhook_secret?: string;
}

export interface V1CreateJobResponse {
  job: V1Job;
  cost_cents: number;
  credit_balance_cents: number;
  webhook_secret?: string;
}

export interface V1JobGetResponse {
  job: V1Job;
}

export interface V1JobDownloadResponse {
  url: string;
  filename: string;
  artifact: V1JobArtifact;
  expires_in_seconds: number;
}
