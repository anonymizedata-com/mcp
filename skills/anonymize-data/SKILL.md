---
name: anonymize-data
description: >-
  De-identify and scrub PII from raw text, local files (PDF, DOCX, XLSX, CSV,
  JSON, ZIP), or entire directories using AnonymizeData.com's zero-LLM ONNX
  engine with deterministic HMAC surrogates and NIST SP 800-88 key shredding.
  Use when the user asks to anonymize, redact, scrub PII, sanitize a dataroom
  or folder before AI analysis, check an anonymization job, or shred a project
  encryption key.
---

# AnonymizeData.com Workflow

Use the bundled `anonymizedata` MCP server tools to de-identify sensitive data before sharing it with models, teammates, or external systems. All processing runs on AnonymizeData.com's deterministic zero-LLM ONNX pipeline — no third-party LLM sees the raw content.

## Tool Selection

| Need | Tool | Notes |
| :--- | :--- | :--- |
| Scrub raw text (≤ 256 KiB UTF-8) | `anonymize_text` | Synchronous. Returns `anonymized_text`, `replacements_total`, `replacements_by_type`, `project_id`, and `cost_cents`. |
| Scrub one local file (PDF, DOCX, XLSX, CSV, JSON, TXT, ZIP, etc.) | `anonymize_file` | Files ≤ 4 MiB use direct multipart upload; files > 4 MiB automatically fall back to presigned/multipart upload. Writes clean output to `output_path`. |
| Scrub a local directory / dataroom | `anonymize_directory` | Recursively zips folder (skipping `.git`, `node_modules`, `.DS_Store`, `__pycache__`, `.venv`, `Thumbs.db`), scrubs all supported files, and extracts clean files plus `deid_report.json` and `Compliance_Certificate.pdf` into `output_dir`. |
| Inspect an async job | `get_job_status` | Poll `status`, `stage`, `progress`, `release_gate`, and `report_summary` using `job_id`. |
| Permanently destroy reversible mapping | `shred_project_key` | Irreversibly shreds the project's 256-bit HMAC key and vault pseudonym map per NIST SP 800-88 Rev. 1 and returns `audit_id`. |

## Recommended Execution Steps

1. **Choose a non-destructive output path.** Never overwrite the user's original source file or directory unless they explicitly ask. Use a sibling path like `./client-docs-clean` or `<stem>.clean.<ext>`.
2. **Preserve cross-file consistency when needed.** If scrubbing multiple related files or calls in the same engagement, pass the `project_id` returned by the first call into subsequent calls so identical entities map to the same deterministic surrogate across files.
3. **Apply `policy` overrides when the user names specific entities.** Pass `policy` fields (`company_names`, `customer_names`, `product_names`, `domains`, `custom_deny_terms`, `custom_allow_terms`, `date_shift_enabled`, `amount_scale_enabled`, `scrub_locations`) to guarantee domain-specific terms are scrubbed or preserved.
4. **Verify `release_gate` and report counts.** After completion, summarize:
   - Output file or directory path (plus `deid_report.json` and `Compliance_Certificate.pdf` for directories).
   - `release_gate` status and `replacements_total` / `report_summary`.
   - `project_id` and `cost_cents` / remaining `credit_balance_cents`.
5. **Confirm before calling `shred_project_key`.** Key shredding is permanent and irreversible. Always confirm the target `project_id` with the user before calling `shred_project_key`, unless the user explicitly requested immediate shredding in the same prompt. Return the `audit_id` and `key_fingerprint_sha256` for their compliance records.
