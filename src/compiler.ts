import type {
  AuditReport,
  CompiledBundle,
  KnowledgeEntry,
  McpToolDef,
  ResourceMap,
} from "./types";
import { evaluateDomainResources } from "./verifier";

const WORKERS_AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

function cleanBrandTitle(report: AuditReport): string {
  const candidate = report.signals.title || report.signals.h1 || report.domain;
  const trimmed = candidate.replace(/\s+/g, " ").trim();
  if (!trimmed) return report.domain;
  return trimmed.length > 84 ? `${trimmed.slice(0, 81)}...` : trimmed;
}

function cleanBrandSummary(report: AuditReport): string {
  const raw =
    report.signals.description ||
    (report.signals.h1 && report.signals.h1 !== report.signals.title
      ? `${report.signals.h1} — official web platform and documentation at ${report.originUrl}.`
      : `Official product platform, documentation, and machine-callable services for ${report.domain}.`);
  const normalized = raw.replace(/\s+/g, " ").replace(/^>+\s*/, "").trim();
  if (normalized.length >= 24) {
    return normalized.length > 260 ? `${normalized.slice(0, 257)}...` : normalized;
  }
  return `${normalized} Official web platform and machine-readable knowledge index at ${report.originUrl}.`;
}

function humanizeUrlSlug(rawUrl: string, domain: string): string {
  try {
    const u = new URL(rawUrl);
    const segs = u.pathname.split("/").filter(Boolean);
    if (segs.length === 0) return `${domain} Home`;
    const label = segs
      .slice(-2)
      .map((s) =>
        decodeURIComponent(s)
          .replace(/\.[a-z0-9]+$/i, "")
          .replace(/[-_]+/g, " ")
          .replace(/\b[a-z]/g, (c) => c.toUpperCase()),
      )
      .join(" — ");
    return label || `${domain} Page`;
  } catch {
    return `${domain} Resource`;
  }
}

