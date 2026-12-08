# AnonymizeData.com Plugin & MCP Server (`@anonymizedata/mcp`)

Zero-LLM, local ONNX PII de-identification for [AnonymizeData.com](https://anonymizedata.com) — scrub raw text, local files (PDF, DOCX, XLSX with formulas intact, CSV, JSON, ZIP), and entire directories with deterministic HMAC surrogates and NIST SP 800-88 Rev. 1 cryptographic key shredding.

## Prerequisites

1. Generate an API key (`ad_live_...`) at [anonymizedata.com/dashboard/api-keys](https://anonymizedata.com/dashboard/api-keys).
2. Ensure your account has prepaid API credits (or top up `$10` / `$50` / `$250` in the dashboard).
3. Node.js `>= 20` installed locally (for `npx -y @anonymizedata/mcp`).

## Install in Google Antigravity

This repository is a complete Antigravity plugin bundle (`plugin.json`, `mcp_config.json`, `skills/anonymize-data/SKILL.md`, and `rules/AGENTS.md`).

### Via Antigravity CLI
```bash
agy plugin install https://github.com/anonymizedata-com/mcp.git
```

When you enable the plugin (via **Customizations > Installed** or `/plugin`), Antigravity prompts you for your `ANONYMIZEDATA_API_KEY` automatically.

### Manual Antigravity `mcp_config.json` (MCP server only)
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

## Other MCP Clients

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

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ANONYMIZEDATA_API_KEY` | Yes | — | Bearer API key (`ad_live_...`) |
| `ANONYMIZEDATA_API_URL` | No | `https://anonymizedata.com/api/v1` | Override API base URL (e.g. local dev) |

## Bundled Plugin Components

- **Skill (`/anonymize-data`)**: Guides the agent through choosing `anonymize_text`, `anonymize_file`, or `anonymize_directory`, preserving cross-file `project_id` consistency, checking `release_gate`, and confirming irreversible key shredding.
- **Privacy Guardrails (`rules/AGENTS.md`)**: Keeps raw sensitive local files out of prompt context by routing them directly to `anonymize_file`/`anonymize_directory` and preventing accidental in-place overwrites.
- **MCP Server (`anonymizedata`)**: Exposes the 5 tools below.

## Available Tools

1. **`anonymize_text`**: Synchronously scrub up to 256 KiB of UTF-8 text via `POST /anonymize/text`. Returns `anonymized_text`, `replacements_total`, `replacements_by_type`, `project_id`, and `cost_cents`.
2. **`anonymize_file`**: Scrub a local file (`<= 4 MiB` via direct multipart `POST /anonymize/file?wait=true`; `> 4 MiB` automatically falls back to `/uploads/presign` + single/multipart PUT + `POST /jobs`) and write the clean file to `output_path`.
3. **`anonymize_directory`**: Recursively zip a local folder (excluding `.git`, `node_modules`, `.DS_Store`, `__pycache__`, `.venv`, `Thumbs.db`), upload via `/uploads/presign`, run `POST /jobs`, extract clean files into `output_dir` with Zip Slip path-traversal protection, and save `deid_report.json` and `Compliance_Certificate.pdf`.
4. **`get_job_status`**: Query `GET /jobs/:id` for status, stage, progress, release gate, and summary report.
5. **`shred_project_key`**: Permanently shred a project's 256-bit HMAC key via `POST /projects/:id/shred` and return the NIST SP 800-88 destruction `audit_id`.

## Example Workflows

- *"Anonymize all files in `./client-docs` into `./client-docs-clean` and show the compliance summary."*
- *"Scrub PII from `./contracts/msa.pdf` to `./contracts/msa.clean.pdf` and keep deterministic entity mapping across our dataroom."*
- *"Shred the HMAC encryption key for project `<project_id>` and give me the NIST SP 800-88 `audit_id`."*

## Development

```bash
npm install
npm run build
npm test
```
