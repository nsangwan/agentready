import { strToU8, zipSync } from "fflate";
import { buildHostedMcpTools, buildKnowledgeCatalog, buildMcpManifestJson } from "./compiler";
import { buildNonDestructiveRobotsPatch, type RobotsPatchResult } from "./robots";
import type {
  AuditReport,
  CompiledBundle,
  Grade,
  KnowledgeEntry,
  PillarSummary,
  ResourceMap,
  RuleResult,
  WorkspaceCuration,
} from "./types";
import { evaluateDomainResources } from "./verifier";

export const MAX_LLMS_TXT_BYTES = 32 * 1024;

export function createDefaultCuration(report?: AuditReport): WorkspaceCuration {
  return {
    excludedUrls: [],
    customEntries: [],
    llmsFullNotes: [],
    robotsPolicy: {
      GPTBot: "allow",
      "OAI-SearchBot": "allow",
      ClaudeBot: "allow",
      PerplexityBot: "allow",
      "Google-Extended": "allow",
    },
    mcpToolDescriptions: {},
    jsonLdType: report?.signals.jsonLdTypes.includes("SoftwareApplication")
      ? "SoftwareApplication"
      : "Organization",
  };
}

export function escapeHtmlStrict(raw: string): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Escapes characters that could prematurely terminate <script type="application/ld+json">
 * or trigger HTML/XML parser quirks when embedded in a page <head>.
 */