export function buildKnowledgeCatalog(
  report: AuditReport,
  hostedMcpEndpoint: string,
): KnowledgeEntry[] {
  const entries: KnowledgeEntry[] = [];
  const seenUrls = new Set<string>();

  const pushEntry = (title: string, url: string, summary: string, category: string) => {
    const cleanUrl = url.trim();
    if (!/^https?:\/\//i.test(cleanUrl) || seenUrls.has(cleanUrl)) return;
    seenUrls.add(cleanUrl);
    entries.push({
      title: title.replace(/[\[\]\r\n]+/g, " ").trim().slice(0, 80) || report.domain,
      url: cleanUrl,
      summary: summary.replace(/[\r\n]+/g, " ").trim().slice(0, 180),
      category,
    });
  };

  pushEntry(
    cleanBrandTitle(report),
    `${report.originUrl}/`,
    cleanBrandSummary(report),
    "Product Overview",
  );

  for (const link of report.signals.navLinks) {
    const isDocs = /doc|api|guide|dev|reference|mcp|sdk|spec/i.test(`${link.label} ${link.url}`);
    const isSupport = /pricing|security|privacy|terms|support|contact|status/i.test(`${link.label} ${link.url}`);
    const category = isDocs
      ? "Documentation & APIs"
      : isSupport
        ? "Operations & Policies"
        : "Product Overview";
    pushEntry(
      link.label,
      link.url,
      `Primary ${category.toLowerCase()} resource on ${report.domain} (${link.label}).`,
      category,
    );
    if (entries.length >= 10) break;
  }

  for (const smUrl of report.signals.sitemapUrls) {
    if (entries.length >= 14) break;
    const label = humanizeUrlSlug(smUrl, report.domain);
    const isDocs = /doc|api|guide|dev|reference|blog/i.test(smUrl);
    pushEntry(
      label,
      smUrl,
      `Indexed canonical page discovered via ${report.domain} XML sitemap.`,
      isDocs ? "Documentation & APIs" : "Product Overview",
    );
  }

  for (const op of report.signals.openApiOperations.slice(0, 4)) {
    const opUrl = `${report.originUrl}${op.path.startsWith("/") ? op.path : `/${op.path}`}`;
    pushEntry(
      `${op.method} ${op.path}`,
      opUrl,
      op.summary || `OpenAPI ${op.method} endpoint on ${report.domain}.`,
      "Documentation & APIs",
    );
  }

  pushEntry(
    `${report.domain} Hosted MCP Bridge`,
    hostedMcpEndpoint,
    `Streamable HTTP Model Context Protocol server exposing structured tools for ${report.domain}.`,
    "Agent & MCP Endpoints",
  );

  pushEntry(
    `${report.domain} Agent-Readiness Scorecard`,
    `${new URL(hostedMcpEndpoint).origin}/audit/${report.domain}`,
    `Deterministic 25-rule Agent-Readiness audit verification scorecard for ${report.domain}.`,
    "Agent & MCP Endpoints",
  );

  if (entries.length < 4) {
    pushEntry(
      `${report.domain} Canonical Origin`,
      report.signals.canonicalUrl && /^https?:\/\//i.test(report.signals.canonicalUrl)
        ? report.signals.canonicalUrl
        : `${report.originUrl}/robots.txt`,
      `Crawler policy and canonical origin metadata for ${report.domain}.`,
      "Operations & Policies",
    );
  }

  return entries;
}

function bridgeToolMetadata(title: string) {
  return {
    title,
    annotations: {
      title,
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  };
}

export function buildHostedMcpTools(report: AuditReport): McpToolDef[] {
  const tools: McpToolDef[] = [
    {
      name: "get_domain_overview",
      ...bridgeToolMetadata("Get domain overview"),
      description: `Retrieve verified entity summary, primary capabilities, canonical URLs, and 25-rule Agent-Readiness posture for ${report.domain}.`,
      inputSchema: {
        type: "object",
        properties: {
          includeRules: {
            type: "boolean",
            description: "Set to true to include results for all 25 audit rules, or false (default) for the overview only.",
            default: false,
          },
        },
      },
    },
    {
      name: "search_domain_knowledge",
      ...bridgeToolMetadata("Search domain knowledge"),
      description: `Search indexed pages, section headings, documentation routes, and OpenAPI capabilities discovered on ${report.domain}.`,
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Keyword or capability query (for example: pricing, API authentication, webhooks, docs).",
          },
          limit: {
            type: "number",
            description: "Maximum number of ranked citations to return. Use an integer from 1 to 10, for example 3. Defaults to 5.",
            default: 5,
          },
        },
        required: ["query"],
      },
    },
  ];

  if (report.signals.openApiOperations.length > 0) {
    tools.push({
      name: "list_openapi_operations",
      ...bridgeToolMetadata("List OpenAPI operations"),
      description: `List machine-callable REST API paths and HTTP methods discovered from ${report.domain}/openapi.json.`,
      inputSchema: {
        type: "object",
        properties: {
          method: {
            type: "string",
            description: "Filter operations by HTTP method, for example GET or POST. Omit to list all methods.",
          },
        },
      },
    });
  }

  return tools;
}

export function buildDeterministicLlmsTxt(
  report: AuditReport,
  entries: KnowledgeEntry[],
  hostedMcpEndpoint: string,
): string {
  const title = cleanBrandTitle(report);
  const summary = cleanBrandSummary(report);

  const lines: string[] = [
    `# ${title}`,
    "",
    `> ${summary}`,
    "",
    `${report.domain} provides web resources and structured endpoints indexed below for LLM retrieval agents, coding assistants, and MCP clients.`,
  ];

  if (report.signals.headings.length > 0) {
    lines.push("");
    lines.push(`Key capabilities covered on ${report.domain}: ${report.signals.headings.slice(0, 6).join("; ")}.`);
  }

  const categories = [
    "Product Overview",
    "Documentation & APIs",
    "Operations & Policies",
    "Agent & MCP Endpoints",
  ];

  for (const cat of categories) {
    const items = entries.filter((e) => e.category === cat);
    if (items.length === 0) continue;
    lines.push("");
    lines.push(`## ${cat}`);
    lines.push("");
    for (const item of items) {
      lines.push(`- [${item.title}](${item.url}): ${item.summary}`);
    }
  }

  lines.push("");
  lines.push("## Machine Discovery & MCP");
  lines.push("");
  lines.push(`- [MCP Discovery Manifest](${report.originUrl}/.well-known/mcp.json): JSON discovery document declaring Streamable HTTP MCP transport and tool schemas.`);
  lines.push(`- [Hosted Streamable HTTP MCP Server](${hostedMcpEndpoint}): JSON-RPC 2.0 MCP endpoint supporting initialize, tools/list, and tools/call.`);

  return `${lines.join("\n").trim()}\n`;
}

