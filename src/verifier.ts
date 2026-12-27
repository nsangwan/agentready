import { parseOpenApiDocument } from "./openapi";
import {
  buildBotAccessMatrix,
  isBotAllowedPath,
  isBotAllowedRoot,
  parseRobotsTxt,
} from "./robots";
import type {
  AuditReport,
  DiagnosticConfidence,
  ExtractedDomainSignals,
  ExtractedLink,
  FetchClassification,
  FetchDiagnostic,
  FetchedResource,
  Grade,
  OpenApiOperation,
  PillarId,
  PillarSummary,
  ResourceMap,
  RuleResult,
  SitemapCoverage,
} from "./types";

export { buildBotAccessMatrix, isBotAllowedPath, isBotAllowedRoot, parseRobotsTxt };

export const AUDIT_PATHS = [
  "/",
  "/robots.txt",
  "/sitemap.xml",
  "/llms.txt",
  "/.well-known/mcp.json",
  "/.well-known/mcp/server-card.json",
  "/openapi.json",
  "/.well-known/security.txt",
] as const;

export const EXTENDED_DISCOVERY_PATHS = [
  "/llms-full.txt",
  "/.well-known/agent.json",
] as const;

export const APPROVED_SELF_AUDIT_PATHS = new Set<string>([
  ...AUDIT_PATHS,
  ...EXTENDED_DISCOVERY_PATHS,
  "/openapi.yaml",
  "/swagger.yaml",
]);

const MAX_AUDIT_REQUESTS = 14;
const MAX_CUMULATIVE_AUDIT_BYTES = 2_500_000;
const AUDIT_DEADLINE_MS = 10_000;

export const FETCH_TIMEOUT_MS = 6_000;
export const MAX_RESOURCE_BYTES = 250 * 1024; // 250 KB
const MAX_REDIRECT_HOPS = 4;

const BLOCKED_EXACT_HOSTS = new Set([
  "localhost",
  "local",
  "broadcasthost",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "instance-data",
  "host.docker.internal",
  "kubernetes.default",
  "kubernetes.default.svc",
  "lvh.me",
]);

const BLOCKED_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".intranet",
  ".corp",
  ".lan",
  ".home.arpa",
  ".arpa",
  ".invalid",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
  ".localtest.me",
  ".lvh.me",
];

export function scoreToGrade(score: number): Grade {
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 65) return "C";
  if (score >= 50) return "D";
  return "F";
}

export function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
    octets.push(n);
  }
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 current network
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

export function isIpLiteral(host: string): boolean {
  const stripped = host.replace(/^\[|\]$/g, "");
  if (stripped.includes(":")) return true; // IPv6 literal
  if (/^\d+$/.test(stripped)) return true; // decimal integer IPv4
  if (/^0x[0-9a-f]+$/i.test(stripped)) return true; // hex integer IPv4
  const labels = stripped.split(".");
  if (labels.every((l) => /^\d+$/.test(l) || /^0x[0-9a-f]+$/i.test(l))) {
    return true; // dotted decimal/octal/hex IPv4
  }
  return false;
}

export function validatePublicHostname(rawHost: string): { ok: true; hostname: string } | { ok: false; error: string; blocked?: true } {
  const hostname = rawHost.trim().toLowerCase().replace(/\.$/, "");
  if (!hostname) {
    return { ok: false, error: "Domain cannot be empty." };
  }
  if (hostname.length > 253) {
    return { ok: false, error: "Domain exceeds maximum 253-character DNS length." };
  }
  if (hostname.includes("[") || hostname.includes("]") || hostname.includes(":")) {
    return { ok: false, blocked: true, error: "IPv6 literals and port suffixes are blocked; provide a public registered domain." };
  }
  if (isIpLiteral(hostname)) {
    if (isPrivateOrReservedIpv4(hostname)) {
      return { ok: false, blocked: true, error: "Private, loopback, link-local, and CGNAT IP literals are blocked (SSRF protection). Enter a public domain such as example.com." };
    }
    return { ok: false, blocked: true, error: "Raw IP literals are blocked; provide a public registered domain name." };
  }
  if (BLOCKED_EXACT_HOSTS.has(hostname)) {
    return { ok: false, blocked: true, error: `Reserved internal hostname "${hostname}" is blocked (SSRF protection). Enter a public domain such as example.com.` };
  }
  for (const suffix of BLOCKED_SUFFIXES) {
    if (hostname.endsWith(suffix)) {
      return { ok: false, blocked: true, error: `Internal or rebinding domain suffix "${suffix}" is blocked (SSRF protection). Enter a public domain such as example.com.` };
    }
  }
  const labels = hostname.split(".");
  if (labels.length < 2) {
    return { ok: false, error: "Single-label hostnames are blocked; enter a full public domain such as example.com." };
  }
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      return { ok: false, error: `Invalid DNS label "${label}" in domain.` };
    }
  }
  const tld = labels[labels.length - 1];
  if (!/^(?:[a-z]{2,24}|xn--[a-z0-9]{2,59})$/.test(tld)) {
    return { ok: false, error: `Invalid top-level domain ".${tld}".` };
  }
  return { ok: true, hostname };
}

export const DOMAIN_INPUT_KEYS = [
  "domain",
  "domain_name",
  "domainname",
  "url",
  "website",
  "website_url",
  "websiteurl",
  "site",
  "site_url",
  "siteurl",
  "store_url",
  "storeurl",
  "store",
  "shop",
  "shop_url",
  "shopurl",
  "merchant_url",
  "merchanturl",
  "host",
  "hostname",
  "origin",
  "target",
  "target_url",
  "targeturl",
  "targetdomain",
  "sitedomain",
  "storedomain",
  "companydomain",
  "webdomain",
  "domainurl",
  "pageurl",
  "endpoint",
  "base_url",
  "baseurl",
  "homepage",
  "homepage_url",
  "homepageurl",
  "web_url",
  "weburl",
  "uri",
  "href",
  "originUrl",
  "endpointUrl",
  "link",
  "address",
  "domains",
  "urls",
  "sites",
  "websites",
  "targets",
  "input",
  "query",
  "q",
  "value",
  "text",
] as const;

const DOMAIN_WRAPPER_KEYS = [
  "arguments",
  "args",
  "params",
  "parameters",
  "input",
  "data",
  "request",
  "payload",
  "body",
  "target",
  "site",
  "website",
  "store",
  "shop",
  "merchant",
  "domain",
] as const;

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_EXTRACT_DEPTH = 4;
const MAX_JSON_PARSE_CHARS = 8_192;
const MAX_OBJECT_KEYS = 64;
const MAX_ARRAY_ITEMS = 8;

function normalizeKeyName(key: string): string {
  return key.toLowerCase().replace(/[-_\s]+/g, "");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function extractDomainInputBounded(input: unknown, depth: number): string {
  if (depth > MAX_EXTRACT_DEPTH || input == null) return "";

  if (typeof input === "string") {
    if (input.length > MAX_JSON_PARSE_CHARS) return "";
    const trimmed = input.trim();
    if (!trimmed) return "";
    const looksJson =
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"'));
    if (looksJson) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === "string") {
          return extractDomainInputBounded(parsed, depth + 1);
        }
        if (Array.isArray(parsed) || isPlainRecord(parsed)) {
          return extractDomainInputBounded(parsed, depth + 1);
        }
        return "";
      } catch {
        // Fall through and treat as a raw domain/token string.
      }
    }
    return input;
  }

  if (Array.isArray(input)) {
    const limit = Math.min(input.length, MAX_ARRAY_ITEMS);
    for (let i = 0; i < limit; i += 1) {
      const candidate = extractDomainInputBounded(input[i], depth + 1);
      if (candidate.trim()) return candidate;
    }
    return "";
  }

  if (!isPlainRecord(input)) return "";

  const ownKeys = Object.keys(input).slice(0, MAX_OBJECT_KEYS);
  const exactMap = new Map<string, unknown>();
  const normalizedMap = new Map<string, unknown>();
  for (const k of ownKeys) {
    if (k.length > 64 || DANGEROUS_KEYS.has(k)) continue;
    if (!Object.prototype.hasOwnProperty.call(input, k)) continue;
    const val = input[k];
    exactMap.set(k, val);
    const norm = normalizeKeyName(k);
    if (norm && !normalizedMap.has(norm)) {
      normalizedMap.set(norm, val);
    }
  }

  // Pass 1: exact alias keys in priority order
  for (const key of DOMAIN_INPUT_KEYS) {
    if (!exactMap.has(key)) continue;
    const candidate = extractDomainInputBounded(exactMap.get(key), depth + 1);
    if (candidate.trim()) return candidate;
  }

  // Pass 2: case/separator-normalized alias keys in priority order
  for (const key of DOMAIN_INPUT_KEYS) {
    const normKey = normalizeKeyName(key);
    if (!normalizedMap.has(normKey)) continue;
    const candidate = extractDomainInputBounded(normalizedMap.get(normKey), depth + 1);
    if (candidate.trim()) return candidate;
  }

  // Pass 3: nested wrapper objects/arrays/JSON payloads
  for (const wrapperKey of DOMAIN_WRAPPER_KEYS) {
    const val = exactMap.has(wrapperKey)
      ? exactMap.get(wrapperKey)
      : normalizedMap.get(normalizeKeyName(wrapperKey));
    if (val == null || typeof val === "number" || typeof val === "boolean") continue;
    const candidate = extractDomainInputBounded(val, depth + 1);
    if (candidate.trim()) return candidate;
  }

  return "";
}

export function extractDomainInput(input: unknown): string {
  return extractDomainInputBounded(input, 0);
}

function unwrapDomainToken(input: string): string {
  let value = input.trim();
  for (let i = 0; i < 4; i += 1) {
    const prev = value;
    // Strip sentence punctuation before parsing the URL, including outside wrappers.
    value = value.replace(/[.,;!]+$/, "").trimEnd();
    // Unwrap markdown link: [label](target) or [label](<target> "title")
    const mdLink = /^\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)$/.exec(value);
    if (mdLink) {
      value = mdLink[1].trim();
    }
    // Unwrap a single matching pair of backticks, straight/curly quotes, angle brackets, or parentheses
    if (
      value.length >= 2 &&
      ((value.startsWith("`") && value.endsWith("`")) ||
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")) ||
        (value.startsWith("\u201c") && value.endsWith("\u201d")) ||
        (value.startsWith("\u2018") && value.endsWith("\u2019")) ||
        (value.startsWith("<") && value.endsWith(">")) ||
        (value.startsWith("(") && value.endsWith(")")))
    ) {
      value = value.slice(1, -1).trim();
    }
    if (value === prev) break;
  }
  return value;
}

export function isEmptyDomainToken(input: string): boolean {
  const trimmed = input.trim();
  return trimmed.length <= 512 && !unwrapDomainToken(trimmed);
}

