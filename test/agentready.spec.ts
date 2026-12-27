import { unzipSync, strFromU8 } from "fflate";
import {
  createExecutionContext,
  runDurableObjectAlarm,
  runInDurableObject,
  env,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/do";
import registry from "../server.json";
import { compileAndVerifyBundle } from "../src/compiler";
import { handleWorkerRequest } from "../src/index";
import { buildSentryEnvelope, parseSentryDsn } from "../src/sentry";
import type { McpToolDef, ResourceMap } from "../src/types";
import {
  AUDIT_PATHS,
  auditDomain,
  evaluateDomainResources,
  extractDomainInput,
  extractDomainSignals,
  fetchResourceSafe,
  isPrivateOrReservedIpv4,
  normalizeAndValidateDomain,
} from "../src/verifier";

it.each(["/health", "/healthz"])("reports Worker health at %s", async (path) => {
  const response = await SELF.fetch(`https://agentready.pistacks.com${path}`);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, service: "agentready", status: "healthy" });
});

describe("Domain migration", () => {
  it("publishes the canonical MCP Registry entry", () => {
    expect(registry.version).toBe("1.0.2");
    expect(registry.repository.id).toBe("1494907802");
    expect(registry.icons).toContainEqual({
      src: "https://agentready.pistacks.com/logo.png",
      mimeType: "image/png",
      sizes: ["512x512"],
    });
    expect(registry.description.length).toBeLessThanOrEqual(100);
    expect(registry.websiteUrl).toBe("https://agentready.pistacks.com");
    expect(registry.remotes[0].url).toBe("https://agentready.pistacks.com/mcp");
  });

  it.each(["GET", "HEAD"])("redirects legacy %s requests including assets", async (method) => {
    for (const path of ["/audit/example.com?ref=a%2Fb&ref=c", "/logo.png", "/mcp"]) {
      const response = await SELF.fetch(`https://agentready.preps.in${path}`, { method, redirect: "manual" });
      expect(response.status).toBe(301);
      expect(response.headers.get("Location")).toBe(`https://agentready.pistacks.com${path}`);
      if (method === "HEAD") expect(await response.text()).toBe("");
    }
  });
});

const bannedMcpCopy = /workbench|deterministic|non-summing|evidence graph|discrepancy sheet|co-pilot/i;

function expectToolMetadata(tools: McpToolDef[], openWorldHint: boolean) {
  for (const tool of tools) {
    const readOnly = tool.name !== "compile_verified_llms_txt";
    for (const detail of [
      "Free unlimited audits", "3 compilations (12,000 tokens) per domain per month",
      "$19 One-Time Fix-Pack for one domain ZIP at https://agentready.pistacks.com/checkout/fix-pack",
      "Agency Monitor ($29/mo) checks up to 25 domains daily at https://agentready.pistacks.com/checkout/agency",
      "https://agentready.pistacks.com/purchases in the same browser",
      "AgentReady Pro ($99/mo)", "500 compilations (2,000,000 tokens) per domain per month",
      "https://agentready.pistacks.com/checkout/pro", "AGRD-", "licenseKey", "Bearer",
      "https://agentready.pistacks.com/pricing", "https://agentready.pistacks.com/b2b-agency-api",
    ]) {
      expect(tool.description, tool.name).toContain(detail);
    }
    expect(tool.description).toMatch(/^\$19 One-Time Fix-Pack[\s\S]+\$29\/mo[\s\S]+\$99\/mo/);
    expect(tool.description).not.toMatch(bannedMcpCopy);
    expect(tool.description).not.toContain("buy.polar.sh");
    expect(tool.title).toMatch(/\S/);
    expect(tool.annotations).toEqual({
      title: tool.title,
      readOnlyHint: readOnly,
      destructiveHint: false,
      idempotentHint: readOnly,
      openWorldHint,
    });
    for (const [name, property] of Object.entries(tool.inputSchema.properties)) {
      expect(property.description, `${tool.name}.${name}`).toMatch(/\S/);
    }
  }
}

function buildMockFetcher(routes: Record<string, { status?: number; contentType?: string; cors?: string; location?: string; body?: string }>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(urlStr);
    const key = `${u.origin}${u.pathname}`;
    const route = routes[key] ?? routes[u.pathname] ?? { status: 404, contentType: "text/plain", body: "Not Found" };
    const headers = new Headers();
    if (route.contentType) headers.set("Content-Type", route.contentType);
    if (route.cors) headers.set("Access-Control-Allow-Origin", route.cors);
    if (route.location) headers.set("Location", route.location);
    return new Response(route.body ?? "", {
      status: route.status ?? 200,
      headers,
    });
  }) as typeof fetch;
}

const RICH_SSR_HTML_NO_CANONICAL = `<!doctype html>
<html lang="en">
<head>
  <title>AcmeCloud — Enterprise Workflow Infrastructure for B2B Engineering Teams</title>
  <meta name="description" content="AcmeCloud provides deterministic API orchestration, audit trails, and enterprise webhooks for modern engineering teams.">
  <meta property="og:title" content="AcmeCloud — Enterprise Workflow Infrastructure">
  <meta property="og:description" content="Deterministic API orchestration, audit trails, and enterprise webhooks for engineering teams.">
  <script type="application/ld+json">
    {"@context":"https://schema.org","@type":"SoftwareApplication","name":"AcmeCloud","url":"https://acmecloud.io"}
  </script>
</head>
<body>
  <main>
    <h1>Enterprise Workflow Infrastructure for Modern B2B Teams</h1>
    <p>AcmeCloud processes billions of idempotent API executions with deterministic replay, SOC 2 audit logs, and global edge routing for platform teams across financial services and developer tools.</p>
    <h2>Deterministic Workflow Engine</h2>
    <p>Define durable state machines, retry policies, and webhook ingestion pipelines with zero lost events and sub-10ms edge dispatch latency across 300+ locations.</p>
    <h2>API Reference &amp; Webhooks</h2>
    <p>Integrate our REST API, OpenAPI 3.1 SDKs, and HMAC-verified event streams directly into your production control plane.</p>
    <nav>
      <a href="/docs">Documentation</a>
      <a href="/pricing">Pricing</a>
      <a href="mailto:support@acmecloud.io">Contact Support</a>
    </nav>
  </main>
</body>
</html>`;

const STANDARD_ROBOTS_TXT = [
  "User-agent: GPTBot",
  "Allow: /",
  "User-agent: OAI-SearchBot",
  "Allow: /",
  "User-agent: ClaudeBot",
  "Allow: /",
  "User-agent: PerplexityBot",
  "Allow: /",
  "User-agent: Google-Extended",
  "Allow: /",
  "User-agent: *",
  "Allow: /",
  "Sitemap: https://acmecloud.io/sitemap.xml",
].join("\n");

const STANDARD_SITEMAP_XML = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://acmecloud.io/</loc></url>
  <url><loc>https://acmecloud.io/docs</loc></url>
  <url><loc>https://acmecloud.io/pricing</loc></url>
</urlset>`;

const STANDARD_OPENAPI_JSON = JSON.stringify({
  openapi: "3.1.0",
  info: {
    title: "AcmeCloud API",
    version: "1.0.0",
    contact: { email: "api@acmecloud.io" },
  },
  paths: {
    "/v1/workflows": {
      get: { summary: "List active workflows for the workspace" },
      post: { summary: "Trigger a new deterministic workflow execution" },
    },
  },
});

async function invokeWorker(
  request: Request,
  options?: { externalFetcher?: typeof fetch; polarSecret?: string },
): Promise<Response> {
  const ctx = createExecutionContext();
  const testEnv = {
    ...env,
    OPS_EVAL_INGEST_TOKEN: "test-hash-key",
    // Exercise the deterministic compiler fallback without calling remote Workers AI.
    AI: { async run() { return { response: "" }; } } as unknown as Env["AI"],
    ...(options?.polarSecret ? { POLAR_WEBHOOK_SECRET: options.polarSecret } : {}),
  };
  const res = await handleWorkerRequest(request, testEnv, ctx, {
    externalFetcher: options?.externalFetcher,
  });
  await waitOnExecutionContext(ctx);
  return res;
}

async function signHmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function signHmacBase64(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  let bin = "";
  for (const b of new Uint8Array(sig)) bin += String.fromCharCode(b);
  return btoa(bin);
}

describe("1. SSRF Protection & Domain Normalization", () => {
  it("normalizes bare domains and full HTTPS URLs to canonical lowercase hostname and origin", () => {
    const a = normalizeAndValidateDomain("  Stripe.COM/docs/api?foo=1#top ");
    expect(a).toEqual({ ok: true, domain: "stripe.com", originUrl: "https://stripe.com" });

    const b = normalizeAndValidateDomain("http://Docs.Cloudflare.com.");
    expect(b).toEqual({ ok: true, domain: "docs.cloudflare.com", originUrl: "https://docs.cloudflare.com" });
  });

  it("blocks localhost, .local, .internal, cloud metadata hostnames, and single-label hosts", () => {
    for (const bad of [
      "localhost",
      "http://localhost:8787",
      "api.localhost",
      "printer.local",
      "vault.internal",
      "metadata.google.internal",
      "host.docker.internal",
      "intranet",
      "127.0.0.1.nip.io",
      "169.254.169.254.sslip.io",
    ]) {
      const res = normalizeAndValidateDomain(bad);
      expect(res.ok, `Expected "${bad}" to be blocked`).toBe(false);
    }
  });

  it("blocks RFC1918, loopback, link-local IMDS, and CGNAT IPv4 literals", () => {
    for (const ip of [
      "127.0.0.1",
      "0.0.0.0",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.50",
      "169.254.169.254",
      "100.64.0.1",
      "100.127.255.1",
    ]) {
      expect(isPrivateOrReservedIpv4(ip)).toBe(true);
      expect(normalizeAndValidateDomain(ip).ok).toBe(false);
      expect(normalizeAndValidateDomain(`http://${ip}/`).ok).toBe(false);
    }
  });

  it("blocks decimal/hex integer IPv4 encodings and all IPv6 literals", () => {
    for (const bad of [
      "2130706433",
      "0x7f000001",
      "[::1]",
      "https://[::1]/",
      "https://[fe80::1]/",
      "https://[fc00::1]/",
      "https://[fd00::1234]/",
      "https://[::ffff:127.0.0.1]/",
    ]) {
      expect(normalizeAndValidateDomain(bad).ok, `Expected "${bad}" to be blocked`).toBe(false);
    }
  });

  it("blocks non-HTTP schemes, embedded credentials, and non-standard ports", () => {
    for (const bad of [
      "file:///etc/passwd",
      "ftp://example.com/file",
      "javascript:alert(1)",
      "gopher://example.com",
      "https://user:pass@example.com",
      "https://example.com:8080",
      "http://example.com:3000",
    ]) {
      expect(normalizeAndValidateDomain(bad).ok, `Expected "${bad}" to be blocked`).toBe(false);
    }
  });

  it("blocks mid-flight HTTP 302 redirect SSRF targeting internal/metadata IPs", async () => {
    const evilRedirectFetcher = buildMockFetcher({
      "https://rebind-test.com/": {
        status: 302,
        location: "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
      },
    });
    const res = await fetchResourceSafe("https://rebind-test.com", "/", evilRedirectFetcher);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Blocked unsafe redirect target");
  });

  it("truncates oversized upstream responses strictly at the 250 KB read cap", async () => {
    const hugeBody = "A".repeat(310 * 1024);
    const hugeFetcher = buildMockFetcher({
      "https://huge-test.com/": {
        status: 200,
        contentType: "text/html",
        body: hugeBody,
      },
    });
    const res = await fetchResourceSafe("https://huge-test.com", "/", hugeFetcher);
    expect(res.ok).toBe(true);
    expect(res.truncated).toBe(true);
    expect(res.byteLength).toBe(250 * 1024);
  });
});

