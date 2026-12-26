import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import type { AdvisorPublicState, RobotsBotPolicy, WorkspaceProposal } from "../types";

function isSafeHref(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Safe, zero-raw-HTML Markdown renderer for assistant messages.
 * Validates all link schemes strictly (https:/http: only).
 */
function renderInlineSafe(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(text.slice(last, match.index));
    }
    const tok = match[0];
    if (tok.startsWith("**") && tok.endsWith("**")) {
      nodes.push(<strong key={key++}>{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith("`") && tok.endsWith("`")) {
      nodes.push(<code key={key++}>{tok.slice(1, -1)}</code>);
    } else if (tok.startsWith("[")) {
      const m = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok);
      if (m && isSafeHref(m[2])) {
        nodes.push(
          <a key={key++} href={m[2]} target="_blank" rel="noopener noreferrer">
            {m[1]}
          </a>,
        );
      } else {
        nodes.push(tok);
      }
    }
    last = tokenRe.lastIndex;
  }
  if (last < text.length) {
    nodes.push(text.slice(last));
  }
  return nodes;
}

function SafeMarkdown({ text }: { text: string }) {
  const blocks: React.ReactNode[] = [];
  const lines = text.split("\n");
  let inCode = false;
  let codeLines: string[] = [];
  let listItems: string[] = [];
  let key = 0;

  const flushList = () => {
    if (!listItems.length) return;
    blocks.push(
      <ul key={key++}>
        {listItems.map((li, i) => (
          <li key={i}>{renderInlineSafe(li)}</li>
        ))}
      </ul>,
    );
    listItems = [];
  };

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      flushList();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        inCode = false;
        blocks.push(
          <pre key={key++}>
            <code>{codeLines.join("\n")}</code>
          </pre>,
        );
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    const listMatch = /^\s*[-*]\s+(.+)$/.exec(line);
    if (listMatch) {
      listItems.push(listMatch[1]);
      continue;
    }
    flushList();
    if (line.trim()) {
      blocks.push(<p key={key++}>{renderInlineSafe(line)}</p>);
    }
  }
  flushList();
  if (inCode && codeLines.length) {
    blocks.push(
      <pre key={key++}>
        <code>{codeLines.join("\n")}</code>
      </pre>,
    );
  }
  return <>{blocks}</>;
}

const TOOL_LABELS: Record<string, string> = {
  inspect_audit_details: "Inspecting audit rules & diagnostics",
  propose_llms_curation: "Preparing llms.txt curation proposal",
  propose_robots_patch: "Preparing RFC 9309 robots.txt patch",
  propose_mcp_update: "Preparing MCP server card update",
  propose_jsonld_fix: "Preparing Schema.org JSON-LD patch",
};

type AdvisorProps = {
  workspaceId: string;
  initialState: AdvisorPublicState;
};

