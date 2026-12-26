import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildProductionKitZip, buildWorkspaceArtifacts, DOSSIER_CSP, serializeJsonLdSafe } from "../src/artifacts";
import { handleWorkerRequest } from "../src/index";
import { parseOpenApiDocument } from "../src/openapi";
import { buildNonDestructiveRobotsPatch, isBotAllowedPath, normalizeRobotsPath, parseRobotsTxt } from "../src/robots";
import { extractZipSafely } from "../src/upload";
import { auditDomain, evaluateDomainResources, fetchDomainResources } from "../src/verifier";
import { buildAuditWorkbookXlsx } from "../src/xlsx";

function mockFetcher(
  routes: Record<string, { status?: number; contentType?: string; headers?: Record<string, string>; body?: string }>,
): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(urlStr);
    const route = routes[`${u.origin}${u.pathname}`] ?? routes[u.pathname] ?? { status: 404, contentType: "text/plain", body: "Not Found" };
    const headers = new Headers(route.headers ?? {});
    if (route.contentType && !headers.has("Content-Type")) headers.set("Content-Type", route.contentType);
    return new Response(route.body ?? "", { status: route.status ?? 200, headers });
  }) as typeof fetch;
}

describe("Pillar 1: RFC 9309 robots.txt, OpenAPI YAML, Sitemap Index & Diagnostics", () => {
  it("handles UTF-8 BOM, wildcards, $ end-anchors, and RFC 9309 §2.2.2 percent-encoding", () => {
    expect(normalizeRobotsPath("/%7Edocs/%2Fprivate")).toBe("/~docs/%2Fprivate");
    const raw = "\uFEFFUser-agent: *\nDisallow: /admin/\nDisallow: /search?*\nAllow: /admin/public$\n";
    const parsed = parseRobotsTxt(raw);
    expect(isBotAllowedPath(parsed, "GPTBot", "/admin/secret")).toBe(false);
    expect(isBotAllowedPath(parsed, "GPTBot", "/admin/public")).toBe(true);
    expect(isBotAllowedPath(parsed, "GPTBot", "/admin/public/extra")).toBe(false);
    expect(isBotAllowedPath(parsed, "GPTBot", "/search?q=test")).toBe(false);
    expect(isBotAllowedPath(parsed, "GPTBot", "/docs")).toBe(true);
  });

  it("non-destructively merges robots.txt inheriting wildcard Disallow & Allow only for new bot groups", () => {
    const original = [
      "User-agent: *",
      "Disallow: /admin/",
      "Disallow: /checkout/",
      "Allow: /admin/status",
      "",
      "User-agent: GPTBot",
      "Disallow: /",
      "",
    ].join("\n");

    const res = buildNonDestructiveRobotsPatch({
      originUrl: "https://acme.example",
      robotsResource: {
        path: "/robots.txt",
        url: "https://acme.example/robots.txt",
        ok: true,
        status: 200,
        contentType: "text/plain",
        corsOrigin: null,
        body: original,
        byteLength: original.length,
        truncated: false,
        durationMs: 10,
      },
    });

    expect(res.mode).toBe("merged");
    expect(res.preservedDisallows).toContain("/admin/");
    expect(res.preservedDisallows).toContain("/checkout/");
    const merged = parseRobotsTxt(res.robotsTxt);
    // ClaudeBot was newly added -> must inherit /admin/ & /checkout/ Disallow AND /admin/status Allow!
    expect(isBotAllowedPath(merged, "ClaudeBot", "/")).toBe(true);
    expect(isBotAllowedPath(merged, "ClaudeBot", "/admin/secret")).toBe(false);
    expect(isBotAllowedPath(merged, "ClaudeBot", "/checkout/cart")).toBe(false);
    expect(isBotAllowedPath(merged, "ClaudeBot", "/admin/status")).toBe(true);
    expect(res.unifiedDiff).toContain("--- a/robots.txt");
    expect(res.unifiedDiff).toContain("+++ b/robots.txt");
  });

  it("refuses auto-replacement when original robots.txt is truncated", () => {
    const res = buildNonDestructiveRobotsPatch({
      originUrl: "https://acme.example",
      robotsResource: {
        path: "/robots.txt",
        url: "https://acme.example/robots.txt",
        ok: true,
        status: 200,
        contentType: "text/plain",
        corsOrigin: null,
        body: "User-agent: *\nDisallow: /secret/",
        byteLength: 256000,
        truncated: true,
        durationMs: 10,
      },
    });
    expect(res.mode).toBe("manual-review");
    expect(res.warnings[0]).toContain("manual-review");
  });

  it("parses OpenAPI 3.1 YAML and Swagger 2.0 YAML safely with dangerous-key stripping", () => {
    const yamlSpec = `\uFEFFopenapi: "3.1.0"
info:
  title: Billing API
  contact:
    email: api@acme.example
paths:
  "/v1/invoices":
    get:
      summary: |
        List recent invoices
        for a customer
    post:
      operationId: createInvoice
`;
    const parsed = parseOpenApiDocument(yamlSpec, "application/yaml", "/openapi.yaml");
    expect(parsed.valid).toBe(true);
    expect(parsed.format).toBe("yaml");
    expect(parsed.contactEmail).toBe("api@acme.example");
    expect(parsed.operations).toHaveLength(2);
    expect(parsed.operations[0]).toEqual({
      path: "/v1/invoices",
      method: "GET",
      summary: "List recent invoices for a customer",
    });
  });

  it("follows same-origin <sitemapindex> children, skips cross-origin children, and excludes .xml from llms.txt", async () => {
    const fetcher = mockFetcher({
      "/": {
        contentType: "text/html",
        body: "<!doctype html><html><head><title>Acme Docs</title><meta name='description' content='Acme developer platform documentation and APIs.'></head><body><main><h1>Acme Docs</h1><p>Comprehensive developer documentation for APIs, webhooks, and SDKs across cloud infrastructure.</p></main></body></html>",
      },
      "/robots.txt": { contentType: "text/plain", body: "User-agent: *\nAllow: /\nSitemap: https://smap-test.io/sitemap.xml\n" },
      "/sitemap.xml": {
        contentType: "application/xml",
        body: `<?xml version="1.0"?><sitemapindex><sitemap><loc>https://smap-test.io/sitemap-docs.xml</loc></sitemap><sitemap><loc>https://evil-other.io/sitemap-evil.xml</loc></sitemap></sitemapindex>`,
      },
      "/sitemap-docs.xml": {
        contentType: "application/xml",
        body: `<?xml version="1.0"?><urlset><url><loc>https://smap-test.io/docs/quickstart</loc></url><url><loc>https://smap-test.io/pricing</loc></url></urlset>`,
      },
      "/openapi.yaml": {
        contentType: "application/yaml",
        body: "openapi: 3.0.3\ninfo:\n  title: Test\npaths:\n  /v1/health:\n    get:\n      summary: Health check endpoint\n",
      },
    });

    const resources = await fetchDomainResources("https://smap-test.io", fetcher);
    const report = evaluateDomainResources("smap-test.io", "https://smap-test.io", resources);
    expect(report.signals.sitemapUrls).toContain("https://smap-test.io/docs/quickstart");
    expect(report.signals.sitemapUrls.every((u) => !u.endsWith(".xml"))).toBe(true);
    expect(report.signals.sitemapCoverage?.sitemapIndexesFound).toBe(1);
    expect(report.signals.sitemapCoverage?.childSitemapsFetched).toBe(1);
    expect(report.signals.openApiSourcePath).toBe("/openapi.yaml");
    expect(report.signals.openApiFormat).toBe("yaml");
    expect(report.rules.find((r) => r.id === "AR-20")?.status).toBe("pass");
  });

  it("classifies Cloudflare WAF challenges and CSR shells accurately", async () => {
    const wafFetcher = mockFetcher({
      "/": {
        status: 403,
        contentType: "text/html",
        headers: { "cf-mitigated": "challenge", server: "cloudflare" },
        body: "<html><head><title>Just a moment...</title></head><body>Verify you are human</body></html>",
      },
    });
    const wafAudit = await auditDomain("waf-site.io", { fetcher: wafFetcher });
    expect(wafAudit.ok).toBe(true);
    if (wafAudit.ok) {
      expect(wafAudit.report.fetchSummary["/"]?.classification).toBe("challenge_page");
      expect(wafAudit.report.fetchSummary["/"]?.confidence).toBe("high");
    }

    const csrFetcher = mockFetcher({
      "/": {
        status: 200,
        contentType: "text/html",
        body: '<!doctype html><html><head><title>App</title></head><body><div id="root"></div><script src="/a.js"></script><script src="/b.js"></script><script src="/c.js"></script></body></html>',
      },
    });
    const csrAudit = await auditDomain("spa-shell.io", { fetcher: csrFetcher });
    expect(csrAudit.ok).toBe(true);
    if (csrAudit.ok) {
      expect(csrAudit.report.fetchSummary["/"]?.classification).toBe("csr_shell");
    }
  });
});