describe("2. 25-Rule Deterministic Agent-Readiness Verifier (AR-01..AR-25)", () => {
  it.each([
    ["github.com", "https://github.com/security/advanced-security/code-security", null],
    ["example.com", "mailto:support@example.com", "support@example.com"],
    ["example.com", "https://support.example.com", "https://support.example.com/"],
    ["example.com", "/contact", "https://example.com/contact"],
    ["example.com", "/.well-known/security.txt", "https://example.com/.well-known/security.txt"],
  ])("checks contact endpoints on %s at %s", (domain, href, expected) => {
    const resources: ResourceMap = { "/": { path: "/", url: "https://" + domain, status: 200,
      contentType: "text/html", corsOrigin: null, byteLength: 100, truncated: false, durationMs: 1, ok: true, body: `<a href="${href}">Learn more</a>` } };
    expect(extractDomainSignals(domain, "https://" + domain, resources).supportContact).toBe(expected);
  });

  it("finds footer support links beyond the first 18 nav links and scores AR-25 as warn (2/4)", () => {
    const headerLinks = [
      `<a href="https://example.com/security/advanced-security/code-security">Code Security</a>`,
      ...Array.from({ length: 20 }, (_, i) => `<a href="/features/page-${i}">Feature ${i}</a>`),
    ].join("\n");
    const html = `<html><body><header>${headerLinks}</header><footer><a href="https://support.example.com">Support</a></footer></body></html>`;
    const resources: ResourceMap = {
      "/": {
        path: "/",
        url: "https://example.com/",
        status: 200,
        contentType: "text/html",
        corsOrigin: null,
        byteLength: html.length,
        truncated: false,
        durationMs: 1,
        ok: true,
        body: html,
      },
    };
    const report = evaluateDomainResources("example.com", "https://example.com", resources);
    const ar25 = report.rules.find((r) => r.id === "AR-25");
    expect(report.signals.navLinks).toHaveLength(18);
    expect(report.signals.supportContact).toBe("https://support.example.com/");
    expect(ar25?.status).toBe("warn");
    expect(ar25?.pointsEarned).toBe(2);
    expect(ar25?.maxPoints).toBe(4);
    expect(ar25?.evidence).toContain("https://support.example.com/");
  });

  it("still rejects product marketing /security/... links beyond the first 18 anchors", () => {
    const headerLinks = Array.from({ length: 20 }, (_, i) => `<a href="/features/page-${i}">Feature ${i}</a>`).join("\n");
    const html = `<html><body><header>${headerLinks}</header><footer><a href="https://example.com/security/advanced-security/code-security">Security Suite</a></footer></body></html>`;
    const resources: ResourceMap = {
      "/": {
        path: "/",
        url: "https://example.com/",
        status: 200,
        contentType: "text/html",
        corsOrigin: null,
        byteLength: html.length,
        truncated: false,
        durationMs: 1,
        ok: true,
        body: html,
      },
    };
    const report = evaluateDomainResources("example.com", "https://example.com", resources);
    const ar25 = report.rules.find((r) => r.id === "AR-25");
    expect(report.signals.supportContact).toBeNull();
    expect(ar25?.status).toBe("fail");
    expect(ar25?.pointsEarned).toBe(0);
  });

  it("scores AR-25 as warn (2/4) when /.well-known/security.txt returns RFC 9116 Contact:", () => {
    const securityTxt = "Contact: mailto:security@example.com\nExpires: 2027-01-01T00:00:00.000Z\n";
    const resources: ResourceMap = {
      "/": {
        path: "/",
        url: "https://example.com/",
        status: 200,
        contentType: "text/html",
        corsOrigin: null,
        byteLength: 40,
        truncated: false,
        durationMs: 1,
        ok: true,
        body: "<html><body><h1>Hello</h1></body></html>",
      },
      "/.well-known/security.txt": {
        path: "/.well-known/security.txt",
        url: "https://example.com/.well-known/security.txt",
        status: 200,
        contentType: "text/plain; charset=utf-8",
        corsOrigin: null,
        byteLength: securityTxt.length,
        truncated: false,
        durationMs: 1,
        ok: true,
        body: securityTxt,
      },
    };
    const report = evaluateDomainResources("example.com", "https://example.com", resources);
    const ar25 = report.rules.find((r) => r.id === "AR-25");
    expect(report.signals.supportContact).toBe("https://example.com/.well-known/security.txt");
    expect(ar25?.status).toBe("warn");
    expect(ar25?.pointsEarned).toBe(2);
    expect(ar25?.maxPoints).toBe(4);
    expect(ar25?.evidence).toContain("https://example.com/.well-known/security.txt");
  });

  it("scores AgentReady's own self-served routes at 100/100 (Grade A) across all 25 rules", async () => {
    const resources: ResourceMap = {};
    for (const path of AUDIT_PATHS) {
      const resp = await SELF.fetch(`https://agentready.pistacks.com${path}`);
      const body = await resp.text();
      resources[path] = {
        path,
        url: `https://agentready.pistacks.com${path}`,
        ok: resp.ok,
        status: resp.status,
        contentType: (resp.headers.get("content-type") || "").toLowerCase(),
        corsOrigin: resp.headers.get("access-control-allow-origin"),
        body,
        byteLength: new TextEncoder().encode(body).byteLength,
        truncated: false,
        durationMs: 2,
      };
    }

    const report = evaluateDomainResources("agentready.pistacks.com", "https://agentready.pistacks.com", resources);
    expect(report.rules).toHaveLength(25);
    expect(report.rules.map((r) => r.id)).toEqual(
      Array.from({ length: 25 }, (_, i) => `AR-${String(i + 1).padStart(2, "0")}`),
    );
    const failed = report.rules.filter((r) => r.status !== "pass");
    expect(failed).toEqual([]);
    expect(report.totalScore).toBe(100);
    expect(report.grade).toBe("A");
  });

  it("recognizes standalone server cards behind redirects and attributes evidence to the card", async () => {
    const path = "/.well-known/mcp/server-card.json";
    const fetcher = buildMockFetcher({
      "/.well-known/mcp.json": { body: '{"name":"NotFoundError","error":"Not found","tools":[]}', contentType: "application/json" },
      [path]: { status: 302, location: "/card.json" },
      "/card.json": {
        contentType: "Application/JSON", cors: "*",
        body: JSON.stringify({
          serverInfo: { name: "Acme" },
          transport: { type: "streamable-http", endpoint: "https://acmecloud.io/mcp" },
          tools: [{ name: "lookup", description: "Look up a document" }],
        }),
      },
    });
    const result = await auditDomain("acmecloud.io", { fetcher });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.fetchSummary[path].status).toBe(200);
    for (const rule of result.report.rules.slice(20, 24)) {
      expect(rule.status).toBe("pass");
      if (rule.id !== "AR-22") expect(rule.evidence).toContain(path);
    }
  });

  it("blocks server card redirects to metadata and rejects generic JSON errors", async () => {
    const fetcher = buildMockFetcher({
      "/.well-known/mcp.json": { body: '{"error":"Not found"}', contentType: "application/json" },
      "/.well-known/mcp/server-card.json": { status: 302, location: "http://169.254.169.254/latest/meta-data/" },
    });
    const result = await auditDomain("acmecloud.io", { fetcher });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.rules[20].status).toBe("fail");
    expect(result.report.fetchSummary["/.well-known/mcp/server-card.json"].error).toMatch(/blocked/i);
  });

  it("rejects HTML SPA soft-404 fallbacks on /llms.txt and /.well-known/mcp.json with 0 points", async () => {
    const spaFallbackHtml = "<!doctype html><html><head><title>404 Page</title></head><body><div id='app'></div></body></html>";
    const mockFetch = buildMockFetcher({
      "/": { status: 200, contentType: "text/html", body: spaFallbackHtml },
      "/robots.txt": { status: 200, contentType: "text/html", body: spaFallbackHtml },
      "/sitemap.xml": { status: 200, contentType: "text/html", body: spaFallbackHtml },
      "/llms.txt": { status: 200, contentType: "text/html", body: `# Fake Title\n> Summary inside HTML\n<html><body>[Link](https://spa.io)</body></html>` },
      "/.well-known/mcp.json": { status: 200, contentType: "text/html", cors: "*", body: spaFallbackHtml },
      "/openapi.json": { status: 404, contentType: "text/html", body: spaFallbackHtml },
    });

    const audited = await auditDomain("spa-shell.io", { fetcher: mockFetch });
    expect(audited.ok).toBe(true);
    if (!audited.ok) return;

    const llmsPillar = audited.report.pillars.find((p) => p.id === "llms_txt");
    const mcpPillar = audited.report.pillars.find((p) => p.id === "mcp");
    expect(llmsPillar?.pointsEarned).toBe(0);
    expect(mcpPillar?.pointsEarned).toBe(0);
    expect(audited.report.rules.find((r) => r.id === "AR-01")?.status).toBe("fail");
    expect(audited.report.rules.find((r) => r.id === "AR-07")?.status).toBe("fail");
  });

  it("enforces RFC 9309 specific User-agent overrides when GPTBot and ClaudeBot are Disallowed", async () => {
    const restrictiveRobots = [
      "User-agent: *",
      "Allow: /",
      "",
      "User-agent: GPTBot",
      "User-agent: OAI-SearchBot",
      "Disallow: /",
      "",
      "User-agent: ClaudeBot",
      "Disallow: /",
      "",
      "User-agent: PerplexityBot",
      "Allow: /",
      "User-agent: Google-Extended",
      "Disallow: /",
      "Sitemap: https://locked.example.com/sitemap.xml",
    ].join("\n");

    const mockFetch = buildMockFetcher({
      "/": { status: 200, contentType: "text/html", body: RICH_SSR_HTML_NO_CANONICAL },
      "/robots.txt": { status: 200, contentType: "text/plain", body: restrictiveRobots },
      "/sitemap.xml": { status: 200, contentType: "application/xml", body: STANDARD_SITEMAP_XML },
    });

    const audited = await auditDomain("locked.example.com", { fetcher: mockFetch });
    expect(audited.ok).toBe(true);
    if (!audited.ok) return;

    const byId = Object.fromEntries(audited.report.rules.map((r) => [r.id, r]));
    expect(byId["AR-01"].status).toBe("pass");
    expect(byId["AR-02"].status).toBe("fail");
    expect(byId["AR-03"].status).toBe("fail");
    expect(byId["AR-04"].status).toBe("warn");
    expect(byId["AR-05"].status).toBe("pass");
  });

  it("distinguishes empty CSR JS shells from dense SSR HTML on AR-07 (>= 8% visible text ratio)", async () => {
    const csrBundle = `<script>${"var x = 1234567890;\n".repeat(400)}</script>`;
    const csrHtml = `<!doctype html><html><head><title>CSR App</title></head><body><div id="root">Loading</div>${csrBundle}</body></html>`;
    const mockFetch = buildMockFetcher({
      "/": { status: 200, contentType: "text/html", body: csrHtml },
    });

    const audited = await auditDomain("csr-only.example.com", { fetcher: mockFetch });
    expect(audited.ok).toBe(true);
    if (!audited.ok) return;
    expect(audited.report.rules.find((r) => r.id === "AR-07")?.status).toBe("fail");
  });

  it("awards partial warn points when /llms.txt exceeds 32 KB compact budget (AR-16)", async () => {
    const paddedLines = Array.from(
      { length: 450 },
      (_, idx) => `- [Guide Section ${idx}](https://bigdocs.io/docs/page-${idx}): Detailed technical guide covering API orchestration module number ${idx}.`,
    ).join("\n");
    const bigLlms = `# BigDocs Platform\n\n> Comprehensive enterprise API documentation and SDK guides for BigDocs.\n\n## Core Guides\n\n${paddedLines}\n\n## API Reference\n\n- [REST Spec](https://bigdocs.io/api): Primary API endpoint.\n`;

    const mockFetch = buildMockFetcher({
      "/": { status: 200, contentType: "text/html", body: RICH_SSR_HTML_NO_CANONICAL },
      "/llms.txt": { status: 200, contentType: "text/markdown", body: bigLlms },
    });

    const audited = await auditDomain("bigdocs.io", { fetcher: mockFetch });
    expect(audited.ok).toBe(true);
    if (!audited.ok) return;
    const ar16 = audited.report.rules.find((r) => r.id === "AR-16");
    expect(ar16?.status).toBe("warn");
    expect(ar16?.pointsEarned).toBe(2);
  });

  it("extracts OpenAPI 3.1 operations and scores AR-20 + AR-24 + AR-25 accurately", async () => {
    const mockFetch = buildMockFetcher({
      "/": { status: 200, contentType: "text/html", body: RICH_SSR_HTML_NO_CANONICAL },
      "/robots.txt": { status: 200, contentType: "text/plain", body: STANDARD_ROBOTS_TXT },
      "/openapi.json": { status: 200, contentType: "application/json", cors: "*", body: STANDARD_OPENAPI_JSON },
    });

    const audited = await auditDomain("api-first.io", { fetcher: mockFetch });
    expect(audited.ok).toBe(true);
    if (!audited.ok) return;

    expect(audited.report.signals.openApiOperations).toHaveLength(2);
    const byId = Object.fromEntries(audited.report.rules.map((r) => [r.id, r]));
    expect(byId["AR-20"].status).toBe("pass");
    expect(byId["AR-24"].status).toBe("pass");
    expect(byId["AR-25"].status).toBe("pass");
  });

  it("verifies pillar point sums always equal totalScore and maxPoints sum to 100", async () => {
    const mockFetch = buildMockFetcher({
      "/": { status: 200, contentType: "text/html", body: RICH_SSR_HTML_NO_CANONICAL },
      "/robots.txt": { status: 200, contentType: "text/plain", body: STANDARD_ROBOTS_TXT },
      "/sitemap.xml": { status: 200, contentType: "application/xml", body: STANDARD_SITEMAP_XML },
    });
    const audited = await auditDomain("acmecloud.io", { fetcher: mockFetch });
    expect(audited.ok).toBe(true);
    if (!audited.ok) return;

    const maxSum = audited.report.pillars.reduce((s, p) => s + p.maxPoints, 0);
    const earnedSum = audited.report.pillars.reduce((s, p) => s + p.pointsEarned, 0);
    expect(maxSum).toBe(100);
    expect(earnedSum).toBe(audited.report.totalScore);
  });
});

describe("3. AI llms.txt + Hosted MCP Compiler, Self-Verifier & Quotas", () => {
  const baselineMockFetch = buildMockFetcher({
    "/": { status: 200, contentType: "text/html", body: RICH_SSR_HTML_NO_CANONICAL },
    "/robots.txt": { status: 200, contentType: "text/plain", body: STANDARD_ROBOTS_TXT },
    "/sitemap.xml": { status: 200, contentType: "application/xml", body: STANDARD_SITEMAP_XML },
    "/llms.txt": { status: 404, contentType: "text/plain", body: "Not Found" },
    "/.well-known/mcp.json": { status: 404, contentType: "text/plain", body: "Not Found" },
    "/openapi.json": { status: 404, contentType: "text/plain", body: "Not Found" },
  });

  it("compiles a 53/100 baseline B2B domain and dry-runs all 25 rules to a self-verified 96/100 (A)", async () => {
    const res = await invokeWorker(
      new Request("https://agentready.pistacks.com/api/v1/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: "acmecloud.io" }),
      }),
      { externalFetcher: baselineMockFetch },
    );

    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      ok: boolean;
      bundle: {
        beforeScore: number;
        afterScore: number;
        afterGrade: string;
        scoreDelta: number;
        llmsTxt: string;
        mcpManifestJson: string;
        hostedMcpEndpoint: string;
        afterPillars: Array<{ id: string; pointsEarned: number; maxPoints: number }>;
      };
    };
    expect(payload.ok).toBe(true);
    // Baseline: Crawler 20 + SSR 16 (no canonical) + llms.txt 0 + Structured 15 + MCP 2 (HTML mailto warn on AR-25) = 53 -> After: 20 + 16 + 25 + 15 + 20 = 96/100!
    expect(payload.bundle.beforeScore).toBe(53);
    expect(payload.bundle.afterScore).toBe(96);
    expect(payload.bundle.afterGrade).toBe("A");
    expect(payload.bundle.scoreDelta).toBe(43);
    expect(payload.bundle.hostedMcpEndpoint).toBe("https://agentready.pistacks.com/mcp/acmecloud.io");
    expect(payload.bundle.llmsTxt.startsWith("# ")).toBe(true);

    const llmsAfter = payload.bundle.afterPillars.find((p) => p.id === "llms_txt");
    const mcpAfter = payload.bundle.afterPillars.find((p) => p.id === "mcp");
    expect(llmsAfter?.pointsEarned).toBe(25);
    expect(mcpAfter?.pointsEarned).toBe(20);
  });

  it("accepts valid Workers AI Llama-3.3 markdown when it passes 25/25 self-verification", async () => {
    const audited = await auditDomain("ai-good.example.com", { fetcher: baselineMockFetch });
    expect(audited.ok).toBe(true);
    if (!audited.ok) return;

    const validAiMarkdown = [
      "# AcmeCloud Platform",
      "",
      "> Deterministic workflow orchestration and enterprise webhooks for B2B platform engineering teams.",
      "",
      "## Documentation",
      "",
      "- [AcmeCloud Docs](https://ai-good.example.com/docs): Developer API guides and quickstarts.",
      "- [Pricing Plans](https://ai-good.example.com/pricing): Usage and enterprise SLA tiers.",
      "",
      "## MCP & Agent Discovery",
      "",
      "- [Hosted MCP Bridge](https://agentready.pistacks.com/mcp/ai-good.example.com): Streamable HTTP MCP server.",
    ].join("\n");

    const bundle = await compileAndVerifyBundle({
      report: audited.report,
      resources: audited.resources,
      appOrigin: "https://agentready.pistacks.com",
      tier: "pro",
      ai: {
        run: async () => ({
          response: validAiMarkdown,
          usage: { total_tokens: 412 },
        }),
      },
    });

    expect(bundle.generator).toBe("workers-ai-llama-3.3-70b");
    expect(bundle.tokensUsed).toBe(412);
    expect(bundle.afterScore).toBe(96);
  });

  it("falls back deterministically when Workers AI returns malformed markdown failing Pillar 3 rules", async () => {
    const audited = await auditDomain("ai-bad.example.com", { fetcher: baselineMockFetch });
    expect(audited.ok).toBe(true);
    if (!audited.ok) return;

    const bundle = await compileAndVerifyBundle({
      report: audited.report,
      resources: audited.resources,
      appOrigin: "https://agentready.pistacks.com",
      tier: "free",
      ai: {
        run: async () => ({
          response: "Here is some plain text without headings, blockquotes, or markdown links.",
        }),
      },
    });

    expect(bundle.generator).toBe("deterministic-structural-compiler");
    const llmsPillar = bundle.afterPillars.find((p) => p.id === "llms_txt");
    expect(llmsPillar?.pointsEarned).toBe(25);
  });

  it("enforces the 3-compile monthly free cap per domain with HTTP 402 and Polar upgrade link", async () => {
    const domain = "quota-check.example.com";
    for (let i = 1; i <= 3; i++) {
      const okRes = await invokeWorker(
        new Request("https://agentready.pistacks.com/api/v1/compile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ domain }),
        }),
        { externalFetcher: baselineMockFetch },
      );
      expect(okRes.status).toBe(200);
    }

    const cappedRes = await invokeWorker(
      new Request("https://agentready.pistacks.com/api/v1/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain }),
      }),
      { externalFetcher: baselineMockFetch },
    );

    expect(cappedRes.status).toBe(402);
    const body = (await cappedRes.json()) as { ok: boolean; code: string; upgradeUrl: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe("QUOTA_EXCEEDED");
    expect(body).toMatchObject({ purchasesUrl: env.APP_ORIGIN + "/purchases", wiseB2bUrl: env.APP_ORIGIN + "/b2b-agency-api" });
    expect(body.upgradeUrl).toBe("https://agentready.pistacks.com/checkout/fix-pack");
  });

  it.each(["agentready.pistacks.com", "agentready.preps.in"])("%s rejects SSRF inputs on POST /api/v1/audit and POST /api/v1/compile with HTTP 400", async (host) => {
    const r1 = await SELF.fetch(`https://${host}/api/v1/audit`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ domain: "http://169.254.169.254/latest/meta-data" }),
    });
    expect(r1.status).toBe(400);

    const r2 = await SELF.fetch(`https://${host}/api/v1/compile`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ domain: "http://127.0.0.1:8787" }),
    });
    expect(r2.status).toBe(400);
  });
});

