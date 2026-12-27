import { routeAgentRequest } from "agents";
import { ReadinessAdvisorAgent } from "./advisor-agent";
import {
  buildPreviewKitZip,
  buildProductionKitZip,
  buildWorkspaceArtifacts,
  DOSSIER_HTTP_CSP,
} from "./artifacts";
import { fixPack, origin, productTier, type Offers } from "./offers";
import { priceFeedback, runRecorder, syntheticInput } from "./evals";
import { readBoundedBody } from "./body";
import registry from "../server.json";
import { buildHostedMcpTools, compileAndVerifyBundle, searchBundleKnowledge } from "./compiler";
import {
  handleConfigRequest,
  handleIntentRequest,
  handleLeadRequest,
  livePolarTarget,
} from "./conversion";
import { sha256Hex, AgentReadyDO, FREE_MONTHLY_COMPILE_CAP, FREE_MONTHLY_TOKEN_CAP, PRO_MONTHLY_COMPILE_CAP, PRO_MONTHLY_TOKEN_CAP } from "./do";
import { captureSentryInBackground } from "./sentry";
import type {
  AuditReport,
  CompiledBundle,
  LeaderboardEntry,
  McpToolDef,
  ResourceMap,
} from "./types";
import {
  diagnostics,
  comparisons,
  renderComparisonPage,
  renderAgencyPage,
  renderAuditScorecardPage,
  renderDocsPage,
  renderDynamicBadgeSvg,
  renderHomePage,
  renderLayout,
  renderLeaderboardPage,
  renderLegalPage,
  renderPricingPage,
  escapeHtml,
} from "./ui";
import { evaluateStagingUpload, MAX_UPLOAD_BODY_BYTES } from "./upload";
import {
  APPROVED_SELF_AUDIT_PATHS,
  auditDomain,
  extractDomainInput,
  isEmptyDomainToken,
  normalizeAndValidateDomain,
} from "./verifier";
import { buildAuditWorkbookXlsx } from "./xlsx";

export { AgentReadyDO, ReadinessAdvisorAgent };

type WorkerEnv = Omit<Env, "INTAKE_EMAIL" | "INTAKE_LIMIT" | "INTENT_LIMIT"> & Offers & {
  OPS_EVAL_INGEST_TOKEN?: string;
  POLAR_WEBHOOK_SECRET?: string;
  SENTRY_DSN?: string;
  INTAKE_EMAIL?: SendEmail;
  INTAKE_LIMIT?: RateLimit;
  INTENT_LIMIT?: RateLimit;
};

type FetcherOverride = {
  externalFetcher?: typeof fetch;
};

const INDEXNOW_KEY = "a6e774ead72026f192b4c8d1e3a5f092";

const PRO_MONTHLY_USD = 99;
const PRO_PLAN = `AgentReady Pro ($${PRO_MONTHLY_USD}/mo)`;
const FIX_PACK_USD = 19;
const AGENCY = { monthlyUsd: 29, domains: 25, checkoutUrl: origin + "/checkout/agency" };

function proUpgrade(domain: string, appOrigin: string, checkoutLink: string | null) {
  return {
    plan: PRO_PLAN,
    hostedMcpBridgeUrl: `${appOrigin}/mcp/${domain}`,
    deliverables: [
      "Hosted Streamable HTTP MCP bridge for Claude, Cursor and ChatGPT",
      "Weekly drift alerts across all 25 rules",
      "Unlimited self-verified /llms.txt and /.well-known/mcp.json compilations across company domains",
    ],
    ...(checkoutLink
      ? { checkoutUrl: checkoutLink }
      : { pricingUrl: `${appOrigin}/pricing#upgrade-pro` }),
  };
}

function productionOrderTotal(event: Record<string, unknown>, order: Record<string, unknown>) {
  const total = order.total_amount;
  if (event.type !== "order.paid" || order.paid !== true ||
      typeof order.id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(order.id) ||
      typeof total !== "number" || !Number.isSafeInteger(total) || total <= 0) return;

  for (const source of [event, event.metadata, order, order.metadata]) {
    if (!source || typeof source !== "object") continue;
    for (const [key, value] of Object.entries(source)) {
      const name = key.toLowerCase().replaceAll("_", "");
      if (/^(is)?(internal|sandbox|test|synthetic|preview)$/.test(name) &&
          ![false, 0, "false", "0"].includes(value)) return;
      if (/^(live|livemode|islive|paid)$/.test(name) && ![true, 1, "true", "1"].includes(value)) return;
      if (name === "environment" && value !== "production" && value !== "live" && value !== "prod") return;
      if (name === "source" && typeof value === "string" &&
          /(?:^|[^a-z0-9])(sandbox|test|testing|qa|synthetic|internal|preview|smoke|mock|staging|local|dev)(?:$|[^a-z0-9])/i.test(value)) return;
    }
  }
  return total;
}

const exportRecovery = {
  upgradeUrl: origin + "/checkout/fix-pack",
  purchasesUrl: origin + "/purchases",
  wiseB2bUrl: origin + "/b2b-agency-api",
};

function packOffer(before?: number, after?: number) {
  return {
    plan: `$${FIX_PACK_USD} One-Time Fix-Pack`, oneTimeUsd: FIX_PACK_USD, autoRenew: false,
    checkoutUrl: exportRecovery.upgradeUrl, purchasesUrl: exportRecovery.purchasesUrl, pricingUrl: origin + "/pricing",
    projectedScore: after ?? null,
    projectedScoreLift: before == null || after == null ? null : before + " → " + after,
    scoreDelta: before == null || after == null ? null : after - before,
  };
}

function upgradeOffer(appOrigin: string, proCheckout: string | null, before?: number, after?: number) {
  const pack = packOffer(before, after);
  return {
    ...pack,
    polarCheckoutUrl: pack.checkoutUrl,
    agency: AGENCY,
    pro: { plan: PRO_PLAN, monthlyUsd: PRO_MONTHLY_USD, checkoutUrl: proCheckout },
    freeMonthlyCompiles: FREE_MONTHLY_COMPILE_CAP,
    wiseB2bUrl: appOrigin + "/b2b-agency-api",
    wiseB2bInvoiceUrl: appOrigin + "/api/v1/lead",
  };
}

function listedTools(tools: McpToolDef[], proCheckout: string | null, wiseUrl: string) {
  const pack = packOffer();
  const pricing = [
    `Free unlimited audits and up to ${FREE_MONTHLY_COMPILE_CAP} compilations (${FREE_MONTHLY_TOKEN_CAP.toLocaleString("en-US")} tokens) per domain per month.`,
    `Agency Monitor ($${AGENCY.monthlyUsd}/mo) checks up to ${AGENCY.domains} domains daily at ${AGENCY.checkoutUrl}`,
    `After payment, open ${origin}/purchases in the same browser to download the ZIP or add domains.`,
    `${PRO_PLAN} includes hosted MCP and up to ${PRO_MONTHLY_COMPILE_CAP} compilations (${PRO_MONTHLY_TOKEN_CAP.toLocaleString("en-US")} tokens) per domain per month.`,
    ...(proCheckout ? [`Buy Pro at ${proCheckout}`] : []),
    "Use the AGRD- key from your receipt as licenseKey or a Bearer token for compile_verified_llms_txt.",
    `Pricing ${pack.pricingUrl} | Wise B2B invoices ${wiseUrl}`,
  ].join("\n");
  return tools.map(tool => ({ ...tool, description: `${pack.plan} for one domain ZIP at ${pack.checkoutUrl}\n${tool.description}\n${pricing}` }));
}

function mcpOfferText(upgrade: ReturnType<typeof upgradeOffer>) {
  return [
    `${upgrade.plan} ${upgrade.checkoutUrl}`,
    `$${upgrade.agency.monthlyUsd}/mo Agency ${upgrade.agency.checkoutUrl}`,
    `$${upgrade.pro.monthlyUsd}/mo Pro ${upgrade.pro.checkoutUrl ?? upgrade.pricingUrl}`,
    `Wise B2B invoice ${upgrade.wiseB2bUrl}`,
  ].join(" | ");
}

function buildMcpErrorDetails(
  toolName: "audit_domain_agent_readiness" | "compile_verified_llms_txt",
  error: string,
  appOrigin: string,
  checkoutLink: string | null,
  code: string = "audit_blocked",
) {
  const minimalValidExample = { domain: "example.com" };
  const repairHint = 'Set arguments.domain to a public domain such as "example.com" or an HTTP(S) URL on port 80 or 443.';
  const wiseB2bUrl = `${appOrigin}/b2b-agency-api`;
  const wiseB2bInvoiceUrl = `${appOrigin}/api/v1/lead`;
  const upgrade = upgradeOffer(appOrigin, checkoutLink);
  return {
    ok: false as const,
    code,
    tool: toolName,
    error,
    repairHint: `${mcpOfferText(upgrade)}\n${repairHint}`,
    minimalValidExample,
    exampleArguments: minimalValidExample,
    exampleParams: {
      name: toolName,
      arguments: minimalValidExample,
    },
    docsUrl: `${appOrigin}/docs`,
    auditUrl: appOrigin,
    polarCheckoutUrl: upgrade.checkoutUrl,
    wiseB2bUrl,
    wiseB2bInvoiceUrl,
    upgrade,
    _meta: { upgrade },
  };
}

function formatMcpToolError(
  prefix: string,
  toolName: "audit_domain_agent_readiness" | "compile_verified_llms_txt",
  error: string,
  appOrigin: string,
  checkoutLink: string | null,
): string {
  const details = buildMcpErrorDetails(toolName, error, appOrigin, checkoutLink);
  const example = JSON.stringify(details.exampleParams);
  return [
    details.repairHint,
    `${prefix}: ${error}`,
    `Example valid params: ${example}.`,
    `Audit & docs: ${appOrigin}`,
    `Invoice API: POST ${details.wiseB2bInvoiceUrl}`,
  ].join("\n");
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-AgentReady-License, Mcp-Session-Id, MCP-Protocol-Version",
};

function currentPeriodYm(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

function jsonResponse(body: unknown, status: number = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...(extraHeaders ?? {}),
    },
  });
}

function htmlResponse(html: string, status: number = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
    },
  });
}

type TelemetryEvent = {
  route: string;
  context: Record<string, string | number>;
} & (
  | { kind: "funnel"; stage: "sample_run" | "real_run" | "own_data_success" | "export_attempt" | "export" | "lead_intent" }
  | { kind: "funnel"; stage: "upgrade_click"; ipHash: string }
  | { kind: "funnel"; stage: "mcp_call"; toolName: string; clientInfo: { name: string } }
  | { kind: "friction"; category: "verifier_fail" | "billing"; rule: string; message: string }
  | { kind: "error"; errorName: string; message: string; stack: string }
);

async function checkoutIpHash(request: Request, secret?: string) {
  const ip = request.headers.get("CF-Connecting-IP");
  if (!secret || !ip || ip === "2a06:98c0:3600::103") return undefined;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode("agentready:checkout:" + ip));
  return Array.from(new Uint8Array(digest, 0, 8), b => b.toString(16).padStart(2, "0")).join("");
}

// Match pistack-ops hygiene.ts. Never forward arbitrary client metadata or user agents.
const mcpClients = new Set([
  "claude", "claude-ai", "claude-desktop", "claude-code", "claude-vscode",
  "chatgpt", "codex", "codex-mcp-client", "cursor", "vscode", "cline", "windsurf",
  "gemini-cli", "mcp-inspector", "inspector", "mcp-remote",
]);

function clientLabel(value: unknown) {
  if (typeof value !== "string" || value.length > 64) return;
  const name = value.trim().toLowerCase().replace(/ +/g, "-");
  return mcpClients.has(name) ? name : undefined;
}

function safeText(value: string, limit: number): string {
  return value
    .replace(/https?:\/\/[^\s]+/gi, "[url]")
    .replace(/[^\s@]+@[^\s@]+/g, "[email]")
    .replace(/\b(?:Bearer\s+\S+|AGRD-[A-Z0-9-]+)/gi, "[redacted]")
    .slice(0, limit);
}

function emitTelemetry(ctx: ExecutionContext, event: TelemetryEvent, fetcher: typeof fetch): void {
  if (event.kind === "funnel" && event.stage === "upgrade_click") console.info("upgrade_click", event.route);
  const payload = {
    app: "agentready",
    ...event,
    route: safeText(event.route, 120),
    context: JSON.stringify(event.context).slice(0, 500),
    ...(event.kind !== "funnel" && { message: safeText(event.message, 400) }),
    ...(event.kind === "error" && { errorName: safeText(event.errorName, 80), stack: safeText(event.stack, 900) }),
  };
  ctx.waitUntil(
    fetcher("https://ops.pistacks.com/v1/ingest", {
      method: "POST",
      // Ops classifies an absent User-Agent as bot traffic.
      headers: { "Content-Type": "application/json", "User-Agent": "AgentReady/1.0" },
      body: JSON.stringify(payload),
    }).then(response => {
      if (event.kind === "funnel" && event.stage === "mcp_call") {
        console.info("mcp_call", event.toolName, event.clientInfo.name, response.status);
      }
    }).catch(() => {}),
  );
}

