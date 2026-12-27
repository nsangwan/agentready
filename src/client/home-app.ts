// Lightweight progressive-enhancement script for homepage staging upload & lazy advisor island loader.
// Keeps root HTML lean (>= 8% visible text-to-HTML ratio) with zero advisor JS/CSS/WS on cold load.

import type { AdvisorPublicState } from "../types";

declare global {
  interface Window {
    __loadAdvisorIsland?: (
      mountEl: HTMLElement | null,
      domain: string,
      existingWsId?: string | null,
      existingState?: AdvisorPublicState | null,
    ) => Promise<{ workspaceId: string; state: AdvisorPublicState } | null>;
    mountAgentReadyAdvisor?: (el: HTMLElement, workspaceId: string, initialState: AdvisorPublicState) => void;
  }
}

function esc(s: unknown): string {
  const d = document.createElement("div");
  d.textContent = String(s ?? "");
  return d.innerHTML;
}

window.__loadAdvisorIsland = async function (mountEl, domain, existingWsId, existingState) {
  if (!mountEl) return null;
  mountEl.innerHTML = '<p style="margin:.75rem 0;font-weight:600;color:var(--ink-2)">Connecting Readiness Engineer…</p>';
  try {
    let wsId = existingWsId;
    let st = existingState;
    if (!wsId || !st) {
      const res = await fetch("/api/v1/workspace", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain }),
      });
      const data = (await res.json()) as { ok?: boolean; workspaceId?: string; state?: AdvisorPublicState; error?: string };
      if (!res.ok || !data.ok) {
        mountEl.innerHTML = `<div class="err-box">${esc(data.error || "Could not start workspace.")}</div>`;
        return null;
      }
      wsId = data.workspaceId;
      st = data.state;
    }
    try {
      const storageKey = st?.isStaging ? `ar_ws_staging_${domain}` : `ar_ws_live_${domain}`;
      sessionStorage.setItem(storageKey, JSON.stringify({ workspaceId: wsId, state: st }));
    } catch {
      // ignore storage restrictions
    }
    if (!document.getElementById("ar-advisor-css")) {
      const link = document.createElement("link");
      link.id = "ar-advisor-css";
      link.rel = "stylesheet";
      link.href = "/assets/advisor-chat.css?v=1";
      document.head.appendChild(link);
    }
    if (typeof window.mountAgentReadyAdvisor !== "function") {
      await new Promise<void>((resolve, reject) => {
        const s = document.createElement("script");
        s.type = "module";
        s.src = "/assets/advisor-chat.js?v=1";
        s.onload = () => resolve();
        s.onerror = () => reject(new Error("Failed to load chat script."));
        document.head.appendChild(s);
      });
    }
    if (typeof window.mountAgentReadyAdvisor === "function" && wsId && st) {
      window.mountAgentReadyAdvisor(mountEl, wsId, st);
      return { workspaceId: wsId, state: st };
    }
    return null;
  } catch {
    mountEl.innerHTML = '<div class="err-box">Could not open Readiness Engineer. Refresh and try again.</div>';
    return null;
  }
};

function guessTarget(name: string): string {
  const n = (name || "").toLowerCase();
  if (n.endsWith(".zip")) return "zip";
  if (n.includes("robots")) return "/robots.txt";
  if (n.includes("sitemap")) return "/sitemap.xml";
  if (n.includes("llms-full")) return "/llms-full.txt";
  if (n.includes("llms")) return "/llms.txt";
  if (n.includes("server-card")) return "/.well-known/mcp/server-card.json";
  if (n.includes("mcp")) return "/.well-known/mcp.json";
  if (n.includes("security")) return "/.well-known/security.txt";
  if (n.endsWith(".yaml") || n.endsWith(".yml")) return "/openapi.yaml";
  if (n.includes("openapi") || n.includes("swagger")) return "/openapi.json";
  if (n.endsWith(".html") || n.endsWith(".htm")) return "/";
  return "";
}