export function serializeJsonLdSafe(obj: unknown): string {
  return JSON.stringify(obj, null, 2)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function isSafeHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export type WorkspaceArtifacts = {
  domain: string;
  originUrl: string;
  revision: number;
  generatedAt: string;
  llmsTxt: string;
  llmsFullTxt: string;
  robotsResult: RobotsPatchResult;
  mcpManifestJson: string;
  serverCardJson: string;
  jsonLdSnippetHtml: string;
  headPatchHtml: string;
  prChecklistMd: string;
  readmeMd: string;
  dossierHtml: string;
  hostedMcpEndpoint: string;
  curatedEntries: KnowledgeEntry[];
  observedScore: number;
  observedGrade: Grade;
  projectedScore: number;
  projectedGrade: Grade;
  scoreDelta: number;
  projectedPillars: PillarSummary[];
  projectedRules: RuleResult[];
  assumptions: string[];
};

export function buildWorkspaceArtifacts(options: {
  report: AuditReport;
  resources: ResourceMap;
  curation?: Partial<WorkspaceCuration>;
  bundle?: CompiledBundle | null;
  appOrigin: string;
  revision?: number;
  isStaging?: boolean;
  now?: string;
}): WorkspaceArtifacts {
  const { report, resources, appOrigin, isStaging = false } = options;
  const revision = options.revision ?? 1;
  const generatedAt = options.now ?? new Date().toISOString();
  const cleanOrigin = appOrigin.replace(/\/$/, "");
  const hostedMcpEndpoint = `${cleanOrigin}/mcp/${report.domain}`;

  const curation: WorkspaceCuration = {
    ...createDefaultCuration(report),
    ...(options.curation ?? {}),
    excludedUrls: options.curation?.excludedUrls ?? [],
    customEntries: options.curation?.customEntries ?? [],
    llmsFullNotes: options.curation?.llmsFullNotes ?? [],
    robotsPolicy: {
      ...createDefaultCuration(report).robotsPolicy,
      ...(options.curation?.robotsPolicy ?? {}),
    },
    mcpToolDescriptions: options.curation?.mcpToolDescriptions ?? {},
  };

  // 1. Curated Knowledge Entries (honoring replaceCatalog, excludedUrls, and excludePatterns strictly)
  const baseEntries = curation.replaceCatalog ? [] : buildKnowledgeCatalog(report, hostedMcpEndpoint);
  const excludedSet = new Set(curation.excludedUrls.map((u) => u.trim()));
  const excludePatterns = (curation.excludePatterns ?? [])
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const isExcluded = (url: string, title = "") => {
    const clean = url.trim();
    if (excludedSet.has(clean)) return true;
    const hay = `${clean} ${title}`.toLowerCase();
    return excludePatterns.some((pat) => hay.includes(pat));
  };

  const mergedEntries: KnowledgeEntry[] = [];
  const seenUrls = new Set<string>();

  for (const e of baseEntries) {
    if (isExcluded(e.url, e.title) || !isSafeHttpUrl(e.url)) continue;
    seenUrls.add(e.url);
    mergedEntries.push(e);
  }
  for (const ce of curation.customEntries) {
    const trimmedUrl = ce.url.trim();
    if (!ce.included || !isSafeHttpUrl(trimmedUrl) || isExcluded(trimmedUrl, ce.title)) continue;
    if (seenUrls.has(trimmedUrl)) {
      const idx = mergedEntries.findIndex((m) => m.url === trimmedUrl);
      if (idx >= 0) {
        mergedEntries[idx] = {
          title: ce.title.replace(/[\[\]\r\n]+/g, " ").trim().slice(0, 80) || report.domain,
          url: trimmedUrl,
          summary: ce.summary.replace(/[\r\n]+/g, " ").trim().slice(0, 180),
          category: ce.category,
        };
      }
      continue;
    }
    seenUrls.add(trimmedUrl);
    mergedEntries.push({
      title: ce.title.replace(/[\[\]\r\n]+/g, " ").trim().slice(0, 80) || report.domain,
      url: trimmedUrl,
      summary: ce.summary.replace(/[\r\n]+/g, " ").trim().slice(0, 180),
      category: ce.category,
    });
  }

  // 2. Build one authoritative, size-bounded list of emitted entries so llms.txt, workbook, and advisor always agree
  const brandTitle = (curation.brandTitle || report.signals.title || report.signals.h1 || report.domain)
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 84);
  const brandSummary = (
    curation.brandSummary ||
    report.signals.description ||
    `Official web platform, documentation, and machine-callable services for ${report.domain}.`
  )
    .replace(/[\r\n]+/g, " ")
    .replace(/^>+\s*/, "")
    .trim()
    .slice(0, 260);

  const discoveryEntries: KnowledgeEntry[] = curation.replaceCatalog
    ? []
    : [
        {
          title: "MCP Discovery Manifest",
          url: `${report.originUrl}/.well-known/mcp.json`,
          summary: "JSON discovery document declaring Streamable HTTP MCP transport and tool schemas.",
          category: "Machine Discovery & MCP",
        },
        {
          title: "Hosted Streamable HTTP MCP Server",
          url: hostedMcpEndpoint,
          summary: "JSON-RPC 2.0 MCP endpoint supporting initialize, tools/list, and tools/call.",
          category: "Machine Discovery & MCP",
        },
      ].filter((d) => !isExcluded(d.url, d.title));

  const encoder = new TextEncoder();
  const headerLines = [
    `# ${brandTitle}`,
    "",
    `> ${brandSummary.length >= 20 ? brandSummary : `${brandSummary} Official web platform and knowledge index at ${report.originUrl}.`}`,
    "",
    `${report.domain} provides curated web resources and structured endpoints indexed below for AI search, coding assistants, and MCP clients.`,
  ];

  const categories = [
    "Product Overview",
    "Documentation & APIs",
    "Operations & Policies",
    "Agent & MCP Endpoints",
    "Machine Discovery & MCP",
  ];

  const allCandidates = [...mergedEntries, ...discoveryEntries];
  const emittedEntries: KnowledgeEntry[] = [];
  const llmsLines: string[] = [...headerLines];

  for (const cat of categories) {
    const items = allCandidates.filter((e) => e.category === cat);
    if (!items.length) continue;
    let addedInCat = false;

    for (const item of items) {
      const bullet = `- [${item.title}](${item.url}): ${item.summary}`;
      const candidateLines = addedInCat
        ? [...llmsLines, bullet]
        : [...llmsLines, "", `## ${cat}`, "", bullet];
      const candidateBytes = encoder.encode(`${candidateLines.join("\n").trim()}\n`).byteLength;
      if (candidateBytes >= MAX_LLMS_TXT_BYTES) break;
      if (!addedInCat) {
        llmsLines.push("", `## ${cat}`, "");
        addedInCat = true;
      }
      llmsLines.push(bullet);
      emittedEntries.push(item);
    }
  }

  const llmsTxt = `${llmsLines.join("\n").trim()}\n`;

  // 3. Curated /llms-full.txt
  const fullLines: string[] = [
    `# ${brandTitle} — Full Agent Context`,
    "",
    `> ${brandSummary}`,
    "",
    `Origin: ${report.originUrl}`,
    `Generated: ${generatedAt} (Revision ${revision})`,
    "",
  ];
  if (report.signals.headings.length > 0) {
    fullLines.push("## Core Capabilities & Page Structure", "");
    for (const h of report.signals.headings.slice(0, 14)) {
      fullLines.push(`- ${h}`);
    }
    fullLines.push("");
  }
  for (const note of curation.llmsFullNotes.slice(0, 10)) {
    fullLines.push(`## ${note.heading.replace(/[\r\n#]+/g, " ").trim().slice(0, 80)}`, "", note.content.trim().slice(0, 2000), "");
  }
  if (report.signals.openApiOperations.length > 0) {
    fullLines.push("## OpenAPI Endpoints", "");
    for (const op of report.signals.openApiOperations.slice(0, 20)) {
      fullLines.push(`- \`${op.method} ${op.path}\`${op.summary ? ` — ${op.summary}` : ""}`);
    }
    fullLines.push("");
  }
  fullLines.push("## Indexed URLs", "");
  for (const item of emittedEntries) {
    fullLines.push(`- [${item.title}](${item.url}): ${item.summary}`);
  }
  const llmsFullTxt = `${fullLines.join("\n").trim()}\n`;

  // 4. Non-destructive RFC 9309 robots.txt & unified diff
  const robotsResult = buildNonDestructiveRobotsPatch({
    originUrl: report.originUrl,
    robotsResource: resources["/robots.txt"],
    policy: curation.robotsPolicy,
    sitemapUrl: `${report.originUrl}/sitemap.xml`,
  });

  // 5. Curated MCP Manifest & Server Card
  const baseTools = buildHostedMcpTools(report).map((t) => {
    const customDesc = curation.mcpToolDescriptions[t.name];
    return customDesc && customDesc.trim().length >= 10
      ? { ...t, description: customDesc.trim().slice(0, 300) }
      : t;
  });

  const baseManifestObj = JSON.parse(
    buildMcpManifestJson(report, hostedMcpEndpoint, cleanOrigin, baseTools),
  ) as Record<string, unknown>;
  if (curation.mcpTitle?.trim()) baseManifestObj.title = curation.mcpTitle.trim().slice(0, 100);
  if (curation.mcpDescription?.trim()) baseManifestObj.description = curation.mcpDescription.trim().slice(0, 300);
  const contactObj = (baseManifestObj.contact as Record<string, string>) ?? {};
  if (curation.mcpContactEmail?.trim()) contactObj.email = curation.mcpContactEmail.trim();
  if (curation.mcpContactUrl?.trim() && isSafeHttpUrl(curation.mcpContactUrl)) contactObj.url = curation.mcpContactUrl.trim();
  baseManifestObj.contact = contactObj;

  const mcpManifestJson = `${JSON.stringify(baseManifestObj, null, 2)}\n`;
  const serverCardObj = {
    serverInfo: {
      name: `io.agentready.bridge/${report.domain}`,
      title: baseManifestObj.title,
      version: "1.0.0",
      description: baseManifestObj.description,
      websiteUrl: report.originUrl,
    },
    mcpEndpoint: hostedMcpEndpoint,
    remotes: [{ type: "streamable-http", url: hostedMcpEndpoint }],
    transport: {
      type: "streamable-http",
      endpoint: hostedMcpEndpoint,
    },
    capabilities: { tools: { listChanged: false } },
    authentication: baseManifestObj.authentication,
    contact: contactObj,
    tools: baseTools,
  };
  const serverCardJson = `${JSON.stringify(serverCardObj, null, 2)}\n`;

  // 6. Schema.org JSON-LD & <head> SEO Patch
  const canonicalUrl =
    curation.canonicalUrl && isSafeHttpUrl(curation.canonicalUrl)
      ? curation.canonicalUrl.trim()
      : report.signals.canonicalUrl && isSafeHttpUrl(report.signals.canonicalUrl)
        ? report.signals.canonicalUrl
        : `${report.originUrl}/`;
  const entityName = (curation.jsonLdName || brandTitle).slice(0, 100);
  const entityDesc = (curation.jsonLdDescription || brandSummary).slice(0, 260);
  const entityType = curation.jsonLdType || "Organization";

  const jsonLdGraph = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": entityType,
        name: entityName,
        url: canonicalUrl,
        description: entityDesc,
        ...(contactObj.email ? { email: contactObj.email } : {}),
      },
      {
        "@type": "WebSite",
        name: entityName,
        url: canonicalUrl,
      },
    ],
  };

  const jsonLdSnippetHtml = `<script type="application/ld+json">\n${serializeJsonLdSafe(jsonLdGraph)}\n</script>\n`;
  const headPatchHtml = [
    `<!-- AgentReady <head> Patch for ${escapeHtmlStrict(report.domain)} (Revision ${revision}) -->`,
    `<link rel="canonical" href="${escapeHtmlStrict(canonicalUrl)}">`,
    `<meta name="description" content="${escapeHtmlStrict(entityDesc)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:title" content="${escapeHtmlStrict(entityName)}">`,
    `<meta property="og:description" content="${escapeHtmlStrict(entityDesc)}">`,
    `<meta property="og:url" content="${escapeHtmlStrict(canonicalUrl)}">`,
    jsonLdSnippetHtml.trimEnd(),
    "",
  ].join("\n");

  // 7. Projected Score Simulation (recomputed strictly from baseline resources + current artifacts)
  const llmsBytes = encoder.encode(llmsTxt).byteLength;
  const mcpBytes = encoder.encode(mcpManifestJson).byteLength;
  const overlaidResources: ResourceMap = {
    ...resources,
    "/llms.txt": {
      path: "/llms.txt",
      url: `${report.originUrl}/llms.txt`,
      ok: true,
      status: 200,
      contentType: "text/markdown; charset=utf-8",
      corsOrigin: "*",
      body: llmsTxt,
      byteLength: llmsBytes,
      truncated: false,
      durationMs: 1,
    },
    "/.well-known/mcp.json": {
      path: "/.well-known/mcp.json",
      url: `${report.originUrl}/.well-known/mcp.json`,
      ok: true,
      status: 200,
      contentType: "application/json; charset=utf-8",
      corsOrigin: "*",
      body: mcpManifestJson,
      byteLength: mcpBytes,
      truncated: false,
      durationMs: 1,
    },
    "/.well-known/mcp/server-card.json": {
      path: "/.well-known/mcp/server-card.json",
      url: `${report.originUrl}/.well-known/mcp/server-card.json`,
      ok: true,
      status: 200,
      contentType: "application/json; charset=utf-8",
      corsOrigin: "*",
      body: serverCardJson,
      byteLength: encoder.encode(serverCardJson).byteLength,
      truncated: false,
      durationMs: 1,
    },
  };

  const assumptions: string[] = [
    "Projected score assumes /llms.txt and /.well-known/mcp.json are deployed at the site root with Access-Control-Allow-Origin: * and text/markdown or application/json headers.",
  ];

  if (robotsResult.mode === "merged") {
    overlaidResources["/robots.txt"] = {
      path: "/robots.txt",
      url: `${report.originUrl}/robots.txt`,
      ok: true,
      status: 200,
      contentType: "text/plain; charset=utf-8",
      corsOrigin: null,
      body: robotsResult.robotsTxt,
      byteLength: encoder.encode(robotsResult.robotsTxt).byteLength,
      truncated: false,
      durationMs: 1,
    };
    assumptions.push("Assumes the merged robots.txt patch is deployed without WAF/CDN bot blocks.");
  } else {
    assumptions.push("robots.txt requires manual review (original file was unreadable/truncated), so crawler rules are held at observed baseline.");
  }

  // Note: Do NOT artificially inflate homepage HTML rules (AR-06..10, AR-17..19) because the ZIP cannot edit the live HTML template automatically.
  assumptions.push("Homepage HTML/JSON-LD rules (AR-06..10, AR-17..19) remain at observed baseline until you merge patches/head-seo-jsonld.html into your template and run a fresh live audit.");

  const projectedReport = evaluateDomainResources(
    report.domain,
    report.originUrl,
    overlaidResources,
    generatedAt,
  );

  // 8. PR Checklist & README
  const qOrigin = shellQuote(report.originUrl);
  const prChecklistMd = [
    `# Agent-Readiness Deployment Checklist — ${report.domain}`,
    "",
    `- **Observed Score:** ${report.totalScore}/100 (Grade ${report.grade})`,
    `- **Projected Score After Deploying Root Files:** ${projectedReport.totalScore}/100 (Grade ${projectedReport.grade}, +${projectedReport.totalScore - report.totalScore} pts)`,
    `- **Workspace Revision:** ${revision} · Generated ${generatedAt}`,
    "",
    "## 1. Files to Commit",
    "",
    "| Kit File | Deploy Route | Required Headers |",
    "|---|---|---|",
    "| `llms.txt` | `/llms.txt` | `Content-Type: text/markdown; charset=utf-8`, `Access-Control-Allow-Origin: *` |",
    "| `llms-full.txt` | `/llms-full.txt` | `Content-Type: text/markdown; charset=utf-8`, `Access-Control-Allow-Origin: *` |",
    robotsResult.mode === "merged"
      ? "| `robots.txt` (`robots.txt.patch`) | `/robots.txt` | `Content-Type: text/plain; charset=utf-8` |"
      : "| `robots.txt.manual-review.txt` | Manual merge into `/robots.txt` | Original `/robots.txt` was unreadable/conflicting — review before deploying |",
    "| `.well-known/mcp/server-card.json` | `/.well-known/mcp/server-card.json` | `Content-Type: application/json; charset=utf-8`, `Access-Control-Allow-Origin: *` |",
    "| `.well-known/mcp.json` | `/.well-known/mcp.json` | `Content-Type: application/json; charset=utf-8`, `Access-Control-Allow-Origin: *` |",
    "| `patches/head-seo-jsonld.html` | Homepage `<head>` | Merge into SSR layout template |",
    "",
    "## 2. Post-Deploy Verification Commands",
    "",
    "```bash",
    `curl -sSI ${shellQuote(`${report.originUrl}/llms.txt`)} | grep -iE 'http/|content-type|access-control'`,
    `curl -sSI ${shellQuote(`${report.originUrl}/.well-known/mcp/server-card.json`)} | grep -iE 'http/|content-type|access-control'`,
    `curl -sS ${shellQuote(`${report.originUrl}/robots.txt`)} | head -n 40`,
    `curl -sS -X POST ${shellQuote(`${cleanOrigin}/api/v1/audit`)} -H 'Content-Type: application/json' -d ${shellQuote(JSON.stringify({ domain: report.domain }))}`,
    "```",
    "",
    "## 3. Projection Assumptions",
    "",
    ...assumptions.map((a) => `- ${a}`),
    "",
    `> Target origin: ${qOrigin}`,
    "",
  ].join("\n");

  const readmeMd = [
    `# ${report.domain} — AgentReady Deployment Kit`,
    "",
    `Projected score from the curated llms.txt, robots.txt, and MCP overlay: ${report.totalScore} → ${projectedReport.totalScore}/100.`,
    "",
    "Review `PR_CHECKLIST.md` for exact file paths, CORS headers, and `curl` verification commands.",
    "Serve `llms.txt`, `llms-full.txt`, and `.well-known/*` at the site root with public CORS. Merge `json-ld.patch.html` / `patches/head-seo-jsonld.html` into your homepage `<head>`, then re-audit after deployment.",
    "",
  ].join("\n");

  // 9. Printable Executive Audit Dossier (.html) with strict CSP (meta + HTTP) & zero JS
  const dossierHtml = renderExecutiveDossierHtml({
    report,
    projectedReport,
    robotsResult,
    llmsTxt,
    assumptions,
    revision,
    generatedAt,
    isStaging,
  });

  return {
    domain: report.domain,
    originUrl: report.originUrl,
    revision,
    generatedAt,
    llmsTxt,
    llmsFullTxt,
    robotsResult,
    mcpManifestJson,
    serverCardJson,
    jsonLdSnippetHtml,
    headPatchHtml,
    prChecklistMd,
    readmeMd,
    dossierHtml,
    hostedMcpEndpoint,
    curatedEntries: emittedEntries,
    observedScore: report.totalScore,
    observedGrade: report.grade,
    projectedScore: projectedReport.totalScore,
    projectedGrade: projectedReport.grade,
    scoreDelta: projectedReport.totalScore - report.totalScore,
    projectedPillars: projectedReport.pillars,
    projectedRules: projectedReport.rules,
    assumptions,
  };
}

