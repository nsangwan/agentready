import { DurableObject } from "cloudflare:workers";
import type {
  AuditReport,
  CompiledBundle,
  DoResult,
  EntitlementRecord,
  Grade,
  LeaderboardEntry,
  ResourceMap,
} from "./types";

export const FREE_MONTHLY_COMPILE_CAP = 3;
export const FREE_MONTHLY_TOKEN_CAP = 12_000;
export const PRO_MONTHLY_COMPILE_CAP = 500;
export const PRO_MONTHLY_TOKEN_CAP = 2_000_000;

type AuditRow = {
  domain: string;
  report_json: string;
  resources_json: string;
  total_score: number;
  grade: string;
  audited_at: string;
};

type CompilationRow = {
  domain: string;
  bundle_json: string;
  after_score: number;
  compiled_at: string;
};

type LedgerRow = {
  period_ym: string;
  compile_count: number;
  tokens_used: number;
  updated_at: string;
};

type EntitlementRow = {
  domain: string;
  license_prefix: string;
  customer_email: string;
  status: string;
  product_id: string;
  updated_at: string;
};

type LicenseRow = {
  key_hash: string;
  key_prefix: string;
  customer_email: string;
  domain: string;
  status: string;
  product_id: string;
  updated_at: string;
};

type LeaderboardRow = {
  domain: string;
  total_score: number;
  grade: string;
  crawler_score: number;
  ssr_score: number;
  llms_txt_score: number;
  structured_score: number;
  mcp_score: number;
  has_compiled_bridge: number;
  compiled_after_score: number | null;
  audited_at: string;
};

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value.trim());
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class AgentReadyDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS domain_audits (
          domain TEXT PRIMARY KEY,
          report_json TEXT NOT NULL,
          resources_json TEXT NOT NULL,
          total_score INTEGER NOT NULL,
          grade TEXT NOT NULL,
          audited_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS domain_compilations (
          domain TEXT PRIMARY KEY,
          bundle_json TEXT NOT NULL,
          after_score INTEGER NOT NULL,
          compiled_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS token_ledger (
          period_ym TEXT PRIMARY KEY,
          compile_count INTEGER NOT NULL DEFAULT 0,
          tokens_used INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS domain_entitlements (
          domain TEXT PRIMARY KEY,
          license_prefix TEXT NOT NULL,
          customer_email TEXT NOT NULL,
          status TEXT NOT NULL,
          product_id TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS licenses (
          key_hash TEXT PRIMARY KEY,
          key_prefix TEXT NOT NULL,
          customer_email TEXT NOT NULL,
          domain TEXT NOT NULL,
          status TEXT NOT NULL,
          product_id TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS pro_sessions (
          session_hash TEXT PRIMARY KEY,
          key_hash TEXT NOT NULL,
          valid_until INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS pro_sessions_key ON pro_sessions(key_hash);
        CREATE INDEX IF NOT EXISTS pro_sessions_expiry ON pro_sessions(valid_until);

        CREATE TABLE IF NOT EXISTS webhook_events (
          event_id TEXT PRIMARY KEY,
          event_type TEXT NOT NULL,
          received_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS leaderboard (
          domain TEXT PRIMARY KEY,
          total_score INTEGER NOT NULL,
          grade TEXT NOT NULL,
          crawler_score INTEGER NOT NULL,
          ssr_score INTEGER NOT NULL,
          llms_txt_score INTEGER NOT NULL,
          structured_score INTEGER NOT NULL,
          mcp_score INTEGER NOT NULL,
          has_compiled_bridge INTEGER NOT NULL DEFAULT 0,
          compiled_after_score INTEGER,
          audited_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_leaderboard_score
          ON leaderboard (total_score DESC, audited_at DESC);
      `);
    });
  }

  async saveAudit(
    report: AuditReport,
    resources: ResourceMap,
  ): Promise<DoResult<{ domain: string; totalScore: number }>> {
    this.ctx.storage.sql.exec(
      `INSERT INTO domain_audits (domain, report_json, resources_json, total_score, grade, audited_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(domain) DO UPDATE SET
         report_json = excluded.report_json,
         resources_json = excluded.resources_json,
         total_score = excluded.total_score,
         grade = excluded.grade,
         audited_at = excluded.audited_at`,
      report.domain,
      JSON.stringify(report),
      JSON.stringify(resources),
      report.totalScore,
      report.grade,
      report.auditedAt,
    );
    return {
      ok: true,
      data: { domain: report.domain, totalScore: report.totalScore },
    };
  }

  async getDomainState(
    domain: string,
    periodYm: string,
  ): Promise<
    DoResult<{
      report: AuditReport | null;
      resources: ResourceMap | null;
      bundle: CompiledBundle | null;
      tier: "free" | "pro";
      monthlyCompiles: number;
      monthlyTokens: number;
      compileCap: number;
    }>
  > {
    const auditRows = this.ctx.storage.sql
      .exec<AuditRow>("SELECT * FROM domain_audits WHERE domain = ? LIMIT 1", domain)
      .toArray();
    const compRows = this.ctx.storage.sql
      .exec<CompilationRow>("SELECT * FROM domain_compilations WHERE domain = ? LIMIT 1", domain)
      .toArray();
    const ledgerRows = this.ctx.storage.sql
      .exec<LedgerRow>("SELECT * FROM token_ledger WHERE period_ym = ? LIMIT 1", periodYm)
      .toArray();
    const entRows = this.ctx.storage.sql
      .exec<EntitlementRow>(
        "SELECT * FROM domain_entitlements WHERE domain = ? AND status = 'active' LIMIT 1",
        domain,
      )
      .toArray();

    const report = auditRows[0] ? (JSON.parse(auditRows[0].report_json) as AuditReport) : null;
    const resources = auditRows[0] ? (JSON.parse(auditRows[0].resources_json) as ResourceMap) : null;
    const bundle = compRows[0] ? (JSON.parse(compRows[0].bundle_json) as CompiledBundle) : null;
    const tier: "free" | "pro" = entRows.length > 0 ? "pro" : "free";
    const monthlyCompiles = ledgerRows[0]?.compile_count ?? 0;
    const monthlyTokens = ledgerRows[0]?.tokens_used ?? 0;
    const compileCap = tier === "pro" ? PRO_MONTHLY_COMPILE_CAP : FREE_MONTHLY_COMPILE_CAP;

    return {
      ok: true,
      data: {
        report,
        resources,
        bundle,
        tier,
        monthlyCompiles,
        monthlyTokens,
        compileCap,
      },
    };
  }

  async checkCompileQuota(
    domain: string,
    periodYm: string,
    externalProVerified: boolean,
  ): Promise<DoResult<{ tier: "free" | "pro"; remainingCompiles: number }>> {
    const entRows = this.ctx.storage.sql
      .exec<EntitlementRow>(
        "SELECT * FROM domain_entitlements WHERE domain = ? AND status = 'active' LIMIT 1",
        domain,
      )
      .toArray();
    const tier: "free" | "pro" = externalProVerified || entRows.length > 0 ? "pro" : "free";

    const ledgerRows = this.ctx.storage.sql
      .exec<LedgerRow>("SELECT * FROM token_ledger WHERE period_ym = ? LIMIT 1", periodYm)
      .toArray();
    const usedCompiles = ledgerRows[0]?.compile_count ?? 0;
    const usedTokens = ledgerRows[0]?.tokens_used ?? 0;

    const maxCompiles = tier === "pro" ? PRO_MONTHLY_COMPILE_CAP : FREE_MONTHLY_COMPILE_CAP;
    const maxTokens = tier === "pro" ? PRO_MONTHLY_TOKEN_CAP : FREE_MONTHLY_TOKEN_CAP;

    if (usedCompiles >= maxCompiles || usedTokens >= maxTokens) {
      return {
        ok: false,
        code: "QUOTA_EXCEEDED",
        status: 402,
        message:
          tier === "free"
            ? `Free monthly compilation cap reached for ${domain} (${FREE_MONTHLY_COMPILE_CAP}/mo). Upgrade to AgentReady Pro ($99/mo) with an AGRD license key for continuous recompilation and production MCP hosting.`
            : `Monthly Pro AI token cap (${PRO_MONTHLY_TOKEN_CAP} tokens) reached for ${domain}.`,
      };
    }

    return {
      ok: true,
      data: {
        tier,
        remainingCompiles: Math.max(0, maxCompiles - usedCompiles - 1),
      },
    };
  }

  async saveCompilation(
    bundle: CompiledBundle,
    periodYm: string,
  ): Promise<DoResult<{ afterScore: number; compiledAt: string }>> {
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `INSERT INTO domain_compilations (domain, bundle_json, after_score, compiled_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(domain) DO UPDATE SET
         bundle_json = excluded.bundle_json,
         after_score = excluded.after_score,
         compiled_at = excluded.compiled_at`,
      bundle.domain,
      JSON.stringify(bundle),
      bundle.afterScore,
      bundle.compiledAt,
    );

    this.ctx.storage.sql.exec(
      `INSERT INTO token_ledger (period_ym, compile_count, tokens_used, updated_at)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(period_ym) DO UPDATE SET
         compile_count = token_ledger.compile_count + 1,
         tokens_used = token_ledger.tokens_used + excluded.tokens_used,
         updated_at = excluded.updated_at`,
      periodYm,
      bundle.tokensUsed,
      now,
    );

    return {
      ok: true,
      data: {
        afterScore: bundle.afterScore,
        compiledAt: bundle.compiledAt,
      },
    };
  }

  async setDomainEntitlement(record: EntitlementRecord): Promise<DoResult<EntitlementRecord>> {
    this.ctx.storage.sql.exec(
      `INSERT INTO domain_entitlements (domain, license_prefix, customer_email, status, product_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(domain) DO UPDATE SET
         license_prefix = excluded.license_prefix,
         customer_email = excluded.customer_email,
         status = excluded.status,
         product_id = excluded.product_id,
         updated_at = excluded.updated_at`,
      record.domain,
      record.licenseKeyPrefix,
      record.customerEmail,
      record.status,
      record.productId,
      record.updatedAt,
    );
    return { ok: true, data: record };
  }

  async recordBillingEntitlement(params: {
    eventId: string;
    eventType: string;
    licenseKey?: string;
    customerEmail: string;
    domain: string;
    status: "active" | "revoked";
    productId: string;
  }): Promise<DoResult<{ keyPrefix: string; status: "active" | "revoked"; duplicate: boolean }>> {
    const existing = this.ctx.storage.sql
      .exec<{ event_id: string }>(
        "SELECT event_id FROM webhook_events WHERE event_id = ? LIMIT 1",
        params.eventId,
      )
      .toArray();
    const now = new Date().toISOString();

    if (existing.length > 0) {
      return {
        ok: true,
        data: {
          keyPrefix: params.licenseKey ? params.licenseKey.slice(0, 9) : "AGRD-PRO",
          status: params.status,
          duplicate: true,
        },
      };
    }

    this.ctx.storage.sql.exec(
      "INSERT INTO webhook_events (event_id, event_type, received_at) VALUES (?, ?, ?)",
      params.eventId,
      params.eventType,
      now,
    );

    let keyPrefix = "AGRD-PRO";
    if (params.licenseKey && params.licenseKey.trim()) {
      const trimmed = params.licenseKey.trim();
      keyPrefix = trimmed.slice(0, 9);
      const hash = await sha256Hex(trimmed);
      if (params.status === "revoked") this.ctx.storage.sql.exec("DELETE FROM pro_sessions WHERE key_hash = ?", hash);
      this.ctx.storage.sql.exec(
        `INSERT INTO licenses (key_hash, key_prefix, customer_email, domain, status, product_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key_hash) DO UPDATE SET
           customer_email = excluded.customer_email,
           domain = CASE WHEN excluded.domain != '' THEN excluded.domain ELSE licenses.domain END,
           status = excluded.status,
           product_id = excluded.product_id,
           updated_at = excluded.updated_at`,
        hash,
        keyPrefix,
        params.customerEmail,
        params.domain,
        params.status,
        params.productId,
        now,
      );
    }

    return {
      ok: true,
      data: {
        keyPrefix,
        status: params.status,
        duplicate: false,
      },
    };
  }

  async activateProSession(key: string, session: string, validUntil: number): Promise<void> {
    const [sessionHash, keyHash] = await Promise.all([sha256Hex(session), sha256Hex(key)]);
    this.ctx.storage.sql.exec("DELETE FROM pro_sessions WHERE valid_until <= ?", Date.now());
    this.ctx.storage.sql.exec(
      "INSERT INTO pro_sessions (session_hash, key_hash, valid_until) VALUES (?, ?, ?)",
      sessionHash, keyHash, validUntil,
    );
  }

  async hasProSession(session: string): Promise<boolean> {
    return this.ctx.storage.sql.exec(
      "SELECT 1 FROM pro_sessions WHERE session_hash = ? AND valid_until > ?",
      await sha256Hex(session), Date.now(),
    ).toArray().length > 0;
  }

  async verifyLicenseKey(
    licenseKey: string,
    targetDomain?: string,
  ): Promise<DoResult<{ valid: boolean; domain: string; keyPrefix: string }>> {
    const trimmed = licenseKey.trim();
    if (!trimmed.toUpperCase().startsWith("AGRD")) {
      return {
        ok: true,
        data: { valid: false, domain: "", keyPrefix: "" },
      };
    }
    const hash = await sha256Hex(trimmed);
    const activated = this.ctx.storage.sql.exec(
      "SELECT 1 FROM pro_sessions WHERE key_hash = ? AND valid_until > ? LIMIT 1", hash, Date.now(),
    ).toArray();
    if (activated.length) {
      return { ok: true, data: { valid: true, domain: "", keyPrefix: trimmed.slice(0, 9) } };
    }
    const rows = this.ctx.storage.sql
      .exec<LicenseRow>(
        "SELECT * FROM licenses WHERE key_hash = ? AND status = 'active' LIMIT 1",
        hash,
      )
      .toArray();
    if (rows.length === 0) {
      return {
        ok: true,
        data: { valid: false, domain: "", keyPrefix: trimmed.slice(0, 9) },
      };
    }
    const row = rows[0];
    if (row.domain && targetDomain && row.domain !== targetDomain) {
      return {
        ok: true,
        data: { valid: false, domain: row.domain, keyPrefix: row.key_prefix },
      };
    }
    return {
      ok: true,
      data: { valid: true, domain: row.domain, keyPrefix: row.key_prefix },
    };
  }

  async upsertLeaderboardEntry(entry: LeaderboardEntry): Promise<DoResult<LeaderboardEntry>> {
    this.ctx.storage.sql.exec(
      `INSERT INTO leaderboard (
         domain, total_score, grade, crawler_score, ssr_score, llms_txt_score,
         structured_score, mcp_score, has_compiled_bridge, compiled_after_score, audited_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(domain) DO UPDATE SET
         total_score = excluded.total_score,
         grade = excluded.grade,
         crawler_score = excluded.crawler_score,
         ssr_score = excluded.ssr_score,
         llms_txt_score = excluded.llms_txt_score,
         structured_score = excluded.structured_score,
         mcp_score = excluded.mcp_score,
         has_compiled_bridge = CASE
           WHEN excluded.has_compiled_bridge = 1 THEN 1
           ELSE leaderboard.has_compiled_bridge
         END,
         compiled_after_score = COALESCE(excluded.compiled_after_score, leaderboard.compiled_after_score),
         audited_at = excluded.audited_at`,
      entry.domain,
      entry.totalScore,
      entry.grade,
      entry.crawlerScore,
      entry.ssrScore,
      entry.llmsTxtScore,
      entry.structuredScore,
      entry.mcpScore,
      entry.hasCompiledBridge ? 1 : 0,
      entry.compiledAfterScore,
      entry.auditedAt,
    );
    return { ok: true, data: entry };
  }

  async listLeaderboard(limit: number = 50): Promise<DoResult<LeaderboardEntry[]>> {
    const capped = Math.max(1, Math.min(200, Math.floor(limit || 50)));
    const rows = this.ctx.storage.sql
      .exec<LeaderboardRow>(
        `SELECT * FROM leaderboard
         WHERE lower(domain) <> 'preps.in' AND domain NOT LIKE '%.preps.in'
         ORDER BY total_score DESC, COALESCE(compiled_after_score, 0) DESC, domain ASC
         LIMIT ?`,
        capped,
      )
      .toArray();

    const entries: LeaderboardEntry[] = rows.map((r) => ({
      domain: r.domain,
      totalScore: r.total_score,
      grade: r.grade as Grade,
      crawlerScore: r.crawler_score,
      ssrScore: r.ssr_score,
      llmsTxtScore: r.llms_txt_score,
      structuredScore: r.structured_score,
      mcpScore: r.mcp_score,
      hasCompiledBridge: r.has_compiled_bridge === 1,
      compiledAfterScore: r.compiled_after_score,
      auditedAt: r.audited_at,
    }));

    return { ok: true, data: entries };
  }
}