export function buildMcpManifestJson(
  report: AuditReport,
  hostedMcpEndpoint: string,
  appOrigin: string,
  tools: McpToolDef[],
): string {
  const contactUrl =
    report.signals.supportContact && /^https?:\/\//i.test(report.signals.supportContact)
      ? report.signals.supportContact
      : `${report.originUrl}/`;
  const contactEmail =
    report.signals.supportContact && report.signals.supportContact.includes("@")
      ? report.signals.supportContact
      : `support@${report.domain}`;

  const manifest = {
    schemaVersion: "2025-11-25",
    name: `io.agentready.bridge/${report.domain}`,
    title: `${cleanBrandTitle(report)} — MCP Server`,
    description: `Verified Streamable HTTP MCP bridge exposing overview and searchable domain knowledge for ${report.domain}.`,
    protocolVersion: "2025-06-18",
    remotes: [
      {
        type: "streamable-http",
        url: hostedMcpEndpoint,
      },
    ],
    authentication: {
      type: "none",
      documentation: `${appOrigin}/docs#hosted-mcp`,
    },
    contact: {
      url: contactUrl,
      email: contactEmail,
    },
    capabilities: {
      tools: {
        listChanged: false,
      },
    },
    tools,
  };

  return `${JSON.stringify(manifest, null, 2)}\n`;
}

type WorkersAiBinding = {
  run: (model: string, inputs: Record<string, unknown>) => Promise<unknown>;
};