export const DOSSIER_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none';";

export const DOSSIER_HTTP_CSP = `${DOSSIER_CSP} frame-ancestors 'none';`;

function renderExecutiveDossierHtml(params: {
  report: AuditReport;
  projectedReport: AuditReport;
  robotsResult: RobotsPatchResult;
  llmsTxt: string;
  assumptions: string[];
  revision: number;
  generatedAt: string;
  isStaging?: boolean;
}): string {
  const { report, projectedReport, robotsResult, llmsTxt, assumptions, revision, generatedAt, isStaging = false } = params;
  const uploadedPaths = Object.entries(report.fetchSummary)
    .filter(([, d]) => d.provenance === "uploaded")
    .map(([p]) => p);
  const scopeBanner = isStaging
    ? `<p style="padding:.65rem .85rem;border-radius:8px;background:#FEF3C7;color:#925400;font-weight:600;margin:0 0 1rem">Private Staging Scope (${uploadedPaths.length} uploaded file(s): ${escapeHtmlStrict(uploadedPaths.join(", ") || "none")}). Endpoints not included in this upload are marked as not provided rather than live production outages.</p>`
    : "";
  const failing = report.rules.filter((r) => r.status !== "pass");
  const safeOriginHref = isSafeHttpUrl(report.originUrl) ? report.originUrl : "#";

  const pillarRows = report.pillars
    .map((p) => {
      const proj = projectedReport.pillars.find((pp) => pp.id === p.id);
      const projPts = proj ? proj.pointsEarned : p.pointsEarned;
      const delta = projPts - p.pointsEarned;
      return `<tr>
        <td><strong>${escapeHtmlStrict(p.title)}</strong></td>
        <td class="num">${p.pointsEarned} / ${p.maxPoints}</td>
        <td class="num">${projPts} / ${p.maxPoints}</td>
        <td class="num">${delta >= 0 ? `+${delta}` : String(delta)}</td>
      </tr>`;
    })
    .join("");

  const ruleRows = report.rules
    .map((r) => {
      const cls = r.status === "pass" ? "st-pass" : r.status === "warn" ? "st-warn" : "st-fail";
      return `<tr>
        <td class="mono">${escapeHtmlStrict(r.id)}</td>
        <td><strong>${escapeHtmlStrict(r.title)}</strong></td>
        <td><span class="st ${cls}">${escapeHtmlStrict(r.status.toUpperCase())}</span></td>
        <td class="num">${r.pointsEarned}/${r.maxPoints}</td>
        <td>${escapeHtmlStrict(r.evidence)}</td>
        <td>${escapeHtmlStrict(r.fix)}</td>
      </tr>`;
    })
    .join("");

  const diagRows = Object.entries(report.fetchSummary)
    .map(([path, d]) => {
      return `<tr>
        <td class="mono">${escapeHtmlStrict(path)}</td>
        <td class="num">${d.status}</td>
        <td>${escapeHtmlStrict(d.classification ?? "ok")}</td>
        <td class="num">${d.byteLength} B</td>
        <td class="num">${d.durationMs} ms</td>
        <td>${escapeHtmlStrict(d.diagnosticEvidence ?? d.error ?? d.contentType ?? "")}</td>
      </tr>`;
    })
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="${DOSSIER_CSP}">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Executive Agent-Readiness Dossier — ${escapeHtmlStrict(report.domain)}</title>
  <style>
    :root{--ink:#0F172A;--ink2:#334155;--muted:#64748B;--line:#CBD5E1;--bg:#F8FAFC;--card:#FFFFFF;--pass:#0F6E43;--pass-bg:#E6F6EE;--warn:#925400;--warn-bg:#FEF3C7;--fail:#B42318;--fail-bg:#FEE4E2}
    *{box-sizing:border-box}
    body{margin:0;padding:2rem;background:var(--bg);color:var(--ink);font:14px/1.55 ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
    .doc{max-width:980px;margin:0 auto;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:2rem}
    h1,h2,h3{margin:0 0 .5rem;line-height:1.2;letter-spacing:-0.02em}
    h1{font-size:1.75rem}
    h2{font-size:1.2rem;margin-top:1.75rem;padding-top:1rem;border-top:1px solid var(--line)}
    .meta{color:var(--ink2);margin:0 0 1.25rem}
    .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:.85rem;margin:1rem 0 1.25rem}
    .kpi{background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:.9rem}
    .kpi-label{font-size:.78rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);font-weight:700}
    .kpi-val{font-size:1.65rem;font-weight:800;margin-top:.2rem;font-variant-numeric:tabular-nums}
    table{width:100%;border-collapse:collapse;font-size:.86rem;margin-top:.75rem}
    th,td{text-align:left;padding:.5rem .6rem;border-bottom:1px solid var(--line);vertical-align:top}
    th{background:var(--bg);font-weight:700}
    .num{font-variant-numeric:tabular-nums;white-space:nowrap}
    .mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.82rem}
    .st{display:inline-block;padding:.12rem .45rem;border-radius:5px;font-weight:700;font-size:.74rem}
    .st-pass{background:var(--pass-bg);color:var(--pass)}
    .st-warn{background:var(--warn-bg);color:var(--warn)}
    .st-fail{background:var(--fail-bg);color:var(--fail)}
    pre{background:#0F172A;color:#E2E8F0;padding:.9rem;border-radius:8px;overflow:auto;font-size:.78rem;line-height:1.45;white-space:pre-wrap;word-break:break-word}
    ul{margin:.5rem 0 0 1.2rem;padding:0}
    @media print{body{padding:0;background:#fff}.doc{border:none;padding:0}pre{background:#F1F5F9;color:#0F172A;border:1px solid var(--line)}h2{break-after:avoid}tr{break-inside:avoid}}
  </style>
</head>
<body>
  <article class="doc">
    <h1>Agent-Readiness Executive Audit Dossier${isStaging ? " (Private Staging)" : ""}</h1>
    <p class="meta">Domain: <strong class="mono">${escapeHtmlStrict(report.domain)}</strong> · Origin: <a href="${escapeHtmlStrict(safeOriginHref)}">${escapeHtmlStrict(report.originUrl)}</a> · Audited ${escapeHtmlStrict(report.auditedAt)} · Revision ${revision}</p>
    ${scopeBanner}

    <div class="kpis">
      <div class="kpi"><div class="kpi-label">Observed Score</div><div class="kpi-val">${report.totalScore}/100 (${escapeHtmlStrict(report.grade)})</div></div>
      <div class="kpi"><div class="kpi-label">Projected Score</div><div class="kpi-val">${projectedReport.totalScore}/100 (${escapeHtmlStrict(projectedReport.grade)})</div></div>
      <div class="kpi"><div class="kpi-label">Projected Lift</div><div class="kpi-val">+${projectedReport.totalScore - report.totalScore} pts</div></div>
      <div class="kpi"><div class="kpi-label">Open Findings</div><div class="kpi-val">${failing.length} / 25</div></div>
    </div>

    <h2>1. Pillar Summary (Observed vs Projected)</h2>
    <table>
      <thead><tr><th>Pillar</th><th>Observed</th><th>Projected</th><th>Delta</th></tr></thead>
      <tbody>${pillarRows}</tbody>
    </table>
    <ul>${assumptions.map((a) => `<li>${escapeHtmlStrict(a)}</li>`).join("")}</ul>

    <h2>2. Endpoint &amp; Crawler Fetch Diagnostics</h2>
    <table>
      <thead><tr><th>Path</th><th>HTTP</th><th>Classification</th><th>Size</th><th>Latency</th><th>Evidence</th></tr></thead>
      <tbody>${diagRows}</tbody>
    </table>

    <h2>3. 25-Rule Audit Ledger</h2>
    <table>
      <thead><tr><th>ID</th><th>Rule</th><th>Status</th><th>Points</th><th>Measured Evidence</th><th>Remediation</th></tr></thead>
      <tbody>${ruleRows}</tbody>
    </table>

    <h2>4. Non-Destructive robots.txt Patch (${escapeHtmlStrict(robotsResult.mode)})</h2>
    <pre>${escapeHtmlStrict(robotsResult.unifiedDiff)}</pre>

    <h2>5. Curated /llms.txt Preview</h2>
    <pre>${escapeHtmlStrict(llmsTxt)}</pre>

    <p class="meta" style="margin-top:1.5rem">Generated by AgentReady (${escapeHtmlStrict(generatedAt)}). Print or Save as PDF for engineering review.</p>
  </article>
</body>
</html>`;
}

export function buildProductionKitZip(artifacts: WorkspaceArtifacts): Uint8Array {
  const files: Record<string, Uint8Array> = {
    "llms.txt": strToU8(artifacts.llmsTxt),
    "llms-full.txt": strToU8(artifacts.llmsFullTxt),
    "robots.txt.patch": strToU8(artifacts.robotsResult.unifiedDiff),
    ".well-known/mcp/server-card.json": strToU8(artifacts.serverCardJson),
    ".well-known/mcp.json": strToU8(artifacts.mcpManifestJson),
    "json-ld.patch.html": strToU8(artifacts.jsonLdSnippetHtml),
    "patches/head-seo-jsonld.html": strToU8(artifacts.headPatchHtml),
    "PR_CHECKLIST.md": strToU8(artifacts.prChecklistMd),
    "README.md": strToU8(artifacts.readmeMd),
  };
  if (artifacts.robotsResult.mode === "merged") {
    files["robots.txt"] = strToU8(artifacts.robotsResult.robotsTxt);
  } else {
    files["robots.txt.manual-review.txt"] = strToU8(artifacts.robotsResult.robotsTxt);
  }
  return zipSync(files);
}

export function buildPreviewKitZip(artifacts: WorkspaceArtifacts): Uint8Array {
  const summary = {
    domain: artifacts.domain,
    revision: artifacts.revision,
    generatedAt: artifacts.generatedAt,
    observedScore: artifacts.observedScore,
    observedGrade: artifacts.observedGrade,
    projectedScore: artifacts.projectedScore,
    projectedGrade: artifacts.projectedGrade,
    scoreDelta: artifacts.scoreDelta,
    assumptions: artifacts.assumptions,
    note: "Upgrade to the $19 One-Time Fix-Pack or AgentReady Pro for the complete production kit including llms-full.txt, merged robots.txt, MCP server card/manifest, and JSON-LD head patches.",
  };
  return zipSync({
    "llms.txt": strToU8(artifacts.llmsTxt),
    "robots.txt.patch": strToU8(artifacts.robotsResult.unifiedDiff),
    "PR_CHECKLIST.md": strToU8(artifacts.prChecklistMd),
    "audit-summary.json": strToU8(`${JSON.stringify(summary, null, 2)}\n`),
  });
}
