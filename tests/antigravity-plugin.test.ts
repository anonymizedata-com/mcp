import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..", "..");

const ALLOWED_MANIFEST_KEYS = new Set([
  "$schema",
  "name",
  "displayName",
  "display_name",
  "description",
  "version",
  "disabled",
  "logo",
  "suggestedPrompts",
  "suggested_prompts",
  "skills",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "extensions",
]);

describe("Antigravity Marketplace plugin bundle", () => {
  it("has a valid plugin.json matching https://antigravity.google/schemas/v1/plugin.json", async () => {
    const manifestPath = path.join(PKG_ROOT, "plugin.json");
    const raw = await fs.readFile(manifestPath, "utf8");
    const manifest = JSON.parse(raw) as Record<string, unknown>;

    for (const key of Object.keys(manifest)) {
      assert.ok(
        ALLOWED_MANIFEST_KEYS.has(key),
        `Unexpected top-level key in plugin.json: ${key}`
      );
    }

    assert.equal(
      manifest.$schema,
      "https://antigravity.google/schemas/v1/plugin.json"
    );
    assert.match(String(manifest.name), /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(typeof manifest.displayName === "string" && manifest.displayName.length > 0);
    assert.doesNotMatch(
      manifest.displayName,
      /^(Antigravity|Gemini|Claude|Cursor)\b/i
    );
    assert.doesNotMatch(manifest.displayName, /\b(Plugin|MCP)$/i);

    assert.ok(typeof manifest.description === "string");
    assert.ok(
      manifest.description.length >= 80 && manifest.description.length <= 200,
      `Description length (${manifest.description.length}) should be concise for Marketplace cards`
    );

    assert.match(String(manifest.version), /^\d+\.\d+\.\d+/);

    assert.ok(typeof manifest.logo === "string");
    assert.match(
      manifest.logo,
      /^(?![A-Za-z][A-Za-z0-9+.-]*:)(?!\/)\S.*\.([Pp][Nn][Gg]|[Ss][Vv][Gg]|[Jj][Pp][Ee]?[Gg]|[Ww][Ee][Bb][Pp])$/
    );
    const logoPath = path.join(PKG_ROOT, manifest.logo);
    const logoSvg = await fs.readFile(logoPath, "utf8");
    assert.match(logoSvg, /viewBox="0 0 128 128"/);
    assert.match(logoSvg, /width="128"/);
    assert.match(logoSvg, /height="128"/);

    assert.ok(Array.isArray(manifest.suggestedPrompts));
    assert.ok(
      manifest.suggestedPrompts.length >= 1 &&
        manifest.suggestedPrompts.length <= 3
    );
    for (const prompt of manifest.suggestedPrompts) {
      assert.ok(typeof prompt === "string" && prompt.trim().length > 0);
    }

    assert.ok(manifest.author && typeof manifest.author === "object");
    const author = manifest.author as Record<string, unknown>;
    assert.ok(typeof author.name === "string" && author.name.length > 0);
    assert.equal(author.email, "max@anonymizedata.com");
    assert.match(String(author.url), /^https:\/\//);

    assert.match(String(manifest.homepage), /^https:\/\//);
    assert.equal(typeof manifest.repository, "string");
    assert.match(String(manifest.repository), /^https:\/\//);
    assert.equal(manifest.license, "MIT");
    assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.length > 0);
  });

  it("has a valid mcp_config.json with server-scoped variables and no hardcoded secrets", async () => {
    const raw = await fs.readFile(path.join(PKG_ROOT, "mcp_config.json"), "utf8");
    const cfg = JSON.parse(raw) as {
      mcpServers?: Record<
        string,
        {
          command?: string;
          args?: string[];
          env?: Record<string, string>;
          variables?: Array<{
            name: string;
            title?: string;
            description?: string;
            link?: string;
          }>;
          timeoutSeconds?: number;
        }
      >;
      variables?: unknown;
    };

    assert.equal(cfg.variables, undefined, "variables must not be at root of mcp_config.json");
    assert.ok(cfg.mcpServers?.anonymizedata, "mcpServers.anonymizedata must exist");

    const srv = cfg.mcpServers.anonymizedata;
    assert.equal(srv.command, "npx");
    assert.deepEqual(srv.args, ["-y", "@anonymizedata/mcp"]);
    assert.equal(srv.env?.ANONYMIZEDATA_API_KEY, "${ANONYMIZEDATA_API_KEY}");
    assert.ok(Array.isArray(srv.variables) && srv.variables.length === 1);
    assert.equal(srv.variables[0].name, "ANONYMIZEDATA_API_KEY");
    assert.match(String(srv.variables[0].link), /^https:\/\//);
    assert.ok((srv.timeoutSeconds ?? 0) >= 300);
  });

  it("bundles a valid skill matching its folder name and always-on rules/AGENTS.md", async () => {
    const skillContent = await fs.readFile(
      path.join(PKG_ROOT, "skills", "anonymize-data", "SKILL.md"),
      "utf8"
    );
    assert.match(skillContent, /^---\n(?:[\s\S]*?\n)?name:\s*anonymize-data\n/);
    assert.match(skillContent, /^---\n[\s\S]*?\ndescription:\s*/);

    const rulesContent = await fs.readFile(
      path.join(PKG_ROOT, "rules", "AGENTS.md"),
      "utf8"
    );
    assert.ok(rulesContent.trim().length > 50);

    const readmeContent = await fs.readFile(path.join(PKG_ROOT, "README.md"), "utf8");
    assert.ok(readmeContent.trim().length > 100);
  });
});