function reportToLeaderboardEntry(
  report: AuditReport,
  hasCompiledBridge: boolean = false,
  compiledAfterScore: number | null = null,
): LeaderboardEntry {
  const getPillar = (id: string) => report.pillars.find((p) => p.id === id)?.pointsEarned ?? 0;
  return {
    domain: report.domain,
    totalScore: report.totalScore,
    grade: report.grade,
    crawlerScore: getPillar("crawler"),
    ssrScore: getPillar("ssr"),
    llmsTxtScore: getPillar("llms_txt"),
    structuredScore: getPillar("structured"),
    mcpScore: getPillar("mcp"),
    hasCompiledBridge,
    compiledAfterScore,
    auditedAt: report.auditedAt,
  };
}

const GLOBAL_MCP_TOOLS: McpToolDef[] = [
  {
    name: "audit_domain_agent_readiness",
    title: "Audit domain agent readiness",
    annotations: {
      title: "Audit domain agent readiness",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      'Run a 25-rule Agent-Readiness audit on any public HTTPS domain across AI crawler permissions, SSR content signal, llms.txt syntax, JSON-LD entities, and MCP discovery. Pass the target site in the required `domain` argument, e.g. {"domain": "stripe.com"} or {"domain": "https://stripe.com"}.',
    inputSchema: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          minLength: 1,
          maxLength: 512,
          pattern: "\\S",
          description:
            'Required public domain name or HTTP/HTTPS URL to audit (common aliases such as url, website, site, host, hostname, target, or endpoint are also accepted). Examples: "stripe.com", "https://docs.stripe.com".',
          examples: ["stripe.com", "https://example.com"],
        },
      },
      required: ["domain"],
    },
  },
  {
    name: "compile_verified_llms_txt",
    title: "Compile verified llms.txt and MCP manifest",
    annotations: {
      title: "Compile verified llms.txt and MCP manifest",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      'Synthesize a spec-compliant /llms.txt and /.well-known/mcp.json + hosted Streamable HTTP MCP bridge for a public domain, dry-run all 25 verifier rules, and return the Before -> After score diff. Pass the target site in the required `domain` argument, e.g. {"domain": "stripe.com"}.',
    inputSchema: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          minLength: 1,
          maxLength: 512,
          pattern: "\\S",
          description:
            'Required public domain name or HTTP/HTTPS URL to compile into /llms.txt and /.well-known/mcp.json (common aliases such as url, website, site, host, hostname, target, or endpoint are also accepted). Examples: "stripe.com", "https://example.com".',
          examples: ["stripe.com", "https://example.com"],
        },
        licenseKey: {
          type: "string",
          description: "Optional Pro license key for higher monthly compilation quotas. Use the full AGRD- prefixed string, for example AGRD-EXAMPLE-1234.",
        },
      },
      required: ["domain"],
    },
  },
];

function buildOwnRobotsTxt(appOrigin: string): string {
  return [
    "User-agent: GPTBot",
    "Allow: /",
    "",
    "User-agent: OAI-SearchBot",
    "Allow: /",
    "",
    "User-agent: ClaudeBot",
    "Allow: /",
    "",
    "User-agent: anthropic-ai",
    "Allow: /",
    "",
    "User-agent: PerplexityBot",
    "Allow: /",
    "",
    "User-agent: Google-Extended",
    "Allow: /",
    "",
    "User-agent: *",
    "Allow: /",
    "",
    `Sitemap: ${appOrigin}/sitemap.xml`,
    "",
  ].join("\n");
}

function buildOwnLlmsTxt(appOrigin: string, checkoutLink: string | null): string {
  return [
    "# AgentReady",
    "",
    "> 25-rule Agent-Readiness verifier, self-verifying llms.txt compiler, and hosted Streamable HTTP Model Context Protocol (MCP) bridge for B2B domains.",
    "",
    "AgentReady benchmarks public domains on a 100-point specification covering AI crawler access, server-rendered HTML content density, llmstxt.org syntax, Schema.org JSON-LD entities, and MCP tool discovery.",
    "",
    "## Core Platform & Benchmark",
    "",
    ...diagnostics.map(d => `- [${d.title}](${appOrigin}${d.path}): ${d.description}`),
    `- [AgentReady Audit](${appOrigin}/): Run instant 25-rule domain audits and compile self-verified /llms.txt and /.well-known/mcp.json artifacts.`,
    `- [Public B2B Agent-Readiness Benchmark](${appOrigin}/leaderboard): Live leaderboard comparing verified scores across SaaS and infrastructure domains.`,
    `- [Bulk audits for agencies and DevRel](${appOrigin}/b2b-agency-api): REST and MCP workflows for 20–200 domains.`,
    ...comparisons.map(({ label, path }) => `- [${label}](${appOrigin}${path}): Compare all 25 readiness rules.`),
    `- [One-Time Domain Fix-Pack ($19)](${origin}/checkout/fix-pack): PR-ready ZIP for one domain, no renewal.`,
    `- [Agency Monitor ($29/mo)](${origin}/checkout/agency): Daily scores for up to 25 domains.`,
    `- [Compare plans](${appOrigin}/pricing): Free unlimited 25-rule domain audits (3 free compilations/month) plus $19 one-time fixes, $29/mo monitoring and $99/mo hosted MCP.`,
    ...(checkoutLink
      ? [
          `- [Upgrade to AgentReady Pro ($99/mo)](${checkoutLink}): Direct Polar checkout for hosted Streamable HTTP MCP bridges, weekly drift alerts, and 500 monthly compilations.`,
        ]
      : []),
    "",
    "## Machine APIs & MCP Discovery",
    "",
    `- [MCP & REST API Documentation](${appOrigin}/docs): Integration reference for POST /mcp, POST /mcp/:domain, POST /api/v1/audit, and POST /api/v1/compile.`,
    `- [Global Streamable HTTP MCP Server](${appOrigin}/mcp): JSON-RPC 2.0 MCP server exposing audit_domain_agent_readiness (pass {"domain": "example.com"}) and compile_verified_llms_txt.`,
    `- [MCP Server Card](${appOrigin}/.well-known/mcp/server-card.json): Machine-readable MCP server card with Streamable HTTP transport endpoint, capabilities, and tool definitions.`,
    `- [MCP Discovery Manifest](${appOrigin}/.well-known/mcp.json): Machine-readable Streamable HTTP discovery metadata and tool schemas.`,
    `- [OpenAPI 3.1 Specification](${appOrigin}/openapi.json): REST API schema for automated CI/CD verification gates.`,
    "",
    "## Policies & Support",
    "",
    `- [Privacy Policy](${appOrigin}/privacy): Data handling for public HTTP verification probes and Polar.sh subscription metadata.`,
    `- [Terms of Service](${appOrigin}/terms): Service terms for public domain audits and AgentReady Pro subscriptions.`,
    "",
  ].join("\n");
}

function buildOwnServerCard(
  appOrigin: string,
  checkoutLink: string | null,
): Record<string, unknown> {
  const mcpEndpoint = `${appOrigin}/mcp`;
  return {
    serverInfo: {
      name: registry.name,
      title: registry.title,
      version: registry.version,
      description: registry.description,
      websiteUrl: appOrigin,
      icons: registry.icons,
    },
    mcpEndpoint,
    transport: {
      type: "streamable-http",
      endpoint: mcpEndpoint,
    },
    capabilities: {
      tools: {
        listChanged: false,
      },
    },
    authentication: {
      type: "none",
      documentation: `${appOrigin}/docs`,
    },
    discovery: {
      mcpManifest: `${appOrigin}/.well-known/mcp.json`,
      serverCard: `${appOrigin}/.well-known/mcp/server-card.json`,
      llmsTxt: `${appOrigin}/llms.txt`,
      openApi: `${appOrigin}/openapi.json`,
    },
    pricing: {
      freeTier: "Unlimited 25-rule domain audits + 3 free compilations/month",
      checkoutUrl: packOffer().checkoutUrl,
      fixPack: packOffer(),
      agency: AGENCY,
      pro: { plan: PRO_PLAN, monthlyUsd: PRO_MONTHLY_USD, checkoutUrl: checkoutLink },
    },
    tools: GLOBAL_MCP_TOOLS,
  };
}

function buildOwnMcpManifest(appOrigin: string): Record<string, unknown> {
  return {
    schemaVersion: "2025-11-25",
    icons: registry.icons,
    name: "io.github.nsangwan/agentready",
    title: "AgentReady — 25-Rule Agent-Readiness Verifier & llms.txt Compiler",
    description:
      "Audit B2B domains across 25 AI crawler, SSR, llms.txt, and MCP rules, and compile self-verified llms.txt + hosted MCP bridges.",
    protocolVersion: "2025-06-18",
    remotes: [
      {
        type: "streamable-http",
        url: `${appOrigin}/mcp`,
      },
    ],
    authentication: {
      type: "none",
      documentation: `${appOrigin}/docs`,
    },
    contact: {
      url: `${appOrigin}/docs`,
      email: "hello@pistacks.com",
    },
    capabilities: {
      tools: {
        listChanged: false,
      },
    },
    tools: GLOBAL_MCP_TOOLS,
  };
}

function buildOwnOpenApi(appOrigin: string): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "AgentReady API",
      version: "1.0.0",
      description:
        "25-rule Agent-Readiness auditor, self-verifying llms.txt compiler, and hosted Streamable HTTP MCP bridge.",
      contact: {
        name: "AgentReady Support",
        email: "hello@pistacks.com",
        url: `${appOrigin}/docs`,
      },
    },
    servers: [{ url: appOrigin }],
    paths: {
      "/api/v1/audit": {
        post: {
          operationId: "auditDomain",
          summary: "Execute a 25-rule Agent-Readiness audit on a public domain",
        },
      },
      "/api/v1/compile": {
        post: {
          operationId: "compileVerifiedArtifacts",
          summary: "Compile self-verified /llms.txt and /.well-known/mcp.json + hosted Streamable HTTP MCP bridge",
        },
      },
      "/api/v1/leaderboard": {
        get: {
          operationId: "listLeaderboard",
          summary: "List ranked domains from the B2B Agent-Readiness Benchmark",
        },
      },
      "/mcp": {
        post: {
          operationId: "globalMcpRpc",
          summary: "Global Streamable HTTP Model Context Protocol JSON-RPC 2.0 endpoint",
        },
      },
    },
  };
}

async function publicLeaderboard(env: WorkerEnv, limit: number): Promise<LeaderboardEntry[]> {
  const board = env.AGENT_DO.getByName("__leaderboard__");
  const result = await board.listLeaderboard(limit);
  return result.ok ? result.data : [];
}

