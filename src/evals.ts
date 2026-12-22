import { readBoundedBody } from "./body";
import type { RuleResult } from "./types";

export const sampleDomains = ["stripe.com", "linear.app", "cloudflare.com", "vercel.com", "supabase.com", "polar.sh"];

function ingest(fetcher: typeof fetch, token: string, endpoint: "price-feedback" | "real-runs", body: string) {
  return fetcher("https://ops.pistacks.com/v1/evals/" + endpoint, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body,
  });
}

export async function priceFeedback(request: Request, token: string | undefined, limiter: RateLimit | undefined, fetcher: typeof fetch) {
  const fail = (status: number, error: string) => Response.json({ ok: false, error }, { status });
  if (request.method !== "POST") return fail(405, "Use POST.");
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) return fail(403, "Use the pricing page.");
  if (!/^application\/json(?:;|$)/i.test(request.headers.get("Content-Type") ?? "")) return fail(415, "Send JSON.");
  let data;
  try {
    const bytes = await readBoundedBody(request, 8192);
    if (!bytes) return fail(413, "Feedback is too long.");
    data = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return fail(400, "Invalid JSON.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return fail(400, "Invalid feedback.");
  const { email = "", targetPrice = "", note = "" } = data;
  if (typeof email !== "string" || typeof note !== "string" ||
      (typeof targetPrice !== "string" && typeof targetPrice !== "number")) return fail(400, "Invalid feedback.");
  const contact = email.trim();
  if (contact && (contact.length > 254 || !/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(contact)
    || /^\.|\.\.|\.@/.test(contact) || /(?:^|\.)-|-(?:\.|$)/.test(contact.split("@")[1]))) {
    return fail(400, "Enter a valid email address or leave it blank.");
  }
  const price = String(targetPrice).trim();
  if (price && !/^\d{1,6}(?:\.\d{1,2})?$/.test(price)) return fail(400, "Enter a monthly price in dollars.");
  if (note.length > 1000) return fail(400, "Use up to 1,000 characters.");
  const message = note.replace(/[\x00-\x1f\x7f]/g, " ").trim()
    .replace(/\b(?:Bearer|Basic)\s+\S+|\b(?:password|secret|token|authorization|api[_-]?key)\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?\S+/gi, "[redacted]");
  if (!message && !price) return fail(400, "Add a price or a short note.");
  if (!token || !limiter) return fail(503, "Feedback is temporarily unavailable.");
  const limited = () => fail(429, "Please wait a minute before trying again.");
  try {
    const key = "price:" + (request.headers.get("CF-Connecting-IP") || "unknown");
    if (!(await limiter.limit({ key })).success) return limited();
    const response = await ingest(fetcher, token, "price-feedback", JSON.stringify({
      app: "agentready", plan: "pro", timestamp: new Date().toISOString(),
      // Ops requires a syntactically valid address even for anonymous feedback.
      email: contact || "anonymous@agentready.invalid", targetPrice: price, note: message,
    }));
    if (response.ok) return Response.json({ ok: true });
    if (response.status === 429) return limited();
  } catch { /* Never forward upstream diagnostics. */ }
  return fail(502, "We couldn’t send your feedback. Please try again.");
}

export function syntheticInput(input: unknown): boolean {
  const fields = input as Record<string, unknown> | null;
  return ["source", "mode", "stage"].some(key => {
    const value = fields?.[key];
    return typeof value === "string" && /^(sample(_run)?|internal|qa|preview|replay)$/i.test(value);
  }) || ["sample", "isSample", "internal", "qa", "preview", "replay"].some(key => {
    const value = fields?.[key];
    return value === true || value === 1 || value === "1" || value === "true";
  });
}

type RunOutput = {
  totalScore?: number;
  verifiedLiveScore?: number;
  beforeScore?: number;
  afterScore?: number;
  compiledAfterScore?: number;
  rules?: RuleResult[];
  failingOrWarningRules?: RuleResult[];
  results?: unknown[];
  operations?: unknown[];
};

export function runRecorder(request: Request, token: string | undefined, ctx: ExecutionContext, fetcher: typeof fetch) {
  const start = Date.now();
  const url = new URL(request.url);
  const excluded = (params: URLSearchParams) =>
    ["qa", "internal", "preview", "sample", "replay"].some(k => params.getAll(k).includes("1"));
  const referer = request.headers.get("Referer") || "";
  const referrer = URL.canParse(referer) ? new URL(referer) : null;
  const skip = url.origin !== "https://agentready.pistacks.com" || excluded(url.searchParams) ||
    (referrer && (excluded(referrer.searchParams) || /localhost|\.workers\.dev$|\.pages\.dev$/.test(referrer.hostname))) ||
    ["x-pistack-sample", "x-pistack-qa", "x-pistack-replay", "x-pistack-internal"].some(h => request.headers.has(h)) ||
    /headless|preview|playwright/i.test(request.headers.get("user-agent") || "");

  return (domain: string, output: RunOutput, tool?: string, args?: Record<string, unknown>) => {
    if (!token || skip || syntheticInput(args) || sampleDomains.includes(domain) ||
        /(^|\.)(example\.(com|org|net)|pistacks\.com|preps\.in|workers\.dev|pages\.dev)$/.test(domain) ||
        !/^[a-z0-9.-]{1,253}$/.test(domain) || /token|secret|password|api-key|[a-z0-9]{32}/i.test(domain)) return;

    const end = Date.now();
    const send = async () => {
      // Only project verifier-owned fields. Evidence, URLs, generated text, search
      // queries, headers and arbitrary arguments may all contain credentials.
      const rules = (output.rules ?? output.failingOrWarningRules ?? []).slice(0, 25)
        .map(({ id, status, pointsEarned }) => ({ id, status, pointsEarned }));
      const route = url.pathname.startsWith("/mcp/") ? "/mcp/:domain" : url.pathname;
      const body = JSON.stringify({
        app: "agentready", route, runId: crypto.randomUUID(), ts: new Date(end).toISOString(),
        durationMs: Math.max(0, end - start),
        inputPayload: tool ? { name: tool, arguments: { domain,
          includeRules: typeof args?.includeRules === "boolean" ? args.includeRules : undefined,
          method: typeof args?.method === "string" && /^(GET|POST|PATCH|PUT|DELETE|HEAD|OPTIONS)$/i.test(args.method)
            ? args.method.toUpperCase() : undefined,
          limit: typeof args?.limit === "number" && args.limit >= 1 && args.limit <= 10 ? args.limit : undefined,
          queryLength: typeof args?.query === "string" ? args.query.length : undefined,
        } } : { domain },
        outputPayload: {
          totalScore: output.totalScore ?? output.verifiedLiveScore ?? output.beforeScore,
          afterScore: output.afterScore ?? output.compiledAfterScore, rules,
          resultCount: output.results?.length ?? output.operations?.length,
        },
        warnings: rules.filter(r => r.status === "warn").map(r => r.id),
        errors: rules.filter(r => r.status === "fail").map(r => r.id),
      });
      if (new TextEncoder().encode(body).length <= 16384) await ingest(fetcher, token, "real-runs", body);
    };
    try {
      ctx.waitUntil(send().catch(() => {}));
    } catch { /* An expired context must not change the audit response. */ }
  };
}