export function normalizeAndValidateDomain(
  rawInput: string,
): { ok: true; domain: string; originUrl: string } | { ok: false; error: string; blocked?: true } {
  if (typeof rawInput !== "string") {
    return { ok: false, error: "Domain input must be a string." };
  }
  const rawTrimmed = rawInput.trim();
  if (!rawTrimmed) {
    return { ok: false, error: "Enter a public domain name to run the Agent-Readiness audit." };
  }
  if (rawTrimmed.length > 512) {
    return { ok: false, error: "Input URL exceeds maximum allowed length." };
  }
  const trimmed = unwrapDomainToken(rawTrimmed);
  if (!trimmed) {
    return { ok: false, error: "Enter a public domain name to run the Agent-Readiness audit." };
  }

  let candidate = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    candidate = trimmed;
  } else if (/^\/\/[^/\s]/.test(trimmed)) {
    candidate = `https:${trimmed}`;
  } else if (/^[a-zA-Z0-9.-]+:\d{1,5}(?:[/?#]|$)/.test(trimmed)) {
    candidate = `https://${trimmed}`;
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return { ok: false, error: "Only public HTTP/HTTPS domains are supported." };
  } else {
    candidate = `https://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: "Malformed URL or domain name." };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: "Only HTTP and HTTPS protocols are permitted." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, blocked: true, error: "URLs containing embedded credentials are blocked." };
  }
  if (parsed.port && parsed.port !== "443" && parsed.port !== "80") {
    return { ok: false, blocked: true, error: "Non-standard ports are blocked; public web endpoints must listen on 443 or 80." };
  }

  const hostCheck = validatePublicHostname(parsed.hostname);
  if (!hostCheck.ok) {
    return hostCheck;
  }

  return {
    ok: true,
    domain: hostCheck.hostname,
    originUrl: `https://${hostCheck.hostname}`,
  };
}

function validateRedirectUrl(
  target: URL,
  sourceUrl?: URL,
  requiredOrigin?: string,
): { ok: true } | { ok: false; error: string } {
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    return { ok: false, error: "Blocked redirect to non-HTTP(S) scheme." };
  }
  if (target.username || target.password) {
    return { ok: false, error: "Blocked redirect containing credentials." };
  }
  if (target.port && target.port !== "443" && target.port !== "80") {
    return { ok: false, error: "Blocked redirect to non-standard port." };
  }
  const hostCheck = validatePublicHostname(target.hostname);
  if (!hostCheck.ok) {
    return { ok: false, error: `Blocked unsafe redirect target: ${hostCheck.error}` };
  }
  if (sourceUrl && sourceUrl.protocol === "https:" && target.protocol === "http:") {
    return { ok: false, error: "Blocked HTTPS-to-HTTP protocol downgrade." };
  }
  if (requiredOrigin && target.origin.toLowerCase() !== requiredOrigin.toLowerCase()) {
    return { ok: false, error: `Blocked cross-origin redirect to ${target.origin} (expected ${requiredOrigin}).` };
  }
  return { ok: true };
}

function classifyFetchedResource(
  path: string,
  status: number,
  contentType: string,
  body: string,
  headers: Headers,
): { classification: FetchClassification; confidence: DiagnosticConfidence; diagnosticEvidence: string } {
  const sample = body.slice(0, 4096);
  const lowerSample = sample.toLowerCase();
  const cfMitigated = (headers.get("cf-mitigated") || "").toLowerCase();
  const serverHdr = (headers.get("server") || "").toLowerCase();

  if (status === 429) {
    return {
      classification: "rate_limited",
      confidence: "high",
      diagnosticEvidence: "HTTP 429 Too Many Requests returned by origin or edge rate limiter.",
    };
  }

  const hasChallengeMarkers =
    cfMitigated.includes("challenge") ||
    /just a moment|attention required|verify you are human|cf-browser-verification|captcha|access denied.*ray id|vercel security checkpoint/i.test(sample);

  if ((status === 403 || status === 503 || status === 200) && hasChallengeMarkers) {
    return {
      classification: "challenge_page",
      confidence: cfMitigated.includes("challenge") || status === 403 || status === 503 ? "high" : "medium",
      diagnosticEvidence: `Bot/WAF challenge signature detected (HTTP ${status}${serverHdr ? `, server: ${serverHdr}` : ""}).`,
    };
  }

  if (status === 403 || status === 401) {
    return {
      classification: "access_denied",
      confidence: "high",
      diagnosticEvidence: `Origin returned HTTP ${status} access denied to unauthenticated crawler.`,
    };
  }

  if (status === 404 || status === 410) {
    return {
      classification: "not_found",
      confidence: "high",
      diagnosticEvidence: `HTTP ${status} not found.`,
    };
  }

  if (status >= 200 && status < 300) {
    if (path !== "/" && isHtmlPayload(body, contentType)) {
      return {
        classification: "soft_404",
        confidence: "high",
        diagnosticEvidence: `Non-HTML endpoint ${path} returned HTML payload (likely SPA fallback router).`,
      };
    }
    if (path === "/" && isHtmlPayload(body, contentType)) {
      const hasSpaRoot = /<div\s+id=["'](?:root|app|__next|__nuxt)["'][^>]*>\s*<\/div>/i.test(body);
      const scriptCount = (body.match(/<script\b/gi) || []).length;
      const visLen = extractVisibleText(body).length;
      if ((hasSpaRoot && visLen < 200) || (visLen < 120 && scriptCount >= 3) || lowerSample.includes("enable javascript to run this app")) {
        return {
          classification: "csr_shell",
          confidence: hasSpaRoot ? "high" : "medium",
          diagnosticEvidence: `Root HTML appears to be a client-rendered shell (${visLen} visible chars, ${scriptCount} script tags).`,
        };
      }
    }
    return {
      classification: "ok",
      confidence: "high",
      diagnosticEvidence: `HTTP ${status} valid response.`,
    };
  }

  return {
    classification: "network_error",
    confidence: "medium",
    diagnosticEvidence: `Unexpected HTTP status ${status}.`,
  };
}

async function readBodyBounded(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; byteLength: number; truncated: boolean }> {
  if (!response.body) {
    return { text: "", byteLength: 0, truncated: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const decoder = new TextDecoder("utf-8");
  return {
    text: decoder.decode(merged),
    byteLength: total,
    truncated,
  };
}

export type AuditBudget = {
  remainingRequests: number;
  remainingBytes: number;
  deadlineMs: number;
};

export async function fetchResourceSafe(
  originUrl: string,
  path: string,
  fetcher: typeof fetch = fetch,
  timeoutMs: number = FETCH_TIMEOUT_MS,
  options?: { requiredOrigin?: string; maxBytes?: number; budget?: AuditBudget },
): Promise<FetchedResource> {
  const startedAt = Date.now();
  const budget = options?.budget;
  let initialParsed: URL;
  try {
    initialParsed = new URL(path, originUrl);
  } catch {
    return {
      path,
      url: `${originUrl}${path}`,
      ok: false,
      status: 0,
      contentType: "",
      corsOrigin: null,
      body: "",
      byteLength: 0,
      truncated: false,
      durationMs: 0,
      error: "Malformed resource URL.",
      classification: "network_error",
      confidence: "high",
      provenance: "live",
    };
  }

  const initialCheck = validateRedirectUrl(initialParsed, undefined, options?.requiredOrigin);
  if (!initialCheck.ok) {
    return {
      path,
      url: initialParsed.toString(),
      ok: false,
      status: 0,
      contentType: "",
      corsOrigin: null,
      body: "",
      byteLength: 0,
      truncated: false,
      durationMs: 0,
      error: initialCheck.error,
      classification: "network_error",
      confidence: "high",
      provenance: "live",
    };
  }

  const effectiveTimeout = budget
    ? Math.max(100, Math.min(timeoutMs, budget.deadlineMs - Date.now()))
    : timeoutMs;

  if (budget && Date.now() >= budget.deadlineMs) {
    return {
      path,
      url: initialParsed.toString(),
      ok: false,
      status: 0,
      contentType: "",
      corsOrigin: null,
      body: "",
      byteLength: 0,
      truncated: false,
      durationMs: 0,
      error: "Audit deadline exceeded.",
      classification: "timeout",
      confidence: "high",
      provenance: "live",
    };
  }

  const initialUrl = initialParsed.toString();
  const redirectChain: string[] = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("timeout"), effectiveTimeout);

  try {
    let currentParsed = initialParsed;
    let currentUrl = initialUrl;
    let response: Response | null = null;

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      if (budget) {
        if (budget.remainingRequests <= 0) {
          return {
            path,
            url: currentUrl,
            finalUrl: currentUrl,
            ...(redirectChain.length ? { redirectChain } : {}),
            ok: false,
            status: 0,
            contentType: "",
            corsOrigin: null,
            body: "",
            byteLength: 0,
            truncated: false,
            durationMs: Date.now() - startedAt,
            error: "Audit request budget exhausted.",
            classification: "network_error",
            confidence: "high",
            provenance: "live",
          };
        }
        budget.remainingRequests--;
      }
      const acceptHeader =
        path === "/"
          ? "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8"
          : path.endsWith(".json")
            ? "application/json,text/plain;q=0.8,*/*;q=0.5"
            : path.endsWith(".xml")
              ? "application/xml,text/xml;q=0.9,*/*;q=0.5"
              : path.endsWith(".yaml") || path.endsWith(".yml")
                ? "application/yaml,text/yaml,text/plain;q=0.9,*/*;q=0.5"
                : "text/markdown,text/plain;q=0.9,*/*;q=0.5";

      const res = await fetcher(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Accept: acceptHeader,
          "User-Agent": "AgentReadyVerifier/1.0 (+https://agentready.pistacks.com)",
        },
      });

      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!location) {
          response = res;
          break;
        }
        if (hop === MAX_REDIRECT_HOPS) {
          return {
            path,
            url: currentUrl,
            finalUrl: currentUrl,
            redirectChain,
            ok: false,
            status: res.status,
            contentType: "",
            corsOrigin: null,
            body: "",
            byteLength: 0,
            truncated: false,
            durationMs: Date.now() - startedAt,
            error: "Exceeded maximum redirect hops (4).",
            classification: "redirect_loop",
            confidence: "high",
            diagnosticEvidence: `Stopped after ${MAX_REDIRECT_HOPS} redirect hops.`,
            provenance: "live",
          };
        }
        let nextTarget: URL;
        try {
          nextTarget = new URL(location, currentUrl);
        } catch {
          return {
            path,
            url: currentUrl,
            finalUrl: currentUrl,
            redirectChain,
            ok: false,
            status: res.status,
            contentType: "",
            corsOrigin: null,
            body: "",
            byteLength: 0,
            truncated: false,
            durationMs: Date.now() - startedAt,
            error: "Malformed redirect Location header.",
            classification: "network_error",
            confidence: "high",
            provenance: "live",
          };
        }
        const redirectCheck = validateRedirectUrl(nextTarget, currentParsed, options?.requiredOrigin);
        if (!redirectCheck.ok) {
          return {
            path,
            url: currentUrl,
            finalUrl: currentUrl,
            redirectChain,
            ok: false,
            status: 0,
            contentType: "",
            corsOrigin: null,
            body: "",
            byteLength: 0,
            truncated: false,
            durationMs: Date.now() - startedAt,
            error: redirectCheck.error,
            classification: "network_error",
            confidence: "high",
            provenance: "live",
          };
        }
        redirectChain.push(`${res.status} -> ${nextTarget.origin}${nextTarget.pathname}`);
        currentParsed = nextTarget;
        currentUrl = nextTarget.toString();
        continue;
      }

      response = res;
      break;
    }

    if (!response) {
      return {
        path,
        url: initialUrl,
        finalUrl: currentUrl,
        redirectChain,
        ok: false,
        status: 0,
        contentType: "",
        corsOrigin: null,
        body: "",
        byteLength: 0,
        truncated: false,
        durationMs: Date.now() - startedAt,
        error: "No HTTP response received.",
        classification: "network_error",
        confidence: "high",
        provenance: "live",
      };
    }

    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    const corsOrigin = response.headers.get("access-control-allow-origin");
    const allowedBytes = budget
      ? Math.max(0, Math.min(options?.maxBytes ?? MAX_RESOURCE_BYTES, MAX_RESOURCE_BYTES, budget.remainingBytes))
      : Math.min(options?.maxBytes ?? MAX_RESOURCE_BYTES, MAX_RESOURCE_BYTES);
    const bounded = await readBodyBounded(response, allowedBytes);
    if (budget) {
      budget.remainingBytes = Math.max(0, budget.remainingBytes - bounded.byteLength);
    }
    const diag = classifyFetchedResource(path, response.status, contentType, bounded.text, response.headers);

    return {
      path,
      url: currentUrl,
      finalUrl: currentUrl,
      ...(redirectChain.length > 0 ? { redirectChain } : {}),
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      contentType,
      corsOrigin,
      body: bounded.text,
      byteLength: bounded.byteLength,
      truncated: bounded.truncated,
      durationMs: Date.now() - startedAt,
      classification: diag.classification,
      confidence: diag.confidence,
      diagnosticEvidence: diag.diagnosticEvidence,
      provenance: "live",
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const timedOut = controller.signal.aborted || msg.toLowerCase().includes("abort") || msg.toLowerCase().includes("timeout");
    return {
      path,
      url: initialUrl,
      finalUrl: initialUrl,
      ...(redirectChain.length > 0 ? { redirectChain } : {}),
      ok: false,
      status: 0,
      contentType: "",
      corsOrigin: null,
      body: "",
      byteLength: 0,
      truncated: false,
      durationMs: Date.now() - startedAt,
      error: timedOut ? `Timed out after ${timeoutMs}ms` : msg,
      classification: timedOut ? "timeout" : "network_error",
      confidence: "high",
      diagnosticEvidence: timedOut ? `Request aborted after ${timeoutMs}ms timeout.` : msg,
      provenance: "live",
    };
  } finally {
    clearTimeout(timer);
  }
}