describe("4. Public Scorecards, Dynamic SVG Badges & Leaderboard UI", () => {
  const sampleFetcher = buildMockFetcher({
    "/": { status: 200, contentType: "text/html", body: RICH_SSR_HTML_NO_CANONICAL },
    "/robots.txt": { status: 200, contentType: "text/plain", body: STANDARD_ROBOTS_TXT },
    "/sitemap.xml": { status: 200, contentType: "application/xml", body: STANDARD_SITEMAP_XML },
  });

  it("renders GET / workbench with ops.pistacks.com telemetry beacon, Polar Pro CTA, and sample chips", async () => {
    const res = await SELF.fetch("https://agentready.pistacks.com/");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('href="https://hub.pistacks.com"');
    expect(html).toContain("hello@pistacks.com");
    expect(html).toContain('src="https://ops.pistacks.com/beacon.js" data-app="agentready"');
    expect(html).toContain("https://agentready.pistacks.com/checkout/pro");
    for (const domain of ["stripe.com", "linear.app", "cloudflare.com", "vercel.com", "supabase.com", "polar.sh"]) {
      expect(html).toContain(`data-sample-domain="${domain}"`);
    }
    expect(html).toContain('runFlow(false, "sample")');
    expect(html).toContain('data-upgrade-cta="post-audit-scorecard"');
    expect(html).not.toContain("background-clip: text");
  });

  it("renders GET /audit/:domain with all 25 rules, embeddable badge snippet, and compiler controls", async () => {
    await invokeWorker(
      new Request("https://agentready.pistacks.com/api/v1/audit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: "scorecard-demo.io" }),
      }),
      { externalFetcher: sampleFetcher },
    );

    const res = await SELF.fetch("https://agentready.pistacks.com/audit/scorecard-demo.io");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("https://agentready.pistacks.com/mcp/scorecard-demo.io");
    expect(html).toContain('data-upgrade-cta="post-audit-scorecard"');
    expect(html).toContain("Weekly drift alerts");
    expect(html).toContain("AR-01");
    expect(html).toContain("AR-25");
    expect(html).toContain("/badge/scorecard-demo.io.svg");
    expect(html).toContain('data-app="agentready"');
  });

  it("serves GET /badge/:domain.svg with verified score and blocks invalid SSRF badge domains", async () => {
    const okRes = await invokeWorker(
      new Request("https://agentready.pistacks.com/badge/scorecard-demo.io.svg"),
      { externalFetcher: sampleFetcher },
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("content-type")).toContain("image/svg+xml");
    expect(okRes.headers.get("cache-control")).toContain("s-maxage=900");
    const svg = await okRes.text();
    expect(svg).toContain("Agent Readiness");
    expect(svg).toContain("53/100 (D)");

    const badRes = await SELF.fetch("https://agentready.pistacks.com/badge/localhost.svg");
    expect(badRes.status).toBe(400);
  });

  it("populates GET /leaderboard and GET /api/v1/leaderboard sorted by verified score", async () => {
    const apiRes = await SELF.fetch("https://agentready.pistacks.com/api/v1/leaderboard");
    expect(apiRes.status).toBe(200);
    const json = (await apiRes.json()) as { ok: boolean; entries: Array<{ domain: string; totalScore: number }> };
    expect(json.ok).toBe(true);
    expect(json.entries.some((e) => e.domain === "scorecard-demo.io")).toBe(true);

    const pageRes = await SELF.fetch("https://agentready.pistacks.com/leaderboard");
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    expect(html).toContain("Public B2B Agent-Readiness Benchmark");
    expect(html).toContain("scorecard-demo.io");
  });

  it("renders GET /pricing, /docs, /privacy, /terms, and serves static /logo.png + /favicon.png", async () => {
    for (const route of ["/pricing", "/docs", "/privacy", "/terms"]) {
      const res = await SELF.fetch(`https://agentready.pistacks.com${route}`);
      expect(res.status, `Route ${route}`).toBe(200);
      const html = await res.text();
      expect(html).toContain('href="https://hub.pistacks.com"');
    expect(html).toContain("hello@pistacks.com");
    expect(html).toContain('src="https://ops.pistacks.com/beacon.js" data-app="agentready"');
    }

    const logo = await SELF.fetch("https://agentready.pistacks.com/logo.png");
    expect(logo.status).toBe(200);
    expect(logo.headers.get("content-type")).toContain("image/png");

    const fav = await SELF.fetch("https://agentready.pistacks.com/favicon.png");
    expect(fav.status).toBe(200);
    expect(fav.headers.get("content-type")).toContain("image/png");
  });
});

