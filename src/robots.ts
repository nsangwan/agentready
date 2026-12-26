import type { BotAccessRow, FetchedResource, RobotsBotPolicy } from "./types";

export type RobotsRule = { type: "allow" | "disallow"; path: string };

export type RobotsGroup = {
  agents: string[];
  rules: RobotsRule[];
};

export type ParsedRobots = {
  groups: RobotsGroup[];
  sitemaps: string[];
};

export const AI_CRAWLER_BOTS = [
  "GPTBot",
  "OAI-SearchBot",
  "ClaudeBot",
  "PerplexityBot",
  "Google-Extended",
] as const;

export type AiCrawlerBot = (typeof AI_CRAWLER_BOTS)[number];

const UNRESERVED_HEX_RE = /%([0-9a-fA-F]{2})/g;

/**
 * RFC 9309 §2.2.2 normalization: decode only unreserved URI octets
 * (ALPHA / DIGIT / "-" / "." / "_" / "~") and uppercase remaining percent-encodings
 * so reserved characters such as %2F, %3F, %23 stay distinct.
 */
export function normalizeRobotsPath(rawPath: string): string {
  return rawPath.replace(UNRESERVED_HEX_RE, (_full, hex: string) => {
    const code = parseInt(hex, 16);
    const isUnreserved =
      (code >= 0x41 && code <= 0x5a) || // A-Z
      (code >= 0x61 && code <= 0x7a) || // a-z
      (code >= 0x30 && code <= 0x39) || // 0-9
      code === 0x2d || // -
      code === 0x2e || // .
      code === 0x5f || // _
      code === 0x7e; // ~
    return isUnreserved ? String.fromCharCode(code) : `%${hex.toUpperCase()}`;
  });
}

export function stripUtf8Bom(raw: string): string {
  return raw.replace(/^\uFEFF/, "");
}

export function parseRobotsTxt(raw: string): ParsedRobots {
  const lines = stripUtf8Bom(raw).split(/\r?\n/);
  const groups: RobotsGroup[] = [];
  const sitemaps: string[] = [];

  let currentGroup: RobotsGroup | null = null;
  let lastWasAgent = false;

  for (const rawLine of lines) {
    const hashIdx = rawLine.indexOf("#");
    const line = (hashIdx >= 0 ? rawLine.slice(0, hashIdx) : rawLine).trim();
    if (!line) continue;

    const colonIdx = line.indexOf(":");
    if (colonIdx < 0) continue;

    const field = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();

    if (field === "sitemap") {
      if (/^https?:\/\/\S+/i.test(value)) {
        sitemaps.push(value);
      }
      continue;
    }

    if (field === "user-agent") {
      const agent = value.toLowerCase();
      if (!agent) continue;
      if (!currentGroup || !lastWasAgent) {
        currentGroup = { agents: [agent], rules: [] };
        groups.push(currentGroup);
      } else {
        currentGroup.agents.push(agent);
      }
      lastWasAgent = true;
      continue;
    }

    if (field === "allow" || field === "disallow") {
      if (!currentGroup) {
        currentGroup = { agents: ["*"], rules: [] };
        groups.push(currentGroup);
      }
      currentGroup.rules.push({ type: field, path: value });
      lastWasAgent = false;
    }
  }

  return { groups, sitemaps };
}

/**
 * Bounded O(n*m) wildcard matcher supporting RFC 9309 `*` and trailing `$` anchors.
 * Returns normalized pattern length (so percent-encoded unreserved equivalents tie cleanly
 * and Allow wins on tie per RFC 9309 §2.2.2).
 */
