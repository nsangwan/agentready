import {
  createExecutionContext,
  env,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  BILLING_CURRENCIES,
  resetFallbackRateLimitsForTests,
  validatePolarCheckoutUrl,
} from "../src/conversion";
import { handleWorkerRequest } from "../src/index";

type CapturedOpsEvent = {
  app: string;
  kind: string;
  stage?: string;
  route: string;
  context?: string;
  errorName?: string;
  message?: string;
};

type SentEmailMessage = {
  from: string;
  to: string | string[];
  replyTo?: string;
  subject: string;
  text?: string;
};

function createTestHarness(options?: {
  polarCheckoutUrl?: unknown;
  intakeEmail?: SendEmail;
  intakeLimit?: RateLimit;
  intentLimit?: RateLimit;
}) {
  const opsEvents: CapturedOpsEvent[] = [];
  const externalFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://ops.pistacks.com/v1/ingest") {
      opsEvents.push(JSON.parse(String(init?.body)) as CapturedOpsEvent);
      return new Response(null, { status: 202 });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  async function invoke(request: Request): Promise<Response> {
    const ctx = createExecutionContext();
    const testEnv = {
      ...env,
      AI: { async run() { return { response: "" }; } } as unknown as Env["AI"],
      ...(options && "polarCheckoutUrl" in options
        ? { POLAR_CHECKOUT_URL: options.polarCheckoutUrl as Env["POLAR_CHECKOUT_URL"] }
        : {}),
      INTAKE_EMAIL: options?.intakeEmail,
      INTAKE_LIMIT: options?.intakeLimit,
      INTENT_LIMIT: options?.intentLimit,
    };
    const res = await handleWorkerRequest(request, testEnv, ctx, {
      externalFetcher,
    });
    await waitOnExecutionContext(ctx);
    return res;
  }

  return { invoke, opsEvents };
}

beforeEach(() => {
  resetFallbackRateLimitsForTests();
});

