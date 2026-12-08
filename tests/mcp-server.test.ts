import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import JSZip from "jszip";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAnonymizeDataMcpServer } from "../src/index.js";
import { MAX_DIRECT_FILE_UPLOAD_BYTES } from "../src/types.js";

const TEST_API_KEY = "ad_live_0123456789abcdef0123456789abcdef0123456789abcdef";

interface MockState {
  directFileMode: "sync_200" | "async_202";
  presignMode: "single" | "multipart";
  multipartPartSize: number;
  uploadedObjects: Map<string, Buffer>;
  multipartBuffers: Map<string, Map<number, Buffer>>;
  jobs: Map<
    string,
    {
      id: string;
      project_id: string;
      r2_key: string;
      source_label: string;
      pollsRemaining: number;
      status: string;
      outputZip: Buffer;
    }
  >;
  partRequests: number;
  completeRequests: number;
  shreddedProjects: string[];
  projectsCreated: number;
}

interface MockHttpRequest {
  method: string;
  url: URL;
  headers: Record<string, string | undefined>;
  body: Buffer;
}

interface MockHttpResponse {
  status: number;
  headers?: Record<string, string>;
  body?: Buffer | string;
}

async function readStreamBuffer(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function buildScrubbedZipFromUploadedZip(rawZipBuf: Buffer): Promise<Buffer> {
  const inZip = await JSZip.loadAsync(rawZipBuf);
  const outZip = new JSZip();
  for (const [name, entry] of Object.entries(inZip.files)) {
    if (entry.dir) continue;
    const text = await entry.async("string");
    const scrubbed = text
      .replace(/jane\.doe@acme\.example/gi, "[EMAIL_1]")
      .replace(/Jane Doe/g, "[PERSON_1]")
      .replace(/Acme Corp/g, "[ORG_1]");
    outZip.file(name, scrubbed);
  }
  return outZip.generateAsync({ type: "nodebuffer" });
}

function createMockRouter(state: MockState, getOrigin: () => string) {
  return async function handleMockRequest(
    req: MockHttpRequest
  ): Promise<MockHttpResponse> {
    const { method, url, headers, body } = req;
    const mockOrigin = getOrigin();

    if (method === "GET" && url.pathname === "/__ping") {
      return { status: 200, headers: { "Content-Type": "text/plain" }, body: "pong" };
    }

    // Mock R2 single/multipart PUT endpoints (no Bearer auth)
    if (method === "PUT" && url.pathname.startsWith("/mock-r2/single/")) {
      const r2Key = decodeURIComponent(url.pathname.slice("/mock-r2/single/".length));
      state.uploadedObjects.set(r2Key, body);
      return { status: 200, headers: { ETag: '"single-etag"' } };
    }

    if (method === "PUT" && url.pathname.startsWith("/mock-r2/part/")) {
      const uploadId = url.searchParams.get("upload_id") || "";
      const partNum = Number.parseInt(url.searchParams.get("part_number") || "0", 10);
      let partMap = state.multipartBuffers.get(uploadId);
      if (!partMap) {
        partMap = new Map();
        state.multipartBuffers.set(uploadId, partMap);
      }
      partMap.set(partNum, body);
      return { status: 200, headers: { ETag: `"etag-part-${partNum}"` } };
    }

    // Mock R2 signed download endpoints (no Bearer auth)
    if (method === "GET" && url.pathname.startsWith("/mock-download/")) {
      const jobId = url.searchParams.get("job_id") || "";
      const artifact = url.searchParams.get("artifact") || "zip";
      const job = state.jobs.get(jobId);
      if (!job) {
        return { status: 404, body: "not found" };
      }
      if (artifact === "zip") {
        return {
          status: 200,
          headers: { "Content-Type": "application/zip" },
          body: job.outputZip,
        };
      }
      if (artifact === "report") {
        return {
          status: 200,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            job_id: jobId,
            release_gate: "pass",
            replacements_total: 4,
          }),
        };
      }
      if (artifact === "certificate") {
        return {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
          body: Buffer.from("%PDF-1.4\n% Synthetic Compliance Certificate\n%%EOF\n"),
        };
      }
    }

    // Verify Bearer auth for all /api/v1/* endpoints
    if (url.pathname.startsWith("/api/v1/")) {
      const auth = headers["authorization"];
      if (auth !== `Bearer ${TEST_API_KEY}`) {
        return {
          status: 401,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            error: { code: "INVALID_API_KEY", message: "Invalid API key" },
          }),
        };
      }
    }

    // POST /api/v1/anonymize/text
    if (method === "POST" && url.pathname === "/api/v1/anonymize/text") {
      const parsed = JSON.parse(body.toString("utf8")) as {
        text: string;
        project_id?: string;
        policy?: { company_names?: string[] };
      };
      let anonymized = parsed.text
        .replace(/jane\.doe@acme\.example/gi, "[EMAIL_1]")
        .replace(/Jane Doe/g, "[PERSON_1]");
      let orgCount = 0;
      for (const co of parsed.policy?.company_names || []) {
        if (anonymized.includes(co)) {
          anonymized = anonymized.split(co).join("[ORG_1]");
          orgCount += 1;
        }
      }
      const byType: Record<string, number> = { EMAIL: 1, PERSON: 1 };
      if (orgCount > 0) byType.ORG = orgCount;
      const total = Object.values(byType).reduce((a, b) => a + b, 0);

      return {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          request_id: "req_syn_001",
          anonymized_text: anonymized,
          project_id: parsed.project_id ?? null,
          replacements_total: total,
          replacements_by_type: byType,
          release_gate: "pass",
          processing_ms: 12.4,
          cost_cents: 1,
          credit_balance_cents: 2499,
        }),
      };
    }

    // POST /api/v1/projects
    if (method === "POST" && url.pathname === "/api/v1/projects") {
      const parsed = JSON.parse(body.toString("utf8")) as {
        name: string;
        description?: string;
      };
      state.projectsCreated += 1;
      const id = `proj_syn_${state.projectsCreated}`;
      return {
        status: 201,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: {
            id,
            name: parsed.name,
            description: parsed.description ?? null,
            key_fingerprint_sha256: "a".repeat(64),
            key_shredded_at: null,
            has_vault_map: false,
            created_at: new Date().toISOString(),
          },
        }),
      };
    }

    // POST /api/v1/projects/:id/shred
    const shredMatch = url.pathname.match(/^\/api\/v1\/projects\/([^/]+)\/shred$/);
    if (method === "POST" && shredMatch) {
      const projectId = decodeURIComponent(shredMatch[1]);
      state.shreddedProjects.push(projectId);
      return {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shredded: true,
          project_id: projectId,
          key_fingerprint_sha256: "f".repeat(64),
          shredded_at: new Date().toISOString(),
          audit_id: `audit_shred_${projectId}`,
          vault_object_deleted: true,
        }),
      };
    }

    // POST /api/v1/anonymize/file
    if (method === "POST" && url.pathname === "/api/v1/anonymize/file") {
      const jobId = `job_direct_${state.jobs.size + 1}`;
      const outZip = new JSZip();
      outZip.file("scrubbed/memo.txt", "Memo for [ORG_1] from [PERSON_1] ([EMAIL_1]).");
      const zipBuf = await outZip.generateAsync({ type: "nodebuffer" });

      const isSync = state.directFileMode === "sync_200";
      state.jobs.set(jobId, {
        id: jobId,
        project_id: "proj_default_api",
        r2_key: `raw/u1/proj_default_api/${jobId}.txt`,
        source_label: "memo.txt",
        pollsRemaining: isSync ? 0 : 1,
        status: isSync ? "COMPLETED" : "QUEUED",
        outputZip: zipBuf,
      });

      const now = new Date().toISOString();
      const jobObj = {
        id: jobId,
        project_id: "proj_default_api",
        status: isSync ? "COMPLETED" : "QUEUED",
        stage: isSync ? "DONE" : "QUEUED",
        source_label: "memo.txt",
        input_bytes: 64,
        amount_cents: 10,
        release_gate: isSync ? "pass" : null,
        progress: isSync ? { pct: 100 } : { pct: 0 },
        report_summary: isSync ? { replacements_total: 3 } : null,
        error_message: null,
        webhook_url: null,
        created_at: now,
        updated_at: now,
        completed_at: isSync ? now : null,
      };

      return {
        status: isSync ? 200 : 202,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          job: jobObj,
          cost_cents: 10,
          credit_balance_cents: 2489,
          ...(isSync
            ? {
                download_url: `${mockOrigin}/mock-download/out?job_id=${jobId}&artifact=zip`,
                report_url: `${mockOrigin}/mock-download/out?job_id=${jobId}&artifact=report`,
                certificate_url: `${mockOrigin}/mock-download/out?job_id=${jobId}&artifact=certificate`,
              }
            : {}),
        }),
      };
    }

    // POST /api/v1/uploads/presign
    if (method === "POST" && url.pathname === "/api/v1/uploads/presign") {
      const parsed = JSON.parse(body.toString("utf8")) as {
        project_id: string;
        filename: string;
        size_bytes: number;
      };
      const r2Key = `raw/u1/${parsed.project_id}/${Date.now()}_${parsed.filename}`;

      if (state.presignMode === "single") {
        return {
          status: 200,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mode: "single",
            r2_key: r2Key,
            upload_url: `${mockOrigin}/mock-r2/single/${encodeURIComponent(r2Key)}`,
            expires_in_seconds: 900,
          }),
        };
      }

      const partSize = state.multipartPartSize;
      const totalParts = Math.max(1, Math.ceil(parsed.size_bytes / partSize));
      const uploadId = `mp_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      const initialPartUrls: Record<string, string> = {
        "1": `${mockOrigin}/mock-r2/part/1?upload_id=${encodeURIComponent(uploadId)}&part_number=1`,
      };
      return {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "multipart",
          r2_key: r2Key,
          upload_id: uploadId,
          part_size_bytes: partSize,
          total_parts: totalParts,
          initial_part_urls: initialPartUrls,
          expires_in_seconds: 900,
        }),
      };
    }

    // POST /api/v1/uploads/part
    if (method === "POST" && url.pathname === "/api/v1/uploads/part") {
      state.partRequests += 1;
      const parsed = JSON.parse(body.toString("utf8")) as {
        upload_id: string;
        part_number?: number;
        part_numbers?: number[];
      };
      if (typeof parsed.part_number === "number") {
        return {
          status: 200,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: `${mockOrigin}/mock-r2/part/${parsed.part_number}?upload_id=${encodeURIComponent(parsed.upload_id)}&part_number=${parsed.part_number}`,
            expires_in_seconds: 900,
          }),
        };
      }
      const urls: Record<string, string> = {};
      for (const pn of parsed.part_numbers || []) {
        urls[String(pn)] = `${mockOrigin}/mock-r2/part/${pn}?upload_id=${encodeURIComponent(parsed.upload_id)}&part_number=${pn}`;
      }
      return {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ urls, expires_in_seconds: 900 }),
      };
    }

    // POST /api/v1/uploads/complete
    if (method === "POST" && url.pathname === "/api/v1/uploads/complete") {
      state.completeRequests += 1;
      const parsed = JSON.parse(body.toString("utf8")) as {
        r2_key: string;
        upload_id: string;
        parts: Array<{ etag: string; part_number: number }>;
      };
      const partMap = state.multipartBuffers.get(parsed.upload_id);
      assert.ok(partMap, "multipart parts must have been uploaded before complete");
      const sorted = [...parsed.parts].sort((a, b) => a.part_number - b.part_number);
      const combined = Buffer.concat(
        sorted.map((p) => {
          const b = partMap.get(p.part_number);
          assert.ok(b, `missing part ${p.part_number}`);
          return b;
        })
      );
      state.uploadedObjects.set(parsed.r2_key, combined);
      return {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          completed: true,
          r2_key: parsed.r2_key,
          size_bytes: combined.byteLength,
        }),
      };
    }

    // POST /api/v1/jobs
    if (method === "POST" && url.pathname === "/api/v1/jobs") {
      const parsed = JSON.parse(body.toString("utf8")) as {
        project_id: string;
        r2_key: string;
        source_label?: string;
      };
      const uploaded = state.uploadedObjects.get(parsed.r2_key);
      assert.ok(uploaded, `expected uploaded object at ${parsed.r2_key}`);

      const jobId = `job_batch_${state.jobs.size + 1}`;
      let outputZip: Buffer;
      if (uploaded.length >= 4 && uploaded[0] === 0x50 && uploaded[1] === 0x4b) {
        outputZip = await buildScrubbedZipFromUploadedZip(uploaded);
      } else {
        const z = new JSZip();
        const text = uploaded
          .toString("utf8")
          .replace(/jane\.doe@acme\.example/gi, "[EMAIL_1]");
        z.file(parsed.source_label || "output.txt", text);
        outputZip = await z.generateAsync({ type: "nodebuffer" });
      }

      state.jobs.set(jobId, {
        id: jobId,
        project_id: parsed.project_id,
        r2_key: parsed.r2_key,
        source_label: parsed.source_label || "archive.zip",
        pollsRemaining: 1,
        status: "QUEUED",
        outputZip,
      });

      const now = new Date().toISOString();
      return {
        status: 202,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          job: {
            id: jobId,
            project_id: parsed.project_id,
            status: "QUEUED",
            stage: "QUEUED",
            source_label: parsed.source_label || "archive.zip",
            input_bytes: uploaded.byteLength,
            amount_cents: 20,
            release_gate: null,
            progress: { pct: 0 },
            report_summary: null,
            error_message: null,
            webhook_url: null,
            created_at: now,
            updated_at: now,
            completed_at: null,
          },
          cost_cents: 20,
          credit_balance_cents: 2469,
        }),
      };
    }

    // GET /api/v1/jobs/:id/download
    const dlMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/download$/);
    if (method === "GET" && dlMatch) {
      const jobId = decodeURIComponent(dlMatch[1]);
      const artifact = url.searchParams.get("artifact") || "zip";
      if (!state.jobs.has(jobId)) {
        return {
          status: 404,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ error: { code: "NOT_FOUND", message: "Job not found" } }),
        };
      }
      const filename =
        artifact === "report"
          ? "deid_report.json"
          : artifact === "certificate"
          ? "Compliance_Certificate.pdf"
          : `${jobId}_anonymized.zip`;
      return {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: `${mockOrigin}/mock-download/file?job_id=${encodeURIComponent(jobId)}&artifact=${encodeURIComponent(artifact)}`,
          filename,
          artifact,
          expires_in_seconds: 300,
        }),
      };
    }

    // GET /api/v1/jobs/:id
    const getJobMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)$/);
    if (method === "GET" && getJobMatch) {
      const jobId = decodeURIComponent(getJobMatch[1]);
      const job = state.jobs.get(jobId);
      if (!job) {
        return {
          status: 404,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ error: { code: "NOT_FOUND", message: "Job not found" } }),
        };
      }
      if (job.pollsRemaining > 0) {
        job.pollsRemaining -= 1;
        job.status = "RUNNING";
      } else {
        job.status = "COMPLETED";
      }
      const now = new Date().toISOString();
      const done = job.status === "COMPLETED";
      return {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          job: {
            id: job.id,
            project_id: job.project_id,
            status: job.status,
            stage: done ? "DONE" : "SCRUBBING",
            source_label: job.source_label,
            input_bytes: 2048,
            amount_cents: 20,
            release_gate: done ? "pass" : null,
            progress: done ? { pct: 100 } : { pct: 50 },
            report_summary: done ? { replacements_total: 4 } : null,
            error_message: null,
            webhook_url: null,
            created_at: now,
            updated_at: now,
            completed_at: done ? now : null,
          },
        }),
      };
    }

    return {
      status: 404,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        error: { code: "NOT_FOUND", message: `Unhandled ${method} ${url.pathname}` },
      }),
    };
  };
}

function createInProcessFetch(
  router: (req: MockHttpRequest) => Promise<MockHttpResponse>
): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const headers: Record<string, string | undefined> = {};
    req.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const body = Buffer.from(await req.arrayBuffer());
    const result = await router({
      method: req.method,
      url,
      headers,
      body,
    });
    const payload =
      result.body === undefined
        ? null
        : typeof result.body === "string"
        ? result.body
        : new Uint8Array(result.body);
    return new Response(payload, {
      status: result.status,
      headers: result.headers,
    });
  };
}

describe("AnonymizeData MCP Server (end-to-end against mock /api/v1)", () => {
  let server: http.Server | null = null;
  let baseUrl = "";
  let mockOrigin = "";
  let fetchImpl: typeof fetch = globalThis.fetch;
  let state: MockState;

  before(async () => {
    state = {
      directFileMode: "sync_200",
      presignMode: "multipart",
      multipartPartSize: 1024,
      uploadedObjects: new Map(),
      multipartBuffers: new Map(),
      jobs: new Map(),
      partRequests: 0,
      completeRequests: 0,
      shreddedProjects: [],
      projectsCreated: 0,
    };

    const router = createMockRouter(state, () => mockOrigin);

    const httpServer = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url || "/", `http://${req.headers.host}`);
        const headers: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
        }
        const body = await readStreamBuffer(req);
        const result = await router({
          method: req.method || "GET",
          url,
          headers,
          body,
        });
        res.writeHead(result.status, result.headers);
        res.end(result.body);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "INTERNAL_ERROR",
              message: err instanceof Error ? err.message : String(err),
            },
          })
        );
      }
    });

    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    server = httpServer;
    const addr = httpServer.address() as AddressInfo;
    mockOrigin = `http://127.0.0.1:${addr.port}`;
    baseUrl = `${mockOrigin}/api/v1`;

    // Verify whether local TCP loopback is permitted in this runtime;
    // fall back to in-process HTTP dispatch only when loopback connect is EPERM (restricted sandbox).
    try {
      const probe = await globalThis.fetch(`${mockOrigin}/__ping`);
      if (!probe.ok) {
        fetchImpl = createInProcessFetch(router);
      }
    } catch {
      fetchImpl = createInProcessFetch(router);
    }
  });

  after(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server!.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  async function connectMcp(opts?: {
    apiKey?: string;
    directFileLimitBytes?: number;
  }) {
    const mcpServer = createAnonymizeDataMcpServer({
      apiKey: opts?.apiKey !== undefined ? opts.apiKey : TEST_API_KEY,
      baseUrl,
      fetchImpl,
      pollIntervalMs: 10,
      pollTimeoutMs: 5000,
      directFileLimitBytes: opts?.directFileLimitBytes,
    });
    const client = new Client({ name: "mcp-test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      mcpServer.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    return {
      client,
      close: async () => {
        await client.close();
        await mcpServer.close();
      },
    };
  }

  it("registers the exact 5 required MCP tools and uses 4 MiB default direct limit", async () => {
    assert.equal(MAX_DIRECT_FILE_UPLOAD_BYTES, 4 * 1024 * 1024);
    const { client, close } = await connectMcp();
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        "anonymize_directory",
        "anonymize_file",
        "anonymize_text",
        "get_job_status",
        "shred_project_key",
      ]);
    } finally {
      await close();
    }
  });

  it("returns a helpful error when ANONYMIZEDATA_API_KEY is missing", async () => {
    const prevKey = process.env.ANONYMIZEDATA_API_KEY;
    delete process.env.ANONYMIZEDATA_API_KEY;
    const { client, close } = await connectMcp({ apiKey: "" });
    try {
      const res = await client.callTool({
        name: "anonymize_text",
        arguments: { text: "Hello Jane Doe" },
      });
      assert.equal(res.isError, true);
      const text = (res.content as Array<{ text: string }>)[0].text;
      assert.match(text, /ANONYMIZEDATA_API_KEY/);
    } finally {
      if (prevKey !== undefined) process.env.ANONYMIZEDATA_API_KEY = prevKey;
      await close();
    }
  });

  it("anonymize_text scrubs synthetic text and returns replacement counts & cost", async () => {
    const { client, close } = await connectMcp();
    try {
      const res = await client.callTool({
        name: "anonymize_text",
        arguments: {
          text: "Email Jane Doe at jane.doe@acme.example regarding Acme Corp.",
          project_id: "proj_existing",
          policy: { company_names: ["Acme Corp"] },
        },
      });
      assert.notEqual(res.isError, true);
      const parsed = JSON.parse((res.content as Array<{ text: string }>)[0].text);
      assert.equal(
        parsed.anonymized_text,
        "Email [PERSON_1] at [EMAIL_1] regarding [ORG_1]."
      );
      assert.equal(parsed.replacements_total, 3);
      assert.deepEqual(parsed.replacements_by_type, { EMAIL: 1, PERSON: 1, ORG: 1 });
      assert.equal(parsed.project_id, "proj_existing");
      assert.equal(parsed.cost_cents, 1);
    } finally {
      await close();
    }
  });

  it("anonymize_file handles direct <=4 MiB sync (200) and async (202 + poll) responses", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ad-mcp-file-"));
    const { client, close } = await connectMcp();
    try {
      const inputPath = path.join(tmp, "memo.txt");
      await fs.writeFile(inputPath, "Memo for Acme Corp from Jane Doe (jane.doe@acme.example).");

      // 1. Sync 200 path
      state.directFileMode = "sync_200";
      const outSync = path.join(tmp, "memo.sync.clean.txt");
      const resSync = await client.callTool({
        name: "anonymize_file",
        arguments: { input_path: inputPath, output_path: outSync },
      });
      assert.notEqual(resSync.isError, true);
      const syncData = JSON.parse((resSync.content as Array<{ text: string }>)[0].text);
      assert.equal(syncData.upload_mode, "direct");
      assert.equal(syncData.status, "COMPLETED");
      assert.equal(
        await fs.readFile(outSync, "utf8"),
        "Memo for [ORG_1] from [PERSON_1] ([EMAIL_1])."
      );

      // 2. Async 202 -> poll -> download path
      state.directFileMode = "async_202";
      const outAsync = path.join(tmp, "memo.async.clean.txt");
      const resAsync = await client.callTool({
        name: "anonymize_file",
        arguments: { input_path: inputPath, output_path: outAsync, wait: true },
      });
      assert.notEqual(resAsync.isError, true);
      const asyncData = JSON.parse((resAsync.content as Array<{ text: string }>)[0].text);
      assert.equal(asyncData.upload_mode, "direct");
      assert.equal(asyncData.status, "COMPLETED");
      assert.equal(
        await fs.readFile(outAsync, "utf8"),
        "Memo for [ORG_1] from [PERSON_1] ([EMAIL_1])."
      );
    } finally {
      await close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("anonymize_file falls back automatically to presigned multipart upload when file exceeds limit", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ad-mcp-large-"));
    const { client, close } = await connectMcp({ directFileLimitBytes: 2048 });
    try {
      state.presignMode = "multipart";
      state.multipartPartSize = 1024;
      const prevParts = state.partRequests;
      const prevCompletes = state.completeRequests;

      const inputPath = path.join(tmp, "large-report.txt");
      const largeContent = `Header: jane.doe@acme.example\n${"x".repeat(3500)}`;
      await fs.writeFile(inputPath, largeContent);

      const outputPath = path.join(tmp, "large-report.clean.txt");
      const res = await client.callTool({
        name: "anonymize_file",
        arguments: {
          input_path: inputPath,
          output_path: outputPath,
        },
      });
      assert.notEqual(res.isError, true);
      const data = JSON.parse((res.content as Array<{ text: string }>)[0].text);
      assert.equal(data.upload_mode, "presigned_multipart");
      assert.equal(data.parts_uploaded, 4);
      assert.ok(state.partRequests > prevParts, "expected /uploads/part to be called");
      assert.ok(state.completeRequests > prevCompletes, "expected /uploads/complete to be called");

      const scrubbed = await fs.readFile(outputPath, "utf8");
      assert.ok(scrubbed.startsWith("Header: [EMAIL_1]\n"));
      assert.ok(!scrubbed.includes("jane.doe@acme.example"));
    } finally {
      await close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("anonymize_file automatically uses presigned R2 upload for >4 MiB files under default threshold", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ad-mcp-4mb-"));
    const { client, close } = await connectMcp();
    try {
      state.presignMode = "single";
      const inputPath = path.join(tmp, "over-4mb.txt");
      const prefix = "Contact: jane.doe@acme.example\n";
      const fillerLen = MAX_DIRECT_FILE_UPLOAD_BYTES - prefix.length + 64;
      await fs.writeFile(inputPath, `${prefix}${"a".repeat(fillerLen)}`);

      const outputPath = path.join(tmp, "over-4mb.clean.txt");
      const res = await client.callTool({
        name: "anonymize_file",
        arguments: {
          input_path: inputPath,
          output_path: outputPath,
        },
      });
      assert.notEqual(res.isError, true);
      const data = JSON.parse((res.content as Array<{ text: string }>)[0].text);
      assert.equal(data.upload_mode, "presigned_single");
      assert.equal(data.parts_uploaded, 1);
      assert.equal(data.status, "COMPLETED");

      const scrubbed = await fs.readFile(outputPath, "utf8");
      assert.ok(scrubbed.startsWith("Contact: [EMAIL_1]\n"));
      assert.ok(!scrubbed.includes("jane.doe@acme.example"));
    } finally {
      await close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("anonymize_directory zips, uploads via multipart, extracts clean files, and saves report + certificate", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ad-mcp-dir-"));
    const inputDir = path.join(tmp, "input");
    const outputDir = path.join(tmp, "output");
    const { client, close } = await connectMcp();
    try {
      state.presignMode = "multipart";
      state.multipartPartSize = 512;

      await fs.mkdir(path.join(inputDir, ".git"), { recursive: true });
      await fs.mkdir(path.join(inputDir, "node_modules/fake"), { recursive: true });
      await fs.mkdir(path.join(inputDir, "contracts"), { recursive: true });
      await fs.mkdir(path.join(inputDir, "finance"), { recursive: true });

      await fs.writeFile(path.join(inputDir, ".git/HEAD"), "ref: refs/heads/main");
      await fs.writeFile(path.join(inputDir, "node_modules/fake/a.js"), "ignored");
      await fs.writeFile(path.join(inputDir, ".DS_Store"), "ignored");
      await fs.writeFile(
        path.join(inputDir, "contracts/nda.txt"),
        "NDA between Acme Corp and Jane Doe (jane.doe@acme.example).".repeat(25)
      );
      await fs.writeFile(
        path.join(inputDir, "finance/q4.csv"),
        "contact,company\njane.doe@acme.example,Acme Corp\n"
      );

      const res = await client.callTool({
        name: "anonymize_directory",
        arguments: {
          input_dir: inputDir,
          output_dir: outputDir,
          policy: { company_names: ["Acme Corp"] },
        },
      });
      assert.notEqual(res.isError, true);
      const data = JSON.parse((res.content as Array<{ text: string }>)[0].text);
      assert.equal(data.status, "COMPLETED");
      assert.equal(data.input_files_count, 2);
      assert.deepEqual(data.extracted_files, ["contracts/nda.txt", "finance/q4.csv"]);
      assert.equal(data.report_path, path.join(outputDir, "deid_report.json"));
      assert.equal(data.certificate_path, path.join(outputDir, "Compliance_Certificate.pdf"));

      const cleanNda = await fs.readFile(path.join(outputDir, "contracts/nda.txt"), "utf8");
      assert.ok(!cleanNda.includes("jane.doe@acme.example"));
      assert.ok(!cleanNda.includes("Acme Corp"));
      assert.ok(cleanNda.includes("[ORG_1]"));
      assert.ok(cleanNda.includes("[PERSON_1]"));
      assert.ok(cleanNda.includes("[EMAIL_1]"));

      const reportJson = JSON.parse(
        await fs.readFile(path.join(outputDir, "deid_report.json"), "utf8")
      );
      assert.equal(reportJson.release_gate, "pass");

      const certBytes = await fs.readFile(
        path.join(outputDir, "Compliance_Certificate.pdf"),
        "utf8"
      );
      assert.ok(certBytes.startsWith("%PDF-1.4"));

      // Excluded files must never appear in output
      await assert.rejects(() => fs.stat(path.join(outputDir, ".git/HEAD")));
      await assert.rejects(() => fs.stat(path.join(outputDir, "node_modules/fake/a.js")));
    } finally {
      await close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("get_job_status and shred_project_key call the exact v1 endpoints", async () => {
    const { client, close } = await connectMcp();
    try {
      const existingJobId = Array.from(state.jobs.keys())[0];
      assert.ok(existingJobId, "expected a prior job in mock state");

      const statusRes = await client.callTool({
        name: "get_job_status",
        arguments: { job_id: existingJobId },
      });
      assert.notEqual(statusRes.isError, true);
      const statusData = JSON.parse((statusRes.content as Array<{ text: string }>)[0].text);
      assert.equal(statusData.job_id, existingJobId);
      assert.equal(statusData.status, "COMPLETED");
      assert.equal(statusData.release_gate, "pass");

      const shredRes = await client.callTool({
        name: "shred_project_key",
        arguments: { project_id: "proj_to_shred" },
      });
      assert.notEqual(shredRes.isError, true);
      const shredData = JSON.parse((shredRes.content as Array<{ text: string }>)[0].text);
      assert.equal(shredData.shredded, true);
      assert.equal(shredData.project_id, "proj_to_shred");
      assert.equal(shredData.audit_id, "audit_shred_proj_to_shred");
      assert.ok(state.shreddedProjects.includes("proj_to_shred"));
    } finally {
      await close();
    }
  });
});