describe("5. Global POST /mcp & Per-Domain POST /mcp/:domain Streamable HTTP Servers", () => {
  const mcpMockFetch = buildMockFetcher({
    "/": { status: 200, contentType: "text/html", body: RICH_SSR_HTML_NO_CANONICAL },
    "/robots.txt": { status: 200, contentType: "text/plain", body: STANDARD_ROBOTS_TXT },
    "/sitemap.xml": { status: 200, contentType: "application/xml", body: STANDARD_SITEMAP_XML },
    "/openapi.json": { status: 200, contentType: "application/json", cors: "*", body: STANDARD_OPENAPI_JSON },
  });

  it.each(["agentready.pistacks.com", "agentready.preps.in"])("%s handles initialize, notifications/initialized (202), and tools/list on global POST /mcp", async (host) => {
    const initRes = await SELF.fetch(`https://${host}/mcp`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
      }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as { result: { protocolVersion: string; serverInfo: { name: string; version: string } } };
    expect(initJson.result.protocolVersion).toBe("2025-06-18");
    expect(initJson.result.serverInfo.version).toBe(registry.version);
    expect(initJson.result.serverInfo.name).toBe("io.github.nsangwan/agentready");

    const notifRes = await SELF.fetch(`https://${host}/mcp`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notifRes.status).toBe(202);

    const listRes = await SELF.fetch(`https://${host}/mcp`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    const listJson = (await listRes.json()) as { result: { tools: McpToolDef[] } };
    expectToolMetadata(listJson.result.tools, true);
    expect(listJson.result.tools.map((t) => t.name)).toEqual([
      "audit_domain_agent_readiness",
      "compile_verified_llms_txt",
    ]);
  });

  it("executes audit_domain_agent_readiness and compile_verified_llms_txt via global POST /mcp", async () => {
    const auditRpc = await invokeWorker(
      new Request("https://agentready.pistacks.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "audit_domain_agent_readiness", arguments: { domain: "mcp-target.io" } },
        }),
      }),
      { externalFetcher: mcpMockFetch },
    );
    const auditBody = (await auditRpc.json()) as {
      result: { structuredContent: { domain: string; totalScore: number } };
    };
    expect(auditBody.result.structuredContent.domain).toBe("mcp-target.io");
    expect(auditBody.result.structuredContent.totalScore).toBeGreaterThan(50);

    const compileRpc = await invokeWorker(
      new Request("https://agentready.pistacks.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "compile_verified_llms_txt", arguments: { domain: "mcp-target.io" } },
        }),
      }),
      { externalFetcher: mcpMockFetch },
    );
    const compileBody = (await compileRpc.json()) as {
      result: { structuredContent: { afterScore: number; hostedMcpEndpoint: string } };
    };
    for (const response of [auditBody, compileBody]) {
      expect(response.result.structuredContent).toMatchObject({
        proUpgrade: {
          plan: "AgentReady Pro ($99/mo)",
          hostedMcpBridgeUrl: "https://agentready.pistacks.com/mcp/mcp-target.io",
          deliverables: [expect.stringContaining("Streamable HTTP"), expect.stringContaining("25 rules"), expect.stringContaining("Unlimited")],
          checkoutUrl: "https://agentready.pistacks.com/checkout/pro",
        },
      });
    }
    const page = await SELF.fetch("https://agentready.pistacks.com/audit/mcp-target.io");
    const html = await page.text();
    expect(html).toContain('id="compiled-llms-code"');
    expect(html).toContain(`href="https://agentready.pistacks.com/checkout/pro" data-upgrade-cta="post-audit-scorecard"`);
    expect(compileBody.result.structuredContent.afterScore).toBe(96);
    expect(compileBody.result.structuredContent.hostedMcpEndpoint).toBe(
      "https://agentready.pistacks.com/mcp/mcp-target.io",
    );
  });

  it("handles initialize and tools/list on per-domain hosted bridge POST /mcp/:domain", async () => {
    const initRes = await invokeWorker(
      new Request("https://agentready.pistacks.com/mcp/mcp-target.io", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      }),
      { externalFetcher: mcpMockFetch },
    );
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as { result: { serverInfo: { name: string } } };
    expect(initBody.result.serverInfo.name).toBe("io.agentready.bridge/mcp-target.io");

    const listRes = await invokeWorker(
      new Request("https://agentready.pistacks.com/mcp/mcp-target.io", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      }),
      { externalFetcher: mcpMockFetch },
    );
    const listBody = (await listRes.json()) as { result: { tools: McpToolDef[] } };
    expectToolMetadata(listBody.result.tools, false);
    expect(listBody.result.tools.map((t) => t.name)).toContain("get_domain_overview");
    expect(listBody.result.tools.map((t) => t.name)).toContain("search_domain_knowledge");
    expect(listBody.result.tools.map((t) => t.name)).toContain("list_openapi_operations");
  });

  it("executes get_domain_overview and search_domain_knowledge on per-domain POST /mcp/:domain", async () => {
    const overviewRes = await invokeWorker(
      new Request("https://agentready.pistacks.com/mcp/mcp-target.io", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "get_domain_overview", arguments: { includeRules: true } },
        }),
      }),
      { externalFetcher: mcpMockFetch },
    );
    const overviewJson = (await overviewRes.json()) as {
      result: { structuredContent: { domain: string; compiledAfterScore: number; rules: unknown[] } };
    };
    expect(overviewJson.result.structuredContent.domain).toBe("mcp-target.io");
    expect(overviewJson.result.structuredContent.compiledAfterScore).toBe(96);
    expect(overviewJson.result.structuredContent.rules).toHaveLength(25);

    const searchRes = await invokeWorker(
      new Request("https://agentready.pistacks.com/mcp/mcp-target.io", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "search_domain_knowledge", arguments: { query: "documentation workflows", limit: 3 } },
        }),
      }),
      { externalFetcher: mcpMockFetch },
    );
    const searchJson = (await searchRes.json()) as {
      result: { structuredContent: { matchCount: number; results: Array<{ url: string }> } };
    };
    expect(searchJson.result.structuredContent.matchCount).toBeGreaterThan(0);
    expect(searchJson.result.structuredContent.results[0].url).toContain("https://");
  });

  it("returns 405 Method Not Allowed on GET /mcp and 204 on OPTIONS /mcp", async () => {
    const getRes = await SELF.fetch("https://agentready.pistacks.com/mcp");
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toContain("POST");

    const optRes = await SELF.fetch("https://agentready.pistacks.com/mcp", { method: "OPTIONS" });
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("exposes concrete domain examples in tools/list schema", async () => {
    const listRes = await SELF.fetch("https://agentready.pistacks.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 20, method: "tools/list" }),
    });
    const listJson = (await listRes.json()) as { result: { tools: McpToolDef[] } };
    for (const tool of listJson.result.tools) {
      expect(tool.inputSchema.properties.domain).toMatchObject({ minLength: 1, maxLength: 512, pattern: "\\S" });
      expect(tool.inputSchema.required).toContain("domain");
      expect(tool.inputSchema.properties.domain.examples?.length).toBeGreaterThan(0);
      expect(tool.description).toContain("domain");
    }
  });

  it("extracts domain input from alias keys, case-insensitive keys, and wrapped URLs while preserving SSRF checks", () => {
    for (const [payload, expected] of [
      [{ domain: "stripe.com" }, "stripe.com"],
      [{ url: "https://stripe.com/docs?ref=1" }, "stripe.com"],
      [{ website: "http://example.com/" }, "example.com"],
      [{ site: "www.example.com/" }, "www.example.com"],
      [{ host: "  docs.cloudflare.com  " }, "docs.cloudflare.com"],
      [{ hostname: "api.github.com" }, "api.github.com"],
      [{ target: "`https://stripe.com/pricing`" }, "stripe.com"],
      [{ endpoint: "<https://example.com/v1>" }, "example.com"],
      [{ URL: "[stripe.com](https://stripe.com/docs)" }, "stripe.com"],
      [{ domain: "   ", url: '"https://example.org/about"' }, "example.org"],
      [{ origin: "https://stripe.com" }, "stripe.com"],
      [{ store: "mystore.com" }, "mystore.com"],
      [{ shop: "https://myshop.io/products" }, "myshop.io"],
      [{ store_url: "https://store.example.com/" }, "store.example.com"],
      [{ site_url: "https://site.example.com/docs" }, "site.example.com"],
      [{ website_url: "https://web.example.com" }, "web.example.com"],
      [{ merchant_url: "https://merchant.example.com" }, "merchant.example.com"],
      [{ "site-url": "https://kebab.example.com" }, "kebab.example.com"],
      [{ storeUrl: "https://camel.example.com" }, "camel.example.com"],
      [{ input: "https://input.example.com" }, "input.example.com"],
      [{ query: "query.example.com" }, "query.example.com"],
      [{ website: ["example.com"] }, "example.com"],
      [["example.com"], "example.com"],
      [{ params: { domain: "nested-params.example.com" } }, "nested-params.example.com"],
      [{ data: { site_url: "https://nested-data.example.com/home" } }, "nested-data.example.com"],
      [{ request: { target: "<https://nested-req.example.com>" } }, "nested-req.example.com"],
      [{ arguments: { store_url: "https://nested-args.example.com" } }, "nested-args.example.com"],
      [{ input: JSON.stringify({ merchant_url: "https://json-in-field.example.com" }) }, "json-in-field.example.com"],
      [JSON.stringify("stringified-bare.example.com"), "stringified-bare.example.com"],
      [JSON.stringify(["stringified-array.example.com"]), "stringified-array.example.com"],
      [{ target: "`[Example](https://nested-md.example.com/docs)`" }, "nested-md.example.com"],
      [{ target: '[Example](<https://titled-md.example.com> "Example")' }, "titled-md.example.com"],
    ] as const) {
      const extracted = extractDomainInput(payload);
      const normalized = normalizeAndValidateDomain(extracted);
      expect(normalized, `Expected ${JSON.stringify(payload)} to normalize`).toEqual({
        ok: true,
        domain: expected,
        originUrl: `https://${expected}`,
      });
    }

    // Empty, non-string, malformed, prototype-pollution, and over-nested inputs
    const protoPolluted = JSON.parse('{"__proto__":{"domain":"evil.example.com"}}');
    const deepNested = { params: { data: { request: { arguments: { input: { domain: "too-deep.example.com" } } } } } };
    for (const badPayload of [
      {},
      { domain: "" },
      { domain: "   " },
      { domain: '""' },
      { domain: "``" },
      { domain: "<>" },
      { domain: 12345 },
      { url: null },
      { website: [] },
      { website: [12345] },
      null,
      [],
      protoPolluted,
      { constructor: { domain: "evil.example.com" } },
      { prototype: { url: "https://evil.example.com" } },
      deepNested,
    ]) {
      const extracted = extractDomainInput(badPayload);
      expect(normalizeAndValidateDomain(extracted).ok, `Expected ${JSON.stringify(badPayload)} to fail`).toBe(false);
    }

    // SSRF attempts via alias keys, nested wrappers, arrays, JSON strings, and markdown wrappers must all be blocked
    for (const ssrfPayload of [
      { url: "http://127.0.0.1" },
      { website: "http://169.254.169.254/latest/meta-data/" },
      { site: "http://localhost:8080" },
      { host: "metadata.google.internal" },
      { hostname: "[::1]" },
      { target: "https://user:pass@example.com" },
      { endpoint: "https://example.com:8443" },
      { domain: "http://127.0.0.1", url: "https://stripe.com" },
      { url: "[safe](http://127.0.0.1)" },
      { url: "<http://169.254.169.254>" },
      { url: "`localhost`" },
      { store_url: "http://127.0.0.1" },
      { merchant_url: "http://169.254.169.254/latest/meta-data/" },
      { params: { origin: "http://10.0.0.1" } },
      { data: { site_url: ["http://localhost"] } },
      { input: JSON.stringify({ url: "http://127.0.0.1" }) },
    ]) {
      const extracted = extractDomainInput(ssrfPayload);
      expect(normalizeAndValidateDomain(extracted).ok, `Expected SSRF ${JSON.stringify(ssrfPayload)} to be blocked`).toBe(false);
    }
  });

  it.each([
    ["origin", { origin: " https://mcp-target.io, " }],
    ["href", { href: "“mcp-target.io”." }],
    ["baseUrl", { baseUrl: "//mcp-target.io:443;" }],
    ["storeUrl", { storeUrl: "mcp-target.io!" }],
    ["domainName", { domainName: "mcp-target.io" }],
    ["nested origin URL", { data: { origin_url: "mcp-target.io" } }],
    ["encoded endpoint URL", JSON.stringify({ "Endpoint-URL": "mcp-target.io" })],
    ["url alias with full URL + path", { url: "https://mcp-target.io/docs/getting-started?v=2" }],
    ["website alias with http scheme", { website: "http://mcp-target.io/" }],
    ["site alias with trailing slash", { site: "mcp-target.io/" }],
    ["host alias with whitespace", { host: "  mcp-target.io  " }],
    ["hostname alias", { hostname: "mcp-target.io" }],
    ["target alias wrapped in markdown link", { target: "[MCP Target](https://mcp-target.io/docs)" }],
    ["endpoint alias wrapped in backticks", { endpoint: "`https://mcp-target.io/api`" }],
    ["JSON-stringified arguments", JSON.stringify({ url: "https://mcp-target.io/pricing" })],
    ["double-stringified JSON arguments", JSON.stringify(JSON.stringify({ store_url: "https://mcp-target.io" }))],
    ["JSON-encoded bare string arguments", JSON.stringify("mcp-target.io")],
    ["array-wrapped string arguments", ["mcp-target.io"]],
    ["nested params wrapper in arguments", { params: { merchant_url: "https://mcp-target.io/shop" } }],
    ["nested data wrapper with markdown URL", { data: { site_url: "[MCP Target](<https://mcp-target.io/docs>)" } }],
    ["store_url alias", { store_url: "https://mcp-target.io" }],
    ["query alias", { query: "mcp-target.io" }],
  ])("accepts %s in global POST /mcp audit_domain_agent_readiness", async (_label, argsPayload) => {
    const res = await invokeWorker(
      new Request("https://agentready.pistacks.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: { name: "audit_domain_agent_readiness", arguments: argsPayload },
        }),
      }),
      { externalFetcher: mcpMockFetch },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { isError?: boolean; structuredContent?: { domain: string; totalScore: number } };
    };
    expect(body.result.isError).toBeUndefined();
    expect(body.result.structuredContent?.domain).toBe("mcp-target.io");
    expect(body.result.structuredContent?.totalScore).toBeGreaterThan(50);
  });

  it("accepts alias keys in compile_verified_llms_txt and top-level params fallback", async () => {
    const res = await invokeWorker(
      new Request("https://agentready.pistacks.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 22,
          method: "tools/call",
          params: { name: "compile_verified_llms_txt", url: "https://mcp-target.io/docs" },
        }),
      }),
      { externalFetcher: mcpMockFetch },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { isError?: boolean; structuredContent?: { domain: string } };
    };
    expect(body.result.isError).toBeUndefined();
    expect(body.result.structuredContent?.domain).toBe("mcp-target.io");
  });

  it("blocks SSRF attempts via alias keys on POST /mcp", async () => {
    for (const [argsPayload, expectedText] of [
      [{ url: "http://127.0.0.1" }, "SSRF protection"],
      [{ website: "http://169.254.169.254/latest/meta-data/" }, "SSRF protection"],
      [{ target: "https://example.com:8080" }, "Non-standard ports"],
      [{ originUrl: "10.0.0.1," }, "SSRF protection"],
      [{ endpointUrl: "100.64.0.1." }, "SSRF protection"],
      [{ href: "metadata.google.internal!" }, "SSRF protection"],
      [{ baseUrl: "https://example.com:8443;" }, "Non-standard ports"],
      [{ storeUrl: "http://[::1]" }, "IPv6 literals"],
      [JSON.stringify({ domainName: "“127.0.0.1”." }), "SSRF protection"],
    ] as const) {
      const res = await invokeWorker(
        new Request("https://agentready.pistacks.com/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 23,
            method: "tools/call",
            params: { name: "audit_domain_agent_readiness", arguments: argsPayload },
          }),
        }),
        { externalFetcher: mcpMockFetch },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      expect(body.result.isError).toBe(true);
      expect(body.result.content[0].text).toContain(expectedText);
      expect(body.result.content[0].text).toContain('{"name":"audit_domain_agent_readiness","arguments":{"domain":"example.com"}}');
      expect(body.result.content[0].text).toContain("https://agentready.pistacks.com");
      expect(body.result.content[0].text).toContain("https://agentready.pistacks.com/checkout/pro");
    }
  });

  it("omits Pro checkout URL in MCP responses when POLAR_CHECKOUT_URL is not configured", async () => {
    const noPolarEnv = { ...env, POLAR_CHECKOUT_URL: "" as Env["POLAR_CHECKOUT_URL"] };
    const ctx = createExecutionContext();
    const listRes = await handleWorkerRequest(
      new Request("https://agentready.pistacks.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 23, method: "tools/list" }),
      }),
      noPolarEnv,
      ctx,
    );
    const list = await listRes.json<{ result: { tools: McpToolDef[] } }>();
    for (const tool of list.result.tools) {
      expect(tool.description).not.toContain("/checkout/pro");
      expect(tool.description).toContain("https://agentready.pistacks.com/pricing");
    }
    const errRes = await handleWorkerRequest(
      new Request("https://agentready.pistacks.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 24,
          method: "tools/call",
          params: { name: "audit_domain_agent_readiness", arguments: {} },
        }),
      }),
      noPolarEnv,
      ctx,
      { externalFetcher: mcpMockFetch },
    );
    await waitOnExecutionContext(ctx);
    const errBody = await errRes.json<{ error: { code: number; data: { upgrade: object } } }>();
    expect(errBody.error.code).toBe(-32602);
    expect(errBody.error.data).toHaveProperty("polarCheckoutUrl", env.APP_ORIGIN + "/checkout/fix-pack");
    expect(errBody.error.data.upgrade).toHaveProperty("polarCheckoutUrl", env.APP_ORIGIN + "/checkout/fix-pack");

    const ctx2 = createExecutionContext();
    const okRes = await handleWorkerRequest(
      new Request("https://agentready.pistacks.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 25,
          method: "tools/call",
          params: { name: "audit_domain_agent_readiness", input: { origin: "https://mcp-target.io" } },
        }),
      }),
      noPolarEnv,
      ctx2,
      { externalFetcher: mcpMockFetch },
    );
    await waitOnExecutionContext(ctx2);
    const okBody = (await okRes.json()) as {
      result: { structuredContent: { domain: string; proUpgrade: { checkoutUrl?: string; pricingUrl?: string } } };
    };
    expect(okBody.result.structuredContent.domain).toBe("mcp-target.io");
    expect(okBody.result.structuredContent.proUpgrade.checkoutUrl).toBeUndefined();
    expect(okBody.result.structuredContent.proUpgrade.pricingUrl).toBe("https://agentready.pistacks.com/pricing#upgrade-pro");
  });

  it("strips default ports (:80, :443), quotes, whitespace, paths/queries/fragments, and protocol-relative prefixes while preserving strict SSRF blocking", () => {
    for (const [payload, expected] of [
      [{ domain: "example.com:443" }, "example.com"],
      [{ url: "example.com:80/docs?ref=agent#top" }, "example.com"],
      [{ site: "https://example.com:443/pricing?plan=pro#cta" }, "example.com"],
      [{ website: "http://example.com:80/" }, "example.com"],
      [{ host: '  "example.com:443/"  ' }, "example.com"],
      [{ hostname: "  'https://example.com:443/about?x=1#y'  " }, "example.com"],
      [{ target: "\u201chttps://example.com/docs\u201d" }, "example.com"],
      [{ input: "//example.com/llms.txt?v=1" }, "example.com"],
      [{ input: { params: { data: { url: "  https://nested.example.com:443/api#v1  " } } } }, "nested.example.com"],
    ] as const) {
      const extracted = extractDomainInput(payload);
      expect(normalizeAndValidateDomain(extracted), `Expected ${JSON.stringify(payload)} to normalize`).toEqual({
        ok: true,
        domain: expected,
        originUrl: `https://${expected}`,
      });
    }

    // Strict SSRF preservation across default ports, protocol-relative URLs, IPv6, and .local/.internal
    for (const ssrfPayload of [
      { domain: "localhost" },
      { domain: "localhost:80" },
      { url: "localhost:443/admin" },
      { site: "127.0.0.1" },
      { website: "127.0.0.1:80" },
      { host: "169.254.169.254" },
      { hostname: "http://169.254.169.254:80/latest/meta-data/" },
      { target: "10.0.0.1" },
      { input: "10.0.0.1:443" },
      { domain: "::1" },
      { url: "[::1]:443" },
      { site: "service.internal" },
      { website: "service.internal:80" },
      { host: "printer.local:443" },
      { target: "//127.0.0.1/secret" },
      { url: "ftp://example.com" },
      { url: "javascript:alert(1)" },
      { url: "file:///etc/passwd" },
    ]) {
      const extracted = extractDomainInput(ssrfPayload);
      expect(normalizeAndValidateDomain(extracted).ok, `Expected SSRF ${JSON.stringify(ssrfPayload)} to be blocked`).toBe(false);
    }
  });

  it("returns structured repairHint, minimalValidExample, and Polar + Wise B2B upgrade URLs on audit_blocked and -32602", async () => {
    // Private IP on POST /mcp/:domain -> JSON-RPC -32602 with structured error.data
    const bridgeRes = await invokeWorker(
      new Request("https://agentready.pistacks.com/mcp/127.0.0.1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 27, method: "initialize" }),
      }),
      { externalFetcher: mcpMockFetch },
    );
    expect(bridgeRes.status).toBe(400);
    const bridgeBody = (await bridgeRes.json()) as {
      error: {
        code: number;
        message: string;
        data: {
          ok: boolean;
          code: string;
          repairHint: string;
          minimalValidExample: { domain: string };
          polarCheckoutUrl?: string;
          wiseB2bUrl: string;
          wiseB2bInvoiceUrl: string;
        };
      };
    };
    expect(bridgeBody.error.code).toBe(-32602);
    expect(bridgeBody.error.message).toContain("SSRF protection");
    expect(bridgeBody.error.data.ok).toBe(false);
    expect(bridgeBody.error.data.code).toBe("audit_blocked");
    expect(bridgeBody.error.data.repairHint).toContain("arguments.domain");
    expect(bridgeBody.error.data.minimalValidExample).toEqual({ domain: "example.com" });
    expect(bridgeBody.error.data.polarCheckoutUrl).toBe("https://agentready.pistacks.com/checkout/fix-pack");
    expect(bridgeBody.error.data.wiseB2bUrl).toBe("https://agentready.pistacks.com/b2b-agency-api");
    expect(bridgeBody.error.data.wiseB2bInvoiceUrl).toBe("https://agentready.pistacks.com/api/v1/lead");

    // Default port in live POST /mcp tool call succeeds
    const portRes = await invokeWorker(
      new Request("https://agentready.pistacks.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 28,
          method: "tools/call",
          params: { name: "audit_domain_agent_readiness", arguments: { input: "  mcp-target.io:443/docs?x=1#top  " } },
        }),
      }),
      { externalFetcher: mcpMockFetch },
    );
    expect(portRes.status).toBe(200);
    const portBody = (await portRes.json()) as { result: { isError?: boolean; structuredContent?: { domain: string } } };
    expect(portBody.result.isError).toBeUndefined();
    expect(portBody.result.structuredContent?.domain).toBe("mcp-target.io");
  });

  it("accepts alias keys on REST POST /api/v1/audit while blocking SSRF via alias keys", async () => {
    const okRes = await invokeWorker(
      new Request("https://agentready.pistacks.com/api/v1/audit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://mcp-target.io/docs" }),
      }),
      { externalFetcher: mcpMockFetch },
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { ok: boolean; report: { domain: string } };
    expect(okBody.ok).toBe(true);
    expect(okBody.report.domain).toBe("mcp-target.io");

    const ssrfRes = await invokeWorker(
      new Request("https://agentready.pistacks.com/api/v1/audit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "http://169.254.169.254" }),
      }),
      { externalFetcher: mcpMockFetch },
    );
    expect(ssrfRes.status).toBe(400);
    const ssrfBody = (await ssrfRes.json()) as { ok: boolean; error: string };
    expect(ssrfBody.ok).toBe(false);
    expect(ssrfBody.error).toContain("SSRF protection");
  });
});