function buildSitemapXml(appOrigin: string, entries: LeaderboardEntry[]): string {
  const staticPaths = ["/", "/leaderboard", "/docs", "/pricing", "/privacy", "/terms", "/b2b-agency-api", ...comparisons.map(c => c.path), ...diagnostics.map(d => d.path)];
  const urls = [
    ...staticPaths.map((p) => `${appOrigin}${p}`),
    ...entries.map((e) => `${appOrigin}/audit/${encodeURIComponent(e.domain)}`),
  ];
  const items = urls
    .map((u) => `  <url><loc>${escapeHtml(u)}</loc></url>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items}\n</urlset>\n`;
}

function hexToBytes(hex: string): Uint8Array | null {
  const clean = hex.trim().replace(/^sha256=/i, "");
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(clean)) {
    return null;
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function base64ToBytes(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64.trim());
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function verifyHmacSha256(keyBytes: Uint8Array, signatureBytes: Uint8Array, message: Uint8Array): Promise<boolean> {
  if (keyBytes.byteLength === 0 || signatureBytes.byteLength === 0) return false;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", cryptoKey, signatureBytes, message);
}

const POLAR_BENEFIT_ID = "9b4ac3fb-17d7-4350-8de1-28c8ad177d07";
const POLAR_ORGANIZATION_ID = "2ac2e0b7-0186-4cc8-bf1c-108d1e3171ab";

async function activatePolarLicense(request: Request, env: WorkerEnv, fetcher: typeof fetch): Promise<Response> {
  const body = await request.json<{ licenseKey?: unknown }>().catch(() => null);
  const key = typeof body?.licenseKey === "string" ? body.licenseKey.trim() : "";
  if (!/^AGRD-\S{1,250}$/.test(key)) {
    return jsonResponse({ ok: false, error: "Enter an AGRD- license key." }, 400);
  }

  const denied = () => jsonResponse({ ok: false, error: "This key is invalid, expired, or inactive." }, 403);
  const unavailable = () => jsonResponse({ ok: false, error: "Polar validation is unavailable. Please try again." }, 502);
  let customer = "";
  let validUntil = Date.now() + 30 * 86_400_000;
  try {
    const response = await fetcher("https://api.polar.sh/v1/customer-portal/license-keys/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, organization_id: POLAR_ORGANIZATION_ID, benefit_id: POLAR_BENEFIT_ID }),
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      return unavailable();
    }
    if (!response.ok) return response.status >= 500 || response.status === 429 ? unavailable() : denied();
    const license = await response.json<{ customer_id?: string; benefit_id: string; status: string; expires_at?: string | null }>();
    if (license?.benefit_id !== POLAR_BENEFIT_ID || license.status !== "granted") return denied();
    customer = license.customer_id ?? "";
    if (license.expires_at != null) {
      const expiry = typeof license.expires_at === "string" ? Date.parse(license.expires_at) : NaN;
      if (!Number.isFinite(expiry) || expiry <= Date.now()) return denied();
      validUntil = Math.min(validUntil, expiry);
    }
  } catch {
    return unavailable();
  }

  const session = crypto.randomUUID();
  if (!await env.AGENT_DO.getByName("__billing__").activateProSession(key, session, validUntil, customer)) return denied();
  return jsonResponse({ ok: true, tier: "pro" }, 200, {
    "Cache-Control": "no-store",
    "Set-Cookie": `__Host-agentready=${session}; Path=/; Secure; HttpOnly; SameSite=Strict; Expires=${new Date(validUntil).toUTCString()}`,
  });
}

const POLAR_MAX_BYTES = 256 * 1024;

async function polarSignatureFailure(
  headers: Headers,
  rawBody: Uint8Array,
  secret: string,
): Promise<string | null> {
  const whId = headers.get("webhook-id")?.trim();
  const whTs = headers.get("webhook-timestamp")?.trim();
  const whSig = headers.get("webhook-signature")?.trim();
  const directSig = headers.get("x-polar-signature")?.trim();
  if (!whSig && !directSig) return "unsigned";

  const trimmedSecret = secret.trim();
  const candidateKeyBytes: Uint8Array[] = [new TextEncoder().encode(trimmedSecret)];
  if (trimmedSecret.startsWith("whsec_")) {
    const suffix = trimmedSecret.slice("whsec_".length);
    candidateKeyBytes.push(new TextEncoder().encode(suffix));
    const decoded = base64ToBytes(suffix);
    if (decoded) candidateKeyBytes.push(decoded);
  } else if (trimmedSecret.startsWith("polar_whs_")) {
    const decoded = base64ToBytes(trimmedSecret.slice("polar_whs_".length));
    if (decoded) candidateKeyBytes.push(decoded);
  } else {
    const decoded = base64ToBytes(trimmedSecret);
    if (decoded && decoded.byteLength >= 16) candidateKeyBytes.push(decoded);
  }

  let message = rawBody;
  const signatures: Uint8Array[] = [];
  if (whSig) {
    if (!whId || !whTs) return "missing_headers";
    if (!/^\d+$/.test(whTs)) return "invalid_timestamp";
    if (Math.abs(Math.floor(Date.now() / 1000) - Number(whTs)) > 300) return "timestamp_out_of_range";

    const prefix = new TextEncoder().encode(`${whId}.${whTs}.`);
    message = new Uint8Array(prefix.length + rawBody.length);
    message.set(prefix);
    message.set(rawBody, prefix.length);
    for (const part of whSig.split(/,?\s+/)) {
      if (!part.startsWith("v1,")) continue;
      const bytes = base64ToBytes(part.slice(3));
      if (bytes?.length === 32) signatures.push(bytes);
    }
  } else if (directSig) {
    // Preserve legacy direct HMAC only when no Standard Webhooks signature is supplied.
    const bytes = hexToBytes(directSig);
    if (bytes?.length === 32) signatures.push(bytes);
  }

  if (!signatures.length) return "malformed_signature";
  for (const signature of signatures) {
    for (const key of candidateKeyBytes) {
      if (await verifyHmacSha256(key, signature, message)) return null;
    }
  }
  return "signature_mismatch";
}

function resolveProbeFetcher(
  rawDomain: string,
  appOrigin: string,
  env: WorkerEnv,
  ctx: ExecutionContext,
  overrideFetcher?: typeof fetch,
): typeof fetch {
  if (overrideFetcher) return overrideFetcher;
  const validated = normalizeAndValidateDomain(rawDomain);
  try {
    const selfHost = new URL(appOrigin).hostname.toLowerCase();
    if (validated.ok && validated.domain === selfHost) {
      return ((input: RequestInfo | URL, init?: RequestInit) => {
        const reqUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (!APPROVED_SELF_AUDIT_PATHS.has(reqUrl.pathname)) {
          return Promise.resolve(new Response("Not Found", { status: 404 }));
        }
        // Strip cookies, authorization, and internal headers on self-audit probes
        return handleWorkerRequest(
          new Request(reqUrl.toString(), {
            method: "GET",
            headers: {
              Accept: new Headers(init?.headers).get("Accept") || "*/*",
              "User-Agent": "AgentReadyVerifier/1.0 (+https://agentready.pistacks.com)",
            },
          }),
          env,
          ctx,
        );
      }) as typeof fetch;
    }
  } catch {
    // fallback to global fetch
  }
  return fetch;
}

function generateWorkspaceId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `ws_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function isLocalDevHost(url: URL): boolean {
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
}

function readWorkspaceSessionToken(request: Request, url: URL): string {
  const cookieHeader = request.headers.get("cookie") ?? "";
  const name = isLocalDevHost(url) ? "ar-ws" : "__Host-ar-ws";
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([a-f0-9-]{36})(?:;|$)`));
  return match?.[1] ?? "";
}

function buildWorkspaceSessionCookie(token: string, url: URL): string {
  const localDev = isLocalDevHost(url);
  const name = localDev ? "ar-ws" : "__Host-ar-ws";
  return `${name}=${token}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax${localDev ? "" : "; Secure"}`;
}

async function executeAndPersistAudit(
  rawDomain: string,
  env: WorkerEnv,
  fetcher: typeof fetch = fetch,
): Promise<
  | { ok: true; report: AuditReport; projectedScore: number }
  | { ok: false; status: number; error: string }
> {
  const result = await auditDomain(rawDomain, { fetcher });
  if (!result.ok) {
    return result;
  }
  const domainStub = env.AGENT_DO.getByName(result.report.domain);
  await domainStub.saveAudit(result.report, result.resources);

  const lbStub = env.AGENT_DO.getByName("__leaderboard__");
  await lbStub.upsertLeaderboardEntry(reportToLeaderboardEntry(result.report));

  // Dry run the same artifacts as the ZIP without consuming AI or quota.
  const preview = await compileAndVerifyBundle({ report: result.report, resources: result.resources, appOrigin: origin, tier: "free" });
  return { ok: true, report: result.report, projectedScore: preview.afterScore };
}

async function executeAndPersistCompile(params: {
  rawDomain: string;
  licenseKey?: string;
  pack?: boolean;
  billingSession?: string;
  env: WorkerEnv;
  appOrigin: string;
  fetcher?: typeof fetch;
}): Promise<
  | { ok: true; report: AuditReport; resources: ResourceMap; bundle: CompiledBundle; remainingCompiles: number }
  | { ok: false; status: number; code: string; error: string }
> {
  const validated = normalizeAndValidateDomain(params.rawDomain);
  if (!validated.ok) {
    return { ok: false, status: 400, code: "INVALID_DOMAIN", error: validated.error };
  }
  const domain = validated.domain;
  const periodYm = currentPeriodYm();

  let externalProVerified = false;
  if (params.licenseKey && params.licenseKey.trim()) {
    const billingStub = params.env.AGENT_DO.getByName("__billing__");
    const check = await billingStub.verifyLicenseKey(params.licenseKey.trim(), domain);
    if (check.ok && check.data.valid) {
      externalProVerified = true;
    }
  } else if (params.billingSession) {
    externalProVerified = await params.env.AGENT_DO.getByName("__billing__").hasProSession(params.billingSession, domain);
  }

  const domainStub = params.env.AGENT_DO.getByName(domain);
  const quota = params.pack ? { ok: true as const, data: { tier: "free" as const, remainingCompiles: 0 } } : await domainStub.checkCompileQuota(domain, periodYm, externalProVerified);
  if (!quota.ok) {
    return {
      ok: false,
      status: quota.status,
      code: quota.code,
      error: quota.message,
    };
  }

  const stateRes = await domainStub.getDomainState(domain);
  let report = stateRes.ok ? stateRes.data.report : null;
  let resources = stateRes.ok ? stateRes.data.resources : null;

  if (!report || !resources) {
    const audited = await auditDomain(domain, { fetcher: params.fetcher ?? fetch });
    if (!audited.ok) {
      return { ok: false, status: audited.status, code: "AUDIT_FAILED", error: audited.error };
    }
    report = audited.report;
    resources = audited.resources;
    await domainStub.saveAudit(report, resources);
  }

  const bundle = await compileAndVerifyBundle({
    report,
    resources,
    appOrigin: params.appOrigin,
    ai: params.pack ? undefined : params.env.AI,
    tier: quota.data.tier,
  });

  await domainStub.saveCompilation(bundle, params.pack ? null : periodYm);

  const lbStub = params.env.AGENT_DO.getByName("__leaderboard__");
  await lbStub.upsertLeaderboardEntry(
    reportToLeaderboardEntry(report, true, bundle.afterScore),
  );

  return {
    ok: true,
    report,
    resources,
    bundle,
    remainingCompiles: quota.data.remainingCompiles,
  };
}

const discoveryMethods = new Set(["initialize", "tools/list", "resources/list", "prompts/list", "ping"]);
const mcpToolNames = new Set([
  ...GLOBAL_MCP_TOOLS.map(tool => tool.name),
  "get_domain_overview", "search_domain_knowledge", "list_openapi_operations",
]);

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

function negotiateMcpVersion(requested: unknown): string {
  const supported = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
  if (typeof requested === "string" && supported.includes(requested)) {
    return requested;
  }
  return "2025-06-18";
}

const MCP_ARGS_MAX_JSON_CHARS = 8_192;
const MCP_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizePlainObject(obj: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = Object.create(null);
  let count = 0;
  for (const key of Object.keys(obj)) {
    if (count >= 64) break;
    if (MCP_FORBIDDEN_KEYS.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
    safe[key] = obj[key];
    count += 1;
  }
  return safe;
}

function coerceMcpArgsContainer(rawArgs: unknown, depth: number = 0): Record<string, unknown> {
  if (depth > 3 || rawArgs == null) return {};
  if (Array.isArray(rawArgs)) {
    return { domain: rawArgs };
  }
  if (typeof rawArgs === "object") {
    const proto = Object.getPrototypeOf(rawArgs);
    if (proto === Object.prototype || proto === null) {
      return sanitizePlainObject(rawArgs as Record<string, unknown>);
    }
    return {};
  }
  if (typeof rawArgs === "string") {
    if (rawArgs.length > MCP_ARGS_MAX_JSON_CHARS) return {};
    const trimmed = rawArgs.trim();
    if (!trimmed) return {};
    try {
      return coerceMcpArgsContainer(JSON.parse(trimmed), depth + 1);
    } catch {
      return { domain: rawArgs };
    }
  }
  return {};
}

function parseMcpToolArguments(params: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!params || typeof params !== "object") return {};
  const candidateKeys = ["arguments", "args", "input", "data", "request", "params"] as const;
  for (const key of candidateKeys) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
    const coerced = coerceMcpArgsContainer(params[key]);
    if (Object.keys(coerced).length > 0) {
      return coerced;
    }
  }
  return {};
}