export function matchRobotsPattern(patternRaw: string, targetPathRaw: string): number {
  if (!patternRaw) return -1;
  const anchoredEnd = patternRaw.endsWith("$");
  const patternBody = normalizeRobotsPath(anchoredEnd ? patternRaw.slice(0, -1) : patternRaw);
  const target = normalizeRobotsPath(targetPathRaw);
  const normalizedLen = patternBody.length + (anchoredEnd ? 1 : 0);

  const p = patternBody.slice(0, 512);
  const t = target.slice(0, 1024);

  if (!p.includes("*")) {
    if (anchoredEnd) {
      return t === p ? normalizedLen : -1;
    }
    return t.startsWith(p) ? normalizedLen : -1;
  }

  const parts = p.split("*").filter((seg, i, arr) => seg.length > 0 || i === 0 || i === arr.length - 1);
  let pos = 0;

  if (!p.startsWith("*")) {
    const first = parts[0] ?? "";
    if (!t.startsWith(first)) return -1;
    pos = first.length;
    parts.shift();
  }

  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg) continue;
    const isLast = i === parts.length - 1;
    if (isLast && anchoredEnd && !p.endsWith("*")) {
      if (!t.endsWith(seg) || t.length - seg.length < pos) return -1;
      return normalizedLen;
    }
    const idx = t.indexOf(seg, pos);
    if (idx < 0) return -1;
    pos = idx + seg.length;
  }

  if (anchoredEnd && !p.endsWith("*") && pos !== t.length) {
    return -1;
  }

  return normalizedLen;
}

export function hasExplicitBotGroup(parsed: ParsedRobots, botName: string): boolean {
  const target = botName.toLowerCase();
  return parsed.groups.some((group) =>
    group.agents.some((a) => a === target || (a !== "*" && target.startsWith(a))),
  );
}

export function isBotAllowedPath(parsed: ParsedRobots, botName: string, testPath: string): boolean {
  const target = botName.toLowerCase();
  const specificRules: RobotsRule[] = [];
  const wildcardRules: RobotsRule[] = [];

  for (const group of parsed.groups) {
    if (group.agents.some((a) => a === target || (a !== "*" && target.startsWith(a)))) {
      specificRules.push(...group.rules);
    } else if (group.agents.includes("*")) {
      wildcardRules.push(...group.rules);
    }
  }

  const activeRules = specificRules.length > 0 ? specificRules : wildcardRules;
  if (activeRules.length === 0) return true;

  let bestMatchLen = -1;
  let bestDecision = true;

  for (const rule of activeRules) {
    if (!rule.path) {
      if (rule.type === "disallow" && bestMatchLen < 0) {
        bestDecision = true;
      }
      continue;
    }
    const matchedLen = matchRobotsPattern(rule.path, testPath);
    if (matchedLen >= 0) {
      if (matchedLen > bestMatchLen || (matchedLen === bestMatchLen && rule.type === "allow")) {
        bestMatchLen = matchedLen;
        bestDecision = rule.type === "allow";
      }
    }
  }

  return bestDecision;
}

export function isBotAllowedRoot(parsed: ParsedRobots, botName: string): boolean {
  return isBotAllowedPath(parsed, botName, "/");
}

export function buildBotAccessMatrix(parsed: ParsedRobots): BotAccessRow[] {
  return AI_CRAWLER_BOTS.map((bot) => ({
    bot,
    root: isBotAllowedPath(parsed, bot, "/"),
    docs: isBotAllowedPath(parsed, bot, "/docs"),
    api: isBotAllowedPath(parsed, bot, "/api"),
    pricing: isBotAllowedPath(parsed, bot, "/pricing"),
    explicitGroup: hasExplicitBotGroup(parsed, bot),
  }));
}

function splitLinesPreservingEof(text: string): { lines: string[]; hasTrailingNewline: boolean; eol: string } {
  if (!text) return { lines: [], hasTrailingNewline: false, eol: "\n" };
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const hasTrailingNewline = text.endsWith("\n");
  const trimmed = hasTrailingNewline
    ? text.endsWith("\r\n")
      ? text.slice(0, -2)
      : text.slice(0, -1)
    : text;
  return {
    lines: trimmed.length === 0 && !hasTrailingNewline ? [] : trimmed.split(/\r?\n/),
    hasTrailingNewline,
    eol,
  };
}

/**
 * Generates a standards-compliant unified diff that applies cleanly via `git apply` / `patch`
 * across LF, CRLF, missing-trailing-newline, and new-file inputs.
 */