function ReadinessAdvisorApp({ workspaceId, initialState }: AdvisorProps) {
  const [state, setState] = useState<AdvisorPublicState>(initialState);
  const [input, setInput] = useState("");
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [previewData, setPreviewData] = useState<{
    llmsTxt: string;
    robotsDiff: string;
    serverCardJson: string;
    headPatchHtml: string;
    assumptions: string[];
  } | null>(null);
  const [activePreviewTab, setActivePreviewTab] = useState<"llms" | "robots" | "mcp" | "head">("llms");
  const logRef = useRef<HTMLDivElement>(null);

  const agent = useAgent<AdvisorPublicState>({
    agent: "readiness-advisor",
    name: workspaceId,
    onStateUpdate: (nextState) => {
      if (nextState && nextState.workspaceId) {
        setState(nextState);
      }
    },
  });

  const { messages, sendMessage, clearHistory, stop, status, error } = useAgentChat({
    agent,
  });

  const isStreaming = status === "submitted" || status === "streaming";

  const refreshPreview = useCallback(async () => {
    try {
      const res = (await agent.call("getArtifactPreview", [{ workspaceId }])) as {
        ok: boolean;
        llmsTxt?: string;
        robotsDiff?: string;
        serverCardJson?: string;
        headPatchHtml?: string;
        assumptions?: string[];
      };
      if (res?.ok && res.llmsTxt) {
        setPreviewData({
          llmsTxt: res.llmsTxt,
          robotsDiff: res.robotsDiff ?? "",
          serverCardJson: res.serverCardJson ?? "",
          headPatchHtml: res.headPatchHtml ?? "",
          assumptions: res.assumptions ?? [],
        });
      }
    } catch {
      // ignore transient disconnect
    }
  }, [agent, workspaceId]);

  useEffect(() => {
    void refreshPreview();
  }, [refreshPreview, state.revision]);

  useEffect(() => {
    if (logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [messages, isStreaming]);

  const handleSend = useCallback(
    async (textToSend?: string) => {
      const trimmed = (textToSend ?? input).trim();
      if (!trimmed || isStreaming) return;
      setStatusNotice(null);
      if (!textToSend) setInput("");
      await sendMessage({ text: trimmed });
    },
    [input, isStreaming, sendMessage],
  );

  const handleApplyProposal = async (prop: WorkspaceProposal) => {
    setBusyProposalId(prop.id);
    setStatusNotice(null);
    try {
      const res = (await agent.call("applyProposal", [
        { workspaceId, proposalId: prop.id, expectedRevision: state.revision },
      ])) as { ok: boolean; revision?: number; projectedScore?: number; error?: string };
      if (res?.ok) {
        setStatusNotice({
          kind: "ok",
          text: `Applied "${prop.title}" (Revision ${res.revision}). Projected score: ${res.projectedScore}/100.`,
        });
        await refreshPreview();
      } else {
        setStatusNotice({ kind: "err", text: res?.error || "Could not apply proposal." });
      }
    } catch (err) {
      setStatusNotice({ kind: "err", text: err instanceof Error ? err.message : "Failed to apply proposal." });
    } finally {
      setBusyProposalId(null);
    }
  };

  const handleDismissProposal = async (prop: WorkspaceProposal) => {
    setBusyProposalId(prop.id);
    setStatusNotice(null);
    try {
      const res = (await agent.call("dismissProposal", [
        { workspaceId, proposalId: prop.id, expectedRevision: state.revision },
      ])) as { ok: boolean; error?: string };
      if (!res?.ok) {
        setStatusNotice({ kind: "err", text: res?.error || "Could not dismiss proposal." });
      }
    } catch (err) {
      setStatusNotice({ kind: "err", text: err instanceof Error ? err.message : "Failed to dismiss proposal." });
    } finally {
      setBusyProposalId(null);
    }
  };

  const handleDirectBotToggle = async (bot: keyof RobotsBotPolicy) => {
    const nextVal = state.robotsPolicy[bot] === "allow" ? "disallow" : "allow";
    setStatusNotice(null);
    try {
      const res = (await agent.call("applyDirectCuration", [
        {
          workspaceId,
          expectedRevision: state.revision,
          patch: { robotsPolicy: { [bot]: nextVal } },
        },
      ])) as { ok: boolean; revision?: number; projectedScore?: number; error?: string };
      if (res?.ok) {
        setStatusNotice({
          kind: "ok",
          text: `Updated ${bot} to ${nextVal.toUpperCase()} (Revision ${res.revision}, Projected ${res.projectedScore}/100).`,
        });
        await refreshPreview();
      } else {
        setStatusNotice({ kind: "err", text: res?.error || "Could not update crawler policy." });
      }
    } catch (err) {
      setStatusNotice({ kind: "err", text: err instanceof Error ? err.message : "Update failed." });
    }
  };

  const handleProductionKitClick = async () => {
    setStatusNotice(null);
    const url = `/api/v1/workspace/${workspaceId}/export/kit.zip`;
    try {
      const res = await fetch(url);
      if (res.ok) {
        const blob = await res.blob();
        const dl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = dl;
        a.download = `${state.domain}-deployment-kit.zip`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(dl);
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { error?: string; upgradeUrl?: string };
      setStatusNotice({
        kind: "err",
        text: data.error || "Complete Production Kit requires the $19 One-Time Fix-Pack or Pro license. Use Preview Diff Kit (.zip) for free.",
      });
    } catch {
      setStatusNotice({ kind: "err", text: "Network error downloading kit." });
    }
  };

  const starters = [
    `Summarize our top failing rules for ${state.domain} and propose the highest-impact fixes first.`,
    "Propose a non-destructive robots.txt patch that allows OAI-SearchBot, ClaudeBot, and PerplexityBot without touching our private Disallow paths.",
    "Propose a cleaner llms.txt focused on documentation, pricing, and API references.",
    "Propose a Schema.org SoftwareApplication JSON-LD and canonical head patch.",
  ];

  const delta = state.projectedScore - state.observedScore;

  return (
    <section className="ar-advisor" aria-label="Readiness Engineer Chat Workspace">
      <div className="ar-adv-hdr">
        <div className="ar-adv-title">
          <span>Readiness &amp; llms.txt Engineer</span>
          <span className="ar-adv-badge">{state.isStaging ? "Private Staging" : state.domain}</span>
        </div>
        <div className="ar-adv-scores">
          <span className="ar-adv-pill">Observed: {state.observedScore}/100 ({state.observedGrade})</span>
          <span className="ar-adv-pill is-lift">
            Projected: {state.projectedScore}/100 ({state.projectedGrade}) {delta >= 0 ? `+${delta}` : delta}
          </span>
          <span className="ar-adv-pill">Rev {state.revision}</span>
          <span className="ar-adv-pill">Turns {state.turnsUsed}/{state.maxTurns}</span>
        </div>
      </div>

      <div className="ar-adv-exports">
        <a
          className="ar-adv-btn is-primary"
          href={`/api/v1/workspace/${workspaceId}/export/dossier.html`}
          download
        >
          Executive Dossier (.html)
        </a>
        <a
          className="ar-adv-btn is-primary"
          href={`/api/v1/workspace/${workspaceId}/export/audit-workbook.xlsx`}
          download
        >
          25-Rule Audit Workbook (.xlsx)
        </a>
        <a
          className="ar-adv-btn"
          href={`/api/v1/workspace/${workspaceId}/export/preview-kit.zip`}
          download
        >
          Preview Diff Kit (.zip)
        </a>
        <button type="button" className="ar-adv-btn is-accent" onClick={handleProductionKitClick}>
          Complete Deployment Kit (.zip)
        </button>
        <button
          type="button"
          className="ar-adv-btn"
          style={{ marginLeft: "auto" }}
          onClick={() => {
            clearHistory();
            setStatusNotice({ kind: "ok", text: "Conversation cleared. Confirmed artifact curations were preserved." });
          }}
        >
          Clear Chat
        </button>
      </div>

      {statusNotice && (
        <div style={{ padding: ".6rem 1.15rem 0" }}>
          <div className={statusNotice.kind === "ok" ? "ar-ok" : "ar-err"} role="status">
            {statusNotice.text}
          </div>
        </div>
      )}

      <div className="ar-adv-body">
        <div className="ar-chat-col">
          <div className="ar-chat-log" ref={logRef}>
            {messages.length === 0 && (
              <div className="ar-msg is-assistant">
                <p>
                  <strong>Ready to fix {state.domain}.</strong> Observed score is{" "}
                  <strong>
                    {state.observedScore}/100 ({state.observedGrade})
                  </strong>{" "}
                  with <strong>{state.failingRuleIds.length}</strong> open findings. Ask for specific fixes,
                  curate URLs for <code>llms.txt</code>, or review crawler policies. Every change creates a
                  confirmation card before updating your artifacts.
                </p>
                <div className="ar-starters">
                  {starters.map((prompt, idx) => (
                    <button
                      key={idx}
                      type="button"
                      className="ar-starter"
                      onClick={() => void handleSend(prompt)}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((msg) => (
              <div
                key={msg.id}
                className={`ar-msg ${msg.role === "user" ? "is-user" : "is-assistant"}`}
              >
                {msg.parts.map((part, pIdx) => {
                  if (part.type === "text") {
                    return <SafeMarkdown key={pIdx} text={part.text} />;
                  }
                  if (part.type.startsWith("tool-") || part.type === "dynamic-tool") {
                    const toolPart = part as unknown as {
                      type: string;
                      toolName?: string;
                      state?: string;
                    };
                    const rawName = toolPart.toolName || part.type.replace(/^tool-/, "");
                    const label = TOOL_LABELS[rawName] || rawName;
                    const done = toolPart.state === "output-available" || toolPart.state === "result";
                    return (
                      <div key={pIdx} className="ar-tool-card">
                        <div className="ar-tool-hdr">
                          <span>{label}</span>
                          <span className={`ar-tool-st ${done ? "is-done" : "is-run"}`}>
                            {done ? "Completed" : "Running"}
                          </span>
                        </div>
                      </div>
                    );
                  }
                  return null;
                })}
              </div>
            ))}

            {isStreaming && (
              <div className="ar-typing" role="status" aria-live="polite">
                <span className="ar-dots" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
                <span>Analyzing rules &amp; drafting verified fixes…</span>
              </div>
            )}

            {error && (
              <div className="ar-err" role="alert">
                {error.message || "Chat connection interrupted. You can still use the direct controls and exports."}
              </div>
            )}
          </div>

          <form
            className="ar-composer"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSend();
            }}
          >
            <textarea
              aria-label="Ask the Readiness Engineer"
              placeholder="Ask to curate llms.txt URLs, fix robots.txt AI crawler rules, or refine JSON-LD…"
              value={input}
              maxLength={4000}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            {isStreaming ? (
              <button type="button" className="ar-adv-btn is-danger" onClick={() => stop()}>
                Stop
              </button>
            ) : (
              <button type="submit" className="ar-adv-btn is-primary" disabled={!input.trim()}>
                Send
              </button>
            )}
          </form>
        </div>

        <aside className="ar-side-col" aria-label="Action Proposals and Direct Curation">
          <div>
            <h3 style={{ margin: "0 0 .45rem", fontSize: ".95rem" }}>
              Action Proposals ({state.pendingProposals.length})
            </h3>
            {state.pendingProposals.length === 0 ? (
              <p style={{ margin: 0, fontSize: ".83rem", color: "#475569" }}>
                Ask the engineer to propose a change to <code>llms.txt</code>, <code>robots.txt</code>, MCP
                metadata, or JSON-LD. Proposals appear here for your explicit review.
              </p>
            ) : (
              state.pendingProposals.map((prop) => {
                const isStale = prop.status === "stale" || prop.baseRevision !== state.revision;
                return (
                  <div key={prop.id} className={`ar-prop-card ${isStale ? "is-stale" : ""}`}>
                    <div style={{ fontWeight: 750 }}>{prop.title}</div>
                    <p style={{ margin: ".25rem 0", color: "#334155" }}>{prop.rationale}</p>
                    <div className="ar-prop-meta">
                      <span className="ar-chip is-delta">
                        {prop.projectedScoreDelta >= 0 ? `+${prop.projectedScoreDelta}` : prop.projectedScoreDelta} pts
                      </span>
                      <span className="ar-chip">Rev {prop.baseRevision}</span>
                      {prop.affectedFiles.map((f) => (
                        <span key={f} className="ar-chip">
                          {f}
                        </span>
                      ))}
                      {isStale && <span className="ar-chip is-warn">Stale — ask for fresh proposal</span>}
                    </div>
                    {prop.sensitiveWarning && (
                      <p style={{ margin: ".3rem 0", fontSize: ".78rem", color: "#925400", fontWeight: 600 }}>
                        {prop.sensitiveWarning}
                      </p>
                    )}
                    <details>
                      <summary style={{ cursor: "pointer", fontWeight: 650, fontSize: ".8rem" }}>
                        Inspect diff / preview
                      </summary>
                      <pre className="ar-prop-diff">{prop.previewDiff}</pre>
                    </details>
                    <div className="ar-prop-actions">
                      <button
                        type="button"
                        className="ar-adv-btn is-accent"
                        disabled={isStale || busyProposalId === prop.id}
                        onClick={() => void handleApplyProposal(prop)}
                      >
                        {busyProposalId === prop.id ? "Applying…" : "Confirm & Apply"}
                      </button>
                      <button
                        type="button"
                        className="ar-adv-btn"
                        disabled={busyProposalId === prop.id}
                        onClick={() => void handleDismissProposal(prop)}
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="ar-fallback-box">
            <h3 style={{ margin: "0 0 .45rem", fontSize: ".9rem" }}>Direct AI Crawler Controls</h3>
            {(Object.keys(state.robotsPolicy) as Array<keyof RobotsBotPolicy>).map((bot) => (
              <div key={bot} className="ar-bot-row">
                <span style={{ fontFamily: "ui-monospace,monospace", fontSize: ".8rem" }}>{bot}</span>
                <button
                  type="button"
                  className="ar-adv-btn"
                  style={{ minHeight: "28px", padding: "0 .55rem", fontSize: ".76rem" }}
                  onClick={() => void handleDirectBotToggle(bot)}
                >
                  {state.robotsPolicy[bot] === "allow" ? "Allowed (Click to Block)" : "Blocked (Click to Allow)"}
                </button>
              </div>
            ))}
          </div>

          {previewData && (
            <div className="ar-fallback-box">
              <div style={{ display: "flex", gap: ".3rem", flexWrap: "wrap", marginBottom: ".45rem" }}>
                {(
                  [
                    ["llms", "llms.txt"],
                    ["robots", "robots.patch"],
                    ["mcp", "server-card"],
                    ["head", "head JSON-LD"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`ar-adv-btn ${activePreviewTab === id ? "is-primary" : ""}`}
                    style={{ minHeight: "28px", padding: "0 .55rem", fontSize: ".76rem" }}
                    onClick={() => setActivePreviewTab(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <pre className="ar-prop-diff" style={{ maxHeight: "200px" }}>
                {activePreviewTab === "llms"
                  ? previewData.llmsTxt
                  : activePreviewTab === "robots"
                    ? previewData.robotsDiff
                    : activePreviewTab === "mcp"
                      ? previewData.serverCardJson
                      : previewData.headPatchHtml}
              </pre>
            </div>
          )}
        </aside>
      </div>
    </section>
  );
}

declare global {
  interface Window {
    mountAgentReadyAdvisor?: (el: HTMLElement, workspaceId: string, initialState: AdvisorPublicState) => void;
  }
}

window.mountAgentReadyAdvisor = (el: HTMLElement, workspaceId: string, initialState: AdvisorPublicState) => {
  const root = createRoot(el);
  root.render(<ReadinessAdvisorApp workspaceId={workspaceId} initialState={initialState} />);
};