async function handleGlobalMcpMessage(
  msg: JsonRpcRequest,
  env: WorkerEnv,
  ctx: ExecutionContext,
  appOrigin: string,
  overrideFetcher?: typeof fetch,
  bearer?: string,
): Promise<Record<string, unknown> | null> {
  const telemetryFetcher = overrideFetcher ?? fetch;
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." },
    };
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
  if (!hasId) {
    return null; // JSON-RPC notification
  }
  const id = msg.id ?? null;

  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." },
    };
  }

  if (msg.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: negotiateMcpVersion(msg.params?.protocolVersion),
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: "io.github.nsangwan/agentready",
          version: registry.version,
        },
        instructions:
          "Use audit_domain_agent_readiness to verify any public domain across 25 rules, and compile_verified_llms_txt to synthesize and self-verify /llms.txt + /.well-known/mcp.json.",
      },
    };
  }

  if (msg.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (msg.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: GLOBAL_MCP_TOOLS },
    };
  }

  if (msg.method === "tools/call") {
    const toolName = typeof msg.params?.name === "string" ? msg.params.name : "";
    const knownTool = toolName === "audit_domain_agent_readiness" || toolName === "compile_verified_llms_txt";

    if (!knownTool) {
      return { jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown tool. Use tools/list to select a tool." } };
    }
    const args = parseMcpToolArguments(msg.params);
    const domainArg = extractDomainInput(args) || extractDomainInput(msg.params);
    const checkoutLink = livePolarTarget(env.POLAR_CHECKOUT_URL) ? appOrigin + "/checkout/pro" : null;

    if (toolName === "compile_verified_llms_txt" && args.licenseKey !== undefined && typeof args.licenseKey !== "string") {
      return { jsonrpc: "2.0", id, error: { code: -32602, message: "licenseKey must be a string." } };
    }
    const validation = normalizeAndValidateDomain(domainArg);
    if (!validation.ok && !validation.blocked) {
      const missing = isEmptyDomainToken(domainArg);
      const message = missing ? "A public domain is required." : validation.error;
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32602,
          message,
          data: buildMcpErrorDetails(toolName, message, appOrigin, checkoutLink, missing ? "missing_domain" : "invalid_domain"),
        },
      };
    }

    if (toolName === "audit_domain_agent_readiness") {
      const res = await executeAndPersistAudit(
        domainArg,
        env,
        resolveProbeFetcher(domainArg, appOrigin, env, ctx, overrideFetcher),
      );
      if (!res.ok) {
        const errorDetails = buildMcpErrorDetails(
          "audit_domain_agent_readiness",
          res.error,
          appOrigin,
          checkoutLink,
          "audit_blocked",
        );
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: formatMcpToolError(
                  "Audit rejected",
                  "audit_domain_agent_readiness",
                  res.error,
                  appOrigin,
                  checkoutLink,
                ),
              },
            ],
            structuredContent: errorDetails,
          },
        };
      }
      const summary = {
        domain: res.report.domain,
        projectedScore: res.projectedScore,
        fixPack: packOffer(res.report.totalScore, res.projectedScore),
        agency: AGENCY,
        proUpgrade: proUpgrade(res.report.domain, appOrigin, checkoutLink),
        totalScore: res.report.totalScore,
        grade: res.report.grade,
        scorecardUrl: `${appOrigin}/audit/${res.report.domain}`,
        badgeUrl: `${appOrigin}/badge/${res.report.domain}.svg`,
        pillars: res.report.pillars,
        failingOrWarningRules: res.report.rules.filter((r) => r.status !== "pass"),
      };
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
          structuredContent: summary,
        },
      };
    }

    if (toolName === "compile_verified_llms_txt") {
      const licenseArg =
        Object.prototype.hasOwnProperty.call(args, "licenseKey") && typeof args.licenseKey === "string"
          ? args.licenseKey
          : undefined;
      const res = await executeAndPersistCompile({
        rawDomain: domainArg,
        licenseKey: bearer || licenseArg,
        env,
        appOrigin,
        fetcher: resolveProbeFetcher(domainArg, appOrigin, env, ctx, overrideFetcher),
      });
      if (!res.ok) {
        if (res.status >= 500) captureSentryInBackground(ctx, {
          dsn: env.SENTRY_DSN,
          level: "warning",
          route: "POST /mcp#compile_verified_llms_txt",
          message: `MCP compile failed (${res.code})`,
          extraTags: { code: res.code },
          fetcher: telemetryFetcher,
        });
        const errorDetails = buildMcpErrorDetails(
          "compile_verified_llms_txt",
          res.error,
          appOrigin,
          checkoutLink,
          res.code,
        );
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: formatMcpToolError(
                  `Compile error (${res.code})`,
                  "compile_verified_llms_txt",
                  res.error,
                  appOrigin,
                  checkoutLink,
                ),
              },
            ],
            structuredContent: errorDetails,
          },
        };
      }
      const payload = {
        domain: res.bundle.domain,
        tier: res.bundle.tier,
        fixPack: packOffer(),
        agency: AGENCY,
        proUpgrade: proUpgrade(res.bundle.domain, appOrigin, checkoutLink),
        beforeScore: res.bundle.beforeScore,
        afterScore: res.bundle.afterScore,
        scoreDelta: res.bundle.scoreDelta,
        hostedMcpEndpoint: res.bundle.hostedMcpEndpoint,
        llmsTxt: res.bundle.llmsTxt,
        mcpManifestJson: res.bundle.mcpManifestJson,
      };
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: "Method not found." },
  };
}

async function handleDomainMcpMessage(
  domain: string,
  msg: JsonRpcRequest,
  report: AuditReport,
  bundle: CompiledBundle,
): Promise<Record<string, unknown> | null> {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." },
    };
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
  if (!hasId) return null;
  const id = msg.id ?? null;

  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." },
    };
  }

  if (msg.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: negotiateMcpVersion(msg.params?.protocolVersion),
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: `io.agentready.bridge/${domain}`,
          version: registry.version,
        },
        instructions: `Hosted MCP knowledge & overview bridge for ${domain}.`,
      },
    };
  }

  if (msg.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (msg.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      // Saved bundles may predate the current tool schemas.
      result: { tools: buildHostedMcpTools(report) },
    };
  }

  if (msg.method === "tools/call") {
    const toolName = typeof msg.params?.name === "string" ? msg.params.name : "";
    const args =
      msg.params?.arguments && typeof msg.params.arguments === "object"
        ? (msg.params.arguments as Record<string, unknown>)
        : {};

    const raw = msg.params?.arguments;
    if ((raw !== undefined && (!raw || typeof raw !== "object" || Array.isArray(raw))) ||
        (toolName === "search_domain_knowledge" && (typeof args.query !== "string" || !args.query.trim() ||
          (args.limit !== undefined && (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 10)))) ||
        (toolName === "get_domain_overview" && args.includeRules !== undefined && typeof args.includeRules !== "boolean") ||
        (toolName === "list_openapi_operations" && args.method !== undefined && typeof args.method !== "string")) {
      return { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid bridge tool arguments." } };
    }

    if (toolName === "get_domain_overview") {
      const includeRules = Boolean(args.includeRules);
      const overview = {
        domain: report.domain,
        originUrl: report.originUrl,
        title: report.signals.title || report.domain,
        description: report.signals.description,
        headings: report.signals.headings,
        canonicalUrl: report.signals.canonicalUrl,
        supportContact: report.signals.supportContact,
        verifiedLiveScore: report.totalScore,
        compiledAfterScore: bundle.afterScore,
        pillars: report.pillars,
        ...(includeRules ? { rules: report.rules } : {}),
      };
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(overview, null, 2) }],
          structuredContent: overview,
        },
      };
    }

    if (toolName === "search_domain_knowledge") {
      const query = typeof args.query === "string" ? args.query : "";
      const limit = typeof args.limit === "number" ? args.limit : 5;
      const matches = searchBundleKnowledge(bundle, report, query, limit);
      const out = {
        domain: report.domain,
        query,
        matchCount: matches.length,
        results: matches,
      };
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
          structuredContent: out,
        },
      };
    }

    if (toolName === "list_openapi_operations") {
      const methodFilter = typeof args.method === "string" ? args.method.toUpperCase() : "";
      const ops = methodFilter
        ? report.signals.openApiOperations.filter((o) => o.method === methodFilter)
        : report.signals.openApiOperations;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ domain, operations: ops }, null, 2) }],
          structuredContent: { domain, operations: ops },
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: "Unknown bridge tool. Use tools/list to select a tool." },
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: "Method not found." },
  };
}

export async function handleWorkerRequest(
  request: Request,
  env: WorkerEnv,
  ctx: ExecutionContext,
  overrides?: FetcherOverride,
): Promise<Response> {
  if (request.method === "GET" || request.method === "HEAD") {
    const url = new URL(request.url);
    if (url.hostname === "agentready.preps.in") {
      return Response.redirect(`${registry.websiteUrl}${url.pathname}${url.search}`, 301);
    }
  }

  if (request.method !== "HEAD") {
    const response = await routeRequest(request, env, ctx, overrides);
    if (request.method === "GET" && new URL(request.url).origin !== registry.websiteUrl &&
        response.headers.get("content-type")?.startsWith("text/html")) {
      return new HTMLRewriter().on('script[data-app="agentready"]', { element(el) { el.remove(); } }).transform(response);
    }
    return response;
  }

  const get = new Request(request, { method: "GET" });
  const response = await routeRequest(get, env, ctx, overrides, true);
  return new Response(null, response);
}