describe("6. Polar Webhook HMAC Entitlement & SEO/MCP Discovery Routes", () => {
  const secret = "polar_test_secret_9f8e7d6c5b4a3210";
  const proDomainFetcher = buildMockFetcher({
    "/": { status: 200, contentType: "text/html", body: RICH_SSR_HTML_NO_CANONICAL },
    "/robots.txt": { status: 200, contentType: "text/plain", body: STANDARD_ROBOTS_TXT },
  });

  const product = "5286d9b4-c356-4d49-b142-e2e0c043054f";
  const benefit = "9b4ac3fb-17d7-4350-8de1-28c8ad177d07";
  const origin = "https://agentready.pistacks.com";

  const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const webhookUrl = origin + "/api/webhooks/polar";

  async function checkDelivery(headers: Record<string, string>, body = '{"private":"customer@example.org"}') {
    const warnings: string[] = [];
    const ctx = createExecutionContext();
    const response = await handleWorkerRequest(
      new Request(webhookUrl, { method: "POST", headers, body }),
      { ...env, POLAR_WEBHOOK_SECRET: secret },
      ctx,
      { externalFetcher: async (_input, init) => {
        if (new Headers(init?.headers).get("Content-Type") === "application/x-sentry-envelope") {
          warnings.push(String(init?.body).split("\n")[2]);
        }
        return new Response(null, { status: 202 });
      } },
    );
    await waitOnExecutionContext(ctx);
    return { status: response.status, warnings };
  }

  it.each([undefined, "", "   "])("quietly denies unsigned probes %#", async signature => {
    const headers: Record<string, string> = {};
    if (signature !== undefined) headers["webhook-signature"] = signature;
    expect(await checkDelivery(headers)).toEqual({ status: 401, warnings: [] });
  });

  it.each(["missing_headers", "invalid_timestamp", "timestamp_out_of_range", "malformed_signature", "signature_mismatch"])(
    "reports only safe Polar diagnostics for %s", async reason => {
      const ts = Math.floor(Date.now() / 1000) - (reason === "timestamp_out_of_range" ? 301 : 0);
      const signature = reason === "malformed_signature" ? "v1,private" : "v1," + btoa("x".repeat(32));
      const { status, warnings } = await checkDelivery({
        "webhook-id": "private-message-id",
        ...(reason === "missing_headers" ? {} : { "webhook-timestamp": reason === "invalid_timestamp" ? "bad" : String(ts) }),
        "webhook-signature": signature,
      });
      expect(status).toBe(401);
      expect(warnings).toHaveLength(1);
      expect(JSON.parse(warnings[0])).toMatchObject({
        level: "warning",
        extra: { reason, headers: { "webhook-signature": { present: true, length: signature.length } } },
      });
      for (const value of [secret, signature, "private-message-id", "customer@example.org"]) {
        expect(warnings[0]).not.toContain(value);
      }
    },
  );

  it("signs the exact bytes including a UTF-8 BOM before parsing JSON", async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const body = '\uFEFF{ "product_id": "other", "note": "₹" }';
    const sig = await signHmacBase64(secret, `msg.${ts}.${body}`);
    const headers = { "webhook-id": "msg", "webhook-timestamp": ts, "webhook-signature": `v1,${sig}` };
    expect((await checkDelivery(headers, body)).status).toBe(200);
    expect((await checkDelivery(headers, body.slice(1))).status).toBe(401);
  });

  it.each(["GET", "HEAD"])("rejects %s on the Polar endpoint", async method => {
    expect((await invokeWorker(new Request(webhookUrl, { method }))).status).toBe(405);
  });

  it("enforces the inclusive 256 KiB cap on streamed bytes without Content-Length", async () => {
    const body = "é".repeat(128 * 1024);
    expect((await checkDelivery({}, body)).status).toBe(401);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    });
    const request = new Request(webhookUrl, { method: "POST", body: stream });
    expect(request.headers.has("Content-Length")).toBe(false);
    expect((await invokeWorker(request, { polarSecret: secret })).status).toBe(413);
  });

  async function deliver(type: string, data: Record<string, unknown>, timestamp?: string) {
    const body = JSON.stringify({ type, data, timestamp });
    return invokeWorker(new Request(webhookUrl, {
      method: "POST", body, headers: { "x-polar-signature": await signHmacHex(secret, body) },
    }), { polarSecret: secret });
  }

  async function checkout(tier: "fix-pack" | "agency") {
    const request = new Request(env.APP_ORIGIN + "/checkout/" + tier);
    const unavailable = await invokeWorker(request);
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.has("Location")).toBe(false);
    const response = await handleWorkerRequest(request, {
      ...env, POLAR_FIXPACK_19_CHECKOUT_URL: "https://buy.polar.sh/pack",
      POLAR_AGENCY_29_CHECKOUT_URL: "https://buy.polar.sh/monitor",
    }, createExecutionContext());
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("Location")!);
    expect(location.pathname).toBe(tier === "agency" ? "/monitor" : "/pack");
    const reference_id = location.searchParams.get("reference_id");
    expect(reference_id).toMatch(uuidV4);
    const cookie = response.headers.get("Set-Cookie")!.split(";")[0];
    expect(cookie).not.toContain(reference_id);
    return { reference_id: reference_id!, cookie, owner: await sha256Hex(cookie.split("=")[1]) };
  }

  it("binds a paid ZIP to one domain, isolates Pro and honors scoped refunds", async () => {
    const { reference_id, cookie } = await checkout("fix-pack");
    const stages: string[] = [];
    const probe = buildMockFetcher({});
    const download = (domain: string) => invokeWorker(new Request(env.APP_ORIGIN + "/api/v1/compile", {
      method: "POST", body: new URLSearchParams({ format: "zip", domain }),
      headers: { cookie, origin: env.APP_ORIGIN },
    }), { externalFetcher: async (input, init) => {
      if (String(input) === "https://ops.pistacks.com/v1/ingest") {
        const event = JSON.parse(String(init?.body));
        stages.push(event.stage);
        return new Response(null, { status: 202 });
      }
      return probe(input, init);
    } });
    const data = { id: "ord_pack", product_id: "product_pack", license_key: "AGRD-PACK", metadata: {reference_id, workspace_id: "ws"} };
    await deliver("order.paid", {...data, product: {id: "product_agency"}});
    const unpaid = await download("packed.io");
    expect(unpaid.status).toBe(403);
    expect(stages).toEqual(["export_attempt"]);
    await expect(unpaid.json()).resolves.toMatchObject({
      ok: false,
      upgradeUrl: "https://agentready.pistacks.com/checkout/fix-pack",
      purchasesUrl: "https://agentready.pistacks.com/purchases",
      wiseB2bUrl: "https://agentready.pistacks.com/b2b-agency-api",
    });
    await deliver("order.paid", data, "2026-01-02");
    const billing = env.AGENT_DO.getByName("__billing__");
    expect(await billing.verifyLicenseKey(data.license_key)).toMatchObject({data: {valid: false}});
    const response = await download("packed.io");
    expect(stages).toEqual(["export_attempt", "export_attempt", "export"]);
    expect(response.headers.get("Content-Type")).toBe("application/zip");
    const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
    expect(strFromU8(files["llms.txt"])).toContain("packed.io");
    expect(strFromU8(files["robots.txt"])).toContain("GPTBot");
    expect(strFromU8(files["json-ld.patch.html"])).toContain("https://packed.io/");
    expect(JSON.parse(strFromU8(files[".well-known/mcp/server-card.json"])).remotes[0].url).toBe(env.APP_ORIGIN + "/mcp/packed.io");
    expect((await download("second.io")).status).toBe(403);
    await deliver("order.refunded", {...data, product_id: product}, "2026-01-03");
    expect((await download("packed.io")).status).toBe(200);
    await deliver("refund.created", {order_id: data.id, status: "succeeded"}, "2026-01-04");
    expect((await download("packed.io")).status).toBe(403);
  });

  it("drops legacy paid alarms without sending or retrying them", async () => {
    const billing = env.AGENT_DO.getByName("__billing__");
    await runInDurableObject(billing, async (_, state) => {
      state.storage.sql.exec("INSERT INTO pending_paid (order_id, due) VALUES ('legacy', 0)");
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    const ops = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 202 }));
    try {
      expect(await runDurableObjectAlarm(billing)).toBe(true);
      expect(ops).not.toHaveBeenCalled();
      expect(await runDurableObjectAlarm(billing)).toBe(false);
    } finally {
      ops.mockRestore();
    }
  });

  it("keeps signed internal, synthetic and preview requests out of Ops", async () => {
    const billing = env.AGENT_DO.getByName("__billing__");
    for (const marker of ["x-pistack-internal", "x-pistack-synthetic", "x-synthetic", "preview"]) {
      const body = JSON.stringify({ type: "order.paid", data: {
        id: marker, product_id: product, paid: true, total_amount: 1900,
      } });
      const request = new Request(marker === "preview" ? "https://preview.workers.dev/api/webhooks/polar" : webhookUrl, {
        method: "POST", body, headers: { [marker]: "1", "x-polar-signature": await signHmacHex(secret, body) },
      });
      expect((await invokeWorker(request, { polarSecret: secret })).status).toBe(200);
      expect(await runDurableObjectAlarm(billing)).toBe(false);
    }
  });

  it("excludes free, unproven and non-production signed orders from the paid queue", async () => {
    const billing = env.AGENT_DO.getByName("__billing__");
    const invalid = [
      { total_amount: 0, discount_amount: 1900 }, { total_amount: undefined, net_amount: 1900 },
      { total_amount: -1 }, { total_amount: 1.5 }, { total_amount: Number.MAX_SAFE_INTEGER + 1 },
      { total_amount: "1900" }, { paid: false }, { paid: "true" }, { paid: undefined },
      { id: "   " }, { test: true }, { environment: "sandbox" }, { livemode: false },
      { metadata: { internal: "1" } }, { metadata: { source: "preview-checkout" } },
      { metadata: { isSynthetic: true } }, { metadata: { is_test: true } },
    ];
    for (const [i, fields] of invalid.entries()) {
      const response = await deliver("order.paid", {
        id: "excluded_" + i, product_id: product, paid: true, total_amount: 1900, ...fields,
      });
      expect(response.status).toBe(200);
      expect(await runDurableObjectAlarm(billing), JSON.stringify(fields)).toBe(false);
    }
  });

  it("caps Agency at 25, runs the scheduled check and stops on revocation", async () => {
    const { reference_id, cookie, owner } = await checkout("agency");
    const data = { id: "sub_monitor", product_id: "product_agency", metadata: {reference_id} };
    await deliver("subscription.active", data, "2026-01-01");
    const monitor = env.AGENT_DO.getByName("monitor:" + owner);
    const add = () => invokeWorker(new Request(env.APP_ORIGIN + "/purchases", {
      method: "POST", headers: { cookie, origin: env.APP_ORIGIN }, body: new URLSearchParams({domain:"client.io"}),
    }));
    expect((await add()).status).toBe(303);
    for (let n = 0; n < 25; n++) await monitor.monitor(owner, "site" + n + ".io");
    expect(await monitor.monitor(owner)).toHaveLength(25);
    await runDurableObjectAlarm(monitor);
    expect((await monitor.monitor(owner)).filter(row => row.checked)).toHaveLength(1);
    await deliver("subscription.revoked", data, "2026-01-03");
    await deliver("subscription.resumed", data, "2026-01-02");
    expect((await add()).status).not.toBe(303);
    await runDurableObjectAlarm(monitor);
    expect((await monitor.monitor(owner)).filter(row => row.checked)).toHaveLength(1);
    await deliver("subscription.resumed", data, "2026-01-04");
    expect(await runDurableObjectAlarm(monitor)).toBe(true);
    expect((await monitor.monitor(owner)).filter(row => row.checked)).toHaveLength(2);
  });

  it("acknowledges nested product orders without billing_reason and retries Ops independently", async () => {
    const billing = env.AGENT_DO.getByName("__billing__");
    await runDurableObjectAlarm(billing);
    const key = "AGRD-RETRY";
    const order = { id: "retry", paid: true, total_amount: 1900, product: { id: product }, license_key: key, metadata: { workspace_id: "ws" } };
    expect((await deliver("customer.updated", order)).status).toBe(200);
    expect((await deliver("order.paid", { ...order, product_id: "other" })).status).toBe(200);
    expect(await runDurableObjectAlarm(billing)).toBe(false);
    const ops = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(new Response(null, { status: 202 }));
    try {
      expect((await deliver("order.paid", order)).status).toBe(200);
      for (let attempt = 1; attempt <= 2; attempt++) {
        expect(await runDurableObjectAlarm(billing)).toBe(true);
        expect(ops).toHaveBeenCalledTimes(attempt);
        expect(await billing.verifyLicenseKey(key)).toMatchObject({ data: { valid: true } });
        await runInDurableObject(billing, async (_, state) => {
          expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now() + attempt * 60_000 - 1000);
          state.storage.sql.exec("UPDATE pending_paid SET due = 0");
        });
      }
      await deliver("order.refunded", { id: order.id, product_id: product });
      expect(await runDurableObjectAlarm(billing)).toBe(true);
      expect(ops).toHaveBeenCalledTimes(3);
      const keys = ops.mock.calls.map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
      expect(keys[0]).toMatch(/^agentready:checkout_paid:[a-f0-9]{64}$/);
      expect(new Set(keys).size).toBe(1);
      expect(await runDurableObjectAlarm(billing)).toBe(false);
      expect(await billing.verifyLicenseKey(key)).toMatchObject({ data: { valid: false } });
    } finally {
      ops.mockRestore();
    }
  });

  it("rejects oversized deliveries and disallowed methods quietly", async () => {
    expect(await checkDelivery({}, "x".repeat(256 * 1024 + 1))).toEqual({ status: 413, warnings: [] });
    for (const method of ["GET", "HEAD"]) {
      expect((await invokeWorker(new Request(webhookUrl, { method }))).status).toBe(405);
    }
  });

  const navigation = {
    referer: origin + "/pricing",
    "CF-Connecting-IP": "198.51.100.7",
    "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-user": "?1",
    "user-agent": "Mozilla/5.0", accept: "text/html",
  };

  it.each(["/checkout/pro", "/api/checkout/monthly"])("redirects passive requests silently on %s", async path => {
    const externalFetcher = vi.fn(async () => new Response(null, { status: 202 }));
    for (const init of [
      {}, { headers: { "user-agent": "MCPClient/1.0" } },
      { method: "HEAD", headers: navigation },
      { headers: Object.fromEntries(Object.entries(navigation).filter(([key]) => key !== "referer")) },
      { headers: { ...navigation, referer: origin + ".example.org/" } },
      ...[
        { "sec-fetch-site": "none", referer: origin + "/pricing" },
        { "user-agent": "Mozilla/5.0 curl" }, { "user-agent": "Mozilla/5.0 Prefetch" },
        { "user-agent": "Mozilla/5.0 Googlebot" }, { "user-agent": "Mozilla/5.0 HeadlessChrome" },
        { "sec-fetch-site": "none" }, { "sec-fetch-site": "" }, { "sec-fetch-site": "same-site" },
        { "sec-fetch-site": "cross-site" }, { "user-agent": "Mozilla/5.0 Playwright" },
        { purpose: "prefetch" }, { "sec-purpose": "prefetch;prerender" },
        { "user-agent": "Googlebot" }, { "user-agent": "HeadlessChrome" },
        { "user-agent": "" }, { "user-agent": "MCPClient/1.0" },
        { "sec-fetch-user": "" }, { "sec-fetch-mode": "cors" }, { "sec-fetch-dest": "iframe" },
        { "x-pistack-internal": "1" },
      ].map(extra => ({ headers: { ...navigation, ...extra } })),
    ] as RequestInit[]) {
      const res = await invokeWorker(new Request(origin + path, init), { externalFetcher });
      expect(res.status).toBe(307);
      expect(res.headers.has("set-cookie")).toBe(false);
    }
    expect(externalFetcher).not.toHaveBeenCalled();
  });

  it("redirects without tracking or deduplicating when no checkout actor is available", async () => {
    const externalFetcher = vi.fn(async () => new Response(null, { status: 202 }));
    for (const ip of ["", "2a06:98c0:3600::103"]) {
      const headers = { ...navigation, "CF-Connecting-IP": ip };
      const response = await invokeWorker(new Request(origin + "/checkout/pro", { headers }), { externalFetcher });
      expect(response.status).toBe(307);
      expect(response.headers.has("set-cookie")).toBe(false);
    }
    const ctx = createExecutionContext();
    const response = await handleWorkerRequest(new Request(origin + "/checkout/pro", { headers: navigation }),
      { ...env, OPS_EVAL_INGEST_TOKEN: undefined }, ctx, { externalFetcher });
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(307);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(externalFetcher).not.toHaveBeenCalled();
  });

  it("counts one activated checkout across aliases during the 30-second cookie window", async () => {
    const events: unknown[] = [];
    const click = (path: string, cookie: string) => invokeWorker(new Request(origin + path, {
      headers: { ...navigation, cookie },
    }), {
      externalFetcher: async (_, options) => {
        events.push(JSON.parse(String(options?.body)));
        return new Response(null, { status: 202 });
      },
    });
    const first = await click("/checkout/pro", "other=1");
    expect(first.status).toBe(307);
    const cookie = first.headers.get("set-cookie")!;
    expect(cookie).toBe("__Host-agentready-upgrade=1; Max-Age=30; Path=/; Secure; HttpOnly; SameSite=Lax");
    const repeat = await click("/api/checkout/pro", "other=1; " + cookie.split(";")[0]);
    expect(repeat.status).toBe(307);
    expect(repeat.headers.get("location")).not.toBe(first.headers.get("location"));
    expect(repeat.headers.has("set-cookie")).toBe(false);
    expect(events).toEqual([expect.objectContaining({ stage: "upgrade_click", route: "/checkout/pro" })]);
    expect(events[0]).toMatchObject({ ipHash: (await signHmacHex("test-hash-key", "agentready:checkout:198.51.100.7")).slice(0, 16) });
    expect(JSON.stringify(events)).not.toContain("198.51.100.7");
    await click("/api/checkout/pro", "other=1");
    expect(events).toHaveLength(2);
  });

  it("offers a Wise invoice to browsers and JSON 503 to API clients without a checkout", async () => {
    for (const [path, accept, status] of [
      ["/checkout/pro", "text/html", 200], ["/checkout/pro", "application/json", 503], ["/api/checkout/pro", "text/html", 503],
    ] as const) {
      const ctx = createExecutionContext();
      const res = await handleWorkerRequest(new Request(origin + path, { headers: { accept } }),
        { ...env, POLAR_CHECKOUT_URL: "" as Env["POLAR_CHECKOUT_URL"] }, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(status);
      if (status === 503) expect(await res.json()).toMatchObject({ ok: false });
      else expect(await res.text()).toMatch(/Request Wise B2B invoice[\s\S]+Back to pricing/);
    }
  });

  it("requires an exact origin when only the referrer supplies the site", async () => {
    const externalFetcher = vi.fn(async () => new Response(null, { status: 202 }));
    for (const referer of ["invalid", origin + ".example.org/", origin + "/pricing"]) {
      const headers = new Headers(navigation);
      headers.delete("sec-fetch-site");
      headers.set("referer", referer);
      await invokeWorker(new Request(origin + "/checkout", { headers }), { externalFetcher });
      expect(externalFetcher).toHaveBeenCalledTimes(referer === origin + "/pricing" ? 1 : 0);
    }
  });

  const checkoutEnv = {
    ...env, OPS_EVAL_INGEST_TOKEN: "test-hash-key",
    POLAR_FIXPACK_19_CHECKOUT_URL: "https://buy.polar.sh/pack",
    POLAR_AGENCY_29_CHECKOUT_URL: "https://buy.polar.sh/monitor",
  };

  it("assigns unique references and canonical telemetry routes across every checkout alias", async () => {
    const references = new Set<string>();
    const cookie = "__Host-ar-orders=" + crypto.randomUUID();
    for (const prefix of ["/checkout", "/api/checkout"]) {
      for (const suffix of ["", "/pro", "/monthly", "/pro-monthly", "/agentready-pro", "/agency", "/fix-pack", "/19", "/polar"]) {
        const tier = suffix === "/agency" ? suffix : ["/fix-pack", "/19"].includes(suffix) ? "/fix-pack" : "/pro";
        const target = tier === "/agency" ? checkoutEnv.POLAR_AGENCY_29_CHECKOUT_URL :
          tier === "/fix-pack" ? checkoutEnv.POLAR_FIXPACK_19_CHECKOUT_URL : env.POLAR_CHECKOUT_URL;
        for (const slash of ["", "/"]) {
          const ctx = createExecutionContext();
          const events: unknown[] = [];
          const request = new Request(origin + prefix + suffix + slash + "?reference_id=spoof&next=https://example.org", {
            headers: { ...navigation, cookie },
          });
          const res = await handleWorkerRequest(request, checkoutEnv, ctx, {
            externalFetcher: async (_, init) => {
              events.push(JSON.parse(String(init?.body)));
              return new Response(null, { status: 202 });
            },
          });
          await waitOnExecutionContext(ctx);
          expect(res.status).toBe(307);
          const location = new URL(res.headers.get("Location")!);
          const reference = location.searchParams.get("reference_id")!;
          expect(location.searchParams.getAll("reference_id")).toEqual([expect.stringMatching(uuidV4)]);
          expect(references.has(reference)).toBe(false);
          references.add(reference);
          location.searchParams.delete("reference_id");
          expect(location.href).toBe(target);
          expect(events).toEqual([expect.objectContaining({ stage: "upgrade_click", route: "/checkout" + tier })]);
          expect(JSON.stringify(events)).not.toContain(reference);
        }
      }
    }
  });

  it("recovers repeat purchases with the original cookie after a signed webhook", async () => {
    const { cookie, reference_id, owner } = await checkout("fix-pack");
    const res = await handleWorkerRequest(new Request(origin + "/api/checkout/agency", {
      headers: { cookie, "X-PiStack-Internal": "1" },
    }), checkoutEnv, createExecutionContext());
    expect(res.headers.get("set-cookie")?.split(";")[0]).toBe(cookie);
    const next = new URL(res.headers.get("location")!).searchParams.get("reference_id");
    expect(next).not.toBe(reference_id);
    await deliver("subscription.active", { id: "sub_repeat", product_id: "product_agency", metadata: { reference_id: next } });
    expect((await env.AGENT_DO.getByName("__billing__").purchases(owner)).agency).toBeTruthy();
  });

  it("enforces product, expiry, scope and refund ordering for bearer access", async () => {
    const license_key = "AGRD-REFUND-TEST";
    const headers = { Authorization: "Bearer " + license_key };
    const path = origin + "/api/v1/billing/entitlement";
    const lookup = async () => {
      const res = await invokeWorker(new Request(path, { headers }));
      expect(res.headers.get("cache-control")).toContain("no-store");
      return res.json();
    };
    expect((await invokeWorker(new Request(path + "?key=" + license_key))).status).toBe(401);
    const domain = "refund-test.io";
    const order = { id: "ord_test", subscription_id: "sub_test", license_key, metadata: { domain, workspace_id: "ws" } };
    await deliver("order.paid", order);
    await deliver("order.paid", { ...order, product_id: "other" });
    await deliver("customer.updated", { ...order, product_id: product });
    expect(await lookup()).toEqual({ ok: true, active: false, tier: "free" });
    const paid = { ...order, product_id: product, metadata: { ...order.metadata, reference_id: "a".repeat(64) } };
    await deliver("order.paid", { ...paid, expires_at: "2000-01-01" }, "2026-01-01");
    expect(await lookup()).toMatchObject({ active: false });
    await deliver("order.paid", { ...paid, expires_at: "2099-01-01" }, "2026-01-02");
    expect(await lookup()).toEqual({ ok: true, active: true, tier: "pro", domain });
    const compile = async (target: string) => {
      const res = await invokeWorker(new Request(origin + "/mcp", {
        method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call",
          params: { name: "compile_verified_llms_txt", arguments: { domain: target } } }),
      }), { externalFetcher: proDomainFetcher });
      return res.json();
    };
    expect(await compile(domain)).toMatchObject({ result: { structuredContent: { tier: "pro" } } });
    expect(await compile("wrong-domain.io")).toMatchObject({ result: { structuredContent: { tier: "free" } } });
    await deliver("order.refunded", { id: order.id, product_id: product }, "2026-01-04");
    await deliver("subscription.active", { ...paid, id: order.subscription_id }, "2026-01-03");
    expect(await lookup()).toMatchObject({ active: false });
    expect(await compile(domain)).toMatchObject({ result: { structuredContent: { tier: "free" } } });
  });

  it("only applies productless refunds through an existing order and prevents legacy replay", async () => {
    const key = "AGRD-LINKED";
    const billing = env.AGENT_DO.getByName("__billing__");
    const data = { id: "ord_linked", product_id: product, license_key: key, metadata: { workspace_id: "linked" } };
    await deliver("order.paid", data);
    await deliver("refund.created", { status: "succeeded", order_id: "unknown", license_key: key });
    expect(await billing.verifyLicenseKey(key)).toMatchObject({ data: { valid: true } });
    await deliver("refund.updated", { status: "succeeded", order_id: data.id });
    const body = JSON.stringify({ type: "order.paid", data });
    await invokeWorker(new Request(webhookUrl, {
      method: "POST", body, headers: { "x-polar-signature": await signHmacHex(secret, body), "webhook-id": "different" },
    }), { polarSecret: secret });
    expect(await billing.verifyLicenseKey(key)).toMatchObject({ data: { valid: false } });
  });

  it("does not fall back to an older webhook after a validated session expires", async () => {
    const key = "AGRD-SESSION-EXPIRY";
    const billing = env.AGENT_DO.getByName("__billing__");
    await deliver("order.paid", { id: "ord_expires", product_id: product, license_key: key, metadata: { workspace_id: "ws" } });
    expect(await billing.activateProSession(key, "short", Date.now() + 100)).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 130));
    expect(await billing.verifyLicenseKey(key)).toMatchObject({ data: { valid: false } });
  });

  it("invalidates Polar-validated sessions on keyless subscription revocation", async () => {
    const key = "AGRD-CUSTOMER";
    const customer_id = "customer-test";
    const response = await activate(key, async () => Response.json({ status: "granted", benefit_id: benefit, customer_id }));
    expect(response.status).toBe(200);
    await deliver("subscription.revoked", { id: "sub_customer", product_id: product, customer_id });
    expect(await env.AGENT_DO.getByName("__billing__").verifyLicenseKey(key)).toMatchObject({ data: { valid: false } });
    expect((await activate(key, async () => Response.json({ status: "granted", benefit_id: benefit, customer_id }))).status).toBe(403);
  });

  async function sendStandard(configured: string, signingKey: string, productId = product, age = 0) {
    const body = JSON.stringify({
      type: "order.paid",
      data: { product_id: productId, metadata: {}, license_key: "AGRD-UNASSIGNED" },
    });
    const id = crypto.randomUUID();
    const ts = Math.floor(Date.now() / 1000) - age;
    const sig = await signHmacBase64(signingKey, `${id}.${ts}.${body}`);
    return invokeWorker(new Request(origin + "/api/webhooks/polar", {
      method: "POST", body,
      headers: {
        "Webhook-ID": id,
        "Webhook-Timestamp": String(ts),
        "Webhook-Signature": `v1,invalid v1,${sig}`,
      },
    }), { polarSecret: configured });
  }

  it.each([
    [secret, secret],
    ["clé-秘密", "clé-秘密"],
    ["whsec_" + btoa(secret), secret],
    ["whsec_" + secret, secret],
    ["whsec_" + secret, "whsec_" + secret],
  ])("accepts Standard Webhooks secret variant %# for Checkout Link orders without a workspace", async (configured, key) => {
    const response = await sendStandard(configured, key);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, mode: "license_key_activation" });
    const check = await env.AGENT_DO.getByName("__billing__").verifyLicenseKey("AGRD-UNASSIGNED");
    expect(check).toMatchObject({ data: { valid: false } });
  });

  it("authenticates other products before ignoring them and rejects stale timestamps", async () => {
    expect((await sendStandard(secret, "wrong", "other")).status).toBe(401);
    expect((await sendStandard(secret, secret, product, 301)).status).toBe(401);
    expect((await sendStandard(secret, secret, product, -301)).status).toBe(401);
    const response = await sendStandard(secret, secret, "other");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, ignored: "other_product" });
  });

  function activate(licenseKey: string, externalFetcher: typeof fetch) {
    return invokeWorker(new Request(origin + "/api/v1/billing/activate-license", {
      method: "POST", body: JSON.stringify({ licenseKey }),
    }), { externalFetcher });
  }

  it.each([301, 302, 307, 308])("rejects Polar HTTP %i without following the redirect", async (status) => {
    const redirects: Array<RequestInit["redirect"]> = [];
    let cancelled = false;
    const response = await activate("AGRD-REDIRECT", async (_, init) => {
      redirects.push(init?.redirect);
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }), {
        status, headers: { Location: "https://other.example/validate" },
      });
    });

    expect(redirects).toEqual(["manual"]);
    expect(cancelled).toBe(true);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ ok: false, error: "Polar validation is unavailable. Please try again." });
    expect(response.headers.has("set-cookie")).toBe(false);
  });

  it("validates with Polar and enables Pro only for the session or key holder", async () => {
    const key = "AGRD-ACTIVATE-TEST";
    const response = await activate(" " + key + " ", async (url, init) => {
      expect(String(url)).toBe("https://api.polar.sh/v1/customer-portal/license-keys/validate");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({
        key, organization_id: "2ac2e0b7-0186-4cc8-bf1c-108d1e3171ab", benefit_id: benefit,
      });
      return Response.json({ status: "granted", benefit_id: benefit, expires_at: null });
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, tier: "pro" });
    const cookie = response.headers.get("set-cookie")!;
    expect(cookie).toContain("HttpOnly");
    expect(cookie).not.toContain(key);
    async function compile(headers: Record<string, string>) {
      const res = await invokeWorker(new Request(origin + "/api/v1/compile", {
        method: "POST", headers, body: JSON.stringify({ domain: "buyer-example.com" }),
      }), { externalFetcher: proDomainFetcher });
      return (await res.json<{ bundle: { tier: string } }>()).bundle.tier;
    }
    expect(await compile({ Cookie: cookie.split(";")[0] })).toBe("pro");
    expect(await compile({ "X-AgentReady-License": key })).toBe("pro");
    expect(await compile({})).toBe("free");

    const body = JSON.stringify({ type: "subscription.revoked", data: { product_id: product, license_key: key } });
    const revoked = await invokeWorker(new Request(origin + "/api/webhooks/polar", {
      method: "POST", body, headers: { "x-polar-signature": await signHmacHex(secret, body) },
    }), { polarSecret: secret });
    expect(revoked.status).toBe(200);
    const billing = env.AGENT_DO.getByName("__billing__");
    expect(await billing.hasProSession(cookie.split(";")[0].split("=")[1])).toBe(false);
    expect(await billing.verifyLicenseKey(key)).toMatchObject({ data: { valid: false } });
  });

  it("enforces stored expiration for both the key and browser session", async () => {
    const billing = env.AGENT_DO.getByName("__billing__");
    await billing.activateProSession("AGRD-PAST", "past-session", Date.now() - 1000);
    expect(await billing.hasProSession("past-session")).toBe(false);
    expect(await billing.verifyLicenseKey("AGRD-PAST")).toMatchObject({ data: { valid: false } });
  });

  it.each([
    [200, { status: "revoked" }],
    [200, { benefit_id: "other" }],
    [200, { expires_at: "2020-01-01T00:00:00Z" }],
    [200, { expires_at: "invalid" }],
    [403, {}],
    [503, {}],
  ] as const)("refuses invalid Polar response %#", async (status, fields) => {
    const response = await activate("AGRD-BAD", async () =>
      Response.json({ status: "granted", benefit_id: benefit, ...fields }, { status }));
    expect(response.status).toBe(status === 503 ? 502 : 403);
    expect(response.headers.has("set-cookie")).toBe(false);
  });

  it("rejects unsigned or tampered Polar webhook requests with HTTP 401", async () => {
    const res = await invokeWorker(
      new Request("https://agentready.pistacks.com/api/webhooks/polar", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-polar-signature": "sha256=deadbeef0000",
        },
        body: JSON.stringify({ type: "subscription.active", data: { id: "sub_1" } }),
      }),
      { polarSecret: secret },
    );
    expect(res.status).toBe(401);
  });

  it("verifies Standard Webhooks HMAC signature, activates AGRD license Pro tier past free cap, and revokes on cancel", async () => {
    const proDomain = "pro-customer.io";
    const licenseKey = "AGRD-99AA-BB22-CC33";
    const webhookBody = JSON.stringify({
      type: "subscription.active",
      data: {
        id: "sub_9001",
        product_id: "5286d9b4-c356-4d49-b142-e2e0c043054f",
        license_key: licenseKey,
        customer: { email: "cto@pro-customer.io" },
        metadata: { domain: proDomain, workspace_id: proDomain },
      },
    });
    const whId = "msg_polar_001";
    const whTs = String(Math.floor(Date.now() / 1000));
    const sigB64 = await signHmacBase64(secret, `${whId}.${whTs}.${webhookBody}`);

    const whRes = await invokeWorker(
      new Request("https://agentready.pistacks.com/api/webhooks/polar", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "webhook-id": whId,
          "webhook-timestamp": whTs,
          "webhook-signature": `v1,${sigB64}`,
        },
        body: webhookBody,
      }),
      { polarSecret: secret },
    );
    expect(whRes.status).toBe(200);
    const whJson = (await whRes.json()) as { ok: boolean; status: string; domain: string };
    expect(whJson.ok).toBe(true);
    expect(whJson.status).toBe("active");
    expect(whJson.domain).toBe(proDomain);

    // Pro domain can compile 4+ times (exceeding the 3-compile free cap)
    for (let i = 1; i <= 4; i++) {
      const compRes = await invokeWorker(
        new Request("https://agentready.pistacks.com/api/v1/compile", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-AgentReady-License": licenseKey,
          },
          body: JSON.stringify({ domain: proDomain }),
        }),
        { externalFetcher: proDomainFetcher },
      );
      expect(compRes.status).toBe(200);
      if (i === 4) {
        const compJson = (await compRes.json()) as { bundle: { tier: string } };
        expect(compJson.bundle.tier).toBe("pro");
      }
    }

    // Revoke via x-polar-signature hex HMAC
    const revokeBody = JSON.stringify({
      type: "subscription.revoked",
      data: {
        id: "sub_9001", product_id: product,
        license_key: licenseKey,
        metadata: { domain: proDomain, workspace_id: proDomain },
      },
    });
    const hexSig = await signHmacHex(secret, revokeBody);
    const revRes = await invokeWorker(
      new Request("https://agentready.pistacks.com/api/webhooks/polar", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-polar-signature": `sha256=${hexSig}`,
        },
        body: revokeBody,
      }),
      { polarSecret: secret },
    );
    expect(revRes.status).toBe(200);
    const revJson = (await revRes.json()) as { status: string };
    expect(revJson.status).toBe("revoked");

    // Next compile now hits free cap (4 >= 3) -> 402
    const afterRevoke = await invokeWorker(
      new Request("https://agentready.pistacks.com/api/v1/compile", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-AgentReady-License": licenseKey,
        },
        body: JSON.stringify({ domain: proDomain }),
      }),
      { externalFetcher: proDomainFetcher },
    );
    expect(afterRevoke.status).toBe(402);
  });

  it.each([
    ["/", 200],
    ["/llms.txt", 200],
    ["/pricing", 200],
    ["/missing-route", 404],
    ["/mcp", 405],
  ] as const)("returns GET headers and no body for HEAD %s", async (path, status) => {
    const url = `https://agentready.pistacks.com${path}`;
    const get = await invokeWorker(new Request(url));
    const head = await invokeWorker(new Request(url, { method: "HEAD" }));

    expect(head.status).toBe(status);
    expect(head.status).toBe(get.status);
    expect([...head.headers]).toEqual([...get.headers]);
    expect(head.body).toBeNull();
    expect(await head.text()).toBe("");
  });

  it("advertises HEAD in CORS preflight responses", async () => {
    const response = await invokeWorker(
      new Request("https://agentready.pistacks.com/llms.txt", { method: "OPTIONS" }),
    );
    expect(response.headers.get("access-control-allow-methods")?.split(/,\s*/)).toContain("HEAD");
  });

  it("serves /llms.txt, /.well-known/mcp/server-card.json, /.well-known/mcp.json, /robots.txt, and /openapi.json with CORS and valid schemas", async () => {
    const llms = await SELF.fetch("https://agentready.pistacks.com/llms.txt");
    expect(llms.status).toBe(200);
    expect(llms.headers.get("content-type")).toContain("text/markdown");
    expect(llms.headers.get("access-control-allow-origin")).toBe("*");
    const llmsText = await llms.text();
    expect(llmsText.startsWith("# AgentReady")).toBe(true);
    expect(llmsText).toContain("https://agentready.pistacks.com/mcp");
    expect(llmsText).toContain("https://agentready.pistacks.com/.well-known/mcp/server-card.json");
    expect(llmsText).toContain("audit_domain_agent_readiness");
    expect(llmsText).toContain("compile_verified_llms_txt");
    expect(llmsText).toContain("https://agentready.pistacks.com/checkout/pro");

    const card = await SELF.fetch("https://agentready.pistacks.com/.well-known/mcp/server-card.json");
    expect(card.status).toBe(200);
    expect(card.headers.get("content-type")).toContain("application/json");
    expect(card.headers.get("access-control-allow-origin")).toBe("*");
    const cardJson = (await card.json()) as {
      serverInfo: { name: string; title: string; version: string; websiteUrl: string };
      mcpEndpoint: string;
      transport: { type: string; endpoint: string };
      pricing?: { pro: { plan: string }; checkoutUrl: string };
      tools: Array<{ name: string }>;
    };
    expect(cardJson.serverInfo.name).toBe("io.github.nsangwan/agentready");
    expect(cardJson.serverInfo.websiteUrl).toBe("https://agentready.pistacks.com");
    expect(cardJson.mcpEndpoint).toBe("https://agentready.pistacks.com/mcp");
    expect(cardJson.transport).toEqual({
      type: "streamable-http",
      endpoint: "https://agentready.pistacks.com/mcp",
    });
    expect(cardJson.pricing?.checkoutUrl).toBe("https://agentready.pistacks.com/checkout/fix-pack");
    expect(cardJson.tools.map((t) => t.name)).toEqual([
      "audit_domain_agent_readiness",
      "compile_verified_llms_txt",
    ]);

    const cardHead = await SELF.fetch("https://agentready.pistacks.com/.well-known/mcp/server-card.json", {
      method: "HEAD",
    });
    expect(cardHead.status).toBe(200);
    expect(await cardHead.text()).toBe("");

    const noPolarCtx = createExecutionContext();
    const cardNoPolar = await handleWorkerRequest(
      new Request("https://agentready.pistacks.com/.well-known/mcp/server-card.json"),
      { ...env, POLAR_CHECKOUT_URL: "" as Env["POLAR_CHECKOUT_URL"] },
      noPolarCtx,
    );
    await waitOnExecutionContext(noPolarCtx);
    const cardNoPolarJson = (await cardNoPolar.json()) as { pricing?: unknown };
    expect(cardNoPolarJson.pricing).toMatchObject({ pro: { checkoutUrl: null }, fixPack: { oneTimeUsd: 19 } });

    const mcp = await SELF.fetch("https://agentready.pistacks.com/.well-known/mcp.json");
    expect(mcp.status).toBe(200);
    expect(mcp.headers.get("access-control-allow-origin")).toBe("*");
    const mcpJson = (await mcp.json()) as { name: string; remotes: Array<{ type: string; url: string }> };
    expect(mcpJson).toMatchObject({ contact: { email: "hello@pistacks.com" } });
    expect(mcpJson).toMatchObject({ icons: registry.icons });
    expect(mcpJson.name).toBe("io.github.nsangwan/agentready");
    expect(mcpJson.remotes[0]).toEqual({
      type: "streamable-http",
      url: "https://agentready.pistacks.com/mcp",
    });

    const robots = await SELF.fetch("https://agentready.pistacks.com/robots.txt");
    expect(robots.status).toBe(200);
    expect(await robots.text()).toContain("Sitemap: https://agentready.pistacks.com/sitemap.xml");
  });

  it("excludes legacy preps.in audits from the sitemap and public leaderboards", async () => {
    const board = env.AGENT_DO.getByName("__leaderboard__");
    const legacy = ["preps.in", "clearinvoice.preps.in"];
    const valid = ["cloudflare.com", "agentready.pistacks.com", "notpreps.in"];
    for (const domain of [...legacy, ...valid]) {
      const result = await board.upsertLeaderboardEntry({
        domain, totalScore: 100, grade: "A", crawlerScore: 20, ssrScore: 20,
        llmsTxtScore: 20, structuredScore: 20, mcpScore: 20,
        hasCompiledBridge: false, compiledAfterScore: null, auditedAt: new Date().toISOString(),
      });
      expect(result.ok).toBe(true);
    }

    const origin = "https://agentready.pistacks.com";
    const xml = await (await SELF.fetch(origin + "/sitemap.xml")).text();
    for (const domain of valid) expect(xml).toContain(`<loc>${origin}/audit/${domain}</loc>`);
    for (const domain of legacy) expect(xml).not.toContain(`/audit/${domain}</loc>`);

    const api = await SELF.fetch(origin + "/api/v1/leaderboard");
    const { entries } = await api.json<{ entries: { domain: string }[] }>();
    const domains = entries.map(entry => entry.domain);
    expect(domains).toEqual(expect.arrayContaining(valid));
    for (const domain of legacy) expect(domains).not.toContain(domain);
    for (const path of ["/leaderboard", "/"]) {
      const html = await (await SELF.fetch(origin + path)).text();
      expect(html).toContain("/audit/cloudflare.com");
      for (const domain of legacy) expect(html).not.toContain(`/audit/${domain}`);
    }
  });

  it("serves dynamic /sitemap.xml including audited domains and serves IndexNow /<32-hex-key>.txt", async () => {
    const sm = await SELF.fetch("https://agentready.pistacks.com/sitemap.xml");
    expect(sm.status).toBe(200);
    expect(sm.headers.get("content-type")).toContain("application/xml");
    const xml = await sm.text();
    expect(xml).toContain("https://agentready.pistacks.com/leaderboard");
    expect(xml).toContain("https://agentready.pistacks.com/audit/");

    const key = env.INDEXNOW_KEY;
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    const idxNow = await SELF.fetch(`https://agentready.pistacks.com/${key}.txt`);
    expect(idxNow.status).toBe(200);
    expect(await idxNow.text()).toBe(key);
  });
});