function isApprovedDiscoveryOrigin(candidate: URL, approvedOrigins: Set<string>): boolean {
  return approvedOrigins.has(candidate.origin.toLowerCase());
}

export async function fetchDomainResources(
  originUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<ResourceMap> {
  const budget: AuditBudget = {
    remainingRequests: MAX_AUDIT_REQUESTS,
    remainingBytes: MAX_CUMULATIVE_AUDIT_BYTES,
    deadlineMs: Date.now() + AUDIT_DEADLINE_MS,
  };
  const basePaths = [...AUDIT_PATHS, ...EXTENDED_DISCOVERY_PATHS];
  // Cap per-request bytes during concurrent fan-out so 10 concurrent reads can never exceed MAX_CUMULATIVE_AUDIT_BYTES
  const initialPerReqCap = Math.min(MAX_RESOURCE_BYTES, Math.floor(MAX_CUMULATIVE_AUDIT_BYTES / basePaths.length));

  const results = await Promise.all(
    basePaths.map((path) => fetchResourceSafe(originUrl, path, fetcher, FETCH_TIMEOUT_MS, { maxBytes: initialPerReqCap, budget })),
  );
  const map: ResourceMap = {};
  for (const res of results) {
    map[res.path] = res;
  }

  // Establish approved origins (initial origin + canonical apex<->www redirect on "/")
  const approvedOrigins = new Set<string>([originUrl.toLowerCase()]);
  const homeFinal = map["/"]?.finalUrl;
  if (homeFinal) {
    try {
      const origHost = new URL(originUrl).hostname.toLowerCase();
      const finalUrl = new URL(homeFinal);
      const finalHost = finalUrl.hostname.toLowerCase();
      if (
        finalUrl.protocol === "https:" &&
        (finalHost === origHost || finalHost === `www.${origHost}` || `www.${finalHost}` === origHost)
      ) {
        approvedOrigins.add(finalUrl.origin.toLowerCase());
      }
    } catch {
      // keep initial origin
    }
  }

  const canFetchMore = () =>
    budget.remainingRequests > 0 &&
    budget.remainingBytes > 1024 &&
    Date.now() < budget.deadlineMs - 400;

  // 1. Conditional OpenAPI YAML fallback when /openapi.json is not a valid OpenAPI spec
  const oaJsonRes = map["/openapi.json"];
  const oaJsonValid =
    Boolean(oaJsonRes?.ok && !isHtmlPayload(oaJsonRes.body, oaJsonRes.contentType)) &&
    parseOpenApiDocument(oaJsonRes.body, oaJsonRes.contentType, "/openapi.json").valid;

  if (!oaJsonValid && canFetchMore()) {
    for (const yamlPath of ["/openapi.yaml", "/swagger.yaml"] as const) {
      if (!canFetchMore()) break;
      const yamlRes = await fetchResourceSafe(originUrl, yamlPath, fetcher, FETCH_TIMEOUT_MS, {
        requiredOrigin: originUrl,
        budget,
      });
      if (yamlRes.ok && !isHtmlPayload(yamlRes.body, yamlRes.contentType)) {
        map[yamlPath] = yamlRes;
        if (parseOpenApiDocument(yamlRes.body, yamlRes.contentType, yamlPath).valid) {
          break;
        }
      }
    }
  }

  // 2. Bounded same-origin sitemap discovery (robots.txt Sitemap: fallback & namespace-aware <sitemapindex> child expansion)
  const sitemapRes = map["/sitemap.xml"];
  const robotsRes = map["/robots.txt"];
  const candidateChildSitemaps: string[] = [];

  const isSitemapIndexBody = (res?: FetchedResource) =>
    Boolean(res?.ok && !isHtmlPayload(res.body, res.contentType) && /<(?:[a-z0-9_-]+:)?sitemapindex\b/i.test(res.body));
  const isUrlsetBody = (res?: FetchedResource) =>
    Boolean(res?.ok && !isHtmlPayload(res.body, res.contentType) && /<(?:[a-z0-9_-]+:)?urlset\b/i.test(res.body));

  const extractIndexLocs = (body: string) =>
    [...body.matchAll(/<(?:[a-z0-9_-]+:)?loc>\s*([^<\s]+)\s*<\/(?:[a-z0-9_-]+:)?loc>/gi)].map((m) =>
      decodeHtmlEntities(m[1]),
    );

  if (isSitemapIndexBody(sitemapRes) && sitemapRes) {
    candidateChildSitemaps.push(...extractIndexLocs(sitemapRes.body).slice(0, 6));
  } else if (!isUrlsetBody(sitemapRes) && robotsRes?.ok && !isHtmlPayload(robotsRes.body, robotsRes.contentType)) {
    const parsedRobots = parseRobotsTxt(robotsRes.body);
    candidateChildSitemaps.push(...parsedRobots.sitemaps.slice(0, 3));
  }

  let fetchedChildren = 0;
  const seenChildUrls = new Set<string>();
  for (let i = 0; i < candidateChildSitemaps.length && fetchedChildren < 2; i++) {
    if (!canFetchMore()) break;
    const childUrl = candidateChildSitemaps[i];
    if (/\.gz(?:[?#]|$)/i.test(childUrl) || seenChildUrls.has(childUrl)) continue;
    let parsedChild: URL;
    try {
      parsedChild = new URL(childUrl);
    } catch {
      continue;
    }
    if (!isApprovedDiscoveryOrigin(parsedChild, approvedOrigins)) continue;
    if (parsedChild.pathname === "/sitemap.xml" && parsedChild.origin.toLowerCase() === originUrl.toLowerCase()) continue;
    seenChildUrls.add(childUrl);

    const childRes = await fetchResourceSafe(
      parsedChild.origin,
      `${parsedChild.pathname}${parsedChild.search}`,
      fetcher,
      FETCH_TIMEOUT_MS,
      { requiredOrigin: parsedChild.origin, budget },
    );
    fetchedChildren++;
    map[`/sitemap.xml#child-${fetchedChildren}`] = childRes;

    // If a robots-declared alternate sitemap is itself a <sitemapindex>, expand its first child within the 2-child cap
    if (fetchedChildren < 2 && isSitemapIndexBody(childRes)) {
      candidateChildSitemaps.push(...extractIndexLocs(childRes.body).slice(0, 2));
    }
  }

  return map;
}

export function isHtmlPayload(body: string, contentType: string): boolean {
  if (contentType.includes("text/html") || contentType.includes("application/xhtml+xml")) {
    return true;
  }
  const sample = body.trimStart().slice(0, 512).toLowerCase();
  return (
    sample.startsWith("<!doctype html") ||
    sample.startsWith("<html") ||
    sample.includes("<head>") ||
    sample.includes("<body")
  );
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripTags(input: string): string {
  return decodeHtmlEntities(input.replace(/<[^>]+>/g, " "));
}

function extractMetaContent(html: string, attrName: "name" | "property", attrValue: string): string {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tagRegex = /<meta\b[^>]*>/gi;
  const attrRegex = new RegExp(`\\b${attrName}\\s*=\\s*(?:"${escaped}"|'${escaped}'|${escaped})(?=\\s|>|/)`, "i");
  const contentRegex = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(html)) !== null) {
    const tag = match[0];
    if (attrRegex.test(tag)) {
      const cMatch = contentRegex.exec(tag);
      if (cMatch) {
        return decodeHtmlEntities(cMatch[1] ?? cMatch[2] ?? cMatch[3] ?? "");
      }
    }
  }
  return "";
}

function extractCanonicalHref(html: string): string | null {
  const linkRegex = /<link\b[^>]*>/gi;
  const relCanonical = /\brel\s*=\s*(?:"[^"]*\bcanonical\b[^"]*"|'[^']*\bcanonical\b[^']*'|canonical)(?=\s|>|\/)/i;
  const hrefRegex = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(html)) !== null) {
    const tag = match[0];
    if (relCanonical.test(tag)) {
      const hMatch = hrefRegex.exec(tag);
      if (hMatch) {
        const href = (hMatch[1] ?? hMatch[2] ?? hMatch[3] ?? "").trim();
        if (href) return href;
      }
    }
  }
  return null;
}

function extractVisibleText(html: string): string {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(cleaned);
}

function collectJsonLdTypes(node: unknown, out: Set<string>): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectJsonLdTypes(item, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  const rawType = obj["@type"];
  if (typeof rawType === "string" && rawType.trim()) {
    out.add(rawType.trim());
  } else if (Array.isArray(rawType)) {
    for (const t of rawType) {
      if (typeof t === "string" && t.trim()) out.add(t.trim());
    }
  }
  if (Array.isArray(obj["@graph"])) {
    collectJsonLdTypes(obj["@graph"], out);
  }
}

const MAX_SUPPORT_ANCHOR_SCAN = 1000;

function isSupportContactLink(url: string, label: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const { protocol, hostname, pathname } = parsed;
  if (!/^https?:$/.test(protocol)) return false;
  if (/^\/(?:security|trust)(?:\/|$)/i.test(pathname)) {
    return /^\/(?:trust|security(?:\/(?:advisories|trust|disclosure))?)\/?$/i.test(pathname);
  }
  return /^(support|help|contact)\./i.test(hostname) ||
    /^\/(?:\.well-known\/security\.txt|contact(?:-us)?|support|help)\/?$/i.test(pathname) ||
    /^(?:(?:get|customer|technical|visit)\s+)?(?:contact|support|help)(?:\s+(?:us|center|support|desk))?$/i.test(label.trim());
}

function hasValidSecurityTxtContact(resource?: FetchedResource): boolean {
  if (!resource?.ok || resource.byteLength <= 0 || isHtmlPayload(resource.body, resource.contentType)) {
    return false;
  }
  return /^contact\s*:\s*\S+/im.test(resource.body);
}

export function extractDomainSignals(
  domain: string,
  originUrl: string,
  resources: ResourceMap,
): ExtractedDomainSignals {
  const home = resources["/"];
  const html = home && home.ok ? home.body : "";

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? stripTags(titleMatch[1]) : "";
  const description =
    extractMetaContent(html, "name", "description") ||
    extractMetaContent(html, "property", "og:description");

  const h1Matches = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)]
    .map((m) => stripTags(m[1]))
    .filter((t) => t.length > 0);
  const h1 = h1Matches[0] || "";

  const headings = [...html.matchAll(/<h[23]\b[^>]*>([\s\S]*?)<\/h[23]>/gi)]
    .map((m) => stripTags(m[1]))
    .filter((t) => t.length >= 3 && t.length <= 120)
    .slice(0, 16);

  const canonicalUrl = extractCanonicalHref(html);

  const navLinks: ExtractedLink[] = [];
  const seenUrls = new Set<string>();
  let htmlContactLink: string | null = null;
  let scannedAnchors = 0;
  const anchorRegex = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi;
  let aMatch: RegExpExecArray | null;
  while (
    (aMatch = anchorRegex.exec(html)) !== null &&
    (navLinks.length < 18 || (!htmlContactLink && scannedAnchors < MAX_SUPPORT_ANCHOR_SCAN))
  ) {
    scannedAnchors++;
    const rawHref = (aMatch[1] ?? aMatch[2] ?? "").trim();
    const label = stripTags(aMatch[3]);
    if (!rawHref || rawHref.startsWith("#") || rawHref.startsWith("javascript:") || rawHref.startsWith("mailto:")) {
      continue;
    }
    try {
      const resolved = new URL(rawHref, originUrl);
      if (resolved.hostname === domain || resolved.hostname.endsWith(`.${domain}`)) {
        resolved.hash = "";
        const cleanUrl = resolved.toString();
        if (navLinks.length < 18 && label.length >= 2 && label.length <= 70 && !seenUrls.has(cleanUrl)) {
          seenUrls.add(cleanUrl);
          navLinks.push({ label, url: cleanUrl });
        }
        if (!htmlContactLink && isSupportContactLink(cleanUrl, label)) {
          htmlContactLink = cleanUrl;
        }
      }
    } catch {
      // ignore invalid anchor
    }
  }

  // Normalized sitemap discovery across /sitemap.xml and any bounded child sitemaps
  const sitemapRes = resources["/sitemap.xml"];
  const childSitemapKeys = Object.keys(resources).filter((k) => k.startsWith("/sitemap.xml#child-"));
  const sitemapUrls: string[] = [];
  const sitemapWarnings: string[] = [];
  let sitemapIndexesFound = 0;
  let childSitemapsFetched = 0;
  let childSitemapsSkipped = 0;
  let totalPageUrlsDiscovered = 0;

  const extractUrlsetLocs = (res: FetchedResource) => {
    if (!res.ok || isHtmlPayload(res.body, res.contentType)) return;
    if (res.truncated) {
      sitemapWarnings.push(`${res.path} was truncated at 250 KB; URL coverage is partial.`);
    }
    for (const locMatch of res.body.matchAll(/<(?:[a-z0-9_-]+:)?loc>\s*([^<\s]+)\s*<\/(?:[a-z0-9_-]+:)?loc>/gi)) {
      const loc = decodeHtmlEntities(locMatch[1]);
      if (!/^https?:\/\//i.test(loc)) continue;
      if (/\.(?:xml|xml\.gz|gz)(?:[?#]|$)/i.test(loc)) continue;
      totalPageUrlsDiscovered++;
      if (!sitemapUrls.includes(loc) && sitemapUrls.length < 24) {
        sitemapUrls.push(loc);
      }
    }
  };

  if (sitemapRes && sitemapRes.ok && !isHtmlPayload(sitemapRes.body, sitemapRes.contentType)) {
    if (/<(?:[a-z0-9_-]+:)?sitemapindex\b/i.test(sitemapRes.body)) {
      sitemapIndexesFound = 1;
      const indexLocs = [...sitemapRes.body.matchAll(/<(?:[a-z0-9_-]+:)?loc>\s*([^<\s]+)\s*<\/(?:[a-z0-9_-]+:)?loc>/gi)];
      const compressedCount = indexLocs.filter((m) => /\.gz(?:[?#]|$)/i.test(m[1])).length;
      if (compressedCount > 0) {
        sitemapWarnings.push(`Skipped ${compressedCount} gzipped (.xml.gz) child sitemap(s).`);
      }
      childSitemapsFetched = childSitemapKeys.length;
      childSitemapsSkipped = Math.max(0, indexLocs.length - childSitemapsFetched);
    } else {
      extractUrlsetLocs(sitemapRes);
    }
  }
  let failedChildren = 0;
  for (const ck of childSitemapKeys) {
    const child = resources[ck];
    if (!child) continue;
    if (!child.ok || isHtmlPayload(child.body, child.contentType)) {
      failedChildren++;
      sitemapWarnings.push(`Child sitemap ${child.url} failed (HTTP ${child.status}).`);
      continue;
    }
    if (/<(?:[a-z0-9_-]+:)?sitemapindex\b/i.test(child.body)) {
      sitemapIndexesFound++;
    } else {
      extractUrlsetLocs(child);
    }
  }

  const sitemapCoverage: SitemapCoverage = {
    sitemapIndexesFound,
    childSitemapsFetched: childSitemapKeys.length - failedChildren,
    childSitemapsSkipped: childSitemapsSkipped + failedChildren,
    totalPageUrlsDiscovered,
    retainedSampleUrls: sitemapUrls.length,
    partialCoverage: childSitemapsSkipped > 0 || failedChildren > 0 || totalPageUrlsDiscovered > sitemapUrls.length || sitemapWarnings.length > 0,
    warnings: sitemapWarnings,
  };

  // Normalized OpenAPI discovery across /openapi.json, /openapi.yaml, /swagger.yaml
  const openApiCandidates: Array<{ path: string; res?: FetchedResource }> = [
    { path: "/openapi.json", res: resources["/openapi.json"] },
    { path: "/openapi.yaml", res: resources["/openapi.yaml"] },
    { path: "/swagger.yaml", res: resources["/swagger.yaml"] },
  ];
  let openApiOperations: OpenApiOperation[] = [];
  let openApiSourcePath: string | null = null;
  let openApiFormat: "json" | "yaml" | null = null;
  let openApiContact: string | null = null;

  for (const cand of openApiCandidates) {
    if (!cand.res || !cand.res.ok || isHtmlPayload(cand.res.body, cand.res.contentType)) continue;
    const parsedOa = parseOpenApiDocument(cand.res.body, cand.res.contentType, cand.path);
    if (parsedOa.valid) {
      openApiOperations = parsedOa.operations;
      openApiSourcePath = cand.path;
      openApiFormat = parsedOa.format;
      openApiContact = parsedOa.contactEmail || parsedOa.contactUrl;
      break;
    }
  }

  const robotsResForMatrix = resources["/robots.txt"];
  const parsedRobotsForMatrix =
    robotsResForMatrix?.ok && !isHtmlPayload(robotsResForMatrix.body, robotsResForMatrix.contentType)
      ? parseRobotsTxt(robotsResForMatrix.body)
      : { groups: [], sitemaps: [] };
  const botMatrix = buildBotAccessMatrix(parsedRobotsForMatrix);

  const llmsFullRes = resources["/llms-full.txt"];
  const hasLlmsFullTxt = Boolean(llmsFullRes?.ok && llmsFullRes.byteLength >= 32 && !isHtmlPayload(llmsFullRes.body, llmsFullRes.contentType));
  const agentJsonRes = resources["/.well-known/agent.json"];
  const hasAgentJson = Boolean(agentJsonRes?.ok && !isHtmlPayload(agentJsonRes.body, agentJsonRes.contentType));

  const jsonLdTypesSet = new Set<string>();
  for (const ldMatch of html.matchAll(/<script\b[^>]*type\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json')[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(ldMatch[1].trim());
      collectJsonLdTypes(parsed, jsonLdTypesSet);
    } catch {
      // handled in AR-17
    }
  }

  let supportContact: string | null = null;
  const mailtoMatch = /mailto:([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i.exec(html);
  const securityTxtRes = resources["/.well-known/security.txt"];
  if (mailtoMatch) {
    supportContact = mailtoMatch[1];
  } else if (htmlContactLink) {
    supportContact = htmlContactLink;
  } else if (hasValidSecurityTxtContact(securityTxtRes)) {
    supportContact = securityTxtRes?.url || new URL("/.well-known/security.txt", originUrl).toString();
  }

  return {
    title,
    description,
    h1,
    headings,
    canonicalUrl,
    sitemapUrls,
    navLinks,
    openApiOperations,
    supportContact: supportContact || openApiContact,
    jsonLdTypes: [...jsonLdTypesSet],
    openApiSourcePath,
    openApiFormat,
    sitemapCoverage,
    botMatrix,
    hasLlmsFullTxt,
    hasAgentJson,
  };
}

function parseDiscovery(resource?: FetchedResource): Record<string, unknown> | null {
  if (!resource?.ok || resource.truncated || isHtmlPayload(resource.body, resource.contentType)) return null;
  try {
    const doc = JSON.parse(resource.body);
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
    // Generic JSON error pages can also return HTTP 200.
    if (doc.error || doc.ok === false || doc.success === false) return null;
    const hasIdentityOrEndpoint = [
      doc.serverInfo?.name, doc.mcpEndpoint, doc.endpoint, doc.server?.url, doc.transport?.endpoint,
    ].some(value => typeof value === "string" && value.trim());
    const hasCollections = [doc.tools, doc.remotes, doc.endpoints].some(Array.isArray);
    if (!hasIdentityOrEndpoint && !hasCollections && !(doc.url && doc.transport)) return null;
    return doc;
  } catch {
    return null;
  }
}

export function evaluateDomainResources(
  domain: string,
  originUrl: string,
  resources: ResourceMap,
  auditedAt: string = new Date().toISOString(),
): AuditReport {
  const rules: RuleResult[] = [];
  const home = resources["/"];
  const robotsRes = resources["/robots.txt"];
  const sitemapRes = resources["/sitemap.xml"];
  const llmsRes = resources["/llms.txt"];
  const manifest = resources["/.well-known/mcp.json"];
  const card = resources["/.well-known/mcp/server-card.json"];
  const parsedManifest = parseDiscovery(manifest);
  const parsedCard = parsedManifest ? null : parseDiscovery(card);
  const parsedMcp = parsedManifest ?? parsedCard;
  const mcpRes = parsedCard ? card : manifest;
  const discoveryPath = parsedCard ? "/.well-known/mcp/server-card.json" : "/.well-known/mcp.json";
  const openApiRes = resources["/openapi.json"];

  const signals = extractDomainSignals(domain, originUrl, resources);

  // =========================================================================
  // PILLAR 1: AI Crawler Access (20 pts, AR-01..05)
  // =========================================================================
  const robotsValidPlain =
    Boolean(robotsRes && robotsRes.ok && robotsRes.byteLength > 0 && !isHtmlPayload(robotsRes.body, robotsRes.contentType));
  const robotsMissing404 = Boolean(robotsRes && robotsRes.status === 404);
  const parsedRobots = robotsValidPlain && robotsRes ? parseRobotsTxt(robotsRes.body) : { groups: [], sitemaps: [] };

  // AR-01 (4 pts): robots.txt reachable
  if (robotsValidPlain && robotsRes) {
    rules.push({
      id: "AR-01",
      pillar: "crawler",
      title: "robots.txt Reachable & Valid Plaintext",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `GET /robots.txt returned HTTP 200 (${robotsRes.byteLength} bytes, ${robotsRes.contentType || "text/plain"}).`,
      fix: "Keep /robots.txt publicly cached as text/plain with explicit AI crawler directives.",
    });
  } else if (robotsMissing404) {
    rules.push({
      id: "AR-01",
      pillar: "crawler",
      title: "robots.txt Reachable & Valid Plaintext",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: "GET /robots.txt returned HTTP 404 (implicit allow, no explicit AI crawler policy).",
      fix: "Publish /robots.txt with explicit User-agent allow rules for GPTBot, OAI-SearchBot, ClaudeBot, and PerplexityBot.",
    });
  } else {
    const reason = robotsRes?.error
      ? robotsRes.error
      : robotsRes && isHtmlPayload(robotsRes.body, robotsRes.contentType)
        ? `HTML soft-fallback returned (HTTP ${robotsRes.status})`
        : `HTTP ${robotsRes?.status ?? 0}`;
    rules.push({
      id: "AR-01",
      pillar: "crawler",
      title: "robots.txt Reachable & Valid Plaintext",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: `GET /robots.txt failed validation: ${reason}.`,
      fix: "Serve a static text/plain /robots.txt returning HTTP 200 without HTML SPA fallback routing.",
    });
  }

  // AR-02 (4 pts): GPTBot & OAI-SearchBot
  if (robotsValidPlain) {
    const gptAllowed = isBotAllowedRoot(parsedRobots, "GPTBot");
    const oaiAllowed = isBotAllowedRoot(parsedRobots, "OAI-SearchBot");
    if (gptAllowed && oaiAllowed) {
      rules.push({
        id: "AR-02",
        pillar: "crawler",
        title: "OpenAI Crawlers Permitted (GPTBot & OAI-SearchBot)",
        status: "pass",
        pointsEarned: 4,
        maxPoints: 4,
        evidence: "Both GPTBot and OAI-SearchBot are permitted to crawl / in robots.txt.",
        fix: "No change required; OpenAI indexing and search retrieval crawlers are permitted.",
      });
    } else if (gptAllowed || oaiAllowed) {
      rules.push({
        id: "AR-02",
        pillar: "crawler",
        title: "OpenAI Crawlers Permitted (GPTBot & OAI-SearchBot)",
        status: "warn",
        pointsEarned: 2,
        maxPoints: 4,
        evidence: `Partial OpenAI access: GPTBot=${gptAllowed ? "Allow" : "Disallow"}, OAI-SearchBot=${oaiAllowed ? "Allow" : "Disallow"}.`,
        fix: "Allow at least OAI-SearchBot and GPTBot on public product and documentation routes in /robots.txt.",
      });
    } else {
      rules.push({
        id: "AR-02",
        pillar: "crawler",
        title: "OpenAI Crawlers Permitted (GPTBot & OAI-SearchBot)",
        status: "fail",
        pointsEarned: 0,
        maxPoints: 4,
        evidence: "Both GPTBot and OAI-SearchBot are blocked via Disallow: / in robots.txt.",
        fix: "Add `User-agent: OAI-SearchBot` and `User-agent: GPTBot` with `Allow: /` so ChatGPT Search can cite your domain.",
      });
    }
  } else if (robotsMissing404 && home?.ok) {
    rules.push({
      id: "AR-02",
      pillar: "crawler",
      title: "OpenAI Crawlers Permitted (GPTBot & OAI-SearchBot)",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: "Implicitly allowed via 404 /robots.txt, without explicit GPTBot/OAI-SearchBot directives.",
      fix: "Declare explicit `User-agent: GPTBot` and `User-agent: OAI-SearchBot` `Allow: /` rules in /robots.txt.",
    });
  } else {
    rules.push({
      id: "AR-02",
      pillar: "crawler",
      title: "OpenAI Crawlers Permitted (GPTBot & OAI-SearchBot)",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: "Unable to verify OpenAI crawler permissions because /robots.txt or origin failed.",
      fix: "Serve a valid /robots.txt explicitly allowing GPTBot and OAI-SearchBot.",
    });
  }

  // AR-03 (4 pts): ClaudeBot
  if (robotsValidPlain) {
    const claudeAllowed = isBotAllowedRoot(parsedRobots, "ClaudeBot") && isBotAllowedRoot(parsedRobots, "anthropic-ai");
    const claudePrimary = isBotAllowedRoot(parsedRobots, "ClaudeBot");
    if (claudeAllowed) {
      rules.push({
        id: "AR-03",
        pillar: "crawler",
        title: "Anthropic Crawler Permitted (ClaudeBot)",
        status: "pass",
        pointsEarned: 4,
        maxPoints: 4,
        evidence: "ClaudeBot is permitted to crawl public paths in robots.txt.",
        fix: "No change required; Anthropic ClaudeBot retrieval is permitted.",
      });
    } else if (claudePrimary) {
      rules.push({
        id: "AR-03",
        pillar: "crawler",
        title: "Anthropic Crawler Permitted (ClaudeBot)",
        status: "warn",
        pointsEarned: 2,
        maxPoints: 4,
        evidence: "ClaudeBot is allowed, while anthropic-ai user-agent is restricted.",
        fix: "Align ClaudeBot and Claude-SearchBot rules in /robots.txt for consistent citation coverage.",
      });
    } else {
      rules.push({
        id: "AR-03",
        pillar: "crawler",
        title: "Anthropic Crawler Permitted (ClaudeBot)",
        status: "fail",
        pointsEarned: 0,
        maxPoints: 4,
        evidence: "ClaudeBot is explicitly blocked by Disallow: / in robots.txt.",
        fix: "Add `User-agent: ClaudeBot` with `Allow: /` in /robots.txt so Claude web search can index your docs.",
      });
    }
  } else if (robotsMissing404 && home?.ok) {
    rules.push({
      id: "AR-03",
      pillar: "crawler",
      title: "Anthropic Crawler Permitted (ClaudeBot)",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: "Implicitly allowed via 404 /robots.txt without explicit ClaudeBot directive.",
      fix: "Publish /robots.txt with an explicit `User-agent: ClaudeBot` `Allow: /` rule.",
    });
  } else {
    rules.push({
      id: "AR-03",
      pillar: "crawler",
      title: "Anthropic Crawler Permitted (ClaudeBot)",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: "Unable to verify ClaudeBot access due to unreachable or invalid /robots.txt.",
      fix: "Serve a valid /robots.txt permitting ClaudeBot on public marketing and documentation pages.",
    });
  }

  // AR-04 (4 pts): PerplexityBot & Google-Extended
  if (robotsValidPlain) {
    const pplxAllowed = isBotAllowedRoot(parsedRobots, "PerplexityBot");
    const googleExtAllowed = isBotAllowedRoot(parsedRobots, "Google-Extended");
    if (pplxAllowed && googleExtAllowed) {
      rules.push({
        id: "AR-04",
        pillar: "crawler",
        title: "Answer Engines Permitted (PerplexityBot & Google-Extended)",
        status: "pass",
        pointsEarned: 4,
        maxPoints: 4,
        evidence: "PerplexityBot and Google-Extended are both permitted in robots.txt.",
        fix: "No change required; Perplexity and Gemini answer-engine agents can index public pages.",
      });
    } else if (pplxAllowed || googleExtAllowed) {
      rules.push({
        id: "AR-04",
        pillar: "crawler",
        title: "Answer Engines Permitted (PerplexityBot & Google-Extended)",
        status: "warn",
        pointsEarned: 2,
        maxPoints: 4,
        evidence: `Partial answer-engine access: PerplexityBot=${pplxAllowed ? "Allow" : "Disallow"}, Google-Extended=${googleExtAllowed ? "Allow" : "Disallow"}.`,
        fix: "Permit both PerplexityBot and Google-Extended on public routes in /robots.txt.",
      });
    } else {
      rules.push({
        id: "AR-04",
        pillar: "crawler",
        title: "Answer Engines Permitted (PerplexityBot & Google-Extended)",
        status: "fail",
        pointsEarned: 0,
        maxPoints: 4,
        evidence: "Both PerplexityBot and Google-Extended are disallowed on /.",
        fix: "Allow PerplexityBot and Google-Extended in /robots.txt so AI answer engines can surface your product.",
      });
    }
  } else if (robotsMissing404 && home?.ok) {
    rules.push({
      id: "AR-04",
      pillar: "crawler",
      title: "Answer Engines Permitted (PerplexityBot & Google-Extended)",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: "Implicitly allowed via missing /robots.txt without explicit PerplexityBot/Google-Extended policy.",
      fix: "Add explicit `Allow: /` directives for PerplexityBot and Google-Extended in /robots.txt.",
    });
  } else {
    rules.push({
      id: "AR-04",
      pillar: "crawler",
      title: "Answer Engines Permitted (PerplexityBot & Google-Extended)",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: "Unable to verify PerplexityBot and Google-Extended permissions.",
      fix: "Publish a valid /robots.txt allowing PerplexityBot and Google-Extended.",
    });
  }

  // AR-05 (4 pts): Declares Sitemap: URL in robots.txt
  const sitemapXmlValid = Boolean(
    sitemapRes &&
      sitemapRes.ok &&
      !isHtmlPayload(sitemapRes.body, sitemapRes.contentType) &&
      (/<(?:[a-z0-9_-]+:)?urlset\b/i.test(sitemapRes.body) || /<(?:[a-z0-9_-]+:)?sitemapindex\b/i.test(sitemapRes.body)),
  );
  if (parsedRobots.sitemaps.length > 0) {
    rules.push({
      id: "AR-05",
      pillar: "crawler",
      title: "Sitemap URL Declared in robots.txt",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `Declared ${parsedRobots.sitemaps.length} Sitemap directive(s): ${parsedRobots.sitemaps[0]}.`,
      fix: "No change required; crawlers can discover your canonical URL index directly from /robots.txt.",
    });
  } else if (sitemapXmlValid) {
    rules.push({
      id: "AR-05",
      pillar: "crawler",
      title: "Sitemap URL Declared in robots.txt",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: "/sitemap.xml is reachable, but no `Sitemap:` directive is declared inside /robots.txt.",
      fix: `Append \`Sitemap: ${originUrl}/sitemap.xml\` to /robots.txt so AI agents discover all URLs immediately.`,
    });
  } else {
    rules.push({
      id: "AR-05",
      pillar: "crawler",
      title: "Sitemap URL Declared in robots.txt",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: "No `Sitemap:` URL declared in /robots.txt and /sitemap.xml was not found.",
      fix: `Publish an XML sitemap and add \`Sitemap: ${originUrl}/sitemap.xml\` to /robots.txt.`,
    });
  }

  // =========================================================================
  // PILLAR 2: SSR & Content Signal (20 pts, AR-06..10)
  // =========================================================================
  const homeHtml = home && home.ok ? home.body : "";
  const homeIsHtml = Boolean(home && home.ok && home.byteLength > 0 && isHtmlPayload(home.body, home.contentType));

  // AR-06 (4 pts): Initial HTML 200 OK
  if (homeIsHtml && home) {
    rules.push({
      id: "AR-06",
      pillar: "ssr",
      title: "Initial HTML Document HTTP 200 OK",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `GET / returned HTTP 200 (${home.byteLength} bytes in ${home.durationMs}ms, ${home.contentType || "text/html"}).`,
      fix: "No change required; root HTML document responds cleanly without JS challenge blocks.",
    });
  } else if (home && home.ok && home.byteLength > 0) {
    rules.push({
      id: "AR-06",
      pillar: "ssr",
      title: "Initial HTML Document HTTP 200 OK",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: `GET / returned HTTP 200 (${home.byteLength} bytes) with non-HTML content-type "${home.contentType}".`,
      fix: "Serve root / with Content-Type: text/html; charset=utf-8.",
    });
  } else {
    rules.push({
      id: "AR-06",
      pillar: "ssr",
      title: "Initial HTML Document HTTP 200 OK",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: `GET / failed: ${home?.error ? home.error : `HTTP ${home?.status ?? 0}`}.`,
      fix: "Ensure GET / returns HTTP 200 server-rendered HTML to unauthenticated HTTP clients without bot-wall challenges.",
    });
  }

  // AR-07 (4 pts): Visible text-to-HTML ratio >= 8%
  const visibleText = homeHtml ? extractVisibleText(homeHtml) : "";
  const visibleBytes = new TextEncoder().encode(visibleText).byteLength;
  const rawHtmlBytes = home?.byteLength || 0;
  const textRatio = rawHtmlBytes > 0 ? visibleBytes / rawHtmlBytes : 0;
  const pctStr = `${(textRatio * 100).toFixed(1)}%`;

  if (homeIsHtml && textRatio >= 0.08 && visibleText.length >= 140) {
    rules.push({
      id: "AR-07",
      pillar: "ssr",
      title: "SSR Visible Text-to-HTML Ratio (>= 8%)",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `Measured ${pctStr} visible text-to-HTML ratio (${visibleBytes} visible text bytes / ${rawHtmlBytes} HTML bytes).`,
      fix: "No change required; non-JS HTTP agents receive dense server-rendered copy.",
    });
  } else if (homeIsHtml && ((textRatio >= 0.03 && visibleText.length >= 250) || visibleText.length >= 900)) {
    rules.push({
      id: "AR-07",
      pillar: "ssr",
      title: "SSR Visible Text-to-HTML Ratio (>= 8%)",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: `SSR text detected (${visibleBytes} bytes), but inline script/CSS overhead diluted ratio to ${pctStr} (< 8.0% target).`,
      fix: "Externalize large inline CSS/hydration bundles or expose /llms.txt so agents avoid parsing heavy HTML.",
    });
  } else {
    rules.push({
      id: "AR-07",
      pillar: "ssr",
      title: "SSR Visible Text-to-HTML Ratio (>= 8%)",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: homeIsHtml
        ? `Low SSR content signal: ${pctStr} (${visibleBytes} text bytes / ${rawHtmlBytes} HTML bytes — empty CSR shell risk).`
        : "No server-rendered HTML body available to extract visible text.",
      fix: "Pre-render core product copy on the server (>= 8% visible text-to-HTML) instead of shipping an empty client-side SPA shell.",
    });
  }

  // AR-08 (4 pts): <title> & <meta name="description">
  const metaDesc = extractMetaContent(homeHtml, "name", "description");
  if (signals.title.length >= 6 && metaDesc.length >= 25) {
    rules.push({
      id: "AR-08",
      pillar: "ssr",
      title: "Document <title> & Meta Description",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `Title (${signals.title.length} chars): "${signals.title.slice(0, 64)}" + meta description (${metaDesc.length} chars).`,
      fix: "No change required; title and summary description are immediately parseable.",
    });
  } else if (signals.title.length >= 3 || metaDesc.length >= 15) {
    rules.push({
      id: "AR-08",
      pillar: "ssr",
      title: "Document <title> & Meta Description",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: `Incomplete metadata: title=${signals.title.length} chars, meta[name=description]=${metaDesc.length} chars.`,
      fix: "Include both a descriptive <title> (15–70 chars) and <meta name=\"description\"> (50–160 chars) in SSR <head>.",
    });
  } else {
    rules.push({
      id: "AR-08",
      pillar: "ssr",
      title: "Document <title> & Meta Description",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: "Missing <title> and <meta name=\"description\"> in initial server HTML.",
      fix: "Render <title> and <meta name=\"description\"> server-side in <head> before client hydration.",
    });
  }

  // AR-09 (4 pts): Single semantic <h1> + <main>/<article>
  const h1Count = [...homeHtml.matchAll(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi)].length;
  const hasMainOrArticle = /<(?:main|article)\b/i.test(homeHtml);
  if (h1Count === 1 && signals.h1.length > 0 && hasMainOrArticle) {
    rules.push({
      id: "AR-09",
      pillar: "ssr",
      title: "Single Semantic <h1> & <main>/<article> Landmark",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `Found 1 semantic <h1> ("${signals.h1.slice(0, 56)}") inside a <main>/<article> document landmark.`,
      fix: "No change required; primary topic hierarchy and content landmark are unambiguous.",
    });
  } else if ((h1Count >= 1 && signals.h1.length > 0) || hasMainOrArticle) {
    rules.push({
      id: "AR-09",
      pillar: "ssr",
      title: "Single Semantic <h1> & <main>/<article> Landmark",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: `Detected ${h1Count} <h1> element(s) and ${hasMainOrArticle ? "present" : "missing"} <main>/<article> landmark.`,
      fix: "Wrap primary page copy in a <main> or <article> element containing exactly one top-level <h1>.",
    });
  } else {
    rules.push({
      id: "AR-09",
      pillar: "ssr",
      title: "Single Semantic <h1> & <main>/<article> Landmark",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: "Neither semantic <h1> nor <main>/<article> landmark found in initial HTML.",
      fix: "Add a server-rendered <main> container and a single descriptive <h1> heading.",
    });
  }

  // AR-10 (4 pts): <link rel="canonical">
  if (signals.canonicalUrl && /^https?:\/\//i.test(signals.canonicalUrl)) {
    rules.push({
      id: "AR-10",
      pillar: "ssr",
      title: "Canonical URL Link (<link rel=\"canonical\">)",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `Declared absolute canonical URL: ${signals.canonicalUrl}.`,
      fix: "No change required; citation agents can deduplicate URL variants cleanly.",
    });
  } else if (signals.canonicalUrl) {
    rules.push({
      id: "AR-10",
      pillar: "ssr",
      title: "Canonical URL Link (<link rel=\"canonical\">)",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: `Relative canonical href detected ("${signals.canonicalUrl}").`,
      fix: `Use an absolute HTTPS URL (<link rel="canonical" href="${originUrl}/">) in <head>.`,
    });
  } else {
    rules.push({
      id: "AR-10",
      pillar: "ssr",
      title: "Canonical URL Link (<link rel=\"canonical\">)",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: "No <link rel=\"canonical\"> tag found in initial HTML.",
      fix: `Add <link rel="canonical" href="${originUrl}/"> to <head> to anchor agent citations.`,
    });
  }

  // =========================================================================
  // PILLAR 3: llms.txt Standard (25 pts, AR-11..16)
  // =========================================================================
  const llmsBody = llmsRes?.body ?? "";
  const llmsIsHtml = Boolean(llmsRes && isHtmlPayload(llmsBody, llmsRes.contentType));
  const llmsValid = Boolean(llmsRes && llmsRes.ok && llmsRes.byteLength >= 32 && !llmsIsHtml);
  const llmsProperMime = Boolean(
    llmsValid &&
      llmsRes &&
      (llmsRes.contentType.includes("text/plain") || llmsRes.contentType.includes("text/markdown")),
  );

  // AR-11 (5 pts): /llms.txt HTTP 200 text/plain or text/markdown (not HTML soft-404)
  if (llmsProperMime && llmsRes) {
    rules.push({
      id: "AR-11",
      pillar: "llms_txt",
      title: "/llms.txt Reachable as Plaintext/Markdown (No HTML Soft-404)",
      status: "pass",
      pointsEarned: 5,
      maxPoints: 5,
      evidence: `GET /llms.txt returned HTTP 200 (${llmsRes.byteLength} bytes, ${llmsRes.contentType}).`,
      fix: "No change required; /llms.txt serves clean markdown/plaintext.",
    });
  } else if (llmsValid && llmsRes) {
    rules.push({
      id: "AR-11",
      pillar: "llms_txt",
      title: "/llms.txt Reachable as Plaintext/Markdown (No HTML Soft-404)",
      status: "warn",
      pointsEarned: 3,
      maxPoints: 5,
      evidence: `GET /llms.txt returned HTTP 200 non-HTML body with Content-Type "${llmsRes.contentType || "unspecified"}".`,
      fix: "Serve /llms.txt with `Content-Type: text/markdown; charset=utf-8` or `text/plain; charset=utf-8`.",
    });
  } else {
    const why = llmsRes
      ? llmsRes.ok && llmsIsHtml
        ? "returned an HTML document (SPA soft-404 fallback) instead of Markdown"
        : llmsRes.error || `returned HTTP ${llmsRes.status}`
      : "was not fetched";
    rules.push({
      id: "AR-11",
      pillar: "llms_txt",
      title: "/llms.txt Reachable as Plaintext/Markdown (No HTML Soft-404)",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 5,
      evidence: `GET /llms.txt ${why}.`,
      fix: "Publish a spec-compliant /llms.txt at the domain root returning HTTP 200 text/markdown.",
    });
  }

  const llmsLines = llmsValid ? llmsBody.replace(/^\uFEFF/, "").split(/\r?\n/) : [];
  const nonEmptyLlmsLines = llmsLines.map((l) => l.trim()).filter((l) => l.length > 0);
  const firstLlmsLine = nonEmptyLlmsLines[0] ?? "";

  // AR-12 (4 pts): Starts with `# Title`
  if (llmsValid && /^#\s+\S+/.test(firstLlmsLine)) {
    rules.push({
      id: "AR-12",
      pillar: "llms_txt",
      title: "llms.txt Starts with H1 `# Title`",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `First non-empty line declares H1 title: "${firstLlmsLine.slice(0, 72)}".`,
      fix: "No change required; llms.txt opens with the required H1 project title.",
    });
  } else if (llmsValid && nonEmptyLlmsLines.slice(0, 8).some((l) => /^#\s+\S+/.test(l))) {
    rules.push({
      id: "AR-12",
      pillar: "llms_txt",
      title: "llms.txt Starts with H1 `# Title`",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: "Found `# Title` header, but preceded by non-standard preamble lines.",
      fix: "Start /llms.txt directly with `# Your Product Name` on line 1 per llmstxt.org spec.",
    });
  } else {
    rules.push({
      id: "AR-12",
      pillar: "llms_txt",
      title: "llms.txt Starts with H1 `# Title`",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: llmsValid ? "No top-level `# Title` H1 found at start of /llms.txt." : "Requires valid /llms.txt document.",
      fix: "Place `# Product or Organization Name` on the first line of /llms.txt.",
    });
  }

  // AR-13 (4 pts): Includes `> Summary` blockquote
  const blockquoteLine = llmsValid ? nonEmptyLlmsLines.find((l) => /^>\s+\S+/.test(l)) : undefined;
  if (blockquoteLine && blockquoteLine.length >= 16) {
    rules.push({
      id: "AR-13",
      pillar: "llms_txt",
      title: "llms.txt Includes `> Summary` Blockquote",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `Found concise summary blockquote: "${blockquoteLine.slice(0, 80)}".`,
      fix: "No change required; executive blockquote summary is present.",
    });
  } else if (blockquoteLine) {
    rules.push({
      id: "AR-13",
      pillar: "llms_txt",
      title: "llms.txt Includes `> Summary` Blockquote",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: `Blockquote present ("${blockquoteLine}"), but shorter than 16 characters.`,
      fix: "Provide a 1–2 sentence `> Summary` blockquote immediately below `# Title` explaining core capabilities.",
    });
  } else {
    rules.push({
      id: "AR-13",
      pillar: "llms_txt",
      title: "llms.txt Includes `> Summary` Blockquote",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: llmsValid ? "No `> Summary` markdown blockquote found in /llms.txt." : "Requires valid /llms.txt document.",
      fix: "Add a `> Concise summary of your product, audience, and primary APIs` blockquote right below `# Title`.",
    });
  }

  // AR-14 (4 pts): Contains `## Section` headings
  const h2Headings = llmsValid ? nonEmptyLlmsLines.filter((l) => /^##\s+\S+/.test(l)) : [];
  if (h2Headings.length >= 2) {
    rules.push({
      id: "AR-14",
      pillar: "llms_txt",
      title: "llms.txt Organizes Resources Under `## Section` Headings",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `Found ${h2Headings.length} H2 sections (${h2Headings.slice(0, 3).join(", ")}).`,
      fix: "No change required; resources are grouped into semantic H2 sections.",
    });
  } else if (h2Headings.length === 1) {
    rules.push({
      id: "AR-14",
      pillar: "llms_txt",
      title: "llms.txt Organizes Resources Under `## Section` Headings",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: `Only 1 H2 section found (${h2Headings[0]}).`,
      fix: "Group links into at least 2 semantic `## Section` headings (e.g. `## Documentation`, `## API & MCP`).",
    });
  } else {
    rules.push({
      id: "AR-14",
      pillar: "llms_txt",
      title: "llms.txt Organizes Resources Under `## Section` Headings",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: llmsValid ? "No `## Section` H2 headings found in /llms.txt." : "Requires valid /llms.txt document.",
      fix: "Add `## Documentation`, `## Product Capabilities`, and `## Optional` H2 sections to /llms.txt.",
    });
  }

  // AR-15 (4 pts): Valid Markdown `[Label](https://...)` links
  const mdLinks = llmsValid ? [...llmsBody.matchAll(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g)] : [];
  if (mdLinks.length >= 3) {
    rules.push({
      id: "AR-15",
      pillar: "llms_txt",
      title: "llms.txt Contains Absolute Markdown Resource Links",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `Verified ${mdLinks.length} absolute Markdown links (e.g. [${mdLinks[0][1].slice(0, 28)}](${mdLinks[0][2]})).`,
      fix: "No change required; agents can traverse cited deep links directly.",
    });
  } else if (mdLinks.length >= 1) {
    rules.push({
      id: "AR-15",
      pillar: "llms_txt",
      title: "llms.txt Contains Absolute Markdown Resource Links",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: `Found ${mdLinks.length} absolute Markdown link(s); 3+ recommended for comprehensive agent navigation.`,
      fix: "Include at least 3 annotated `- [Page Title](https://...): Summary` links in /llms.txt.",
    });
  } else {
    rules.push({
      id: "AR-15",
      pillar: "llms_txt",
      title: "llms.txt Contains Absolute Markdown Resource Links",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: llmsValid ? "No absolute `[Label](https://...)` Markdown links found." : "Requires valid /llms.txt document.",
      fix: "Format every resource item in /llms.txt as `- [Title](https://yourdomain.com/path): Concise description`.",
    });
  }

  // AR-16 (4 pts): Size < 32 KB
  if (llmsValid && llmsRes && !llmsRes.truncated && llmsRes.byteLength < 32 * 1024) {
    rules.push({
      id: "AR-16",
      pillar: "llms_txt",
      title: "llms.txt Fits Compact Agent Context Budget (< 32 KB)",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `/llms.txt size is ${(llmsRes.byteLength / 1024).toFixed(1)} KB (well within 32.0 KB context budget).`,
      fix: "No change required; index fits single-turn LLM retrieval budgets without truncation.",
    });
  } else if (llmsValid && llmsRes && !llmsRes.truncated && llmsRes.byteLength <= 64 * 1024) {
    rules.push({
      id: "AR-16",
      pillar: "llms_txt",
      title: "llms.txt Fits Compact Agent Context Budget (< 32 KB)",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: `/llms.txt is ${(llmsRes.byteLength / 1024).toFixed(1)} KB (exceeds 32 KB compact index target).`,
      fix: "Keep /llms.txt under 32 KB as a curated link index and move full prose dumps to /llms-full.txt.",
    });
  } else {
    rules.push({
      id: "AR-16",
      pillar: "llms_txt",
      title: "llms.txt Fits Compact Agent Context Budget (< 32 KB)",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: llmsValid && llmsRes
        ? `/llms.txt is ${(llmsRes.byteLength / 1024).toFixed(1)} KB${llmsRes.truncated ? "+" : ""} (exceeds agent index cap).`
        : "Requires valid /llms.txt document.",
      fix: "Publish a concise < 32 KB /llms.txt index summarizing primary product and API URLs.",
    });
  }

  // =========================================================================
  // PILLAR 4: Structured Entity & API Metadata (15 pts, AR-17..20)
  // =========================================================================
  const ldMatches = [...homeHtml.matchAll(/<script\b[^>]*type\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json')[^>]*>([\s\S]*?)<\/script>/gi)];
  let validJsonLdCount = 0;
  for (const m of ldMatches) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (parsed && typeof parsed === "object") validJsonLdCount++;
    } catch {
      // malformed block
    }
  }

  // AR-17 (4 pts): Valid JSON-LD
  if (validJsonLdCount > 0) {
    rules.push({
      id: "AR-17",
      pillar: "structured",
      title: "Valid JSON-LD Structured Data (<script type=\"application/ld+json\">)",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `Parsed ${validJsonLdCount} valid JSON-LD block(s) in root HTML.`,
      fix: "No change required; JSON-LD entity graph parses cleanly.",
    });
  } else if (ldMatches.length > 0) {
    rules.push({
      id: "AR-17",
      pillar: "structured",
      title: "Valid JSON-LD Structured Data (<script type=\"application/ld+json\">)",
      status: "warn",
      pointsEarned: 1,
      maxPoints: 4,
      evidence: `Found ${ldMatches.length} JSON-LD <script> block(s), but JSON.parse() failed due to syntax errors.`,
      fix: "Validate <script type=\"application/ld+json\"> blocks with strict JSON.stringify() serialization.",
    });
  } else {
    rules.push({
      id: "AR-17",
      pillar: "structured",
      title: "Valid JSON-LD Structured Data (<script type=\"application/ld+json\">)",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: "No <script type=\"application/ld+json\"> structured data found on /.",
      fix: "Embed a Schema.org JSON-LD script block declaring your Organization and SoftwareApplication metadata.",
    });
  }

  // AR-18 (4 pts): Typed entity (Organization / SoftwareApplication / Product / WebSite)
  const targetEntityTypes = new Set([
    "Organization",
    "Corporation",
    "SoftwareApplication",
    "WebApplication",
    "Product",
    "WebSite",
    "Service",
    "Brand",
  ]);
  const matchedEntityTypes = signals.jsonLdTypes.filter((t) => targetEntityTypes.has(t));
  if (matchedEntityTypes.length > 0) {
    rules.push({
      id: "AR-18",
      pillar: "structured",
      title: "Typed Schema.org Entity (Organization / SoftwareApplication / Product / WebSite)",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `Declared recognized Schema.org entity @type: ${matchedEntityTypes.join(", ")}.`,
      fix: "No change required; knowledge-graph entity disambiguation is active.",
    });
  } else if (signals.jsonLdTypes.length > 0) {
    rules.push({
      id: "AR-18",
      pillar: "structured",
      title: "Typed Schema.org Entity (Organization / SoftwareApplication / Product / WebSite)",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: `JSON-LD present with @type [${signals.jsonLdTypes.join(", ")}], missing primary Organization/SoftwareApplication/Product/WebSite.`,
      fix: "Add an Organization or SoftwareApplication @type node to your JSON-LD graph.",
    });
  } else {
    rules.push({
      id: "AR-18",
      pillar: "structured",
      title: "Typed Schema.org Entity (Organization / SoftwareApplication / Product / WebSite)",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: "No typed Schema.org entity found in JSON-LD.",
      fix: "Declare `@type: \"SoftwareApplication\"` or `@type: \"Organization\"` with `name`, `url`, and `description`.",
    });
  }

  // AR-19 (3 pts): OpenGraph og:title + og:description
  const ogTitle = extractMetaContent(homeHtml, "property", "og:title") || extractMetaContent(homeHtml, "name", "og:title");
  const ogDesc = extractMetaContent(homeHtml, "property", "og:description") || extractMetaContent(homeHtml, "name", "og:description");
  if (ogTitle.length >= 3 && ogDesc.length >= 15) {
    rules.push({
      id: "AR-19",
      pillar: "structured",
      title: "OpenGraph Entity Summary (og:title & og:description)",
      status: "pass",
      pointsEarned: 3,
      maxPoints: 3,
      evidence: `og:title ("${ogTitle.slice(0, 48)}") and og:description (${ogDesc.length} chars) verified.`,
      fix: "No change required; OpenGraph card metadata is complete.",
    });
  } else if (ogTitle.length >= 3 || ogDesc.length >= 10) {
    rules.push({
      id: "AR-19",
      pillar: "structured",
      title: "OpenGraph Entity Summary (og:title & og:description)",
      status: "warn",
      pointsEarned: 1,
      maxPoints: 3,
      evidence: `Partial OpenGraph tags: og:title=${ogTitle ? "present" : "missing"}, og:description=${ogDesc ? "present" : "missing"}.`,
      fix: "Include both <meta property=\"og:title\"> and <meta property=\"og:description\"> in <head>.",
    });
  } else {
    rules.push({
      id: "AR-19",
      pillar: "structured",
      title: "OpenGraph Entity Summary (og:title & og:description)",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 3,
      evidence: "Neither og:title nor og:description found in root HTML.",
      fix: "Add OpenGraph og:title and og:description meta tags for rich link unfurling and agent previews.",
    });
  }

  // AR-20 (4 pts): Machine-readable /sitemap.xml, robots-declared alternate sitemap, or OpenAPI JSON/YAML
  const altSitemapValid = Object.keys(resources).some((k) => {
    if (!k.startsWith("/sitemap.xml#child-")) return false;
    const r = resources[k];
    return Boolean(r?.ok && !isHtmlPayload(r.body, r.contentType) && /<(?:[a-z0-9_-]+:)?(?:urlset|sitemapindex)\b/i.test(r.body));
  });
  const openApiValid = Boolean(signals.openApiSourcePath);
  const openApiResActual = signals.openApiSourcePath ? resources[signals.openApiSourcePath] : openApiRes;
  if (openApiValid || sitemapXmlValid || altSitemapValid) {
    const foundWhich = [
      sitemapXmlValid
        ? `/sitemap.xml (${signals.sitemapUrls.length} sampled URLs)`
        : altSitemapValid
          ? `robots-declared sitemap (${signals.sitemapUrls.length} sampled URLs)`
          : "",
      openApiValid ? `${signals.openApiSourcePath} (${signals.openApiOperations.length} sampled ops)` : "",
    ]
      .filter(Boolean)
      .join(" + ");
    rules.push({
      id: "AR-20",
      pillar: "structured",
      title: "Machine-Readable Route Index (/sitemap.xml or /openapi.json)",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `Verified machine-readable specification: ${foundWhich}.`,
      fix: "No change required; agents can enumerate structured routes reliably.",
    });
  } else if (parsedRobots.sitemaps.length > 0) {
    rules.push({
      id: "AR-20",
      pillar: "structured",
      title: "Machine-Readable Route Index (/sitemap.xml or /openapi.json)",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: `/sitemap.xml and /openapi.json returned non-200, though robots.txt points to ${parsedRobots.sitemaps[0]}.`,
      fix: "Expose or redirect /sitemap.xml (and /openapi.json for APIs) at the root origin for standard discovery.",
    });
  } else {
    rules.push({
      id: "AR-20",
      pillar: "structured",
      title: "Machine-Readable Route Index (/sitemap.xml or /openapi.json)",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: "Neither /sitemap.xml nor /openapi.json returned a valid XML/OpenAPI specification.",
      fix: "Publish /sitemap.xml for web pages and /openapi.json for public REST endpoints.",
    });
  }

  // =========================================================================
  // PILLAR 5: MCP & Agent Tool Readiness (20 pts, AR-21..25)
  // =========================================================================
  // AR-21 (4 pts): prefer the manifest, then a standalone MCP server card.
  if (parsedMcp && mcpRes) {
    const isJsonMime = mcpRes.contentType.includes("json") || mcpRes.contentType === "";
    rules.push({
      id: "AR-21",
      pillar: "mcp",
      title: `${discoveryPath} Discovery Manifest Reachable`,
      status: isJsonMime ? "pass" : "warn",
      pointsEarned: isJsonMime ? 4 : 3,
      maxPoints: 4,
      evidence: `GET ${discoveryPath} returned HTTP 200 valid JSON (${mcpRes.byteLength} bytes, ${mcpRes.contentType || "application/json"}).`,
      fix: isJsonMime
        ? "No change required; MCP discovery manifest is valid JSON."
        : `Serve ${discoveryPath} with \`Content-Type: application/json; charset=utf-8\`.`,
    });
  } else {
    const describeFailure = (mcpRes?: FetchedResource) => mcpRes
      ? mcpRes.ok && isHtmlPayload(mcpRes.body, mcpRes.contentType)
        ? "returned HTML SPA fallback instead of JSON"
        : mcpRes.ok
          ? "did not return usable MCP JSON"
          : mcpRes.error || `returned HTTP ${mcpRes.status}`
      : "was not fetched";
    rules.push({
      id: "AR-21",
      pillar: "mcp",
      title: `${discoveryPath} Discovery Manifest Reachable`,
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: `GET ${discoveryPath} ${describeFailure(manifest)}. GET /.well-known/mcp/server-card.json ${describeFailure(card)}.`,
      fix: `Publish ${discoveryPath} declaring your Streamable HTTP MCP server endpoint and tools.`,
    });
  }

  // AR-22 (4 pts): Declares server endpoint/transport (streamable-http)
  let mcpEndpointUrl = "";
  let mcpTransport = "";
  if (parsedMcp) {
    const serialized = JSON.stringify(parsedMcp);
    if (/streamable-http/i.test(serialized)) {
      mcpTransport = "streamable-http";
    } else if (/\bsse\b/i.test(serialized)) {
      mcpTransport = "sse";
    } else if (/\bhttp\b/i.test(serialized)) {
      mcpTransport = "http";
    }

    const remotes = Array.isArray(parsedMcp.remotes) ? parsedMcp.remotes : [];
    const firstRemote = remotes[0] as Record<string, unknown> | undefined;
    const endpoints = Array.isArray(parsedMcp.endpoints) ? parsedMcp.endpoints : [];
    const firstEp = endpoints[0] as Record<string, unknown> | undefined;
    const serverObj = (parsedMcp.server && typeof parsedMcp.server === "object"
      ? parsedMcp.server
      : null) as Record<string, unknown> | null;

    const transport = parsedMcp.transport as Record<string, unknown> | undefined;
    const candidateUrl =
      (typeof transport?.endpoint === "string" && transport.endpoint) ||
      (typeof parsedMcp.url === "string" && parsedMcp.url) ||
      (typeof parsedMcp.endpoint === "string" && parsedMcp.endpoint) ||
      (typeof parsedMcp.mcpEndpoint === "string" && parsedMcp.mcpEndpoint) ||
      (firstRemote && typeof firstRemote.url === "string" && firstRemote.url) ||
      (firstEp && typeof firstEp.url === "string" && firstEp.url) ||
      (serverObj && typeof serverObj.url === "string" && serverObj.url) ||
      "";
    if (/^https?:\/\//i.test(candidateUrl)) {
      mcpEndpointUrl = candidateUrl;
    }
  }

  if (parsedMcp && mcpEndpointUrl && mcpTransport === "streamable-http") {
    rules.push({
      id: "AR-22",
      pillar: "mcp",
      title: "Streamable HTTP MCP Transport & Endpoint Declared",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `Declared streamable-http MCP endpoint: ${mcpEndpointUrl}.`,
      fix: "No change required; MCP clients can connect directly over Streamable HTTP.",
    });
  } else if (parsedMcp && (mcpEndpointUrl || mcpTransport)) {
    rules.push({
      id: "AR-22",
      pillar: "mcp",
      title: "Streamable HTTP MCP Transport & Endpoint Declared",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: `Partial MCP transport metadata (transport="${mcpTransport || "unspecified"}", url="${mcpEndpointUrl || "missing"}").`,
      fix: `Specify \`"type": "streamable-http"\` and an explicit HTTPS \`"url"\` inside ${discoveryPath} \`remotes\`.`,
    });
  } else {
    rules.push({
      id: "AR-22",
      pillar: "mcp",
      title: "Streamable HTTP MCP Transport & Endpoint Declared",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: `No Streamable HTTP MCP endpoint declared in ${discoveryPath}.`,
      fix: `Deploy a Streamable HTTP MCP bridge and reference its HTTPS URL with \`type: "streamable-http"\` in ${discoveryPath}.`,
    });
  }

  // AR-23 (4 pts): CORS Access-Control-Allow-Origin header on MCP / machine discovery artifacts
  const mcpHasCors = Boolean(parsedMcp && mcpRes?.corsOrigin);
  const secondaryHasCors = Boolean(
    (openApiValid && openApiResActual?.corsOrigin) || (llmsValid && llmsRes?.corsOrigin),
  );
  if (mcpHasCors && mcpRes) {
    rules.push({
      id: "AR-23",
      pillar: "mcp",
      title: "Cross-Origin Agent CORS Header (Access-Control-Allow-Origin)",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `${discoveryPath} exposes Access-Control-Allow-Origin: ${mcpRes.corsOrigin}.`,
      fix: "No change required; browser-based and sandboxed MCP clients can fetch discovery metadata cross-origin.",
    });
  } else if (secondaryHasCors) {
    const corsVal = openApiRes?.corsOrigin || llmsRes?.corsOrigin;
    rules.push({
      id: "AR-23",
      pillar: "mcp",
      title: "Cross-Origin Agent CORS Header (Access-Control-Allow-Origin)",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: `CORS header (${corsVal}) found on /llms.txt or /openapi.json, while ${discoveryPath} is missing CORS.`,
      fix: `Return \`Access-Control-Allow-Origin: *\` on ${discoveryPath} and your Streamable HTTP /mcp endpoint.`,
    });
  } else {
    rules.push({
      id: "AR-23",
      pillar: "mcp",
      title: "Cross-Origin Agent CORS Header (Access-Control-Allow-Origin)",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: "No Access-Control-Allow-Origin header found on valid MCP, OpenAPI, or llms.txt discovery endpoints.",
      fix: `Add \`Access-Control-Allow-Origin: *\` and \`Access-Control-Allow-Methods: GET, POST, OPTIONS\` on ${discoveryPath} and /mcp.`,
    });
  }

  // AR-24 (4 pts): Machine-callable API/MCP tool descriptions
  let describedMcpTools = 0;
  let bareMcpTools = 0;
  if (parsedMcp && Array.isArray(parsedMcp.tools)) {
    for (const t of parsedMcp.tools) {
      if (t && typeof t === "object") {
        const tr = t as Record<string, unknown>;
        if (typeof tr.name === "string" && tr.name.trim()) {
          if (typeof tr.description === "string" && tr.description.trim().length >= 10) {
            describedMcpTools++;
          } else {
            bareMcpTools++;
          }
        }
      }
    }
  }
  const describedOaOps = signals.openApiOperations.filter((op) => op.summary.length >= 8).length;

  if (describedMcpTools >= 1 || describedOaOps >= 1) {
    const detail =
      describedMcpTools >= 1
        ? `${describedMcpTools} described MCP tool(s) in ${discoveryPath}`
        : `${describedOaOps} described OpenAPI operation(s) in /openapi.json`;
    rules.push({
      id: "AR-24",
      pillar: "mcp",
      title: "Machine-Callable MCP Tool or OpenAPI Descriptions",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `Verified ${detail}.`,
      fix: "No change required; tool contracts include natural-language intent descriptions for LLM tool selection.",
    });
  } else if (bareMcpTools >= 1 || signals.openApiOperations.length >= 1) {
    rules.push({
      id: "AR-24",
      pillar: "mcp",
      title: "Machine-Callable MCP Tool or OpenAPI Descriptions",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: "Found tool or API operation names without natural-language `description` fields.",
      fix: "Add concise action-oriented `description` and JSON Schema `inputSchema` fields to every exposed MCP tool.",
    });
  } else {
    rules.push({
      id: "AR-24",
      pillar: "mcp",
      title: "Machine-Callable MCP Tool or OpenAPI Descriptions",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: "No MCP tool catalog or OpenAPI operation descriptions discovered.",
      fix: `Expose described tools (e.g. \`search_domain_knowledge\`, \`get_domain_overview\`) in ${discoveryPath} and POST /mcp.`,
    });
  }

  // AR-25 (4 pts): Clear support / auth contact metadata
  let machineContact = "";
  if (parsedMcp) {
    const contact = parsedMcp.contact as Record<string, unknown> | string | undefined;
    const auth = parsedMcp.authentication ?? parsedMcp.auth;
    if (typeof contact === "string" && contact.trim()) {
      machineContact = contact.trim();
    } else if (contact && typeof contact === "object") {
      machineContact =
        (typeof contact.email === "string" && contact.email) ||
        (typeof contact.url === "string" && contact.url) ||
        "";
    } else if (typeof parsedMcp.support === "string") {
      machineContact = parsedMcp.support;
    } else if (typeof parsedMcp.documentation === "string" && auth) {
      machineContact = parsedMcp.documentation;
    }
  }
  if (!machineContact && openApiValid && openApiResActual) {
    const parsedOa = parseOpenApiDocument(openApiResActual.body, openApiResActual.contentType, signals.openApiSourcePath ?? "");
    machineContact = parsedOa.contactEmail || parsedOa.contactUrl || "";
  }

  if (machineContact) {
    rules.push({
      id: "AR-25",
      pillar: "mcp",
      title: "Machine-Readable Support & Authentication Contact",
      status: "pass",
      pointsEarned: 4,
      maxPoints: 4,
      evidence: `Declared machine-readable support/auth contact: ${machineContact}.`,
      fix: "No change required; agent operators have clear auth and escalation metadata.",
    });
  } else if (signals.supportContact) {
    const fromSecurityTxt =
      hasValidSecurityTxtContact(resources["/.well-known/security.txt"]) &&
      signals.supportContact.includes("/.well-known/security.txt");
    const contactSource = fromSecurityTxt ? "RFC 9116 security.txt" : "HTML contact link";
    rules.push({
      id: "AR-25",
      pillar: "mcp",
      title: "Machine-Readable Support & Authentication Contact",
      status: "warn",
      pointsEarned: 2,
      maxPoints: 4,
      evidence: `${contactSource} detected (${signals.supportContact}), missing structured contact/authentication object in ${discoveryPath}.`,
      fix: `Add \`contact\` and \`authentication\` fields inside ${discoveryPath} for automated client onboarding.`,
    });
  } else {
    rules.push({
      id: "AR-25",
      pillar: "mcp",
      title: "Machine-Readable Support & Authentication Contact",
      status: "fail",
      pointsEarned: 0,
      maxPoints: 4,
      evidence: "No support contact or authentication metadata found in MCP manifest, OpenAPI, or root HTML.",
      fix: `Declare \`contact: { url, email }\` and \`authentication: { type }\` in ${discoveryPath}.`,
    });
  }

  const pillarMeta: Array<{ id: PillarId; title: string; maxPoints: number }> = [
    { id: "crawler", title: "AI Crawler Access", maxPoints: 20 },
    { id: "ssr", title: "SSR & Content Signal", maxPoints: 20 },
    { id: "llms_txt", title: "llms.txt Standard", maxPoints: 25 },
    { id: "structured", title: "Structured Entity & API Metadata", maxPoints: 15 },
    { id: "mcp", title: "MCP & Agent Tool Readiness", maxPoints: 20 },
  ];

  const pillars: PillarSummary[] = pillarMeta.map((meta) => {
    const pointsEarned = rules
      .filter((r) => r.pillar === meta.id)
      .reduce((acc, r) => acc + r.pointsEarned, 0);
    return {
      id: meta.id,
      title: meta.title,
      pointsEarned,
      maxPoints: meta.maxPoints,
    };
  });

  const totalScore = pillars.reduce((acc, p) => acc + p.pointsEarned, 0);
  const fetchSummary: Record<string, FetchDiagnostic> = {};
  const diagPaths = [
    ...AUDIT_PATHS,
    ...EXTENDED_DISCOVERY_PATHS,
    "/openapi.yaml",
    "/swagger.yaml",
    ...Object.keys(resources).filter((k) => k.startsWith("/sitemap.xml#child-")),
  ];
  for (const path of diagPaths) {
    const r = resources[path];
    if (r) {
      fetchSummary[path] = {
        status: r.status,
        contentType: r.contentType,
        byteLength: r.byteLength,
        durationMs: r.durationMs,
        ...(r.error ? { error: r.error } : {}),
        ...(r.finalUrl ? { finalUrl: r.finalUrl } : {}),
        ...(r.redirectChain?.length ? { redirectChain: r.redirectChain } : {}),
        ...(r.truncated ? { truncated: true } : {}),
        ...(r.classification ? { classification: r.classification } : {}),
        ...(r.confidence ? { confidence: r.confidence } : {}),
        ...(r.diagnosticEvidence ? { diagnosticEvidence: r.diagnosticEvidence } : {}),
        ...(r.provenance ? { provenance: r.provenance } : {}),
      };
    }
  }

  return {
    domain,
    originUrl,
    auditedAt,
    totalScore,
    grade: scoreToGrade(totalScore),
    pillars,
    rules,
    signals,
    fetchSummary,
  };
}

export async function auditDomain(
  rawInput: string,
  options?: { fetcher?: typeof fetch; now?: string },
): Promise<
  | { ok: true; report: AuditReport; resources: ResourceMap }
  | { ok: false; status: number; error: string }
> {
  const validated = normalizeAndValidateDomain(rawInput);
  if (!validated.ok) {
    return { ok: false, status: 400, error: validated.error };
  }
  const resources = await fetchDomainResources(validated.originUrl, options?.fetcher ?? fetch);
  const report = evaluateDomainResources(
    validated.domain,
    validated.originUrl,
    resources,
    options?.now ?? new Date().toISOString(),
  );
  return { ok: true, report, resources };
}