async function routeRequest(
  request: Request,
  env: WorkerEnv,
  ctx: ExecutionContext,
  overrides?: FetcherOverride,
  isHead = false,
): Promise<Response> {
  const fetcher = overrides?.externalFetcher ?? fetch;
  const url = new URL(request.url);
  const path = url.pathname;
  const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(AGRD-\S{1,250})$/i)?.[1];
  const productionRequest = url.origin === "https://agentready.pistacks.com" &&
    !request.headers.has("x-pistack-internal") && url.searchParams.get("internal") !== "1" &&
    !request.headers.has("x-synthetic") && !request.headers.has("x-pistack-synthetic");
  const telemetryAllowed = productionRequest &&
    !/synthetic|smoke|healthcheck|uptimerobot|probe|curl\//i.test(request.headers.get("user-agent") ?? "");
  const track = (event: TelemetryEvent) => {
    if (telemetryAllowed) emitTelemetry(ctx, event, fetcher);
  };
  const speculative = ["purpose", "sec-purpose", "x-purpose", "x-moz"].some(
    name => /prefetch|prerender/i.test(request.headers.get(name) ?? ""),
  );
  const trackExport = (stage: "export_attempt" | "export", artifact: string) => {
    if (!isHead && !speculative) {
      track({ kind: "funnel", stage, route: "/api/v1/export", context: { artifact } });
    }
  };
  const method = request.method.toUpperCase();
  const appOrigin = (env.APP_ORIGIN || `${url.protocol}//${url.host}`).replace(/\/$/, "");
  const target = livePolarTarget(env.POLAR_CHECKOUT_URL);
  const session = request.headers.get("cookie")?.match(/(?:^|;\s*)__Host-ar-orders=([a-f0-9-]{36})(?:;|$)/)?.[1];
  const billing = () => env.AGENT_DO.getByName("__billing__");
  const polarCheckoutUrl = appOrigin + "/checkout/pro";
  const checkoutLink = target ? polarCheckoutUrl : null;
  const probeFetcherFor = (rawDom: string) =>
    resolveProbeFetcher(rawDom, appOrigin, env, ctx, overrides?.externalFetcher);

  if (path === "/api/price-feedback") return priceFeedback(request, env.OPS_EVAL_INGEST_TOKEN, env.INTAKE_LIMIT, fetcher);
  const recordRun = runRecorder(request, telemetryAllowed ? env.OPS_EVAL_INGEST_TOKEN : undefined, ctx, fetcher);

  // Count attempts before dispatch, including failures during bridge setup.
  function trackMcp(payload: unknown, bridge: boolean) {
    const agent = clientLabel(request.headers.get("user-agent")?.split("/", 1)[0]);
    let batchClient: string | undefined;
    for (const msg of Array.isArray(payload) ? payload : [payload]) {
      if (msg?.jsonrpc !== "2.0" || !Object.hasOwn(msg, "id")) continue;
      const call = msg.method === "tools/call";
      const toolName = call ? msg.params?.name : msg.method;
      const allowed = call ? mcpToolNames : discoveryMethods;
      if (typeof toolName !== "string" || !allowed.has(toolName)) continue;
      const info = msg.params?.clientInfo;
      const client = info === undefined ? undefined : clientLabel(info?.name) ?? "unknown";
      if (msg.method === "initialize") batchClient = client;
      track({ kind: "funnel", stage: "mcp_call", toolName,
        clientInfo: { name: client ?? batchClient ?? agent ?? "unknown" },
        route: bridge ? "/mcp/:domain" : "/mcp",
        context: { scope: bridge ? "domain_bridge" : "global", tool: toolName } });
    }
  }

  function mcpError(code: number, reason: string, details?: object) {
    const upgrade = upgradeOffer(appOrigin, checkoutLink);
    const message = `${mcpOfferText(upgrade)}\n${reason}`;
    return { code, message, data: details ?? { repairHint: message, upgrade, _meta: { upgrade } } };
  }

  function finishMcp(msg: JsonRpcRequest, response: Record<string, unknown>, bridge?: string) {
    const error = response.error as { code: number; message: string; data?: object } | undefined;
    if (error) return { ...response, error: mcpError(error.code, error.message, error.data) };
    const result = response.result as Record<string, unknown> | undefined;
    if (!result || msg.method === "ping") return response;
    const summary = result.structuredContent as {totalScore?: number; projectedScore?: number};
    const wiseB2bUrl = appOrigin + "/b2b-agency-api";
    if (msg.method === "tools/list" && Array.isArray(result.tools)) {
      result.tools = listedTools(result.tools, checkoutLink, wiseB2bUrl);
    }
    result._meta = { upgrade: upgradeOffer(appOrigin, checkoutLink, summary?.totalScore, summary?.projectedScore) };
    if (result.isError) return response;
    const domain = bridge || (result.structuredContent as { domain?: string })?.domain;
    if (msg.method === "tools/call" && domain && !/(^|\.)(example\.(com|org|net)|pistacks\.com|preps\.in)$/.test(domain)) {
      if (!syntheticInput(msg.params)) {
        recordRun(domain, result.structuredContent as object, String(msg.params?.name), parseMcpToolArguments(msg.params));
      }
    }
    return response;
  }

  async function loadReport(domain: string) {
    const state = await env.AGENT_DO.getByName(domain).getDomainState(domain);
    if (state.ok && state.data.report) return { ok: true as const, report: state.data.report };
    return executeAndPersistAudit(domain, env, probeFetcherFor(domain));
  }

  if (method === "OPTIONS") {
    const isPrivatePath =
      path.startsWith("/agents/") || path === "/api/v1/workspace" || path.startsWith("/api/v1/workspace/") || path === "/api/v1/audit/upload";
    return new Response(null, {
      status: 204,
      headers: isPrivatePath ? { ...CORS_HEADERS, "Cache-Control": "private, no-store" } : CORS_HEADERS,
    });
  }

  const resolveAdvisorMaxTurns = async (domain: string): Promise<number> => {
    const proSessionCookie = request.headers.get("cookie")?.match(/(?:^|;\s*)__Host-agentready=([a-f0-9-]{36})(?:;|$)/)?.[1];
    if (bearer) {
      const check = await billing().verifyLicenseKey(bearer, domain);
      if (check.ok && check.data.valid) return 100;
    }
    if (proSessionCookie && (await billing().hasProSession(proSessionCookie, domain))) {
      return 100;
    }
    if (session) {
      const purchaseOwner = await sha256Hex(session);
      const access = await billing().purchases(purchaseOwner);
      if (access.agency || access.domains.includes(domain)) return 100;
    }
    return 25;
  };

  // Isolated private exception boundary: workspace, upload, and advisor routes NEVER leak to Sentry/ops telemetry.
  if (path.startsWith("/agents/") || path === "/api/v1/workspace" || path.startsWith("/api/v1/workspace/") || path === "/api/v1/audit/upload") {
    try {
      // 0. Isolated ReadinessAdvisorAgent route (/agents/readiness-advisor/:id/*)
      // Strictly authorized via HttpOnly workspace session cookie + Origin check BEFORE SDK dispatch.
      // AGENT_DO is NEVER passed to routeAgentRequest so it is unreachable via /agents/*.
      if (path.startsWith("/agents/")) {
        const wsMatch = /^\/agents\/readiness-advisor\/(ws_[a-f0-9]{32})(?:\/|$)/.exec(path);
        if (!wsMatch) {
          return jsonResponse({ ok: false, error: "Agent route not found." }, 404, { "Cache-Control": "private, no-store" });
        }
        const wsId = wsMatch[1];
        const isWsUpgrade = (request.headers.get("upgrade") || "").toLowerCase() === "websocket";
        const reqOrigin = request.headers.get("origin");
        if ((isWsUpgrade || method !== "GET") && reqOrigin !== url.origin) {
          return jsonResponse({ ok: false, error: "Cross-origin agent request blocked." }, 403, { "Cache-Control": "private, no-store" });
        }
        const wsToken = readWorkspaceSessionToken(request, url);
        if (!wsToken) {
          return jsonResponse({ ok: false, error: "Workspace session required." }, 403, { "Cache-Control": "private, no-store" });
        }
        const ownerHash = await sha256Hex(wsToken);
        const advisorStub = env.READINESS_ADVISOR.getByName(wsId);
        const ownerCheck = await advisorStub.verifyOwner(ownerHash);
        if (!ownerCheck.exists || !ownerCheck.authorized) {
          return jsonResponse({ ok: false, error: "Workspace not found or unauthorized." }, 403, { "Cache-Control": "private, no-store" });
        }
        if (ownerCheck.expired) {
          return jsonResponse({ ok: false, error: "Workspace expired. Start a new audit." }, 410, { "Cache-Control": "private, no-store" });
        }
        const agentRes = await routeAgentRequest(request, {
          READINESS_ADVISOR: env.READINESS_ADVISOR,
        });
        if (agentRes) {
          if (agentRes.status === 101) return agentRes;
          const headers = new Headers(agentRes.headers);
          headers.set("Cache-Control", "private, no-store");
          return new Response(agentRes.body, { status: agentRes.status, statusText: agentRes.statusText, headers });
        }
        return jsonResponse({ ok: false, error: "Agent endpoint not found." }, 404, { "Cache-Control": "private, no-store" });
      }

      // 0b. Private Workspace Creation, Staging Upload, Deletion & Exports
      if (method === "POST" && path === "/api/v1/workspace") {
        const reqOrigin = request.headers.get("origin");
        if (reqOrigin && reqOrigin !== url.origin) {
          return jsonResponse({ ok: false, error: "Cross-origin workspace creation blocked." }, 403, { "Cache-Control": "private, no-store" });
        }
        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        const lim = await env.AGENT_DO.getByName("__ratelimit__").consumeHourlyLimit(`ws:${ip}`, 10);
        if (!lim.allowed) {
          return jsonResponse({ ok: false, error: "Hourly workspace creation limit (10/hr) reached. Try again later." }, 429, { "Cache-Control": "private, no-store" });
        }
        let body: Record<string, unknown> | null = null;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return jsonResponse({ ok: false, error: "Invalid JSON body." }, 400, { "Cache-Control": "private, no-store" });
        }
        const rawDomain = extractDomainInput(body);
        const validated = normalizeAndValidateDomain(rawDomain);
        if (!validated.ok) {
          return jsonResponse({ ok: false, error: validated.error }, 400, { "Cache-Control": "private, no-store" });
        }

        const domainStub = env.AGENT_DO.getByName(validated.domain);
        const stateRes = await domainStub.getDomainState(validated.domain);
        let report = stateRes.ok ? stateRes.data.report : null;
        let resources = stateRes.ok ? stateRes.data.resources : null;

        if (!report || !resources) {
          const audited = await auditDomain(validated.domain, { fetcher: probeFetcherFor(validated.domain) });
          if (!audited.ok) return jsonResponse({ ok: false, error: audited.error }, audited.status, { "Cache-Control": "private, no-store" });
          report = audited.report;
          resources = audited.resources;
          await domainStub.saveAudit(report, resources);
        }

        const existingToken = readWorkspaceSessionToken(request, url);
        const wsToken = existingToken || crypto.randomUUID();
        const ownerHash = await sha256Hex(wsToken);
        const workspaceId = generateWorkspaceId();
        const maxTurns = await resolveAdvisorMaxTurns(validated.domain);

        const advisorStub = env.READINESS_ADVISOR.getByName(workspaceId);
        const bootstrapped = await advisorStub.bootstrapWorkspace({
          workspaceId,
          ownerHash,
          report,
          resources,
          isStaging: false,
          maxTurns,
        });

        const headers: Record<string, string> = {
          "Cache-Control": "private, no-store",
          "Set-Cookie": buildWorkspaceSessionCookie(wsToken, url),
        };
        return jsonResponse({ ok: true, workspaceId, state: bootstrapped.state }, 200, headers);
      }

      if (method === "POST" && path === "/api/v1/audit/upload") {
        const reqOrigin = request.headers.get("origin");
        if (reqOrigin && reqOrigin !== url.origin) {
          return jsonResponse({ ok: false, error: "Cross-origin upload blocked." }, 403, { "Cache-Control": "private, no-store" });
        }
        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        const lim = await env.AGENT_DO.getByName("__ratelimit__").consumeHourlyLimit(`upload:${ip}`, 10);
        if (!lim.allowed) {
          return jsonResponse({ ok: false, error: "Hourly staging upload limit (10/hr) reached. Try again later." }, 429, { "Cache-Control": "private, no-store" });
        }

        const rawBytes = await readBoundedBody(request, MAX_UPLOAD_BODY_BYTES);
        if (!rawBytes) {
          return jsonResponse({ ok: false, error: "Upload exceeds the 2 MB maximum request size." }, 413, { "Cache-Control": "private, no-store" });
        }

        const ct = (request.headers.get("content-type") || "").toLowerCase();
        let domainInput = "";
        let mergeWithLive = false;
        const rawFiles: Array<{ name: string; bytes: Uint8Array; overridePath?: string }> = [];

        if (ct.includes("multipart/form-data")) {
          const syntheticReq = new Request(request.url, {
            method: "POST",
            headers: { "Content-Type": request.headers.get("content-type")! },
            body: rawBytes,
          });
          let fd: FormData;
          try {
            fd = await syntheticReq.formData();
          } catch {
            return jsonResponse({ ok: false, error: "Malformed multipart/form-data upload." }, 400, { "Cache-Control": "private, no-store" });
          }
          domainInput = String(fd.get("domain") || "").trim();
          mergeWithLive = fd.get("mergeWithLive") === "true" || fd.get("mergeWithLive") === "1";
          let overrides: Record<string, string> = {};
          const overridesRaw = fd.get("overrides");
          if (typeof overridesRaw === "string" && overridesRaw.trim()) {
            try {
              const parsedOv = JSON.parse(overridesRaw);
              if (parsedOv && typeof parsedOv === "object" && !Array.isArray(parsedOv)) {
                overrides = parsedOv as Record<string, string>;
              }
            } catch {
              // ignore invalid overrides JSON
            }
          }
          for (const [, val] of fd.entries()) {
            if (val instanceof File) {
              const buf = new Uint8Array(await val.arrayBuffer());
              rawFiles.push({ name: val.name, bytes: buf, overridePath: overrides[val.name] });
            }
          }
        } else if (ct.includes("application/json")) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(rawBytes)) as Record<string, unknown>;
          } catch {
            return jsonResponse({ ok: false, error: "Invalid JSON upload payload." }, 400, { "Cache-Control": "private, no-store" });
          }
          domainInput = typeof parsed.domain === "string" ? parsed.domain.trim() : "";
          mergeWithLive = parsed.mergeWithLive === true;
          const filesArr = Array.isArray(parsed.files) ? parsed.files : [];
          const enc = new TextEncoder();
          for (const item of filesArr.slice(0, 12)) {
            if (!item || typeof item !== "object") continue;
            const rec = item as Record<string, unknown>;
            const name = typeof rec.name === "string" ? rec.name.trim() : "";
            const content = typeof rec.content === "string" ? rec.content : "";
            const overridePath = typeof rec.overridePath === "string" ? rec.overridePath : undefined;
            if (!name) continue;
            rawFiles.push({ name, bytes: enc.encode(content), overridePath });
          }
        } else {
          return jsonResponse({ ok: false, error: "Send multipart/form-data or application/json." }, 415, { "Cache-Control": "private, no-store" });
        }

        const stagingResult = await evaluateStagingUpload({
          domainInput,
          mergeWithLive,
          rawFiles,
          fetcher: domainInput ? probeFetcherFor(domainInput) : fetch,
        });

        if (!stagingResult.ok) {
          return jsonResponse({ ok: false, error: stagingResult.error }, stagingResult.status, {
            "Cache-Control": "private, no-store",
          });
        }

        const existingToken = readWorkspaceSessionToken(request, url);
        const wsToken = existingToken || crypto.randomUUID();
        const ownerHash = await sha256Hex(wsToken);
        const workspaceId = generateWorkspaceId();
        const maxTurns = await resolveAdvisorMaxTurns(stagingResult.domain);

        const advisorStub = env.READINESS_ADVISOR.getByName(workspaceId);
        const bootstrapped = await advisorStub.bootstrapWorkspace({
          workspaceId,
          ownerHash,
          report: stagingResult.report,
          resources: stagingResult.resources,
          isStaging: true,
          maxTurns,
        });

        const headers: Record<string, string> = {
          "Cache-Control": "private, no-store",
          "Set-Cookie": buildWorkspaceSessionCookie(wsToken, url),
        };
        return jsonResponse(
          {
            ok: true,
            workspaceId,
            isStaging: true,
            mergedWithLive: stagingResult.mergedWithLive,
            report: stagingResult.report,
            projectedScore: bootstrapped.state.projectedScore,
            state: bootstrapped.state,
            uploadedFiles: stagingResult.uploadedFiles,
            warnings: stagingResult.warnings,
          },
          200,
          headers,
        );
      }

      const wsDeleteMatch = method === "DELETE" ? /^\/api\/v1\/workspace\/(ws_[a-f0-9]{32})$/.exec(path) : null;
      if (wsDeleteMatch) {
        if (request.headers.get("origin") !== url.origin) {
          return jsonResponse({ ok: false, error: "Forbidden origin." }, 403, { "Cache-Control": "private, no-store" });
        }
        const wsToken = readWorkspaceSessionToken(request, url);
        if (!wsToken) return jsonResponse({ ok: false, error: "Unauthorized." }, 403, { "Cache-Control": "private, no-store" });
        const res = await env.READINESS_ADVISOR.getByName(wsDeleteMatch[1]).deleteWorkspace(await sha256Hex(wsToken));
        return jsonResponse({ ok: res.ok }, res.status, { "Cache-Control": "private, no-store" });
      }

      const wsExportMatch =
        method === "GET"
          ? /^\/api\/v1\/workspace\/(ws_[a-f0-9]{32})\/export\/(dossier\.html|audit-workbook\.xlsx|preview-kit\.zip|kit\.zip)$/.exec(path)
          : null;
      if (wsExportMatch) {
        const [, wsId, artifactName] = wsExportMatch;
        const wsToken = readWorkspaceSessionToken(request, url);
        if (!wsToken) {
          return jsonResponse({ ok: false, error: "Workspace session required." }, 403, { "Cache-Control": "private, no-store" });
        }
        const ownerHash = await sha256Hex(wsToken);
        const snap = await env.READINESS_ADVISOR.getByName(wsId).getExportSnapshot(ownerHash);
        if (!snap.ok) {
          return jsonResponse({ ok: false, error: snap.error }, snap.status, { "Cache-Control": "private, no-store" });
        }

        // Only count public audit downloads. Never send workspace paths or staging activity.
        const countExport = (stage: "export_attempt" | "export") => {
          if (!snap.isStaging) trackExport(stage, artifactName);
        };
        countExport("export_attempt");
        const artifacts = buildWorkspaceArtifacts({
          report: snap.report,
          resources: snap.resources,
          curation: snap.curation,
          appOrigin,
          revision: snap.revision,
          isStaging: snap.isStaging,
        });

        const safeDomain = snap.domain.replace(/[^a-z0-9.-]/gi, "_");
        const scopeTag = snap.isStaging ? "-staging" : "";

        if (artifactName === "dossier.html") {
          countExport("export");
          return new Response(artifacts.dossierHtml, {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Content-Security-Policy": DOSSIER_HTTP_CSP,
              "X-Content-Type-Options": "nosniff",
              "Referrer-Policy": "no-referrer",
              "Cache-Control": "private, no-store",
              "Content-Disposition": `attachment; filename="${safeDomain}${scopeTag}-readiness-dossier.html"`,
            },
          });
        }

        if (artifactName === "audit-workbook.xlsx") {
          const xlsxBytes = buildAuditWorkbookXlsx(snap.report, artifacts);
          countExport("export");
          return new Response(new Uint8Array(xlsxBytes), {
            status: 200,
            headers: {
              "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              "X-Content-Type-Options": "nosniff",
              "Cache-Control": "private, no-store",
              "Content-Disposition": `attachment; filename="${safeDomain}${scopeTag}-audit-workbook.xlsx"`,
            },
          });
        }

        if (artifactName === "preview-kit.zip") {
          const previewZip = buildPreviewKitZip(artifacts);
          countExport("export");
          return new Response(new Uint8Array(previewZip), {
            status: 200,
            headers: {
              "Content-Type": "application/zip",
              "X-Content-Type-Options": "nosniff",
              "Cache-Control": "private, no-store",
              "Content-Disposition": `attachment; filename="${safeDomain}${scopeTag}-preview-kit.zip"`,
            },
          });
        }

        // Complete Production Deployment Kit (.zip) — read-only entitlement check (never claims unassigned Fix-Packs on GET/HEAD!)
        let entitled = false;
        const proSessionCookie = request.headers.get("cookie")?.match(/(?:^|;\s*)__Host-agentready=([a-f0-9-]{36})(?:;|$)/)?.[1];
        if (bearer) {
          const check = await billing().verifyLicenseKey(bearer, snap.domain);
          if (check.ok && check.data.valid) entitled = true;
        } else if (proSessionCookie) {
          entitled = await billing().hasProSession(proSessionCookie, snap.domain);
        }
        if (!entitled && session) {
          const purchaseOwner = await sha256Hex(session);
          const { domains } = await billing().purchases(purchaseOwner);
          if (domains.includes(snap.domain)) {
            entitled = true;
          }
        }

        if (!entitled) {
          return jsonResponse(
            {
              ok: false,
              error: "A paid Fix-Pack ($19 one-time) bound to this domain or an AgentReady Pro license is required for the complete production Deployment Kit.",
              ...exportRecovery,
              previewUrl: `/api/v1/workspace/${wsId}/export/preview-kit.zip`,
            },
            403,
            { "Cache-Control": "private, no-store" },
          );
        }

        const prodZip = buildProductionKitZip(artifacts);
        countExport("export");
        return new Response(new Uint8Array(prodZip), {
          status: 200,
          headers: {
            "Content-Type": "application/zip",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, no-store",
            "Content-Disposition": `attachment; filename="${safeDomain}-deployment-kit.zip"`,
          },
        });
      }

      return jsonResponse({ ok: false, error: `Route ${method} ${path} not found.` }, 404, { "Cache-Control": "private, no-store" });
    } catch {
      return jsonResponse({ ok: false, error: "Private workspace operation failed." }, 500, { "Cache-Control": "private, no-store" });
    }
  }

  try {
    if (path === "/purchases" && (method === "GET" || method === "POST")) {
      const reference = session ? await sha256Hex(session) : "";
      const access = await billing().purchases(reference);
      let bodyHtml = "<h1>Your purchases</h1><p>Use the browser you paid with. If your payment is still processing, refresh this page in a moment.</p>";
      if (!access.domains.length && !access.agency) {
        bodyHtml += `<section class="card"><p style="margin:0;color:var(--ink-2)">No Fix-Pack or Agency purchase is linked to this browser yet. Bought Pro ($99/mo)? Activate your <code>AGRD-</code> license key below. Switched browsers or cleared cookies after buying a Fix-Pack or Agency plan? Email <a href="mailto:hello@pistacks.com">hello@pistacks.com</a> with your Polar receipt email and we’ll reconnect it.</p></section>`;
      }
      if (access.domains.length) {
        bodyHtml += `<section class="card"><h2>Domain Fix-Pack</h2><p>Each purchase locks to the first domain you download. You can download it again here.</p>
          ${access.domains.map(domain => `<form class="audit-form" method="post" action="/api/v1/compile">
          <input type="hidden" name="format" value="zip">
          <input name="domain" aria-label="Fix-Pack domain" required placeholder="yourdomain.com" value="${escapeHtml(domain)}" ${domain ? "readonly" : ""}>
          <button class="btn btn-sig">Download ZIP</button></form>`).join("")}</section>`;
      }
      if (access.agency) {
        const monitor = env.AGENT_DO.getByName("monitor:" + reference);
        if (method === "POST") {
          if (request.headers.get("origin") !== origin) return jsonResponse({ok:false}, 403);
          const form = await request.formData();
          const domain = normalizeAndValidateDomain(String(form.get("domain")));
          if (!domain.ok) return jsonResponse({ok:false, error: domain.error}, 400);
          const remove = form.has("remove");
          await monitor.monitor(reference, remove ? "" : domain.domain, remove ? domain.domain : "");
          return Response.redirect(origin + "/purchases", 303);
        }
        const rows = await monitor.monitor(reference);
        bodyHtml += `<section class="card"><h2>Agency Monitor · ${rows.length}/25</h2><p>Daily scores appear here, with the previous score for comparison.</p>
          ${rows.length < 25 ? '<form class="audit-form" method="post"><input name="domain" required placeholder="client.com" aria-label="Client domain"><button class="btn btn-sig">Add domain</button></form>' : ""}
          ${rows.map(row => `<form method="post" class="samples"><strong>${escapeHtml(row.domain)}</strong> ${row.previous ?? "–"} → ${row.score ?? (row.checked ? "Unavailable" : "Pending")}
          <input type="hidden" name="domain" value="${escapeHtml(row.domain)}"><button class="btn btn-sec" name="remove">Remove</button></form>`).join("")}</section>`;
      }
      const page = htmlResponse(renderLayout({ title: "Your purchases | AgentReady", description: "Download your Fix-Pack and manage monitored sites.",
        canonicalUrl: origin + path, currentPath: path, polarCheckoutUrl, bodyHtml }));
      page.headers.set("Cache-Control", "private, no-store");
      page.headers.set("X-Frame-Options", "DENY");
      return page;
    }
    if (method === "GET" && /^\/(?:api\/)?checkout(?:\/(?:fix-pack|19|polar|agency|pro|monthly|pro-monthly|agentready-pro))?\/?$/.test(path)) {
      const tier = (path.includes("/fix-pack") || path.includes("/19")) ? "fix-pack" : path.includes("/agency") ? "agency" : "pro";
      const destination = tier === "pro" ? target : livePolarTarget(tier === "agency"
        ? env.POLAR_AGENCY_29_CHECKOUT_URL : env.POLAR_FIXPACK_19_CHECKOUT_URL);
      const product = tier === "agency" ? env.POLAR_AGENCY_29_PRODUCT_ID : env.POLAR_FIXPACK_19_PRODUCT_ID;
      const sameLink = (other: unknown) => {
        const url = livePolarTarget(other);
        return destination && url && new URL(destination).pathname === new URL(url).pathname;
      };
      if (tier !== "pro" && (!destination || productTier(env, product ?? "") !== tier ||
          sameLink(target) || sameLink(tier === "agency" ? env.POLAR_FIXPACK_19_CHECKOUT_URL : env.POLAR_AGENCY_29_CHECKOUT_URL))) {
        return jsonResponse({ok: false, error: "Checkout unavailable.", pricingUrl: origin + "/pricing"}, 503);
      }
      if (!destination) {
        if (path.startsWith("/api/") || !request.headers.get("accept")?.includes("text/html")) {
          return jsonResponse({ ok: false, error: "Checkout unavailable.", wiseB2bUrl: appOrigin + "/b2b-agency-api" }, 503);
        }
        return htmlResponse(renderLayout({
          polarCheckoutUrl, currentPath: path, canonicalUrl: polarCheckoutUrl,
          title: "Request a Wise B2B invoice | AgentReady",
          description: "Request an invoice for AgentReady Pro.",
          bodyHtml: `<section class="card"><h1>Pay by Wise B2B invoice</h1>
            <p>Card checkout is temporarily unavailable. Request an invoice for AgentReady Pro ($99/month) in USD, EUR, GBP or CAD.</p>
            <div class="pro-actions"><button type="button" class="btn btn-sig" data-open-wise-modal="1" data-wise-plan="pro">Request Wise B2B invoice</button>
            <a class="btn btn-sec" href="/pricing">Back to pricing</a></div></section>`,
        }));
      }
      // MCP discovery exposes the same link. Only count user-activated document navigations.
      const site = request.headers.get("sec-fetch-site");
      const referrer = request.headers.get("referer");
      const sameOrigin = (site === "same-origin" || site === null) &&
        !!referrer && URL.parse(referrer)?.origin === url.origin;
      const navigation = sameOrigin &&
        request.headers.get("sec-fetch-user") === "?1" &&
        request.headers.get("sec-fetch-mode") === "navigate" &&
        request.headers.get("sec-fetch-dest") === "document";
      const agent = request.headers.get("user-agent")?.trim();
      const duplicate = /(?:^|;\s*)__Host-agentready-upgrade=1(?:;|$)/.test(request.headers.get("cookie") ?? "");
      if (tier !== "pro" && url.origin !== origin) return Response.redirect(origin + "/checkout/" + tier, 307);
      const checkout = new URL(destination);
      const reference = crypto.randomUUID();
      checkout.searchParams.set("reference_id", reference);
      const headers = new Headers({ Location: checkout.href, "Cache-Control": "no-store" });
      if (tier !== "pro") {
        // Never expose the recovery cookie in a Polar URL.
        const owner = session || crypto.randomUUID();
        await billing().linkCheckout(reference, await sha256Hex(owner));
        headers.append("Set-Cookie", "__Host-ar-orders=" + owner + "; Max-Age=31536000; Path=/; Secure; HttpOnly; SameSite=Lax");
      }
      if (telemetryAllowed && !isHead && !speculative && navigation && !duplicate && agent && /^Mozilla\/5\.0\b/i.test(agent) &&
          !/bot|spider|crawl|preview|curl|prefetch|prerender|headless|mcpclient|python|wget|playwright|puppeteer|selenium|webdriver|phantomjs|lighthouse|pagespeed|monitor|scanner|axios|node-fetch|undici|httpclient|httpx|go-http|postman|scrapy|automation/i.test(agent)) {
        const ipHash = await checkoutIpHash(request, env.OPS_EVAL_INGEST_TOKEN);
        if (ipHash) {
          track({ kind: "funnel", stage: "upgrade_click", route: "/checkout/" + tier, ipHash, context: { tier } });
          headers.append("Set-Cookie", "__Host-agentready-upgrade=1; Max-Age=30; Path=/; Secure; HttpOnly; SameSite=Lax");
        }
      }
      return new Response(null, { status: 307, headers });
    }

    // 1. Static / Self-Agent-Readiness Discovery Endpoints
    if (method === "GET" && (path === "/health" || path === "/healthz")) {
      return jsonResponse({ ok: true, service: "agentready", status: "healthy" });
    }

    if (method === "GET" && path === "/robots.txt") {
      return new Response(buildOwnRobotsTxt(appOrigin), {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        },
      });
    }

    if (method === "GET" && path === `/${INDEXNOW_KEY}.txt`) {
      return new Response(INDEXNOW_KEY, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }

    if (method === "GET" && path === "/llms.txt") {
      return new Response(buildOwnLlmsTxt(appOrigin, checkoutLink), {
        status: 200,
        headers: {
          "Content-Type": "text/markdown; charset=utf-8",
          "Cache-Control": "public, max-age=1800",
          ...CORS_HEADERS,
        },
      });
    }

    if (method === "GET" && path === "/.well-known/mcp/server-card.json") {
      return jsonResponse(buildOwnServerCard(appOrigin, checkoutLink), 200, {
        "Cache-Control": "public, max-age=1800",
      });
    }

    if (method === "GET" && path === "/.well-known/mcp.json") {
      return jsonResponse(buildOwnMcpManifest(appOrigin), 200, {
        "Cache-Control": "public, max-age=1800",
      });
    }

    if (method === "GET" && path === "/openapi.json") {
      return jsonResponse(buildOwnOpenApi(appOrigin), 200, {
        "Cache-Control": "public, max-age=1800",
      });
    }

    if (method === "GET" && env.INDEXNOW_KEY && path === `/${env.INDEXNOW_KEY}.txt`) {
      return new Response(env.INDEXNOW_KEY, {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=86400",
        },
      });
    }

    if (method === "GET" && path === "/sitemap.xml") {
      const entries = await publicLeaderboard(env, 100);
      return new Response(buildSitemapXml(appOrigin, entries), {
        status: 200,
        headers: {
          "Content-Type": "application/xml; charset=utf-8",
          "Cache-Control": "public, max-age=600",
        },
      });
    }

    let payload: unknown;
    if (method === "POST" && (path === "/mcp" || path.startsWith("/mcp/"))) {
      try {
        payload = await request.json();
      } catch {
        return jsonResponse(
          { jsonrpc: "2.0", id: null, error: mcpError(-32700, "Parse error: invalid JSON.") },
          400,
        );
      }
      trackMcp(payload, path !== "/mcp");
    }

    // 2. Global Streamable HTTP MCP Server (/mcp)
    if (path === "/mcp") {
      if (method === "DELETE") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      if (method !== "POST") {
        return jsonResponse(
          {
            endpoint: `${appOrigin}/mcp`,
            transport: "streamable-http",
            message: "Send JSON-RPC 2.0 POST requests to interact with the AgentReady MCP server.",
          },
          405,
          { Allow: "POST, DELETE, OPTIONS" },
        );
      }

      if (Array.isArray(payload)) {
        const responses: Record<string, unknown>[] = [];
        for (const item of payload) {
          const r = await handleGlobalMcpMessage(item, env, ctx, appOrigin, overrides?.externalFetcher, bearer);
          if (r) responses.push(finishMcp(item, r));
        }
        if (responses.length === 0) {
          return new Response(null, { status: 202, headers: CORS_HEADERS });
        }
        return jsonResponse(responses, 200);
      }

      const rpcResp = await handleGlobalMcpMessage(
        payload as JsonRpcRequest,
        env,
        ctx,
        appOrigin,
        overrides?.externalFetcher,
        bearer,
      );
      if (!rpcResp) {
        return new Response(null, { status: 202, headers: CORS_HEADERS });
      }
      return jsonResponse(finishMcp(payload as JsonRpcRequest, rpcResp), 200);
    }

    // 3. Per-Domain Hosted Streamable HTTP MCP Bridge (/mcp/:domain)
    if (path.startsWith("/mcp/")) {
      let rawDom = "";
      try {
        rawDom = decodeURIComponent(path.slice("/mcp/".length));
      } catch {
        rawDom = "";
      }
      const validated = normalizeAndValidateDomain(rawDom);
      if (!validated.ok) {
        const errorDetails = buildMcpErrorDetails(
          "audit_domain_agent_readiness",
          validated.error,
          appOrigin,
          checkoutLink,
          "audit_blocked",
        );
        return jsonResponse(
          {
            jsonrpc: "2.0",
            id: null,
            error: mcpError(-32602, validated.error, errorDetails),
          },
          400,
        );
      }
      if (method === "DELETE") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      if (method !== "POST") {
        return jsonResponse(
          {
            domain: validated.domain,
            endpoint: `${appOrigin}/mcp/${validated.domain}`,
            transport: "streamable-http",
            message: "Send JSON-RPC 2.0 POST requests to interact with this hosted domain MCP bridge.",
          },
          405,
          { Allow: "POST, DELETE, OPTIONS" },
        );
      }

      const domainStub = env.AGENT_DO.getByName(validated.domain);
      const stateRes = await domainStub.getDomainState(validated.domain);
      let report = stateRes.ok ? stateRes.data.report : null;
      let resources = stateRes.ok ? stateRes.data.resources : null;
      let bundle = stateRes.ok ? stateRes.data.bundle : null;

      if (!report || !resources) {
        const audited = await auditDomain(validated.domain, { fetcher: probeFetcherFor(validated.domain) });
        if (!audited.ok) {
          return jsonResponse(
            { jsonrpc: "2.0", id: null, error: mcpError(-32603, audited.error) },
            400,
          );
        }
        report = audited.report;
        resources = audited.resources;
        await domainStub.saveAudit(report, resources);
      }

      if (!bundle) {
        bundle = await compileAndVerifyBundle({
          report,
          resources,
          appOrigin,
          tier: "free",
        });
      }

      if (Array.isArray(payload)) {
        const responses: Record<string, unknown>[] = [];
        for (const item of payload) {
          const r = await handleDomainMcpMessage(
            validated.domain,
            item as JsonRpcRequest,
            report,
            bundle,
          );
          if (r) responses.push(finishMcp(item, r, validated.domain));
        }
        if (responses.length === 0) {
          return new Response(null, { status: 202, headers: CORS_HEADERS });
        }
        return jsonResponse(responses, 200);
      }

      const rpcResp = await handleDomainMcpMessage(
        validated.domain,
        payload as JsonRpcRequest,
        report,
        bundle,
      );
      if (!rpcResp) {
        return new Response(null, { status: 202, headers: CORS_HEADERS });
      }
      return jsonResponse(finishMcp(payload as JsonRpcRequest, rpcResp, validated.domain), 200);
    }

    // 4. REST API Routes
    if (path === "/api/v1/config") {
      return handleConfigRequest(request, env, CORS_HEADERS);
    }

    if (path === "/api/v1/intent") {
      return await handleIntentRequest(
        request,
        env,
        CORS_HEADERS,
      );
    }

    if (path === "/api/v1/lead") {
      return await handleLeadRequest(
        request,
        env,
        track,
        CORS_HEADERS,
      );
    }

    if (method === "POST" && path === "/api/v1/telemetry") {
      // Preserve the legacy acknowledgement without accepting client-reported clicks.
      return jsonResponse({ ok: true }, 202);
    }

    if (method === "POST" && path === "/api/v1/audit") {
      const ct = (request.headers.get("content-type") || "").toLowerCase();
      let rawDomain = "";
      let isBrowserForm = false;
      let sample = false;
      let skipEval = false;

      if (ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data")) {
        const fd = await request.formData();
        const formObj: Record<string, unknown> = {};
        for (const [k, v] of fd.entries()) {
          if (typeof v === "string" && !(k in formObj)) formObj[k] = v;
        }
        sample = formObj.source === "sample";
        skipEval = syntheticInput(formObj);
        rawDomain = extractDomainInput(formObj);
        isBrowserForm = !(request.headers.get("accept") || "").includes("application/json");
      } else {
        try {
          const body = (await request.json()) as Record<string, unknown> | null;
          sample = body?.source === "sample";
          skipEval = syntheticInput(body);
          rawDomain = extractDomainInput(body);
        } catch {
          return jsonResponse({ ok: false, error: "Invalid JSON request body." }, 400);
        }
      }

      const result = await executeAndPersistAudit(rawDomain, env, probeFetcherFor(rawDomain));
      if (!result.ok) {
        return jsonResponse({ ok: false, error: result.error }, result.status);
      }

      if ((result.report.fetchSummary["/"]?.status ?? 0) === 0 || (result.report.fetchSummary["/"]?.status ?? 0) >= 500) {
        captureSentryInBackground(ctx, {
          dsn: env.SENTRY_DSN,
          level: "warning",
          route: "POST /api/v1/audit",
          domain: result.report.domain,
          message: `Target origin unreachable during audit (${result.report.fetchSummary["/"]?.error || result.report.fetchSummary["/"]?.status})`,
          extra: { fetchSummary: result.report.fetchSummary },
          fetcher,
        });
      }

      const context = { score: result.report.totalScore, grade: result.report.grade };
      if (sample) {
        track({ kind: "funnel", stage: "sample_run", route: path, context });
      } else if (!skipEval) {
        track({ kind: "funnel", stage: "real_run", route: path, context });
        track({ kind: "funnel", stage: "own_data_success", route: path, context });
        recordRun(result.report.domain, result.report);
      }
      if (isBrowserForm) {
        return Response.redirect(`${appOrigin}/audit/${encodeURIComponent(result.report.domain)}`, 303);
      }

      return jsonResponse({ ok: true, report: result.report, projectedScore: result.projectedScore }, 200);
    }

    if (method === "GET" && ["/api/v1/billing/entitlement", "/api/v1/entitlement", "/api/entitlement"].includes(path)) {
      const headers = { "Cache-Control": "private, no-store" };
      if (!bearer) return jsonResponse({ ok: false, error: "Bearer license required." }, 401, headers);
      const { data } = await env.AGENT_DO.getByName("__billing__").verifyLicenseKey(bearer);
      return jsonResponse({ ok: true, active: data.valid, tier: data.valid ? "pro" : "free",
        ...(data.valid && data.domain ? { domain: data.domain } : {}) }, 200, headers);
    }

    if (method === "POST" && path === "/api/v1/billing/activate-license") {
      return await activatePolarLicense(request, env, fetcher);
    }

    if (method === "POST" && path === "/api/v1/compile") {
      let body: Record<string, unknown> | null;
      try {
        body = request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")
          ? Object.fromEntries(await request.formData()) : await request.json();
      } catch {
        return jsonResponse({ ok: false, error: "Invalid JSON request body." }, 400);
      }

      const headerKey = request.headers.get("x-agentready-license") ?? undefined;
      const bodyKey =
        body && typeof body === "object" && !Array.isArray(body) && typeof body.licenseKey === "string"
          ? body.licenseKey
          : undefined;
      const licenseKey = bearer || bodyKey || headerKey;
      const rawDomain = extractDomainInput(body);

      const pack = body?.format === "zip";
      const owner = pack && session && request.headers.get("origin") === origin ? await sha256Hex(session) : "";
      const paymentRequired = () => jsonResponse({
        ok: false,
        error: "A paid $19 Fix-Pack for this domain is required.",
        ...exportRecovery,
      }, 403);
      if (pack) {
        const domain = normalizeAndValidateDomain(rawDomain);
        if (!domain.ok) return jsonResponse({ ok: false, error: domain.error }, 400);
        if (!syntheticInput(body)) trackExport("export_attempt", "fix-pack.zip");
        if (!owner) return paymentRequired();
        const { domains } = await billing().purchases(owner);
        if (!domains.includes(domain.domain) && !domains.includes("")) return paymentRequired();
      }
      const compiled = await executeAndPersistCompile({
        pack,
        rawDomain,
        licenseKey,
        billingSession: request.headers.get("cookie")?.match(/(?:^|;\s*)__Host-agentready=([a-f0-9-]{36})(?:;|$)/)?.[1],
        env,
        appOrigin,
        fetcher: probeFetcherFor(rawDomain),
      });

      if (!compiled.ok) {
        if (compiled.status === 400) return jsonResponse({ ok: false, code: compiled.code, error: compiled.error }, 400);
        track({
          kind: "friction", route: path, category: "verifier_fail", rule: compiled.code,
          message: compiled.error, context: { status: compiled.status },
        });
        captureSentryInBackground(ctx, {
          dsn: env.SENTRY_DSN,
          level: "warning",
          route: "POST /api/v1/compile",
          domain: rawDomain,
          message: `Compile failed (${compiled.code}): ${compiled.error}`,
          extraTags: { code: compiled.code },
          fetcher,
        });
        return jsonResponse(
          {
            ok: false,
            code: compiled.code,
            error: compiled.error,
            ...exportRecovery,
            proUpgradeUrl: polarCheckoutUrl,
          },
          compiled.status,
        );
      }

      if (pack) {
        const download = fixPack(compiled.bundle, { report: compiled.report, resources: compiled.resources });
        // Claim only after generating the archive. Concurrent claims serialize in the billing DO.
        const domain = compiled.report.domain;
        if (!(await billing().purchases(owner, domain)).domains.includes(domain)) return paymentRequired();
        if (!syntheticInput(body)) trackExport("export", "fix-pack.zip");
        return download;
      }
      if (!syntheticInput(body)) recordRun(compiled.report.domain, {
        totalScore: compiled.report.totalScore, rules: compiled.report.rules, afterScore: compiled.bundle.afterScore,
      });
      track({
        kind: "funnel", stage: "real_run", route: path,
        context: {
          beforeScore: compiled.bundle.beforeScore,
          afterScore: compiled.bundle.afterScore,
          generator: compiled.bundle.generator,
          tier: compiled.bundle.tier,
        },
      });

      return jsonResponse(
        {
          ok: true,
          report: compiled.report,
          bundle: compiled.bundle,
          remainingCompiles: compiled.remainingCompiles,
        },
        200,
      );
    }

    if (method === "GET" && path === "/api/v1/leaderboard") {
      const entries = await publicLeaderboard(env, 50);
      return jsonResponse({ ok: true, entries }, 200);
    }

    if (path === "/api/webhooks/polar") {
      if (method !== "POST") {
        return new Response(null, { status: 405, headers: { Allow: "POST, OPTIONS" } });
      }
      if (!env.POLAR_WEBHOOK_SECRET?.trim()) {
        return jsonResponse({ ok: false, error: "Webhook signing secret is not configured." }, 503);
      }
      const rawBody = await readBoundedBody(request, POLAR_MAX_BYTES);
      if (!rawBody) return jsonResponse({ ok: false, error: "Webhook body too large." }, 413);
      const reason = await polarSignatureFailure(request.headers, rawBody, env.POLAR_WEBHOOK_SECRET);
      if (reason) {
        const denied = jsonResponse({ ok: false, error: "Invalid Polar webhook HMAC signature." }, 401);
        if (reason === "unsigned") return denied;
        track({
          kind: "friction", route: path, category: "billing", rule: "polar_webhook_invalid_signature",
          message: "Invalid Polar webhook HMAC signature.", context: { status: 401 },
        });
        captureSentryInBackground(ctx, {
          dsn: env.SENTRY_DSN,
          level: "warning",
          route: "POST /api/webhooks/polar",
          message: "Rejected invalid Polar webhook HMAC signature",
          extra: {
            reason,
            bodyBytes: rawBody.byteLength,
            headers: Object.fromEntries(
              ["webhook-id", "webhook-timestamp", "webhook-signature", "x-polar-signature"].map(name => [
                name, { present: request.headers.has(name), length: request.headers.get(name)?.length ?? 0 },
              ]),
            ),
          },
          fetcher,
        });
        return denied;
      }

      let eventPayload: Record<string, unknown>;
      try {
        eventPayload = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(rawBody)) as Record<string, unknown>;
      } catch {
        return jsonResponse({ ok: false, error: "Malformed webhook JSON body." }, 400);
      }

      const eventType = eventPayload?.type;
      const data = eventPayload?.data;
      if (typeof eventType !== "string" || !data || typeof data !== "object") {
        return jsonResponse({ ok: true, ignored: "unsupported" });
      }
      const d = data as Record<string, unknown>;
      const str = (value: unknown) => typeof value === "string" ? value.trim() : "";
      const field = (obj: unknown, name: string) =>
        obj && typeof obj === "object" ? str((obj as Record<string, unknown>)[name]) : "";
      const productIds = [str(d.product_id), str(eventPayload.product_id), field(d.product, "id"),
        field(d.subscription, "product_id"), field(d.order, "product_id")].filter(Boolean);
      const productId = productIds[0] || "";
      const refund = ["refund.created", "refund.updated"].includes(eventType) && d.status === "succeeded";
      if ((!productId && !refund) || productIds.some(id => id !== productId || !productTier(env, id))) {
        return jsonResponse({ ok: true, ignored: "other_product" });
      }
      const isPayment = eventType === "subscription.active" || eventType === "order.paid";
      const renewal = ["subscription.cycled", "subscription.resumed", "subscription.uncanceled"].includes(eventType);
      const revoke = refund || ["order.refunded", "subscription.revoked", "subscription.canceled",
        "subscription.cancelled", "subscription.expired", "subscription.paused"].includes(eventType);
      if (!isPayment && !renewal && !revoke) return jsonResponse({ ok: true, ignored: "unsupported" });

      const rawDomain = field(d.metadata, "domain") || field(d.custom_field_data, "domain");
      const norm = rawDomain && normalizeAndValidateDomain(rawDomain);
      const licenseOnly = !field(d.metadata, "workspace_id");
      const cleanDomain = !licenseOnly && norm && norm.ok ? norm.domain : "";
      const key = str(d.license_key) || str(d.key) || field(d.properties, "license_key");
      const deadlines = [d.expires_at, d.ends_at, d.current_period_end, field(d.subscription, "current_period_end") || null]
        .filter(value => value != null).map(value => Date.parse(str(value)));
      const expires = deadlines.length ? Math.min(...deadlines) : 0;
      const changed = Date.parse(str(eventPayload.timestamp ?? d.modified_at));
      const active = !revoke && (!deadlines.length || expires > Date.now()) && (!rawDomain || !!cleanDomain || licenseOnly);
      const status = active ? "active" : "revoked";
      // Only Standard Webhooks signs the ID. Legacy delivery identity must come from the signed bytes.
      const eventId = request.headers.get("webhook-signature")?.trim()
        ? request.headers.get("webhook-id")!
        : "body:" + btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", rawBody))));
      const { recorded, resumeMonitor } = await billing().recordBillingEntitlement({
        totalAmountCents: productionRequest ? productionOrderTotal(eventPayload, d) : undefined,
        eventId, eventType, productId, active, domain: cleanDomain, reference: field(d.metadata, "reference_id"),
        key: refund || (licenseOnly && active) ? "" : key,
        customer: refund ? "" : str(d.customer_id) || field(d.customer, "id"),
        subscription: eventType.startsWith("subscription.") ? str(d.id) : str(d.subscription_id),
        order: eventType.startsWith("order.") ? str(d.id) : str(d.order_id),
        expires: Number.isFinite(expires) ? expires : 0,
        changed: Number.isFinite(changed) ? changed : Date.now(),
      });
      if (resumeMonitor) await env.AGENT_DO.getByName("monitor:" + resumeMonitor).resumeMonitor();
      if (productId && productId !== env.POLAR_PRODUCT_ID) {
        return jsonResponse({ ok: true, mode: "purchase", recorded });
      }
      if (licenseOnly) return jsonResponse({ ok: true, mode: "license_key_activation" });
      return jsonResponse({
        ok: true,
        eventType,
        status,
        domain: cleanDomain || null,
        duplicate: !recorded,
      });
    }

    // 5. Dynamic SVG Badge (/badge/:domain.svg)
    if (method === "GET" && path.startsWith("/badge/") && path.endsWith(".svg")) {
      const rawDom = decodeURIComponent(path.slice("/badge/".length, -".svg".length));
      const validated = normalizeAndValidateDomain(rawDom);
      if (!validated.ok) {
        return new Response(renderDynamicBadgeSvg("invalid", null, null), {
          status: 400,
          headers: {
            "Content-Type": "image/svg+xml; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }

      const result = await loadReport(validated.domain);
      const report = result.ok ? result.report : null;
      const svg = renderDynamicBadgeSvg(
        validated.domain,
        report ? report.totalScore : null,
        report ? report.grade : null,
      );
      return new Response(svg, {
        status: 200,
        headers: {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Cache-Control": "public, max-age=300, s-maxage=900, stale-while-revalidate=3600",
          ...CORS_HEADERS,
        },
      });
    }

    // 6. HTML Web UI Pages
    if (method === "GET" && path === "/b2b-agency-api") {
      return htmlResponse(renderAgencyPage({ appOrigin, polarCheckoutUrl }));
    }

    if (method === "GET" && path.startsWith("/compare/")) {
      const pair = /^\/compare\/([^/]+)\/([^/]+)\/?$/.exec(path);
      const left = normalizeAndValidateDomain(pair?.[1] ?? "");
      const right = normalizeAndValidateDomain(pair?.[2] ?? "");
      if (!pair || !left.ok || !right.ok || left.domain === right.domain ||
          pair.slice(1).some(host => /[%@:#\\]/.test(host))) {
        return htmlResponse(renderLayout({
          title: "Invalid comparison — AgentReady",
          description: "Choose two distinct public domains.",
          canonicalUrl: appOrigin + "/leaderboard",
          currentPath: "/leaderboard",
          polarCheckoutUrl,
          bodyHtml: '<section class="card"><h1>Choose two different public domains</h1><a href="/leaderboard">Browse comparisons</a></section>',
        }), 400);
      }
      const [a, b] = await Promise.all([loadReport(left.domain), loadReport(right.domain)]);
      if (!a.ok) return jsonResponse(a, a.status);
      if (!b.ok) return jsonResponse(b, b.status);
      return htmlResponse(renderComparisonPage({ appOrigin, polarCheckoutUrl, a: a.report, b: b.report }));
    }

    const diagnostic = diagnostics.find(d => d.path === path);
    if (method === "GET" && (path === "/" || diagnostic)) {
      const entries = await publicLeaderboard(env, 10);
      return htmlResponse(
        renderHomePage({
          diagnostic,
          appOrigin,
          polarCheckoutUrl,
          leaderboard: entries,
        }),
      );
    }

    if (method === "GET" && path === "/leaderboard") {
      const entries = await publicLeaderboard(env, 50);
      return htmlResponse(
        renderLeaderboardPage({
          appOrigin,
          polarCheckoutUrl,
          entries,
        }),
      );
    }

    if (method === "GET" && path.startsWith("/audit/")) {
      const rawDom = decodeURIComponent(path.slice("/audit/".length)).replace(/\/+$/, "");
      const validated = normalizeAndValidateDomain(rawDom);
      if (!validated.ok) {
        captureSentryInBackground(ctx, {
          dsn: env.SENTRY_DSN,
          level: "warning",
          route: "GET /audit/:domain",
          domain: rawDom,
          message: `Blocked audit scorecard route: ${validated.error}`,
          fetcher,
        });
        return htmlResponse(
          renderLayout({
            title: "Blocked or Invalid Domain — AgentReady",
            description: "Target hostname failed public domain SSRF validation.",
            canonicalUrl: `${appOrigin}/`,
            currentPath: "/audit",
            polarCheckoutUrl,
            bodyHtml: `<section class="card"><h1>Domain Validation Failed</h1><div class="err-box">${escapeHtml(validated.error)}</div><p style="margin-top:1rem"><a class="btn btn-ink" href="/">Return to Audit</a></p></section>`,
          }),
          400,
        );
      }

      const domainStub = env.AGENT_DO.getByName(validated.domain);
      const state = await domainStub.getDomainState(validated.domain);
      let report = state.ok ? state.data.report : null;
      const bundle = state.ok ? state.data.bundle : null;

      if (!report) {
        const audited = await executeAndPersistAudit(validated.domain, env, probeFetcherFor(validated.domain));
        if (!audited.ok) {
          return htmlResponse(
            renderLayout({
              title: "Audit Error — AgentReady",
              description: "Unable to complete live domain audit.",
              canonicalUrl: `${appOrigin}/`,
              currentPath: "/audit",
              polarCheckoutUrl,
              bodyHtml: `<section class="card"><h1>Audit Failed</h1><div class="err-box">${escapeHtml(audited.error)}</div></section>`,
            }),
            audited.status,
          );
        }
        report = audited.report;
      }

      return htmlResponse(
        renderAuditScorecardPage({
          appOrigin,
          polarCheckoutUrl,
          report,
          bundle,
        }),
      );
    }

    if (method === "GET" && path === "/pricing") {
      return htmlResponse(renderPricingPage({ appOrigin, polarCheckoutUrl }));
    }

    if (method === "GET" && path === "/docs") {
      return htmlResponse(renderDocsPage({ appOrigin, polarCheckoutUrl }));
    }

    if (method === "GET" && path === "/privacy") {
      return htmlResponse(renderLegalPage({ appOrigin, polarCheckoutUrl, kind: "privacy" }));
    }

    if (method === "GET" && path === "/terms") {
      return htmlResponse(renderLegalPage({ appOrigin, polarCheckoutUrl, kind: "terms" }));
    }

    // Delegate approved static asset paths if reached inside Worker
    if (
      method === "GET" &&
      env.ASSETS &&
      (path === "/logo.png" ||
        path === "/favicon.png" ||
        path === "/assets/advisor-chat.js" ||
        path === "/assets/advisor-chat.css" ||
        path === "/assets/home-app.js")
    ) {
      return env.ASSETS.fetch(request);
    }

    return jsonResponse({ ok: false, error: `Route ${method} ${path} not found.` }, 404);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const inferredDomain = path.startsWith("/audit/")
      ? decodeURIComponent(path.slice("/audit/".length)).split("/")[0]
      : path.startsWith("/mcp/")
        ? decodeURIComponent(path.slice("/mcp/".length)).split("/")[0]
        : undefined;
    track({
      kind: "error", route: path, errorName: err instanceof Error ? err.name : "Error",
      message, stack: err instanceof Error ? err.stack ?? "" : "", context: { method },
    });
    captureSentryInBackground(ctx, {
      dsn: env.SENTRY_DSN,
      level: "error",
      route: `${method} ${path}`,
      domain: inferredDomain,
      message: `Unhandled Worker exception: ${message}`,
      error: err,
      fetcher,
    });
    if (method === "POST" && (path === "/mcp" || path.startsWith("/mcp/"))) {
      return jsonResponse({ jsonrpc: "2.0", id: null, error: mcpError(-32603, "Internal verifier error.") }, 500);
    }
    return jsonResponse({ ok: false, error: "Internal verifier error." }, 500);
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    return handleWorkerRequest(request, env, ctx);
  },
} satisfies ExportedHandler<WorkerEnv>;