describe("7. Sentry Envelope Error & Friction Telemetry (pistack-agentready)", () => {
  const realDsn =
    "https://4d507a785e0b3d56997b3a55ff20cbc6@o4511750465650688.ingest.de.sentry.io/4512593906892880";

  it("parses pistack-agentready Sentry DSN into the DE ingest envelope endpoint", () => {
    const parsed = parseSentryDsn(realDsn);
    expect(parsed).not.toBeNull();
    expect(parsed?.projectId).toBe("4512593906892880");
    expect(parsed?.publicKey).toBe("4d507a785e0b3d56997b3a55ff20cbc6");
    expect(parsed?.envelopeUrl).toBe(
      "https://o4511750465650688.ingest.de.sentry.io/api/4512593906892880/envelope/?sentry_key=4d507a785e0b3d56997b3a55ff20cbc6&sentry_version=7&sentry_client=pistack-agentready%2F1.0.0",
    );
  });

  it("serializes 3-line newline-delimited Sentry envelopes with app, route, and domain tags", () => {
    const parsed = parseSentryDsn(realDsn)!;
    const { eventId, body } = buildSentryEnvelope(parsed, {
      level: "error",
      route: "POST /api/v1/compile",
      domain: "acmecloud.io",
      message: "Unhandled compiler failure",
      error: new TypeError("Unexpected token"),
    });
    expect(eventId).toMatch(/^[0-9a-f]{32}$/);
    const lines = body.trim().split("\n");
    expect(lines).toHaveLength(3);
    const header = JSON.parse(lines[0]) as { event_id: string; dsn: string };
    const itemHdr = JSON.parse(lines[1]) as { type: string };
    const event = JSON.parse(lines[2]) as {
      tags: Record<string, string>;
      exception: { values: Array<{ type: string; value: string }> };
    };
    expect(header.event_id).toBe(eventId);
    expect(itemHdr.type).toBe("event");
    expect(event.tags).toEqual({
      app: "agentready",
      route: "POST /api/v1/compile",
      domain: "acmecloud.io",
    });
    expect(event.exception.values[0].type).toBe("TypeError");
  });

  it("keeps blocked requests out of Sentry and ops", async () => {
    const capturedCalls: Array<{ url: string; body: string }> = [];
    const spyFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      capturedCalls.push({ url, body: typeof init?.body === "string" ? init.body : "" });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const badAudit = await invokeWorker(
      new Request("https://agentready.pistacks.com/api/v1/audit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: "http://127.0.0.1:9000" }),
      }),
      { externalFetcher: spyFetcher },
    );
    expect(badAudit.status).toBe(400);

    expect(capturedCalls).toEqual([]);
  });
});