export function buildUnifiedDiff(original: string, patched: string, filename = "robots.txt"): string {
  if (original === patched) {
    return `--- a/${filename}\n+++ b/${filename}\n# No changes required.\n`;
  }

  const orig = splitLinesPreservingEof(original);
  const next = splitLinesPreservingEof(patched);
  const eol = orig.lines.length > 0 ? orig.eol : next.eol;

  // New file case
  if (orig.lines.length === 0) {
    const out: string[] = [
      "--- /dev/null",
      `+++ b/${filename}`,
      `@@ -0,0 +1,${next.lines.length} @@`,
      ...next.lines.map((l) => `+${l}`),
    ];
    if (!next.hasTrailingNewline) {
      out.push("\\ No newline at end of file");
    }
    return `${out.join(eol)}${eol}`;
  }

  let start = 0;
  while (start < orig.lines.length && start < next.lines.length && orig.lines[start] === next.lines[start]) {
    start++;
  }
  let endOrig = orig.lines.length;
  let endNext = next.lines.length;
  while (endOrig > start && endNext > start && orig.lines[endOrig - 1] === next.lines[endNext - 1]) {
    endOrig--;
    endNext--;
  }

  // If EOF trailing-newline status changed and the final line was treated as unchanged, include it in the changed hunk
  if (orig.hasTrailingNewline !== next.hasTrailingNewline) {
    if (endOrig < orig.lines.length) endOrig = orig.lines.length;
    if (endNext < next.lines.length) endNext = next.lines.length;
    if (start >= orig.lines.length && orig.lines.length > 0) start = orig.lines.length - 1;
  }

  const ctxBefore = Math.max(0, start - 3);
  const ctxAfterOrig = Math.min(orig.lines.length, endOrig + 3);
  const ctxAfterNext = Math.min(next.lines.length, endNext + 3);

  const hunkOrigCount = ctxAfterOrig - ctxBefore;
  const hunkNextCount = ctxAfterNext - ctxBefore;

  const out: string[] = [
    `--- a/${filename}`,
    `+++ b/${filename}`,
    `@@ -${ctxBefore + 1},${hunkOrigCount} +${ctxBefore + 1},${hunkNextCount} @@`,
  ];

  for (let i = ctxBefore; i < start; i++) {
    out.push(` ${orig.lines[i]}`);
  }
  for (let i = start; i < endOrig; i++) {
    out.push(`-${orig.lines[i]}`);
  }
  if (endOrig === orig.lines.length && !orig.hasTrailingNewline && endOrig > start) {
    out.push("\\ No newline at end of file");
  }
  for (let i = start; i < endNext; i++) {
    out.push(`+${next.lines[i]}`);
  }
  if (endNext === next.lines.length && !next.hasTrailingNewline && endNext > start) {
    out.push("\\ No newline at end of file");
  }
  for (let i = endOrig; i < ctxAfterOrig; i++) {
    out.push(` ${orig.lines[i]}`);
  }
  if (ctxAfterOrig === orig.lines.length && !orig.hasTrailingNewline && endOrig < orig.lines.length) {
    out.push("\\ No newline at end of file");
  }

  return `${out.join(eol)}${eol}`;
}

export type RobotsPatchResult = {
  mode: "merged" | "manual-review";
  robotsTxt: string;
  unifiedDiff: string;
  preservedDisallows: string[];
  warnings: string[];
  regressionError?: string;
};

/**
 * RFC 9309 non-destructive robots.txt merger:
 * - Refuses auto-replacement when original was unreadable, truncated, challenge page, or HTML soft-404.
 * - Preserves wildcard Disallow AND Allow exception rules when creating a NEW explicit bot group.
 * - Updates existing explicit bot groups (including adding Disallow: / when a subpath-only group needs root blocking).
 * - Verifies post-merge effective policy matches EVERY requested root decision and causes zero subpath regressions.
 */
