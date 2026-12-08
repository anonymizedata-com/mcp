# `@anonymizedata/mcp`

Local stdio Model Context Protocol (MCP) server for [AnonymizeData.com](https://anonymizedata.com) — zero-LLM, local ONNX de-identification for raw text, local files (PDF, DOCX, XLSX, CSV, JSON, ZIP), and entire directories.

## Prerequisites

1. Generate an API key at `https://anonymizedata.com/dashboard/api-keys`.
2. Ensure your account has prepaid API credits (or top up `$10` / `$50` / `$250` in the dashboard).

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ANONYMIZEDATA_API_KEY` | Yes | — | Bearer API key (`ad_live_...`) |
| `ANONYMIZEDATA_API_URL` | No | `https://anonymizedata.com/api/v1` | Override API base URL (e.g. local dev) |

## Client Configuration

### Claude Code (`~/.claude.json` or `.mcp.json`)

```json
{
  "mcpServers": {
    "anonymizedata": {
      "command": "npx",
      "args": ["-y", "@anonymizedata/mcp"],
      "env": {
        "ANONYMIZEDATA_API_KEY": "ad_live_YOUR_API_KEY"
      }
    }
  }
}
```

### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "anonymizedata": {
      "command": "npx",
      "args": ["-y", "@anonymizedata/mcp"],
      "env": {
        "ANONYMIZEDATA_API_KEY": "ad_live_YOUR_API_KEY"
      }
    }
  }
}
```

### Antigravity (`mcp_config.json`)

```json
{
  "mcpServers": {
    "anonymizedata": {
      "command": "npx",
      "args": ["-y", "@anonymizedata/mcp"],
      "env": {
        "ANONYMIZEDATA_API_KEY": "ad_live_YOUR_API_KEY"
      }
    }
  }
}
```

## Available Tools

1. **`anonymize_text`**: Synchronously scrub up to 256 KiB of UTF-8 text via `POST /anonymize/text`. Returns `anonymized_text`, `replacements_total`, `replacements_by_type`, `project_id`, and `cost_cents`.
2. **`anonymize_file`**: Scrub a local file (`<= 4 MiB` via direct multipart `POST /anonymize/file?wait=true`; `> 4 MiB` automatically falls back to `/uploads/presign` + single/multipart PUT + `POST /jobs`) and write the clean file to `output_path`.
3. **`anonymize_directory`**: Recursively zip a local folder (excluding `.git`, `node_modules`, `.DS_Store`, `__pycache__`, `.venv`, `Thumbs.db`), upload via `/uploads/presign`, run `POST /jobs`, extract clean files into `output_dir` with Zip Slip path-traversal protection, and save `deid_report.json` and `Compliance_Certificate.pdf`.
4. **`get_job_status`**: Query `GET /jobs/:id` for status, stage, progress, release gate, and summary report.
5. **`shred_project_key`**: Permanently shred a project's 256-bit HMAC key via `POST /projects/:id/shred` and return the NIST SP 800-88 destruction `audit_id`.

## Development

```bash
npm install
npm run build
npm test
```