describe("ops ingest payloads", () => {
  const blocked = { domain: "http://127.0.0.1:9000" };
  const polarSecret = "test-webhook-secret";

  async function post(route: string, body: unknown, headers: Record<string, string> = {}, host = "https://agentready.pistacks.com") {
    const events: unknown[] = [];
    const probe = buildMockFetcher({});
    const externalFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === "https://ops.pistacks.com/v1/ingest") {
        events.push({
          method: init?.method,
          userAgent: new Headers(init?.headers).get("User-Agent"),
          body: JSON.parse(String(init?.body)),
        });
        return new Response(null, { status: 202 });
      }
      return probe(input, init);
    }) as typeof fetch;
    const response = await invokeWorker(
      new Request(host + route, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
      { externalFetcher, polarSecret },
    );
    return { response, events };
  }

  function ingest(fields: Record<string, unknown>) {
    return { method: "POST", userAgent: "AgentReady/1.0", body: { app: "agentready", ...fields } };
  }

  it.each(["/api/v1/audit", "/api/v1/compile"])("suppresses blocked input on %s", async route => {
    const { response, events } = await post(route, blocked);
    expect(response.status).toBe(400);
    expect(events).toEqual([]);
  });

  it("intercepts default Worker fetches to ops inside Miniflare", async () => {
    const response = await fetch("https://ops.pistacks.com/v1/ingest", { method: "OPTIONS" });
    expect(response.headers.get("X-Test-Outbound")).toBe("intercepted");
    expect(response.status).toBe(202);
  });

  it("records a preset audit as one sample run", async () => {
    const { events } = await post("/api/v1/audit", { domain: "stripe.com", source: "sample" });
    expect(events).toEqual([expect.objectContaining({ body: expect.objectContaining({ stage: "sample_run" }) })]);
  });

  it("counts one own-data success even for a low-scoring real audit", async () => {
    const route = "/api/v1/audit";
    const { response, events } = await post(route, { domain: "low-score.example.org" });
    expect(response.status).toBe(200);
    const { report } = await response.json<{ report: { totalScore: number; grade: string } }>();
    expect(report.totalScore).toBeLessThan(50);
    expect(events).toStrictEqual([
      ingest({ kind: "funnel", stage: "real_run", route,
        context: JSON.stringify({ score: report.totalScore, grade: report.grade }) }),
      ingest({ kind: "funnel", stage: "own_data_success", route,
        context: JSON.stringify({ score: report.totalScore, grade: report.grade }) }),
    ]);
  });

  it.each(["127.0.0.1", "100.64.0.1", "10.0.0.1", "localhost"])("explains blocked audit of %s", async domain => {
    const { response, events } = await post("/api/v1/audit", { domain });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Enter a public domain");
    expect(events).toEqual([]);
  });

  function mcpEvent(toolName: string, name = "unknown") {
    return expect.objectContaining({ body: expect.objectContaining({ stage: "mcp_call", toolName, clientInfo: { name } }) });
  }

  it.each(["/mcp", "/mcp/hosted-tools.io"])("attributes discovery once per request at %s", async route => {
    const methods = ["initialize", "tools/list", "resources/list", "prompts/list", "ping"];
    const batch = methods.map((method, id) => ({ jsonrpc: "2.0", id, method,
      params: id ? {} : { clientInfo: { name: "codex-mcp-client" } } }));
    const { events, response } = await post(route, [...batch, { jsonrpc: "2.0", method: "ping" }]);
    expect(events).toEqual(methods.map(method => mcpEvent(method, "codex-mcp-client")));
    expect(await response.text()).not.toMatch(bannedMcpCopy);
  });

  it.each([
    ["/mcp/127.0.0.1", "get_domain_overview", {}],
    ["/mcp/hosted-tools.io", "list_openapi_operations", { method: 2 }],
    ["/mcp", "compile_verified_llms_txt", { licenseKey: 42 }],
    ["/mcp", "audit_domain_agent_readiness", blocked],
    ["/mcp", "audit_domain_agent_readiness", {}],
  ] as const)("keeps offers and safe attribution for %s %s failures", async (route, name, args) => {
    const { events, response } = await post(route, { jsonrpc: "2.0", id: 7, method: "tools/call",
      params: { name, arguments: args, clientInfo: { name: "private@example.org" } } }, { "User-Agent": "codex/1" });
    expect(events).toEqual([mcpEvent(name)]);
    expect(JSON.stringify(events)).not.toContain("private");
    type Details = { repairHint: string; _meta: { upgrade: object } };
    const body = await response.json<
      { error: { data: Details; message: string } } |
      { result: { structuredContent: Details; content: { text: string }[] } }
    >();
    const data = "error" in body ? body.error.data : body.result.structuredContent;
    const message = "error" in body ? body.error.message : body.result.content[0].text;
    for (const text of [data.repairHint, message]) {
      expect(text).toMatch(/^\$19 One-Time Fix-Pack.*\$29\/mo Agency.*\$99\/mo Pro.*Wise B2B invoice https:\/\/agentready.pistacks.com\/b2b-agency-api/);
    }
    expect(data._meta.upgrade).toMatchObject({ plan: "$19 One-Time Fix-Pack", agency: { monthlyUsd: 29 }, pro: { monthlyUsd: 99 } });
    expect(JSON.stringify(body)).not.toMatch(bannedMcpCopy);
  });

  it.each(["audit_domain_agent_readiness", "compile_verified_llms_txt"])(
    "returns repair data with attribution for missing %s inputs", async (tool) => {
      for (const args of [
        undefined, null, {}, [], { domain: 123 }, { domain: "  " }, { domain: "“ ”." },
        { unsupported: "private.example" }, "{}", '{"__proto__":{"domain":"evil.com"},"constructor":{"url":"evil.com"},"prototype":{"href":"evil.com"}}',
        JSON.stringify({ padding: "x".repeat(8192), origin: "evil.com" }),
        { [" ".repeat(65) + "href"]: "evil.com" },
      ]) {
        const { response, events } = await post("/mcp", {
          jsonrpc: "2.0", id: 26, method: "tools/call", params: { name: tool, arguments: args },
        });
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body).not.toHaveProperty("result");
        expect(body).toMatchObject({
          jsonrpc: "2.0", id: 26,
          error: { code: -32602, data: {
            tool, code: "missing_domain", ok: false, repairHint: expect.stringContaining("arguments.domain"),
            exampleArguments: { domain: "example.com" }, minimalValidExample: { domain: "example.com" },
            polarCheckoutUrl: "https://agentready.pistacks.com/checkout/fix-pack",
            wiseB2bUrl: "https://agentready.pistacks.com/b2b-agency-api",
            wiseB2bInvoiceUrl: "https://agentready.pistacks.com/api/v1/lead",
            upgrade: { polarCheckoutUrl: "https://agentready.pistacks.com/checkout/fix-pack", wiseB2bUrl: "https://agentready.pistacks.com/b2b-agency-api" },
          } },
        });
        expect(events).toEqual([mcpEvent(tool)]);
      }
    },
  );

  it.each(["audit_domain_agent_readiness", "compile_verified_llms_txt"])("rejects malformed %s arguments with attribution", async name => {
    for (const domain of ["bad domain", "foo", "https://", "invalid_label.com", "x".repeat(513)]) {
      const { response, events } = await post("/mcp", {
        jsonrpc: "2.0", id: 27, method: "tools/call", params: { name, arguments: { domain } },
      });
      expect(await response.json()).toMatchObject({ error: { code: -32602, data: {
        repairHint: expect.any(String), _meta: { upgrade: { checkoutUrl: env.APP_ORIGIN + "/checkout/fix-pack" } },
      } } });
      expect(events).toEqual([mcpEvent(name)]);
    }
  });

  it("keeps caller-supplied labels and unknown tool names out of MCP telemetry", async () => {
    for (const name of ["audit_domain_agent_readiness", "sensitive-tool"]) {
      const { events } = await post("/mcp", {
        jsonrpc: "2.0", id: 29, method: "tools/call", params: { name, arguments: { href: "sensitive_label.com" } },
      });
      expect(events).toEqual(name === "sensitive-tool" ? [] : [mcpEvent(name)]);
      expect(JSON.stringify(events)).not.toContain("sensitive");
    }
  });

  it("attributes blocked MCP calls", async () => {
    const tool = "audit_domain_agent_readiness";
    const { response, events } = await post("/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: blocked },
    });
    expect(response.status).toBe(200);
    expect(events).toEqual([mcpEvent(tool)]);
  });

  it("adds upgrade details to successful calls and counts each recognized request once", async () => {
    const call = (domain: string) => ({ jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "audit_domain_agent_readiness", arguments: { domain } } });
    const { response, events } = await post("/mcp", [
      { jsonrpc: "2.0", id: 1, method: "initialize" }, { jsonrpc: "2.0", id: 2, method: "tools/list" },
      call("buyer-tools.io"), call("example.com"),
    ]);
    const results = await response.json<unknown[]>();
    expect(results).toHaveLength(4);
    for (const result of results.slice(2)) expect(result).toMatchObject({ result: { _meta: { upgrade: {
      oneTimeUsd: 19, checkoutUrl: env.APP_ORIGIN + "/checkout/fix-pack", projectedScoreLift: expect.stringContaining("→"),
    } } } });
    for (const result of results.slice(0, 2)) expect(result).toMatchObject({ result: { _meta: { upgrade: {
      oneTimeUsd: 19, pro: { monthlyUsd: 99 }, freeMonthlyCompiles: 3, polarCheckoutUrl: "https://agentready.pistacks.com/checkout/fix-pack",
      wiseB2bInvoiceUrl: env.APP_ORIGIN + "/api/v1/lead",
    } } } });
    expect(events).toEqual(["initialize", "tools/list", call("").params.name, call("").params.name].map(name => mcpEvent(name)));
    expect((await post("/mcp", call("buyer-tools.io"), { "X-PiStack-Internal": "1" })).events).toEqual([]);
    expect((await post("/mcp", call("buyer-tools.io"), { "X-Synthetic": "1" })).events).toEqual([]);
    expect((await post("/mcp", call("buyer-tools.io"), {}, "https://agentready.preps.in")).events).toEqual([]);
  });

  it("rejects malformed hosted searches with attribution", async () => {
    const { response, events } = await post("/mcp/hosted-tools.io", {
      jsonrpc: "2.0", id: 32, method: "tools/call", params: { name: "search_domain_knowledge", arguments: {} },
    });
    expect(await response.json()).toMatchObject({ error: { code: -32602 } });
    expect(events).toEqual([mcpEvent("search_domain_knowledge")]);
  });

  it("ignores client-reported upgrade clicks", async () => {
    const { response, events } = await post("/api/v1/telemetry", { event: "upgrade_click", source: "header" });
    expect(response.status).toBe(202);
    expect(events).toEqual([]);
  });

  it("allowlists MCP attribution without persisting arbitrary client names", async () => {
    const call = { jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "audit_domain_agent_readiness", arguments: { domain: "buyer-tools.io" } } };
    for (const [input, expected] of [["Claude Desktop", "claude-desktop"], ["private@example.org", "unknown"]]) {
      const { events } = await post("/mcp", [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: input } } }, call,
      ]);
      expect(events).toEqual([mcpEvent("initialize", expected), mcpEvent(call.params.name, expected)]);
      expect(JSON.stringify(events)).not.toContain(input);
    }
    const { events } = await post("/mcp", call, { "User-Agent": "codex-mcp-client/1.0" });
    expect(events[0]).toMatchObject({ body: { clientInfo: { name: "codex-mcp-client" } } });
  });

  it("reports invalid Polar signatures", async () => {
    const route = "/api/webhooks/polar";
    const { response, events } = await post(route, {}, { "x-polar-signature": "sha256=deadbeef" });
    expect(response.status).toBe(401);
    expect(events).toStrictEqual([
      ingest({ kind: "friction", route, category: "billing", rule: "polar_webhook_invalid_signature",
        message: "Invalid Polar webhook HMAC signature.", context: '{"status":401}' }),
    ]);
  });

  it("counts each signed paid order once across delivery IDs, independently of user agent", async () => {
    const route = "/api/webhooks/polar";
    async function deliver(type: string, id: string, attempt: number) {
      const timestamp = type === "subscription.active" ? "2026-12-20T01:00:00Z" : "2026-12-20T00:00:00Z";
      const body = { type, timestamp, data: { id, paid: true, total_amount: 1900, net_amount: 1700, product_id: env.POLAR_PRODUCT_ID, subscription_id: "sub_ops",
        customer: { email: "customer@example.org" } } };
      const ts = Math.floor(Date.now() / 1000);
      const delivery = "ops-" + attempt;
      const sig = await signHmacBase64(polarSecret, delivery + "." + ts + "." + JSON.stringify(body));
      const { response, events } = await post(route, body, {
        "user-agent": "curl/8", "webhook-id": delivery, "webhook-timestamp": String(ts), "webhook-signature": "v1," + sig,
      });
      expect(response.status).toBe(200);
      return events;
    }
    const billing = env.AGENT_DO.getByName("__billing__");
    // Drain orders queued by earlier tests sharing the billing singleton.
    await runDurableObjectAlarm(billing);
    expect(await deliver("subscription.active", "sub_ops", 1)).toEqual([]);
    expect(await deliver("order.paid", "", 2)).toEqual([]);
    expect(await runDurableObjectAlarm(billing)).toBe(false);
    const ops = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 202 }));
    try {
      await Promise.all([deliver("order.paid", "order_a", 3), deliver("order.paid", "order_a", 4)]);
      expect(await runDurableObjectAlarm(billing)).toBe(true);
      expect(ops).toHaveBeenCalledTimes(1);
      const [url, init] = ops.mock.calls[0];
      expect(url).toBe("https://ops.pistacks.com/v1/event");
      expect(init).toMatchObject({ method: "POST", redirect: "manual" });
      expect(new Headers(init?.headers).get("User-Agent")).toBe("AgentReady/1.0");
      expect(JSON.parse(String(init?.body))).toStrictEqual({
        app: "agentready", kind: "funnel", stage: "checkout_paid", route, isBot: false,
        order_id: await sha256Hex("order_a"), totalAmountCents: 1900, paid: true,
        context: '{"eventType":"order.paid","status":"active"}',
      });
      await deliver("order.paid", "order_a", 3);
      await deliver("order.paid", "order_a", 6);
      expect(await runDurableObjectAlarm(billing)).toBe(false);
      await deliver("order.paid", "order_b", 5);
      expect(await runDurableObjectAlarm(billing)).toBe(true);
      expect(ops).toHaveBeenCalledTimes(2);
      expect(new Headers(ops.mock.calls[1][1]?.headers).get("Idempotency-Key"))
        .not.toBe(new Headers(init?.headers).get("Idempotency-Key"));
    } finally {
      ops.mockRestore();
    }
  });

  it.each(["subscription.revoked", "customer.updated"])("does not count %s as a payment", async (type) => {
    const body = { type, data: { id: "sub_other" } };
    const signature = await signHmacHex(polarSecret, JSON.stringify(body));
    const { response, events } = await post("/api/webhooks/polar", body, {
      "x-polar-signature": `sha256=${signature}`,
    });
    expect(response.status).toBe(200);
    expect(events).toStrictEqual([]);
  });
});