export function buildNonDestructiveRobotsPatch(options: {
  originUrl: string;
  robotsResource?: FetchedResource;
  policy?: Partial<RobotsBotPolicy>;
  sitemapUrl?: string;
}): RobotsPatchResult {
  const { originUrl, robotsResource, sitemapUrl } = options;
  const desired: RobotsBotPolicy = {
    GPTBot: options.policy?.GPTBot ?? "allow",
    "OAI-SearchBot": options.policy?.["OAI-SearchBot"] ?? "allow",
    ClaudeBot: options.policy?.ClaudeBot ?? "allow",
    PerplexityBot: options.policy?.PerplexityBot ?? "allow",
    "Google-Extended": options.policy?.["Google-Extended"] ?? "allow",
  };

  const canonicalSitemap = sitemapUrl || `${originUrl}/sitemap.xml`;
  const warnings: string[] = [];

  const badClassifications = new Set([
    "challenge_page",
    "access_denied",
    "rate_limited",
    "soft_404",
    "timeout",
    "network_error",
    "redirect_loop",
  ]);

  const isUnreadable =
    Boolean(robotsResource) &&
    robotsResource!.status !== 404 &&
    (!robotsResource!.ok ||
      robotsResource!.truncated ||
      robotsResource!.contentType.includes("text/html") ||
      (robotsResource!.classification !== undefined && badClassifications.has(robotsResource!.classification)));

  const buildManualReview = (reason: string, preserved: string[] = [], regErr?: string): RobotsPatchResult => {
    const manualLines = [
      "# MANUAL REVIEW REQUIRED",
      `# Reason: ${reason}`,
      "# Merge these AI crawler directives with your existing /robots.txt manually:",
      "",
    ];
    for (const bot of AI_CRAWLER_BOTS) {
      manualLines.push(`User-agent: ${bot}`);
      manualLines.push(desired[bot] === "allow" ? "Allow: /" : "Disallow: /");
      manualLines.push("");
    }
    manualLines.push(`Sitemap: ${canonicalSitemap}`);
    const manualTxt = `${manualLines.join("\n").trim()}\n`;
    return {
      mode: "manual-review",
      robotsTxt: manualTxt,
      unifiedDiff: buildUnifiedDiff("", manualTxt, "robots.txt.manual-review.txt"),
      preservedDisallows: preserved,
      warnings: [...warnings, reason],
      ...(regErr ? { regressionError: regErr } : {}),
    };
  };

  if (isUnreadable) {
    return buildManualReview(
      `Original /robots.txt could not be read completely (HTTP ${robotsResource?.status ?? 0}${robotsResource?.truncated ? ", truncated at 250 KB" : ""}${robotsResource?.classification ? `, ${robotsResource.classification}` : ""}); generated manual-review directives instead of an auto-merged replacement.`,
    );
  }

  const originalRaw = robotsResource?.ok ? stripUtf8Bom(robotsResource.body) : "";
  const eol = originalRaw.includes("\r\n") ? "\r\n" : "\n";
  const parsedOrig = parseRobotsTxt(originalRaw);

  const wildcardRules: RobotsRule[] = [];
  for (const g of parsedOrig.groups) {
    if (g.agents.includes("*")) {
      wildcardRules.push(...g.rules);
    }
  }
  const wildcardSubpathRules = wildcardRules.filter((r) => r.path && r.path !== "/" && r.path !== "/*");
  const preservedDisallows = [
    ...new Set(
      parsedOrig.groups
        .flatMap((g) => g.rules)
        .filter((r) => r.type === "disallow" && r.path && r.path !== "/" && r.path !== "/*")
        .map((r) => r.path),
    ),
  ];

  // Parse into lines and update single-bot explicit groups in place (handling root Allow/Disallow)
  const origSplit = splitLinesPreservingEof(originalRaw);
  const lines = origSplit.lines;
  const updatedLines: string[] = [];
  const rootHandledBots = new Set<string>();

  let currentBlockAgents: string[] = [];
  let inAgentHeader = false;
  let currentSingleAiBot: AiCrawlerBot | null = null;
  let sawRootDirectiveInCurrentGroup = false;

  const flushEndOfGroup = () => {
    if (currentSingleAiBot && !sawRootDirectiveInCurrentGroup) {
      const wantAllow = desired[currentSingleAiBot] === "allow";
      if (!wantAllow) {
        // Explicit group only had subpath rules (e.g. Disallow: /admin), so add root Disallow: /
        updatedLines.push("Disallow: /");
        rootHandledBots.add(currentSingleAiBot);
      }
    }
    currentSingleAiBot = null;
    sawRootDirectiveInCurrentGroup = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const clean = (line.includes("#") ? line.slice(0, line.indexOf("#")) : line).trim();
    const colonIdx = clean.indexOf(":");
    if (colonIdx > 0) {
      const field = clean.slice(0, colonIdx).trim().toLowerCase();
      const val = clean.slice(colonIdx + 1).trim();
      if (field === "user-agent") {
        if (!inAgentHeader) {
          flushEndOfGroup();
          currentBlockAgents = [];
        }
        currentBlockAgents.push(val.toLowerCase());
        inAgentHeader = true;
        const matched = AI_CRAWLER_BOTS.find((b) => currentBlockAgents.includes(b.toLowerCase())) ?? null;
        currentSingleAiBot = currentBlockAgents.length === 1 ? matched : null;
        updatedLines.push(line);
        continue;
      }
      if (field === "allow" || field === "disallow") {
        inAgentHeader = false;
        if (currentSingleAiBot) {
          const wantAllow = desired[currentSingleAiBot] === "allow";
          if (val === "/" || val === "/*") {
            sawRootDirectiveInCurrentGroup = true;
            rootHandledBots.add(currentSingleAiBot);
            if (wantAllow && field === "disallow") {
              updatedLines.push("Allow: /");
              continue;
            }
            if (!wantAllow && field === "allow") {
              updatedLines.push("Disallow: /");
              continue;
            }
          }
        }
      } else {
        inAgentHeader = false;
      }
    } else if (!clean) {
      flushEndOfGroup();
      currentBlockAgents = [];
      inAgentHeader = false;
    }
    updatedLines.push(line);
  }
  flushEndOfGroup();

  // Append explicit groups for bots not yet satisfied
  const appendedBlocks: string[] = [];
  for (const bot of AI_CRAWLER_BOTS) {
    if (rootHandledBots.has(bot)) continue;
    const alreadyExplicit = hasExplicitBotGroup(parsedOrig, bot);
    const currentlyAllowed = isBotAllowedRoot(parsedOrig, bot);
    const wantAllow = desired[bot] === "allow";
    if (alreadyExplicit && currentlyAllowed === wantAllow) continue;

    const block: string[] = [`User-agent: ${bot}`];
    if (wantAllow) {
      if (!alreadyExplicit) {
        for (const r of wildcardSubpathRules) {
          block.push(`${r.type === "allow" ? "Allow" : "Disallow"}: ${r.path}`);
        }
      }
      block.push("Allow: /");
    } else {
      block.push("Disallow: /");
    }
    appendedBlocks.push(block.join(eol));
  }

  if (!originalRaw) {
    updatedLines.push("User-agent: *", "Allow: /");
  }

  if (appendedBlocks.length > 0) {
    if (updatedLines.length > 0 && updatedLines[updatedLines.length - 1].trim() !== "") {
      updatedLines.push("");
    }
    updatedLines.push("# AI Crawler Directives (AgentReady non-destructive merge)");
    updatedLines.push(appendedBlocks.join(`${eol}${eol}`));
  }

  if (parsedOrig.sitemaps.length === 0) {
    if (updatedLines.length > 0 && updatedLines[updatedLines.length - 1].trim() !== "") {
      updatedLines.push("");
    }
    updatedLines.push(`Sitemap: ${canonicalSitemap}`);
  }

  const patched = `${updatedLines.join(eol)}${eol}`;
  const parsedPatched = parseRobotsTxt(patched);

  // Verify every requested root decision is actually satisfied post-merge (catches multi-agent Allow: / ties!)
  for (const bot of AI_CRAWLER_BOTS) {
    const wantAllow = desired[bot] === "allow";
    const actualAllow = isBotAllowedRoot(parsedPatched, bot);
    if (actualAllow !== wantAllow) {
      return buildManualReview(
        `Conflicting multi-agent robots.txt group prevents safely setting ${bot} to ${desired[bot].toUpperCase()} without manual editing.`,
        preservedDisallows,
      );
    }
  }

  // Verify zero unintended access regressions on previously restricted subpaths
  for (const restrictedPath of preservedDisallows) {
    const samplePath = restrictedPath.replace(/\*.*$/, "probe").replace(/\$$/, "");
    if (!samplePath.startsWith("/")) continue;
    for (const bot of AI_CRAWLER_BOTS) {
      const wasAllowed = isBotAllowedPath(parsedOrig, bot, samplePath);
      const nowAllowed = isBotAllowedPath(parsedPatched, bot, samplePath);
      const wasRootBlocked = !isBotAllowedRoot(parsedOrig, bot);
      if (!wasAllowed && nowAllowed && !wasRootBlocked) {
        return buildManualReview(
          `Access regression guard triggered: ${bot} would gain access to previously disallowed path ${restrictedPath}.`,
          preservedDisallows,
          `Cannot auto-apply: ${bot} would gain access to ${restrictedPath}.`,
        );
      }
    }
  }

  return {
    mode: "merged",
    robotsTxt: patched,
    unifiedDiff: buildUnifiedDiff(originalRaw, patched),
    preservedDisallows,
    warnings,
  };
}
