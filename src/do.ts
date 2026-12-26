import { productTier, type Offers } from "./offers";
import { auditDomain } from "./verifier";
import { DurableObject } from "cloudflare:workers";
import type {
  AuditReport,
  CompiledBundle,
  DoResult,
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

type Grant = {
  subject: string;
  key_hash: string;
  customer: string;
  domain: string;
  active: number;
  expires: number;
  changed: number;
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

export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value.trim());
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class AgentReadyDO extends DurableObject<Env & Offers> {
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

        CREATE TABLE IF NOT EXISTS polar_grants (
          subject TEXT PRIMARY KEY, key_hash TEXT NOT NULL, customer TEXT NOT NULL,
          domain TEXT NOT NULL, active INTEGER NOT NULL, expires INTEGER NOT NULL,
          changed INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS grant_key ON polar_grants(key_hash);
        CREATE INDEX IF NOT EXISTS grant_customer ON polar_grants(customer);
        CREATE TABLE IF NOT EXISTS purchases (
          subject TEXT PRIMARY KEY, product TEXT NOT NULL, reference TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS purchase_owner ON purchases(reference);
        CREATE TABLE IF NOT EXISTS checkout_links (
          reference TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS checkout_expiry ON checkout_links(expires);
        CREATE TABLE IF NOT EXISTS monitored (
          domain TEXT PRIMARY KEY, previous INTEGER, score INTEGER, checked INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS paid_orders (order_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS pending_paid (
          order_id TEXT PRIMARY KEY, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS pending_paid_due ON pending_paid(due);
        CREATE TABLE IF NOT EXISTS polar_orders (order_id TEXT PRIMARY KEY, subject TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS validated_keys (key_hash TEXT PRIMARY KEY, customer TEXT NOT NULL);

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

        CREATE TABLE IF NOT EXISTS hourly_limits (
          bucket_key TEXT PRIMARY KEY,
          count INTEGER NOT NULL DEFAULT 0,
          reset_at INTEGER NOT NULL
        );
      `);
      // Pre-#261 rows have no signed total and cannot prove revenue.
      const sql = this.ctx.storage.sql;
      if (!sql.exec("PRAGMA table_info(pending_paid)").toArray().some(column => column.name === "total_cents")) {
        sql.exec("ALTER TABLE pending_paid ADD COLUMN total_cents INTEGER");
      }
    });
  }

  async consumeHourlyLimit(bucketKey: string, limit: number, windowMs: number = 3_600_000): Promise<{ allowed: boolean; remaining: number }> {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql
        .exec<{ count: number; reset_at: number }>("SELECT count, reset_at FROM hourly_limits WHERE bucket_key = ? LIMIT 1", bucketKey)
        .toArray()[0];
      if (!row || row.reset_at <= now) {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO hourly_limits (bucket_key, count, reset_at) VALUES (?, 1, ?)",
          bucketKey,
          now + windowMs,
        );
        return { allowed: true, remaining: Math.max(0, limit - 1) };
      }
      if (row.count >= limit) {
        return { allowed: false, remaining: 0 };
      }
      this.ctx.storage.sql.exec("UPDATE hourly_limits SET count = count + 1 WHERE bucket_key = ?", bucketKey);
      return { allowed: true, remaining: Math.max(0, limit - row.count - 1) };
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
  ): Promise<
    DoResult<{
      report: AuditReport | null;
      resources: ResourceMap | null;
      bundle: CompiledBundle | null;
    }>
  > {
    const auditRows = this.ctx.storage.sql
      .exec<AuditRow>("SELECT * FROM domain_audits WHERE domain = ? LIMIT 1", domain)
      .toArray();
    const compRows = this.ctx.storage.sql
      .exec<CompilationRow>("SELECT * FROM domain_compilations WHERE domain = ? LIMIT 1", domain)
      .toArray();
    const report = auditRows[0] ? (JSON.parse(auditRows[0].report_json) as AuditReport) : null;
    const resources = auditRows[0] ? (JSON.parse(auditRows[0].resources_json) as ResourceMap) : null;
    const bundle = compRows[0] ? (JSON.parse(compRows[0].bundle_json) as CompiledBundle) : null;
    return {
      ok: true,
      data: {
        report,
        resources,
        bundle,
      },
    };
  }

  async checkCompileQuota(
    domain: string,
    periodYm: string,
    externalProVerified: boolean,
  ): Promise<DoResult<{ tier: "free" | "pro"; remainingCompiles: number }>> {
    const tier = externalProVerified ? "pro" : "free";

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
    periodYm: string | null,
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

    if (periodYm) this.ctx.storage.sql.exec(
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

  linkCheckout(reference: string, owner: string) {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    // Retain pending links for the lifetime of the recovery cookie.
    sql.exec("DELETE FROM checkout_links WHERE expires <= ?", now);
    sql.exec("INSERT INTO checkout_links VALUES (?, ?, ?)", reference, owner, now + 31536000000);
  }

  async recordBillingEntitlement(p: {
    totalAmountCents?: number; reference?: string; eventId: string; eventType: string; productId: string; key: string; customer: string;
    subscription: string; order: string; domain: string; active: boolean; expires: number; changed: number;
  }): Promise<{ recorded: boolean; paid: boolean; resumeMonitor?: string }> {
    const ignored = { recorded: false, paid: false };
    // Polar refund objects omit product_id. Only follow an already scoped order.
    const scopedRefund = !p.productId && !p.active && p.eventType.startsWith("refund.") && p.order;
    const tier = productTier(this.env, p.productId);
    if (!scopedRefund && !tier) return ignored;
    if (tier === "fix-pack" && (p.subscription || !p.order || (p.active && p.eventType !== "order.paid"))) return ignored;
    if (tier === "agency" && p.active && !p.subscription) return ignored;
    const hash = p.key ? await sha256Hex(p.key) : "";
    const sql = this.ctx.storage.sql;
    const result = this.ctx.storage.transactionSync(() => {
      const linked = p.order && sql.exec<{subject: string}>(
        "SELECT subject FROM polar_orders WHERE order_id = ?", p.order).toArray()[0]?.subject;
      if (scopedRefund && !linked) return ignored;
      if (linked && p.subscription && linked !== "sub:" + p.subscription) return ignored;
      const subject = linked || (p.subscription ? "sub:" + p.subscription : p.order ? "order:" + p.order : hash && "key:" + hash);
      const old = sql.exec<Grant>("SELECT * FROM polar_grants WHERE subject = ?", subject).toArray()[0];
      const purchase = sql.exec<{product: string; reference: string}>(
        "SELECT product, reference FROM purchases WHERE subject = ?", subject).toArray()[0];
      // Subjects predating purchases are Pro. Never transfer a subject between products.
      if (old && !scopedRefund && (purchase?.product ?? this.env.POLAR_PRODUCT_ID) !== p.productId) return ignored;
      const separate = !!purchase || (!!tier && tier !== "pro");
      if (!sql.exec("INSERT OR IGNORE INTO webhook_events VALUES (?, ?, ?)",
        p.eventId, p.eventType, new Date().toISOString()).rowsWritten) return ignored;
      if (!subject) return { recorded: true, paid: false };
      if (p.order) sql.exec("INSERT OR IGNORE INTO polar_orders VALUES (?, ?)", p.order, subject);
      // A later subscription update can arrive first. Count the order without rolling back the grant.
      const total = p.totalAmountCents;
      const paid = total !== undefined && Number.isSafeInteger(total) && total > 0 &&
        p.active && p.eventType === "order.paid" && !!p.order &&
        sql.exec("INSERT OR IGNORE INTO paid_orders VALUES (?) RETURNING order_id", p.order).toArray().length === 1;
      if (paid) sql.exec("INSERT INTO pending_paid (order_id, due, total_cents) VALUES (?, ?, ?)", p.order, Date.now(), total);
      // A subscription update may have arrived before the original checkout metadata.
      let reference = purchase?.reference || "";
      if (separate && !reference && p.active && p.reference) {
        reference = sql.exec<{owner: string}>(
          "SELECT owner FROM checkout_links WHERE reference = ?", p.reference).toArray()[0]?.owner ??
          (/^[a-f0-9]{64}$/.test(p.reference) ? p.reference : "");
        if (purchase) sql.exec("UPDATE purchases SET reference = ? WHERE subject = ?", reference, subject);
      }
      if (old && (old.changed > p.changed || (!old.active && p.active && old.changed === p.changed))) {
        return { recorded: false, paid };
      }
      if (separate) {
        sql.exec("INSERT OR REPLACE INTO purchases VALUES (?, ?, ?)", subject, purchase?.product || p.productId, reference);
        // Keep new grants invisible to Pro license and customer lookups.
        sql.exec("INSERT OR REPLACE INTO polar_grants VALUES (?, '', '', ?, ?, ?, ?)",
          subject, old?.domain || p.domain, Number(p.active), p.expires || old?.expires || 0, p.changed);
        return { recorded: true, paid, resumeMonitor: p.active && tier === "agency" ? reference : undefined };
      }
      // An unassigned renewal must never promote a key supplied only on a revocation.
      const key = hash || (old?.active || !p.active ? old?.key_hash : "") || "";
      const customer = p.customer || old?.customer || "";
      const domain = p.domain || old?.domain || "";
      sql.exec("INSERT OR REPLACE INTO polar_grants VALUES (?, ?, ?, ?, ?, ?, ?)",
        subject, key, customer, domain, Number(p.active), p.expires || old?.expires || 0, p.changed);
      if (!p.active) {
        sql.exec(`DELETE FROM pro_sessions WHERE key_hash = ? OR key_hash IN
          (SELECT key_hash FROM validated_keys WHERE customer = ? AND customer != '')`, key, customer);
      }
      return { recorded: true, paid };
    });
    // Issue the alarm write in the same storage turn as the SQL commit.
    if (result.paid) await this.schedulePaidAlarm();
    return result;
  }

  purchases(reference: string, claimDomain = "") {
    const sql = this.ctx.storage.sql;
    const rows = sql.exec<{subject: string; product: string; domain: string}>(`
      SELECT subject, product, domain FROM purchases JOIN polar_grants USING(subject)
      WHERE reference = ? AND reference != '' AND active = 1 AND (expires = 0 OR expires > ?)
      ORDER BY changed DESC`, reference, Date.now()).toArray();
    const packs = rows.filter(row => productTier(this.env, row.product) === "fix-pack");
    if (claimDomain && !packs.some(row => row.domain === claimDomain)) {
      const available = packs.find(row => !row.domain);
      if (available) {
        sql.exec("UPDATE polar_grants SET domain = ? WHERE subject = ?", claimDomain, available.subject);
        available.domain = claimDomain;
      }
    }
    return { domains: packs.map(row => row.domain), agency: rows.some(row => productTier(this.env, row.product) === "agency") };
  }

  async resumeMonitor() {
    if (this.ctx.storage.sql.exec("SELECT 1 FROM monitored LIMIT 1").toArray().length &&
        await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  async monitor(reference: string, add = "", remove = "") {
    const sql = this.ctx.storage.sql;
    if (remove) sql.exec("DELETE FROM monitored WHERE domain = ?", remove);
    if (add) {
      sql.exec("INSERT OR IGNORE INTO monitored(domain) SELECT ? WHERE (SELECT count(*) FROM monitored) < 25", add);
      await this.ctx.storage.put("monitorOwner", reference);
      const due = await this.ctx.storage.getAlarm();
      if (!due || due > Date.now() + 60_000) await this.ctx.storage.setAlarm(Date.now() + 1000);
    }
    return sql.exec<{domain: string; previous: number | null; score: number | null; checked: number}>(
      "SELECT * FROM monitored ORDER BY domain").toArray();
  }

  private async checkNext(reference: string) {
    const sql = this.ctx.storage.sql;
    const next = sql.exec<{domain: string; checked: number}>(
      "SELECT domain, checked FROM monitored ORDER BY checked LIMIT 1").toArray()[0];
    if (!next || !(await this.env.AGENT_DO.getByName("__billing__").purchases(reference)).agency) return;
    const interval = 24 * 3600_000;
    if (next.checked + interval <= Date.now()) {
      const result = await auditDomain(next.domain);
      sql.exec("UPDATE monitored SET previous = score, score = ?, checked = ? WHERE domain = ?",
        result.ok ? result.report.totalScore : null, Date.now(), next.domain);
    }
    // One audit per alarm keeps the probe count bounded.
    const oldest = sql.exec<{checked: number}>("SELECT checked FROM monitored ORDER BY checked LIMIT 1").toArray()[0];
    if (oldest) await this.ctx.storage.setAlarm(Math.max(Date.now() + 60_000, oldest.checked + interval));
  }

  private async schedulePaidAlarm() {
    const storage = this.ctx.storage;
    const next = storage.sql.exec<{ due: number }>(
      "SELECT due FROM pending_paid ORDER BY due LIMIT 1").toArray()[0];
    if (next) await storage.setAlarm(next.due + 1000);
    else await storage.deleteAlarm();
  }

  async alarm() {
    const owner = await this.ctx.storage.get<string>("monitorOwner");
    if (owner) return this.checkNext(owner);
    const storage = this.ctx.storage;
    const sql = storage.sql;
    const batch = sql.exec<{ order_id: string; attempts: number; total_cents: number | null }>(
      "SELECT order_id, attempts, total_cents FROM pending_paid WHERE due <= ? ORDER BY due LIMIT 10", Date.now()).toArray();
    // Keep recovery armed even if the isolate stops during outbound I/O.
    if (batch.length) await storage.setAlarm(Date.now() + 60_000);
    for (const { order_id, attempts, total_cents } of batch) {
      if (!order_id.trim() || total_cents === null || !Number.isSafeInteger(total_cents) || total_cents <= 0) {
        sql.exec("DELETE FROM pending_paid WHERE order_id = ?", order_id);
        continue;
      }
      const digest = await sha256Hex(order_id);
      let status = 0;
      try {
        const response = await fetch("https://ops.pistacks.com/v1/event", {
          method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000),
          headers: {
            "Content-Type": "application/json", "User-Agent": "AgentReady/1.0",
            "Idempotency-Key": "agentready:checkout_paid:" + digest,
          },
          body: JSON.stringify({
            app: "agentready", kind: "funnel", stage: "checkout_paid", isBot: false,
            order_id: digest, paid: true, totalAmountCents: total_cents,
            route: "/api/webhooks/polar", context: JSON.stringify({ eventType: "order.paid", status: "active" }),
          }),
        });
        status = response.status;
        void response.body?.cancel().catch(() => {});
      } catch {
        // A network failure leaves the order pending, independent of its grant.
      }
      if (status >= 200 && status < 300) {
        sql.exec("DELETE FROM pending_paid WHERE order_id = ?", order_id);
      } else {
        const delay = Math.min(60, 2 ** attempts) * 60_000;
        sql.exec("UPDATE pending_paid SET due = ?, attempts = attempts + 1 WHERE order_id = ?",
          Date.now() + delay, order_id);
        console.warn("checkout_paid delivery deferred", { status, attempt: attempts + 1, delay });
      }
    }
    await this.schedulePaidAlarm();
  }

  private grant(hash: string, customer: string, domain?: string) {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<Grant>(`SELECT * FROM polar_grants
      WHERE key_hash = ? OR (customer = ? AND customer != '' AND key_hash = '')
      ORDER BY (key_hash = ?) DESC, changed DESC, active ASC LIMIT 1`, hash, customer, hash).toArray()[0];
    if (!row) return undefined;
    return { valid: !!row.active && (!row.expires || row.expires > Date.now()) &&
      (!domain || !row.domain || domain === row.domain), domain: row.domain };
  }

  async activateProSession(key: string, session: string, validUntil: number, customer = ""): Promise<boolean> {
    const [sessionHash, keyHash] = await Promise.all([sha256Hex(session), sha256Hex(key)]);
    const sql = this.ctx.storage.sql;
    if (validUntil <= Date.now() || this.grant(keyHash, customer)?.valid === false) return false;
    sql.exec("DELETE FROM pro_sessions WHERE valid_until <= ?", Date.now());
    sql.exec("INSERT OR REPLACE INTO validated_keys VALUES (?, ?)", keyHash, customer);
    sql.exec("INSERT INTO pro_sessions VALUES (?, ?, ?)", sessionHash, keyHash, validUntil);
    return true;
  }

  private validated(hash: string, session: boolean, domain?: string) {
    const row = this.ctx.storage.sql.exec<{key_hash: string; customer: string}>(`
      SELECT key_hash, customer FROM pro_sessions JOIN validated_keys USING(key_hash)
      WHERE ${session ? "session_hash" : "key_hash"} = ? AND valid_until > ? LIMIT 1`,
      hash, Date.now()).toArray()[0];
    if (!row) return undefined;
    return this.grant(row.key_hash, row.customer, domain) ?? { valid: true, domain: "" };
  }

  async hasProSession(session: string, domain?: string): Promise<boolean> {
    return !!this.validated(await sha256Hex(session), true, domain)?.valid;
  }

  async verifyLicenseKey(licenseKey: string, domain?: string) {
    const key = licenseKey.trim();
    const hash = await sha256Hex(key);
    // Once validated by Polar, the key is subject to the same expiry as its session.
    const validated = this.ctx.storage.sql.exec("SELECT 1 FROM validated_keys WHERE key_hash = ?", hash).toArray().length;
    const grant = !/^AGRD-\S{1,250}$/.test(key) ? undefined
      : validated ? this.validated(hash, false, domain) : this.grant(hash, "", domain);
    return { ok: true, data: grant ?? { valid: false, domain: "" } };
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