describe("Conversion API: validatePolarCheckoutUrl & /api/v1/config", () => {
  it("accepts valid HTTPS buy.polar.sh and sandbox.polar.sh URLs", () => {
    expect(
      validatePolarCheckoutUrl(
        "https://buy.polar.sh/polar_cl_1fmaBRsouwWWV63Cnj7PH6WjH7gncyPkGtsPM1SE7ps",
      ),
    ).toBe(
      "https://buy.polar.sh/polar_cl_1fmaBRsouwWWV63Cnj7PH6WjH7gncyPkGtsPM1SE7ps",
    );
    expect(
      validatePolarCheckoutUrl("  https://sandbox.polar.sh/polar_cl_test123  "),
    ).toBe("https://sandbox.polar.sh/polar_cl_test123");
  });

  it("rejects non-HTTPS, non-Polar hosts, root paths, ports, credentials, and non-strings", () => {
    for (const bad of [
      "",
      "   ",
      null,
      undefined,
      123,
      "http://buy.polar.sh/polar_cl_123",
      "https://evil.example.com/polar_cl_123",
      "https://buy.polar.sh.evil.com/polar_cl_123",
      "https://buy.polar.sh/",
      "https://buy.polar.sh:8443/polar_cl_123",
      "https://user:pass@buy.polar.sh/polar_cl_123",
      "javascript:alert(1)",
    ]) {
      expect(validatePolarCheckoutUrl(bad), `Expected ${String(bad)} to be null`).toBeNull();
    }
  });

  it("returns first-party checkout URL and supported currencies on GET and HEAD /api/v1/config", async () => {
    const getRes = await SELF.fetch("https://agentready.pistacks.com/api/v1/config");
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Cache-Control")).toBe("no-store");
    const body = (await getRes.json()) as {
      ok: boolean;
      checkout: { pro: string | null };
      currencies: string[];
      billing: { monthlyUsd: number; currencies: string[]; wiseInvoiceAvailable: boolean };
    };
    expect(body).toEqual({
      ok: true,
      checkout: {
        fixPack: "https://agentready.pistacks.com/checkout/fix-pack",
        agency: "https://agentready.pistacks.com/checkout/agency",
        pro: "https://agentready.pistacks.com/checkout/pro",
      },
      currencies: [...BILLING_CURRENCIES],
      billing: {
        fixPackOneTimeUsd: 19, agencyMonthlyUsd: 29,
        monthlyUsd: 99,
        currencies: [...BILLING_CURRENCIES],
        wiseInvoiceAvailable: true,
      },
    });

    const headRes = await SELF.fetch("https://agentready.pistacks.com/api/v1/config", {
      method: "HEAD",
    });
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");
    expect(headRes.headers.get("Cache-Control")).toBe("no-store");

    const postRes = await SELF.fetch("https://agentready.pistacks.com/api/v1/config", {
      method: "POST",
    });
    expect(postRes.status).toBe(405);
  });

  it("exposes checkout.pro as null when POLAR_CHECKOUT_URL is missing or invalid", async () => {
    const { invoke } = createTestHarness({
      polarCheckoutUrl: "http://evil.example.com/checkout",
    });
    const res = await invoke(new Request("https://agentready.pistacks.com/api/v1/config"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { checkout: { pro: string | null } };
    expect(body.checkout.pro).toBeNull();
  });
});

describe("Conversion API: POST /api/v1/intent", () => {
  it("records a single upgrade_click funnel event cleanly with zero double-counting", async () => {
    const { invoke, opsEvents } = createTestHarness();
    const res = await invoke(
      new Request("https://agentready.pistacks.com/api/v1/intent", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.10",
        },
        body: JSON.stringify({
          action: "upgrade_click",
          tier: "pro",
          source: "post-audit-scorecard",
          currency: "eur",
        }),
      }),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; action: string; recorded: boolean };
    expect(body).toEqual({ ok: true, action: "upgrade_click", recorded: true });
    expect(opsEvents).toHaveLength(1);
    expect(opsEvents[0]).toMatchObject({
      app: "agentready",
      kind: "funnel",
      stage: "upgrade_click",
      route: "/api/v1/intent",
    });
    expect(JSON.parse(opsEvents[0].context || "{}")).toEqual({
      tier: "pro",
      source: "post-audit-scorecard",
      currency: "EUR",
    });
  });

  it("skips telemetry when X-PiStack-Internal: 1 is set", async () => {
    const { invoke, opsEvents } = createTestHarness();
    const res = await invoke(
      new Request("https://agentready.pistacks.com/api/v1/intent", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-PiStack-Internal": "1",
        },
        body: JSON.stringify({ action: "upgrade_click", source: "smoke" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, action: "upgrade_click", recorded: false });
    expect(opsEvents).toHaveLength(0);
  });

  it("rejects invalid methods, malformed JSON, oversized bodies, and invalid fields", async () => {
    const { invoke } = createTestHarness();
    expect(
      (await invoke(new Request("https://agentready.pistacks.com/api/v1/intent"))).status,
    ).toBe(405);

    expect(
      (
        await invoke(
          new Request("https://agentready.pistacks.com/api/v1/intent", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{not-json",
          }),
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await invoke(
          new Request("https://agentready.pistacks.com/api/v1/intent", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "upgrade_click", source: "x".repeat(5000) }),
          }),
        )
      ).status,
    ).toBe(413);

    expect(
      (
        await invoke(
          new Request("https://agentready.pistacks.com/api/v1/intent", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "other_event" }),
          }),
        )
      ).status,
    ).toBe(422);

    expect(
      (
        await invoke(
          new Request("https://agentready.pistacks.com/api/v1/intent", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "upgrade_click", currency: "JPY" }),
          }),
        )
      ).status,
    ).toBe(422);
  });

  it("enforces per-IP rate limiting via INTENT_LIMIT binding", async () => {
    const { invoke } = createTestHarness({
      intentLimit: {
        async limit() {
          return { success: false };
        },
      },
    });
    const res = await invoke(
      new Request("https://agentready.pistacks.com/api/v1/intent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "upgrade_click" }),
      }),
    );
    expect(res.status).toBe(429);
  });
});