document.addEventListener("DOMContentLoaded", () => {
  const fileInput = document.getElementById("staging-file-input") as HTMLInputElement | null;
  const previewList = document.getElementById("upload-preview-list");
  const uploadBtn = document.getElementById("staging-upload-btn") as HTMLButtonElement | null;
  const stagingDomainInput = document.getElementById("staging-domain-input") as HTMLInputElement | null;
  const stagingPasteInput = document.getElementById("staging-paste-input") as HTMLTextAreaElement | null;
  const stagingMergeCb = document.getElementById("staging-merge-checkbox") as HTMLInputElement | null;
  const statusEl = document.getElementById("audit-status");
  const mount = document.getElementById("live-result-mount");
  let selectedFiles: File[] = [];

  const renderUploadPreview = () => {
    if (!previewList) return;
    if (!selectedFiles.length) {
      previewList.innerHTML = "";
      return;
    }
    const opts = [
      ["", "Auto-detect"],
      ["/", "Homepage HTML (/)"],
      ["/robots.txt", "/robots.txt"],
      ["/sitemap.xml", "/sitemap.xml"],
      ["/llms.txt", "/llms.txt"],
      ["/llms-full.txt", "/llms-full.txt"],
      ["/openapi.json", "/openapi.json"],
      ["/openapi.yaml", "/openapi.yaml"],
      ["/.well-known/mcp.json", "/.well-known/mcp.json"],
      ["/.well-known/mcp/server-card.json", "/.well-known/mcp/server-card.json"],
      ["/.well-known/security.txt", "/.well-known/security.txt"],
    ];
    previewList.innerHTML = selectedFiles
      .map((f, idx) => {
        const guessed = guessTarget(f.name);
        const kb = Math.max(1, Math.round(f.size / 1024));
        if (guessed === "zip") {
          return `<div class="upload-file-item"><span class="mono">${esc(f.name)} (${kb} KB)</span><span>ZIP archive (auto-extracted)</span></div>`;
        }
        const sel = `<select data-file-override="${idx}" aria-label="Target path for ${esc(f.name)}">${opts
          .map(([v, l]) => `<option value="${v}"${v === guessed ? " selected" : ""}>${l}</option>`)
          .join("")}</select>`;
        return `<div class="upload-file-item"><span class="mono">${esc(f.name)} (${kb} KB)</span>${sel}</div>`;
      })
      .join("");
  };

  fileInput?.addEventListener("change", () => {
    selectedFiles = Array.from(fileInput.files || []).slice(0, 10);
    renderUploadPreview();
  });

  uploadBtn?.addEventListener("click", async () => {
    const pastedRaw = stagingPasteInput?.value.trim() || "";
    const filesToSend = [...selectedFiles];
    if (!filesToSend.length && pastedRaw) {
      const inferredName = /^\s*<!doctype|^\s*<html/i.test(pastedRaw)
        ? "index.html"
        : /^\s*user-agent\s*:/im.test(pastedRaw)
          ? "robots.txt"
          : /^\s*openapi\s*:/im.test(pastedRaw)
            ? "openapi.yaml"
            : "llms.txt";
      filesToSend.push(new File([pastedRaw], inferredName, { type: "text/plain" }));
    }
    if (!filesToSend.length) {
      if (statusEl) statusEl.innerHTML = '<div class="err-box">Select a local file or paste text above first.</div>';
      return;
    }
    uploadBtn.disabled = true;
    if (statusEl) {
      statusEl.innerHTML = '<p style="margin:.75rem 0 0;font-weight:600;color:#E2E8F0">Evaluating uploaded staging files privately…</p>';
    }
    try {
      const fd = new FormData();
      const overrides: Record<string, string> = {};
      filesToSend.forEach((f, idx) => {
        fd.append(`file_${idx}`, f, f.name);
        const sel = previewList?.querySelector(`[data-file-override="${idx}"]`) as HTMLSelectElement | null;
        if (sel?.value) overrides[f.name] = sel.value;
      });
      if (stagingDomainInput?.value.trim()) fd.append("domain", stagingDomainInput.value.trim());
      if (stagingMergeCb?.checked) fd.append("mergeWithLive", "true");
      fd.append("overrides", JSON.stringify(overrides));
      const res = await fetch("/api/v1/audit/upload", { method: "POST", body: fd });
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        workspaceId?: string;
        projectedScore?: number;
        state?: AdvisorPublicState;
        uploadedFiles?: unknown[];
        warnings?: string[];
        report?: { domain: string; totalScore: number; grade: string };
      };
      if (!res.ok || !data.ok || !data.report || !data.workspaceId) {
        if (statusEl) statusEl.innerHTML = `<div class="err-box">${esc(data.error || "Upload audit failed.")}</div>`;
        return;
      }
      if (statusEl) statusEl.innerHTML = "";
      const rep = data.report;
      const warnHtml =
        data.warnings && data.warnings.length
          ? `<div class="diff-banner" style="margin-top:.75rem"><div><strong>Upload notes:</strong> ${esc(data.warnings.join(" "))}</div></div>`
          : "";
      if (mount) {
        mount.innerHTML =
          `<section class="card" style="margin-bottom:1.5rem">` +
          `<div class="score-hero">` +
          `<div><h2 style="margin-bottom:.25rem">Private Staging Audit: <span class="mono">${esc(rep.domain)}</span></h2>` +
          `<p style="margin:0;color:var(--ink-2)">Evaluated ${data.uploadedFiles?.length ?? 0} uploaded file(s) privately (not listed on public benchmark).</p></div>` +
          `<div class="score-box num"><span class="score-big">${rep.totalScore}</span><span>/100</span><span class="grade-pill">Grade ${esc(rep.grade)}</span></div>` +
          `</div>` +
          `<p class="num"><strong>Projected score after remediation</strong> · ${rep.totalScore} → ${data.projectedScore} / 100</p>` +
          warnHtml +
          `<div class="advisor-bar">` +
          `<a class="btn btn-ink" href="/api/v1/workspace/${esc(data.workspaceId)}/export/preview-kit.zip" download>Download Fix Preview</a>` +
          `<a class="btn btn-sec" href="/api/v1/workspace/${esc(data.workspaceId)}/export/audit-workbook.xlsx" download>Download Audit Workbook</a>` +
          `<a class="btn btn-sec" href="/api/v1/workspace/${esc(data.workspaceId)}/export/dossier.html" download>Printable Summary</a>` +
          `<button type="button" class="btn btn-sec" id="open-advisor-btn">Ask Readiness Advisor</button>` +
          `</div>` +
          `<div id="home-advisor-mount"></div>` +
          `</section>`;
        const advisorMount = document.getElementById("home-advisor-mount");
        const openAdvBtn = document.getElementById("open-advisor-btn") as HTMLButtonElement | null;
        openAdvBtn?.addEventListener("click", () => {
          openAdvBtn.disabled = true;
          void window.__loadAdvisorIsland?.(advisorMount, rep.domain, data.workspaceId, data.state);
        });
        mount.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    } catch {
      if (statusEl) statusEl.innerHTML = '<div class="err-box">Network error uploading staging files.</div>';
    } finally {
      uploadBtn.disabled = false;
    }
  });
});