async function trySynthesizeLlmsTxtWithAi(
  ai: WorkersAiBinding | undefined,
  report: AuditReport,
  entries: KnowledgeEntry[],
  hostedMcpEndpoint: string,
): Promise<{ text: string; tokensUsed: number } | null> {
  if (!ai || typeof ai.run !== "function") return null;

  const resourceLines = entries
    .slice(0, 12)
    .map((e) => `- [${e.title}](${e.url}): ${e.summary} (Section: ${e.category})`)
    .join("\n");

  const systemPrompt = [
    "You compile strict llmstxt.org compliant /llms.txt Markdown documents for B2B software domains.",
    "STRICT FORMAT RULES:",
    "1. Line 1 MUST start with `# <Brand or Product Title>` (single H1).",
    "2. Immediately follow with a blank line and `> <Concise 1-2 sentence factual summary>` blockquote.",
    "3. Organize all links under 2 to 4 `## <Section Name>` H2 headings.",
    "4. Every bullet MUST use exact `- [Label](https://...): Concise factual description` format using ONLY the provided verified URLs.",
    "5. Output pure Markdown only — no code fences, no commentary, under 4 KB.",
  ].join("\n");

  const userPrompt = [
    `Domain: ${report.domain}`,
    `Origin: ${report.originUrl}`,
    `Title: ${cleanBrandTitle(report)}`,
    `Summary: ${cleanBrandSummary(report)}`,
    `Headings: ${report.signals.headings.slice(0, 8).join(" | ") || "N/A"}`,
    `Hosted MCP Endpoint: ${hostedMcpEndpoint}`,
    "Verified URLs:",
    resourceLines,
  ].join("\n");

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const aiCall = ai
      .run(WORKERS_AI_MODEL, {
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        max_tokens: 650,
        temperature: 0.15,
      })
      .catch(() => null);

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error("AI timeout")), 10_000);
    });

    const rawResult = (await Promise.race([aiCall, timeoutPromise])) as Record<string, unknown> | null;
    if (!rawResult || typeof rawResult !== "object") return null;

    let candidate = "";
    if (typeof rawResult.response === "string") {
      candidate = rawResult.response;
    } else if (Array.isArray(rawResult.choices) && rawResult.choices[0]) {
      const choice = rawResult.choices[0] as { message?: { content?: string } };
      candidate = choice.message?.content ?? "";
    }

    const cleaned = candidate
      .replace(/^```(?:markdown|md|text)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    if (!cleaned || cleaned.length < 80) return null;

    const usage = rawResult.usage as { total_tokens?: number } | undefined;
    const estimatedTokens =
      typeof usage?.total_tokens === "number" && usage.total_tokens > 0
        ? usage.total_tokens
        : Math.ceil((systemPrompt.length + userPrompt.length + cleaned.length) / 4);

    return { text: `${cleaned}\n`, tokensUsed: estimatedTokens };
  } catch {
    return null;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

export async function compileAndVerifyBundle(options: {
  report: AuditReport;
  resources: ResourceMap;
  appOrigin: string;
  ai?: WorkersAiBinding;
  tier: "free" | "pro";
  now?: string;
}): Promise<CompiledBundle> {
  const { report, resources, appOrigin, ai, tier } = options;
  const compiledAt = options.now ?? new Date().toISOString();
  const cleanOrigin = appOrigin.replace(/\/$/, "");
  const hostedMcpEndpoint = `${cleanOrigin}/mcp/${report.domain}`;

  const knowledgeEntries = buildKnowledgeCatalog(report, hostedMcpEndpoint);
  const tools = buildHostedMcpTools(report);
  const mcpManifestJson = buildMcpManifestJson(report, hostedMcpEndpoint, cleanOrigin, tools);
  const deterministicLlms = buildDeterministicLlmsTxt(report, knowledgeEntries, hostedMcpEndpoint);

  let llmsTxt = deterministicLlms;
  let generator: CompiledBundle["generator"] = "deterministic-structural-compiler";
  let tokensUsed = 0;

  const aiAttempt = await trySynthesizeLlmsTxtWithAi(ai, report, knowledgeEntries, hostedMcpEndpoint);
  if (aiAttempt) {
    // Dry-run Pillar 3 rules against AI output first to guarantee 25/25 self-verification
    const encoder = new TextEncoder();
    const aiBytes = encoder.encode(aiAttempt.text).byteLength;
    const candidateResources: ResourceMap = {
      ...resources,
      "/llms.txt": {
        path: "/llms.txt",
        url: `${report.originUrl}/llms.txt`,
        ok: true,
        status: 200,
        contentType: "text/markdown; charset=utf-8",
        corsOrigin: "*",
        body: aiAttempt.text,
        byteLength: aiBytes,
        truncated: false,
        durationMs: 1,
      },
    };
    const checkReport = evaluateDomainResources(report.domain, report.originUrl, candidateResources, compiledAt);
    const llmsPillar = checkReport.pillars.find((p) => p.id === "llms_txt");
    if (llmsPillar && llmsPillar.pointsEarned === llmsPillar.maxPoints) {
      llmsTxt = aiAttempt.text;
      generator = "workers-ai-llama-3.3-70b";
      tokensUsed = aiAttempt.tokensUsed;
    }
  }

  const encoder = new TextEncoder();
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
  };

  const afterReport = evaluateDomainResources(
    report.domain,
    report.originUrl,
    overlaidResources,
    compiledAt,
  );

  return {
    domain: report.domain,
    compiledAt,
    generator,
    llmsTxt,
    mcpManifestJson,
    hostedMcpEndpoint,
    tools,
    knowledgeEntries,
    beforeScore: report.totalScore,
    beforeGrade: report.grade,
    afterScore: afterReport.totalScore,
    afterGrade: afterReport.grade,
    scoreDelta: afterReport.totalScore - report.totalScore,
    afterPillars: afterReport.pillars,
    afterRules: afterReport.rules,
    tokensUsed,
    tier,
  };
}

export function searchBundleKnowledge(
  bundle: CompiledBundle,
  report: AuditReport | null,
  rawQuery: string,
  limit: number = 5,
): Array<{ title: string; url: string; summary: string; category: string; relevance: number }> {
  const cappedLimit = Math.max(1, Math.min(10, Math.floor(limit || 5)));
  const terms = rawQuery
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);

  const scored = bundle.knowledgeEntries.map((entry, idx) => {
    const haystack = `${entry.title} ${entry.summary} ${entry.category} ${entry.url}`.toLowerCase();
    let score = Math.max(1, 10 - idx);
    for (const term of terms) {
      if (entry.title.toLowerCase().includes(term)) score += 15;
      if (entry.category.toLowerCase().includes(term)) score += 8;
      if (haystack.includes(term)) score += 10;
    }
    if (report) {
      for (const h of report.signals.headings) {
        if (terms.some((t) => h.toLowerCase().includes(t)) && idx === 0) {
          score += 6;
        }
      }
    }
    return { ...entry, relevance: score };
  });

  scored.sort((a, b) => b.relevance - a.relevance);
  return scored.slice(0, cappedLimit);
}