describe("Conversion API: POST /api/v1/lead", () => {
  const validLead = {
    email: "finance@acmecloud.io",
    company: "Acme Cloud Inc.",
    plan: "pro",
    currency: "GBP",
    notes: "Annual invoice for acmecloud.io",
  };

  it("delivers Wise B2B invoice email and records lead_intent only after delivery succeeds", async () => {
    const sent: SentEmailMessage[] = [];
    const { invoke, opsEvents } = createTestHarness({
      intakeEmail: {
        async send(message: SentEmailMessage) {
          sent.push(message);
        },
      } as unknown as SendEmail,
    });

    const res = await invoke(
      new Request("https://agentready.pistacks.com/api/v1/lead", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.20",
        },
        body: JSON.stringify(validLead),
      }),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      referenceId: string;
      plan: string;
      currency: string;
      delivered: boolean;
      mailtoHref: string;
      nextSteps: string;
    };
    expect(body.ok).toBe(true);
    expect(body.delivered).toBe(true);
    expect(body.plan).toBe("pro");
    expect(body.currency).toBe("GBP");
    expect(body.referenceId).toMatch(/^ref_[0-9a-f]{24}$/);
    expect(body.mailtoHref).toContain("mailto:nitin@pistacks.com?");
    expect(body.nextSteps).toContain("GBP Wise B2B invoice");

    expect(sent).toHaveLength(1);
    expect(sent[0].from).toBe("intake@pistacks.com");
    expect(sent[0].to).toBe("nitin.sngwn@gmail.com");
    expect(sent[0].replyTo).toBe("finance@acmecloud.io");
    expect(sent[0].subject).toContain("AgentReady Pro ($99/mo)");
    expect(sent[0].subject).toContain("(GBP)");

    expect(opsEvents).toHaveLength(1);
    expect(opsEvents[0]).toMatchObject({
      app: "agentready",
      kind: "funnel",
      stage: "lead_intent",
      route: "/api/v1/lead",
    });
  });

  it("silently sinks hidden website honeypot submissions with indistinguishable 200 (delivered: true) and zero email or lead_intent", async () => {
    const sent: SentEmailMessage[] = [];
    const { invoke, opsEvents } = createTestHarness({
      intakeEmail: {
        async send(message: SentEmailMessage) {
          sent.push(message);
        },
      } as unknown as SendEmail,
    });

    const res = await invoke(
      new Request("https://agentready.pistacks.com/api/v1/lead", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.21",
        },
        body: JSON.stringify({
          ...validLead,
          website: "https://spam-bot.example",
        }),
      }),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; delivered: boolean; referenceId: string };
    expect(body.ok).toBe(true);
    expect(body.delivered).toBe(true);
    expect(body.referenceId).toMatch(/^ref_[0-9a-f]{24}$/);
    expect(sent).toHaveLength(0);
    expect(opsEvents).toHaveLength(0);
  });

  it("rejects invalid emails, unsupported currencies, non-JSON content types, and extra fields", async () => {
    const { invoke, opsEvents } = createTestHarness();

    expect(
      (
        await invoke(
          new Request("https://agentready.pistacks.com/api/v1/lead", {
            method: "POST",
            headers: { "Content-Type": "text/plain" },
            body: JSON.stringify(validLead),
          }),
        )
      ).status,
    ).toBe(415);

    for (const badPayload of [
      { ...validLead, email: "not-an-email" },
      { ...validLead, email: "a@b.c\r\nBcc: evil@example.com" },
      { ...validLead, company: "" },
      { ...validLead, currency: "AUD" },
      { ...validLead, plan: "free" },
      { ...validLead, plan: "pro", tier: "enterprise" },
      { ...validLead, extraField: "nope" },
    ]) {
      const res = await invoke(
        new Request("https://agentready.pistacks.com/api/v1/lead", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": `198.51.100.${Math.floor(Math.random() * 200) + 30}`,
          },
          body: JSON.stringify(badPayload),
        }),
      );
      expect(res.status, `Expected 422 for ${JSON.stringify(badPayload)}`).toBe(422);
    }
    expect(opsEvents).toHaveLength(0);
  });

  it("enforces per-IP rate limiting on /api/v1/lead (5 requests / minute fallback)", async () => {
    const { invoke } = createTestHarness({
      intakeEmail: {
        async send() {},
      } as unknown as SendEmail,
    });

    const ip = "203.0.113.55";
    for (let i = 0; i < 5; i++) {
      const r = await invoke(
        new Request("https://agentready.pistacks.com/api/v1/lead", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": ip,
          },
          body: JSON.stringify(validLead),
        }),
      );
      expect(r.status).toBe(200);
    }

    const blocked = await invoke(
      new Request("https://agentready.pistacks.com/api/v1/lead", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": ip,
        },
        body: JSON.stringify(validLead),
      }),
    );
    expect(blocked.status).toBe(429);
  });

  it("returns 503 and emits NO lead_intent when INTAKE_EMAIL.send throws or binding is missing", async () => {
    const failing = createTestHarness({
      intakeEmail: {
        async send() {
          throw new Error("SMTP upstream timeout");
        },
      } as unknown as SendEmail,
    });

    const failRes = await failing.invoke(
      new Request("https://agentready.pistacks.com/api/v1/lead", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.90",
        },
        body: JSON.stringify(validLead),
      }),
    );
    expect(failRes.status).toBe(503);
    const failBody = (await failRes.json()) as {
      ok: boolean;
      delivered: boolean;
      mailtoHref: string;
      error: string;
    };
    expect(failBody.ok).toBe(false);
    expect(failBody.delivered).toBe(false);
    expect(failBody.mailtoHref).toContain("mailto:nitin@pistacks.com?");
    expect(failBody.error).toContain("Could not confirm email delivery");
    expect(failing.opsEvents.filter((e) => e.stage === "lead_intent")).toHaveLength(0);
    expect(failing.opsEvents.filter((e) => e.kind === "error")).toHaveLength(1);

    const missing = createTestHarness({ intakeEmail: undefined });
    const missingRes = await missing.invoke(
      new Request("https://agentready.pistacks.com/api/v1/lead", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.91",
        },
        body: JSON.stringify(validLead),
      }),
    );
    expect(missingRes.status).toBe(503);
    expect(missing.opsEvents.filter((e) => e.stage === "lead_intent")).toHaveLength(0);
    expect(missing.opsEvents.filter((e) => e.kind === "error")).toHaveLength(1);
  });
});