describe("Pillar 1b: Bounded Local/Staging Uploads & ZIP Security", () => {
  it("rejects ZIP path traversal, nested ZIPs, encrypted entries, and Unix symlinks before decompression", () => {
    // 1. Path traversal
    const traversalZip = zipSync({ "../escape.txt": strToU8("bad") });
    expect(extractZipSafely(traversalZip).ok).toBe(false);

    // 2. Nested ZIP
    const nestedZip = zipSync({ "inner.zip": strToU8("PK\x03\x04") });
    const nestedRes = extractZipSafely(nestedZip);
    expect(nestedRes.ok).toBe(false);
    if (!nestedRes.ok) expect(nestedRes.error).toContain("Nested archive");

    // 3. Simulated encrypted flag (bit 0 in central directory & local header)
    const encZip = new Uint8Array(zipSync({ "robots.txt": strToU8("User-agent: *\nAllow: /\n") }));
    encZip[6] |= 1; // local header general purpose flag bit 0
    // Find central directory header (0x02014b50) and set bit 0
    for (let i = 0; i < encZip.length - 10; i++) {
      if (encZip[i] === 0x50 && encZip[i + 1] === 0x4b && encZip[i + 2] === 0x01 && encZip[i + 3] === 0x02) {
        encZip[i + 8] |= 1;
      }
    }
    const encRes = extractZipSafely(encZip);
    expect(encRes.ok).toBe(false);
    if (!encRes.ok) expect(encRes.error).toContain("Encrypted");

    // 4. Simulated Unix symlink external attributes (0o120777 << 16)
    const symZip = new Uint8Array(zipSync({ "robots.txt": strToU8("/etc/passwd") }));
    for (let i = 0; i < symZip.length - 42; i++) {
      if (symZip[i] === 0x50 && symZip[i + 1] === 0x4b && symZip[i + 2] === 0x01 && symZip[i + 3] === 0x02) {
        const attr = 0o120777 << 16;
        symZip[i + 38] = attr & 0xff;
        symZip[i + 39] = (attr >>> 8) & 0xff;
        symZip[i + 40] = (attr >>> 16) & 0xff;
        symZip[i + 41] = (attr >>> 24) & 0xff;
      }
    }
    const symRes = extractZipSafely(symZip);
    expect(symRes.ok).toBe(false);
    if (!symRes.ok) expect(symRes.error).toContain("Symbolic links");
  });

  it("audits messy local staging files privately without writing to the public leaderboard", async () => {
    const res = await SELF.fetch("https://agentready.pistacks.com/api/v1/audit/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        domain: "private-staging-check.io",
        files: [
          { name: "my-site-robots.txt", content: "User-agent: *\nAllow: /\nSitemap: https://private-staging-check.io/sitemap.xml\n" },
          { name: "petstore.yaml", content: "openapi: 3.1.0\ninfo:\n  title: Pet API\npaths:\n  /pets:\n    get:\n      summary: List all pets\n" },
          {
            name: "homepage-export.html",
            content:
              "<!doctype html><html><head><title>Private Staging App</title><meta name='description' content='Internal staging build for readiness check.'></head><body><main><h1>Private Staging App</h1><p>Server-rendered staging content verified before production launch across all 25 rules.</p></main></body></html>",
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    const setCookie = res.headers.get("Set-Cookie") || "";
    expect(setCookie).toContain("__Host-ar-ws=");
    expect(setCookie).toContain("HttpOnly");

    const data = (await res.json()) as { ok: boolean; workspaceId: string; isStaging: boolean; report: { domain: string; totalScore: number } };
    expect(data.ok).toBe(true);
    expect(data.isStaging).toBe(true);
    expect(data.workspaceId).toMatch(/^ws_[a-f0-9]{32}$/);
    expect(data.report.totalScore).toBeGreaterThan(30);

    // Must NOT appear in public leaderboard!
    const lbRes = await SELF.fetch("https://agentready.pistacks.com/api/v1/leaderboard");
    const lb = (await lbRes.json()) as { entries: Array<{ domain: string }> };
    expect(lb.entries.some((e) => e.domain === "private-staging-check.io")).toBe(false);
  });
});

describe("Pillar 2 & 3: Workspace Auth Isolation, CAS, Expiry, XLSX & CSP Dossier", () => {
  it("isolates /agents/* from AGENT_DO and blocks unauthorized cross-session workspace access", async () => {
    // 1. AGENT_DO is unreachable via /agents/*
    const agentDoAttempt = await SELF.fetch("https://agentready.pistacks.com/agents/agent-ready-do/__billing__");
    expect(agentDoAttempt.status).toBe(404);

    // 2. Arbitrary workspace IDs are rejected
    const arbitraryAttempt = await SELF.fetch("https://agentready.pistacks.com/agents/readiness-advisor/arbitrary-name");
    expect(arbitraryAttempt.status).toBe(404);

    // 3. Create private workspace in Session A
    const uploadRes = await SELF.fetch("https://agentready.pistacks.com/api/v1/audit/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        domain: "auth-isolation.io",
        files: [
          {
            name: "index.html",
            content:
              "<!doctype html><html><head><title>Auth Test &lt;script&gt;alert(1)&lt;/script&gt;</title><meta name='description' content='Testing workspace authorization and strict escaping.'></head><body><main><h1>Auth Test</h1><p>Content for testing private workspace isolation, exports, and CAS.</p></main></body></html>",
          },
          { name: "robots.txt", content: "User-agent: *\nDisallow: /admin/\nAllow: /\n" },
        ],
      }),
    });
    expect(uploadRes.status).toBe(200);
    const cookieA = (uploadRes.headers.get("Set-Cookie") || "").split(";")[0];
    const { workspaceId } = (await uploadRes.json()) as { workspaceId: string };

    // 4. Session B (different cookie) cannot export or hit /agents/readiness-advisor/:id
    const cookieB = `__Host-ar-ws=${crypto.randomUUID()}`;
    const forbiddenExport = await SELF.fetch(
      `https://agentready.pistacks.com/api/v1/workspace/${workspaceId}/export/dossier.html`,
      { headers: { Cookie: cookieB } },
    );
    expect(forbiddenExport.status).toBe(403);

    const forbiddenAgent = await SELF.fetch(
      `https://agentready.pistacks.com/agents/readiness-advisor/${workspaceId}/get-messages`,
      { headers: { Cookie: cookieB } },
    );
    expect(forbiddenAgent.status).toBe(403);

    // 5. Session A CAN download Executive Dossier (.html) with strict CSP & escaped XSS
    const dossierRes = await SELF.fetch(
      `https://agentready.pistacks.com/api/v1/workspace/${workspaceId}/export/dossier.html`,
      { headers: { Cookie: cookieA } },
    );
    expect(dossierRes.status).toBe(200);
    expect(dossierRes.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(dossierRes.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    const dossierHtml = await dossierRes.text();
    expect(dossierHtml).toContain(`content="${DOSSIER_CSP}"`);
    expect(dossierHtml).not.toContain("<script>alert(1)</script>");

    // 6. Session A CAN download formula-live 4-sheet XLSX workbook
    const xlsxRes = await SELF.fetch(
      `https://agentready.pistacks.com/api/v1/workspace/${workspaceId}/export/audit-workbook.xlsx`,
      { headers: { Cookie: cookieA } },
    );
    expect(xlsxRes.status).toBe(200);
    expect(xlsxRes.headers.get("Content-Type")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    const xlsxFiles = unzipSync(new Uint8Array(await xlsxRes.arrayBuffer()));
    expect(Object.keys(xlsxFiles)).toContain("xl/workbook.xml");
    expect(Object.keys(xlsxFiles)).toContain("xl/worksheets/sheet1.xml");
    expect(Object.keys(xlsxFiles)).toContain("xl/worksheets/sheet2.xml");
    expect(Object.keys(xlsxFiles)).toContain("xl/worksheets/sheet3.xml");
    expect(Object.keys(xlsxFiles)).toContain("xl/worksheets/sheet4.xml");
    const workbookXml = strFromU8(xlsxFiles["xl/workbook.xml"]);
    expect(workbookXml).toContain('fullCalcOnLoad="1"');
    const sheet1Xml = strFromU8(xlsxFiles["xl/worksheets/sheet1.xml"]);
    expect(sheet1Xml).toContain("<f>SUM(B5:B9)</f>");
    expect(sheet1Xml).not.toContain("<f>="); // OOXML formulas must NOT start with '='
    expect(sheet1Xml).toContain('IF(B10&gt;=90,&quot;A&quot;');

    // 7. Session A CAN download free Preview Diff Kit (.zip), while Complete Production Kit (.zip) returns 403 when unpaid
    const previewRes = await SELF.fetch(
      `https://agentready.pistacks.com/api/v1/workspace/${workspaceId}/export/preview-kit.zip`,
      { headers: { Cookie: cookieA } },
    );
    expect(previewRes.status).toBe(200);
    const previewZip = unzipSync(new Uint8Array(await previewRes.arrayBuffer()));
    expect(Object.keys(previewZip)).toContain("llms.txt");
    expect(Object.keys(previewZip)).toContain("robots.txt.patch");
    expect(Object.keys(previewZip)).toContain("PR_CHECKLIST.md");

    const unpaidProdRes = await SELF.fetch(
      `https://agentready.pistacks.com/api/v1/workspace/${workspaceId}/export/kit.zip`,
      { headers: { Cookie: cookieA } },
    );
    expect(unpaidProdRes.status).toBe(403);

    // 8. Test CAS revision guard & direct curation + expiry tombstone 410 Gone directly on DO
    const stub = env.READINESS_ADVISOR.getByName(workspaceId);
    const curOk = await stub.applyDirectCuration({
      workspaceId,
      expectedRevision: 1,
      patch: { robotsPolicy: { GPTBot: "disallow" } },
    });
    expect(curOk.ok).toBe(true);
    if (curOk.ok) expect(curOk.revision).toBe(2);

    // Stale revision must be rejected
    const curStale = await stub.applyDirectCuration({
      workspaceId,
      expectedRevision: 1,
      patch: { robotsPolicy: { ClaudeBot: "disallow" } },
    });
    expect(curStale.ok).toBe(false);
    if (!curStale.ok) expect(curStale.code).toBe("STALE_REVISION");

    // Expire workspace (forced) -> resets synced state, authenticated owner gets 410 Gone, non-owner still gets 403
    await stub.expireWorkspace(true);
    const expiredOwner = await SELF.fetch(
      `https://agentready.pistacks.com/api/v1/workspace/${workspaceId}/export/dossier.html`,
      { headers: { Cookie: cookieA } },
    );
    expect(expiredOwner.status).toBe(410);
    const expiredOther = await SELF.fetch(
      `https://agentready.pistacks.com/api/v1/workspace/${workspaceId}/export/dossier.html`,
      { headers: { Cookie: cookieB } },
    );
    expect(expiredOther.status).toBe(403);
  });

  it("blocks explicit subpath-only bot groups on root, ties percent-encoded Allow/Disallow, and omits robots.txt in manual-review ZIPs", () => {
    // 1. Subpath-only explicit bot group + root block request
    const subOnly = "User-agent: GPTBot\nDisallow: /admin\n";
    const blocked = buildNonDestructiveRobotsPatch({
      originUrl: "https://sub.example",
      policy: { GPTBot: "disallow" },
      robotsResource: {
        path: "/robots.txt",
        url: "https://sub.example/robots.txt",
        ok: true,
        status: 200,
        contentType: "text/plain",
        corsOrigin: null,
        body: subOnly,
        byteLength: subOnly.length,
        truncated: false,
        durationMs: 5,
      },
    });
    expect(blocked.mode).toBe("merged");
    expect(isBotAllowedPath(parseRobotsTxt(blocked.robotsTxt), "GPTBot", "/")).toBe(false);

    // 2. Percent-encoded equivalent length tie -> Allow wins per RFC 9309 §2.2.2
    const tieRobots = parseRobotsTxt("User-agent: *\nDisallow: /%7Edocs\nAllow: /~docs\n");
    expect(isBotAllowedPath(tieRobots, "GPTBot", "/~docs")).toBe(true);

    // 3. Manual-review production ZIP omits deployable robots.txt and emits robots.txt.manual-review.txt
    const rep = evaluateDomainResources("manual-zip.io", "https://manual-zip.io", {
      "/robots.txt": {
        path: "/robots.txt",
        url: "https://manual-zip.io/robots.txt",
        ok: false,
        status: 403,
        contentType: "text/html",
        corsOrigin: null,
        body: "Just a moment...",
        byteLength: 16,
        truncated: false,
        durationMs: 5,
        classification: "challenge_page",
      },
    });
    const arts = buildWorkspaceArtifacts({
      report: rep,
      resources: {
        "/robots.txt": {
          path: "/robots.txt",
          url: "https://manual-zip.io/robots.txt",
          ok: false,
          status: 403,
          contentType: "text/html",
          corsOrigin: null,
          body: "Just a moment...",
          byteLength: 16,
          truncated: false,
          durationMs: 5,
          classification: "challenge_page",
        },
      },
      appOrigin: "https://agentready.pistacks.com",
    });
    expect(arts.robotsResult.mode).toBe("manual-review");
    const prodFiles = unzipSync(buildProductionKitZip(arts));
    expect(Object.keys(prodFiles)).not.toContain("robots.txt");
    expect(Object.keys(prodFiles)).toContain("robots.txt.manual-review.txt");
  });

  it("enforces replaceCatalog and excludePatterns strictly across llms.txt and curatedEntries", () => {
    const rep = evaluateDomainResources("linear.app", "https://linear.app", {
      "/openapi.yaml": {
        path: "/openapi.yaml",
        url: "https://linear.app/openapi.yaml",
        ok: true,
        status: 200,
        contentType: "application/yaml",
        corsOrigin: null,
        body: "openapi: 3.1.0\ninfo:\n  title: Petstore\npaths:\n  /pet:\n    post:\n      summary: Add a pet\n",
        byteLength: 90,
        truncated: false,
        durationMs: 1,
      },
    });
    const arts = buildWorkspaceArtifacts({
      report: rep,
      resources: {},
      appOrigin: "https://agentready.pistacks.com",
      isStaging: true,
      curation: {
        replaceCatalog: true,
        excludePatterns: ["/pet", "petstore"],
        customEntries: [
          { title: "Docs", url: "https://linear.app/docs", summary: "Product docs", category: "Documentation & APIs", included: true },
          { title: "Developers", url: "https://linear.app/developers", summary: "API docs", category: "Documentation & APIs", included: true },
          { title: "Pricing", url: "https://linear.app/pricing", summary: "Plans", category: "Operations & Policies", included: true },
        ],
      },
    });
    expect(arts.curatedEntries).toHaveLength(3);
    expect(arts.llmsTxt).not.toContain("/pet");
    expect(arts.llmsTxt).not.toContain("petstore");
    expect(arts.dossierHtml).toContain("Private Staging Scope");
  });

  it("enforces the shared 14-request audit budget even under redirect chains", async () => {
    let calls = 0;
    const redirFetcher = (async (input: RequestInfo | URL) => {
      calls++;
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (!u.pathname.endsWith("/final")) {
        return new Response(null, { status: 302, headers: { Location: `${u.origin}${u.pathname}/final` } });
      }
      return new Response("ok", { status: 200, headers: { "Content-Type": "text/plain" } });
    }) as typeof fetch;

    await fetchDomainResources("https://budget-test.io", redirFetcher);
    expect(calls).toBeLessThanOrEqual(14);
  });

  it("escapes </script> breakouts safely in JSON-LD serialization", () => {
    const safe = serializeJsonLdSafe({ name: "Evil</script><script>alert(1)</script>" });
    expect(safe).not.toContain("</script>");
    expect(safe).toContain("\\u003c/script\\u003e");
  });

  it("serves homepage HTML passing cold-load invariants and keeps advisor assets out of cold load", async () => {
    const ctx = createExecutionContext();
    const res = await handleWorkerRequest(new Request("https://agentready.pistacks.com/"), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain('<script type="module" src="/assets/advisor-chat.js');
    expect(html).toContain("staging-upload-details");
  });
});