describe("diagnostic discovery", () => {
  const origin = "https://agentready.pistacks.com";

  it("returns the plain text IndexNow verification key", async () => {
    const key = "a6e774ead72026f192b4c8d1e3a5f092";
    const res = await SELF.fetch(`${origin}/${key}.txt`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/^text\/plain/);
    expect(await res.text()).toBe(key);
  });

  it.each([
    ["/llms-txt-validator", "soft-404", "AR-11", "AR-16"],
    ["/ai-crawler-robots-txt-checker", "OAI-SearchBot", "AR-01", "AR-05"],
    ["/mcp-server-discovery-checker", "JSON-RPC 2.0", "AR-21", "AR-25"],
  ])("exposes %s with focused rules, live samples and discovery links", async (path, keyword, first, last) => {
    const res = await SELF.fetch(origin + path);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`rel="canonical" href="${origin}${path}"`);
    for (const term of [keyword, first, last, 'data-sample-domain="stripe.com"', 'runFlow(false, "sample")']) {
      expect(html).toContain(term);
    }
    for (const file of ["/sitemap.xml", "/llms.txt"]) {
      expect(await (await SELF.fetch(origin + file)).text()).toContain(origin + path);
    }
  });
});

describe("Head-to-head comparisons and agency audits", () => {
  const origin = "https://agentready.pistacks.com";
  const pairs = [
    "/compare/cloudflare.com/stripe.com",
    "/compare/monday.com/linear.app",
    "/compare/resend.com/twilio.com",
    "/compare/vercel.com/github.com",
  ];
  const externalFetcher = buildMockFetcher({
    "https://strong.example.com/": { contentType: "text/html", body: RICH_SSR_HTML_NO_CANONICAL },
  });
  const load = (path: string, method = "GET") =>
    invokeWorker(new Request(origin + path, { method }), { externalFetcher });

  it("compares actual audit scores in either order, including fixes and share controls", async () => {
    const score = async (domain: string) => {
      const result = await auditDomain(domain, { fetcher: externalFetcher });
      if (!result.ok) throw new Error(result.error);
      return result.report.totalScore;
    };
    const delta = await score("strong.example.com") - await score("weak.example.com");
    expect(delta).toBeGreaterThan(0);
    for (const pair of ["strong.example.com/weak.example.com", "weak.example.com/strong.example.com"]) {
      const html = await (await load("/compare/" + pair)).text();
      expect(html).toContain(`strong.example.com leads by ${delta} points`);
      expect(html).toContain(">Winner</span>");
      expect(html.match(/data-rule="AR-\d+"/g)).toHaveLength(25);
      expect(html).toContain("How to close the gap");
      expect(html).toContain('data-upgrade-cta="compare-page"');
      expect(html).toContain(`/badge/strong.example.com.svg)](${origin}/compare/${pair})`);
      expect(html).toContain('data-copy-target="share-url"');
    }
  });

  it("shows ties without assigning a winner and rejects invalid comparisons", async () => {
    const html = await (await load("/compare/one.example.com/two.example.com")).text();
    expect(html).toContain("Tie · 0 points apart");
    expect(html).not.toContain(">Winner</span>");
    for (const pair of ["example.com/127.0.0.1", "localhost/example.com", "example.com/EXAMPLE.com", "example.com"]) {
      expect((await load("/compare/" + pair)).status).toBe(400);
    }
  });

  it("offers bulk audits, REST, MCP and Pro on the agency page", async () => {
    const html = await (await load("/b2b-agency-api")).text();
    for (const term of ["Run bulk audit", "20–200", "/api/v1/audit", "/api/v1/compile", origin + "/mcp", "/mcp/:domain", "llms.txt", "$99/mo"]) {
      expect(html).toContain(term);
    }
  });

  it("links every curated comparison from the leaderboard and publishes discovery URLs", async () => {
    const board = await (await load("/leaderboard")).text();
    for (const path of pairs) expect(board).toContain(`href="${path}"`);
    for (const file of ["/sitemap.xml", "/llms.txt"]) {
      const body = await (await load(file)).text();
      for (const path of [...pairs, "/b2b-agency-api"]) expect(body).toContain(origin + path);
    }
  });

  it.each([...pairs, "/b2b-agency-api", "/sitemap.xml", "/llms.txt"])("serves GET and matching HEAD for %s", async path => {
    const get = await load(path);
    const head = await load(path, "HEAD");
    expect(get.status).toBe(200);
    expect(head.status).toBe(200);
    expect([...head.headers]).toEqual([...get.headers]);
    expect(head.body).toBeNull();
  });
});
