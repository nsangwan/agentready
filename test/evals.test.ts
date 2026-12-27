import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { handleWorkerRequest } from "../src/index";

const origin = "https://agentready.pistacks.com";
const feedback = "/api/price-feedback";
const ops = "https://ops.pistacks.com/v1/evals";
const domain = "audit-fixture.org";

async function run(path: string, body: unknown, headers = {}, allowed = true) {
  const outbound: Request[] = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.url.startsWith(ops)) {
      outbound.push(req);
      return Response.json({ private: "never relay" });
    }
    return new Response("<html><title>user@private.net</title>Bearer private-key</html>", {
      headers: { "Content-Type": "text/html" },
    });
  });
  const ctx = createExecutionContext();
  const response = await handleWorkerRequest(new Request(new URL(path, origin), {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  }), {
    ...env, AI: { async run() { return { response: "" }; } } as unknown as Env["AI"],
    OPS_EVAL_INGEST_TOKEN: "fixture",
    INTAKE_LIMIT: { async limit() { return { success: allowed }; } },
  }, ctx, { externalFetcher: fetcher as typeof fetch });
  await waitOnExecutionContext(ctx);
  return { response, outbound, fetcher };
}

it("proxies only feedback with server auth and no upgrade event", async () => {
  const { response, outbound, fetcher } = await run(feedback, { targetPrice: 19.5, note: " trial ", app: "forged" });
  expect(await response.json()).toEqual({ ok: true });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(outbound[0].url).toBe(ops + "/price-feedback");
  expect(outbound[0].headers.get("Authorization")).toBe("Bearer fixture");
  expect(await outbound[0].json()).toMatchObject({
    app: "agentready", targetPrice: "19.5", note: "trial", email: "anonymous@agentready.invalid",
  });
});

it.each([
  [{}, 400], [{ note: "test", email: "bad" }, 400], [{ targetPrice: -1 }, 400],
  [{ note: "x".repeat(1001) }, 400], [{ note: "x".repeat(8193) }, 413],
] as const)("rejects invalid feedback %# before forwarding", async (body, status) => {
  const result = await run(feedback, body);
  expect(result.response.status).toBe(status);
  expect(result.fetcher).not.toHaveBeenCalled();
});

it("rejects cross-origin, limited and GET requests", async () => {
  expect((await run(feedback, { note: "test" }, { Origin: "https://foreign.test" })).response.status).toBe(403);
  expect((await run(feedback, { note: "test" }, {}, false)).response.status).toBe(429);
  expect((await SELF.fetch(origin + feedback)).status).toBe(405);
});

const audit = "/api/v1/audit";
const input = { domain: "https://" + domain + "/private?token=secret123", licenseKey: "private-license" };
it.each([audit, "/mcp", "/api/v1/compile"])("records scrubbed %s runs with bearer auth", async path => {
  const body = path !== "/mcp" ? { domain: input.domain } : { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "audit_domain_agent_readiness", arguments: input } };
  const { outbound } = await run(path, body, { Authorization: "Bearer private-header" });
  expect(outbound).toHaveLength(1);
  expect(outbound[0].url).toBe(ops + "/real-runs");
  expect(outbound[0].headers.get("Authorization")).toBe("Bearer fixture");
  const payload = await outbound[0].text();
  expect(payload).toContain(domain);
  expect(payload).not.toMatch(/private|secret123|@|Bearer|token=/);
  expect(JSON.parse(payload)).toMatchObject({ route: path, outputPayload: { totalScore: expect.any(Number) } });
});

it.each([
  [audit, { domain, source: "sample" }, {}], [audit, { domain: "stripe.com" }, {}],
  [audit + "?internal=1", input, {}], [audit + "?qa=1", input, {}],
  [audit, input, { "X-PiStack-Internal": "1" }], ["http://localhost" + audit, input, {}],
  ["https://preview.workers.dev" + audit, input, {}],
] as const)("excludes synthetic audit %#", async (path, body, headers) => {
  const result = await run(path, body, headers);
  expect(result.response.status).toBe(200);
  expect(result.outbound).toHaveLength(0);
});

it("shows one closed pricing disclosure and explains retention", async () => {
  const html = await (await SELF.fetch(origin + "/pricing")).text();
  expect(html.match(/data-upgrade-cta="/g)).toHaveLength(4);
  expect(html.match(/<details class="price-feedback">\s*<summary>Need a lower price\? Tell us what's fair\.<\/summary>/g)).toHaveLength(1);
  expect(html).toContain("Target price (USD, optional)");
  expect(html).not.toContain("Target price ($/mo, optional)");
  expect(html).toContain("scrubbed run diagnostics for 30 days");
  const purchases = await (await SELF.fetch(origin + "/purchases")).text();
  expect(purchases).toContain("No Fix-Pack or Agency purchase is linked to this browser yet.");
  expect(purchases).toContain("mailto:hello@pistacks.com");
});

it.each(["/", "/pricing"])("keeps paid offers and feedback clear on %s", async path => {
  const html = await (await SELF.fetch(origin + path)).text();
  expect(html).not.toMatch(/\$(99|249)|mailto:|workbench|deterministic|non-summing|Socrata|strictly unbundled|evidence graph|discrepancy sheet|co-pilot|Workers AI/i);
  expect(html).toMatch(/data-upgrade-tier="fix-pack"[^>]*>[^<]+<\/a><details class="price-feedback">/);
  expect(html).toContain("/b2b-agency-api");
});
