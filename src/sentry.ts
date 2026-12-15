export type ParsedSentryDsn = {
  dsn: string;
  envelopeUrl: string;
  publicKey: string;
  projectId: string;
};

export function parseSentryDsn(rawDsn: string | undefined): ParsedSentryDsn | null {
  if (!rawDsn || typeof rawDsn !== "string") return null;
  const trimmed = rawDsn.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const publicKey = parsed.username;
    const projectId = parsed.pathname.replace(/^\/+|\/+$/g, "");
    if (!publicKey || !projectId || !parsed.host) return null;
    const envelopeUrl = `${parsed.protocol}//${parsed.host}/api/${projectId}/envelope/?sentry_key=${encodeURIComponent(publicKey)}&sentry_version=7&sentry_client=pistack-agentready%2F1.0.0`;
    return {
      dsn: trimmed,
      envelopeUrl,
      publicKey,
      projectId,
    };
  } catch {
    return null;
  }
}

export type SentryCaptureParams = {
  dsn: string | undefined;
  level: "error" | "warning";
  route: string;
  domain?: string;
  message: string;
  error?: unknown;
  extraTags?: Record<string, string>;
  extra?: Record<string, unknown>;
  fetcher?: typeof fetch;
};

export function buildSentryEnvelope(
  parsed: ParsedSentryDsn,
  params: Omit<SentryCaptureParams, "dsn" | "fetcher">,
  now: Date = new Date(),
): { eventId: string; body: string } {
  const eventId = crypto.randomUUID().replace(/-/g, "");
  const sentAt = now.toISOString();

  const cleanDomain = params.domain ? params.domain.trim().slice(0, 120) : undefined;
  const tags: Record<string, string> = {
    app: "agentready",
    route: params.route,
    ...(cleanDomain ? { domain: cleanDomain } : {}),
    ...(params.extraTags ?? {}),
  };

  const eventPayload: Record<string, unknown> = {
    event_id: eventId,
    timestamp: sentAt,
    platform: "javascript",
    level: params.level,
    environment: "production",
    server_name: "agentready.pistacks.com",
    logger: "pistack-agentready",
    tags,
    extra: params.extra ?? {},
  };

  if (params.error instanceof Error) {
    eventPayload.exception = {
      values: [
        {
          type: params.error.name || "Error",
          value: params.error.message || params.message,
          ...(params.error.stack ? { stacktrace: { frames: [{ filename: "worker.js", function: params.route }] } } : {}),
        },
      ],
    };
  } else {
    eventPayload.message = {
      formatted: params.message,
    };
  }

  const envelopeHeader = JSON.stringify({
    event_id: eventId,
    sent_at: sentAt,
    dsn: parsed.dsn,
  });
  const itemHeader = JSON.stringify({ type: "event" });
  const itemBody = JSON.stringify(eventPayload);

  return {
    eventId,
    body: `${envelopeHeader}\n${itemHeader}\n${itemBody}\n`,
  };
}

export function captureSentryInBackground(
  ctx: ExecutionContext,
  params: SentryCaptureParams,
): void {
  const parsed = parseSentryDsn(params.dsn);
  if (!parsed) return;
  const { body } = buildSentryEnvelope(parsed, params);
  const fetcher = params.fetcher ?? fetch;

  ctx.waitUntil(
    fetcher(parsed.envelopeUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-sentry-envelope",
      },
      body,
    }).catch(() => {}),
  );
}