describe("Conversion UI wiring: checkout=success, Wise modal, /api/v1/config, and /api/v1/intent", () => {
  it.each(["/", "/pricing", "/b2b-agency-api"])(
    "renders checkout=success banner, Wise B2B modal, and valid inline scripts on %s",
    async (path) => {
      const res = await SELF.fetch(`https://agentready.pistacks.com${path}`);
      expect(res.status).toBe(200);
      const html = await res.text();

      expect(html).toContain('id="checkout-success-banner"');
      expect(html).toContain('id="checkout-success-dismiss"');
      expect(html).toContain('id="wise-invoice-dialog"');
      expect(html).toContain('id="wise-invoice-form"');
      expect(html).toContain('name="website"');
      for (const ccy of BILLING_CURRENCIES) {
        expect(html).toContain(`<option value="${ccy}">${ccy}</option>`);
      }
      expect(html).toContain('data-polar-checkout="1"');
      expect(html).toContain('data-open-wise-modal="1"');
      expect(html).not.toContain("buy.polar.sh");
      expect(html).not.toContain("/api/v1/intent");
      expect(html).toContain("/api/v1/lead");
      // Ensure zero double-counting: no data-ops-upgrade, no /api/v1/telemetry, body-scoped listener with stopPropagation, and internal/webdriver suppression.
      expect(html).not.toContain("/api/v1/telemetry");
      expect(html).not.toContain("data-ops-upgrade");
      expect(html).toContain('document.body.addEventListener("click"');
      expect(html).toContain("ev.stopPropagation()");
      expect(html).toContain("navigator.webdriver");
      expect(html).toContain('localStorage.getItem("pistack_internal")');
      expect(html).toContain('new URLSearchParams(location.search).get("internal")');
      expect(html).toContain('href="https://agentready.pistacks.com/checkout/pro"');

      // Parse every inline <script> (excluding JSON-LD and external scripts) to guarantee valid JS syntax.
      const scriptMatches = html.matchAll(/<script>([\s\S]*?)<\/script>/g);
      let checkedScripts = 0;
      for (const match of scriptMatches) {
        expect(() => new Function(match[1])).not.toThrow();
        checkedScripts++;
      }
      expect(checkedScripts).toBeGreaterThan(0);
    },
  );

  it("routes #pro-template clones through first-party checkout on the workbench home page", async () => {
    const res = await SELF.fetch("https://agentready.pistacks.com/");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/<template id="pro-template">[\s\S]*?href="https:\/\/agentready.pistacks.com\/checkout\/pro"[^>]+data-polar-checkout/);
  });
});
