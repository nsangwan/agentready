import { sampleDomains } from "./evals";
import { BILLING_CURRENCIES } from "./conversion";
import type {
  AuditReport,
  CompiledBundle,
  Grade,
  LeaderboardEntry,
  RuleResult,
} from "./types";

const feedback = `<details class="price-feedback">
  <summary>Need a lower price? Tell us what's fair.</summary>
  <form method="post" action="/api/price-feedback" aria-label="Price feedback">
    <label>Target price (USD, optional)<input name="targetPrice" type="number" inputmode="decimal" min="0" max="999999.99" step="0.01"></label>
    <label>Short note<textarea name="note" rows="2" maxlength="1000"></textarea></label>
    <label>Email (optional)<input name="email" type="email" autocomplete="email" maxlength="254"></label>
    <button class="btn btn-ink" type="submit">Send feedback</button>
    <span role="status"></span>
  </form>
</details>`;

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const ICONS = {
  check: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="7" stroke="currentColor" stroke-width="1.5"/><path d="M5 8.2L7.1 10.3L11.2 5.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  warn: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2L14.5 13.5H1.5L8 2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6.2V9.4M8 11.4V11.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  fail: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="7" stroke="currentColor" stroke-width="1.5"/><path d="M5.5 5.5L10.5 10.5M10.5 5.5L5.5 10.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  bolt: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M9.2 1.5L3.5 9H8L6.8 14.5L12.5 7H8L9.2 1.5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>`,
  search: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="7.2" cy="7.2" r="5" stroke="currentColor" stroke-width="1.6"/><path d="M11 11L14.2 14.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  arrowRight: `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 8H13M9 4L13 8L9 12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  copy: `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" stroke="currentColor" stroke-width="1.4"/><path d="M3.5 10.5H3A1.5 1.5 0 0 1 1.5 9V3A1.5 1.5 0 0 1 3 1.5H9A1.5 1.5 0 0 1 10.5 3V3.5" stroke="currentColor" stroke-width="1.4"/></svg>`,
};

const COMPACT_CSS = `
:root{--bezel:#081521;--bezel-2:#0E2033;--bezel-line:#1D354D;--bezel-ink:#F1F5F9;--bezel-muted:#94A8BE;--cyan:#38BDF8;--paper:#F1F5F9;--surface:#FFFFFF;--muted-bg:#E8EEF5;--ink:#0F172A;--ink-2:#334155;--ink-3:#64748B;--line:#CBD5E1;--signal:#F5B700;--signal-hover:#E0A600;--pass:#0F6E43;--pass-bg:#E6F6EE;--warn:#925400;--warn-bg:#FEF3C7;--fail:#B42318;--fail-bg:#FEE4E2}
*{box-sizing:border-box}
html{-webkit-font-smoothing:antialiased;color-scheme:light;background:var(--paper);color:var(--ink);font-family:ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;line-height:1.55}
body{margin:0}
::selection{background:var(--signal);color:var(--ink)}
:focus-visible{outline:2px solid var(--cyan);outline-offset:2px}
h1,h2,h3{text-wrap:balance;letter-spacing:-0.022em;line-height:1.18;margin:0 0 .6rem}
p,li{text-wrap:pretty}
.num{font-variant-numeric:tabular-nums}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.86rem}
.wrap{max-width:1160px;margin:0 auto;padding:0 1.25rem}
.upgrade-choice{display:grid;gap:12px;min-width:0;max-width:100%}
.price-feedback{font-size:.85rem;color:var(--ink-2);font-weight:400}
.price-feedback summary{cursor:pointer;text-decoration:underline;text-underline-offset:3px}
.price-feedback summary:hover{color:var(--ink)}
.price-feedback form{display:grid;gap:.7rem;margin-top:.7rem;max-width:22rem}
.price-feedback label{display:grid;gap:.25rem;min-width:0}
.price-feedback input,.price-feedback textarea{width:100%;min-width:0;padding:.55rem;border:1px solid var(--line);border-radius:7px;font:inherit;font-size:.95rem;background:var(--surface);color:var(--ink)}
.price-feedback [role=status]:empty{display:none}
.pro-actions:has(.upgrade-choice),.samples:has(.upgrade-choice){align-items:flex-start}
.hdr{background:var(--bezel);border-bottom:1px solid var(--bezel-line);color:var(--bezel-ink)}
.hdr-in{display:flex;align-items:center;justify-content:space-between;gap:1rem;min-height:64px;flex-wrap:wrap;padding-block:.5rem}
.brand{display:inline-flex;align-items:center;gap:.65rem;text-decoration:none;color:var(--bezel-ink);font-weight:750;font-size:1.06rem;min-height:40px}
.brand img{width:30px;height:30px;border-radius:7px;outline:1px solid rgba(255,255,255,.18);outline-offset:-1px}
.brand-tag{font-size:.72rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--cyan);padding:.16rem .45rem;border:1px solid var(--bezel-line);border-radius:4px;background:var(--bezel-2)}
.nav{display:flex;align-items:center;gap:.3rem;flex-wrap:wrap}
.nav a{display:inline-flex;align-items:center;min-height:38px;padding:0 .7rem;border-radius:7px;color:var(--bezel-muted);text-decoration:none;font-size:.89rem;font-weight:550;transition:background-color .15s,color .15s}
.nav a:hover,.nav a[aria-current="page"]{background:var(--bezel-2);color:var(--bezel-ink)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:.45rem;min-height:42px;padding:0 .95rem;border-radius:8px;border:1px solid var(--ink);font-weight:650;font-size:.9rem;cursor:pointer;text-decoration:none;transition:transform .12s,background-color .14s}
.btn:active{transform:scale(0.97)}
.btn-sig{background:var(--signal);color:#0B1320;border-color:#C99500}
.btn-sig:hover{background:var(--signal-hover)}
.btn-ink{background:var(--ink);color:#FFFFFF}
.btn-ink:hover{background:#1E293B}
.btn-sec{background:var(--surface);color:var(--ink);border-color:var(--line)}
.btn-sec:hover{background:var(--muted-bg);border-color:var(--ink-3)}
.nav .btn-sig{color:#0B1320;font-weight:700}
main.wrap{padding-block:1.5rem 4rem}
.radar-shell{background:linear-gradient(155deg,var(--bezel) 0%,var(--bezel-2) 100%);color:var(--bezel-ink);border:1px solid var(--bezel-line);border-radius:16px;padding:1.5rem;margin-bottom:1.5rem;box-shadow:0 16px 36px rgba(8,21,33,.18)}
.radar-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:1.1rem;align-items:start}
.kicker{display:inline-flex;align-items:center;gap:.45rem;font-size:.74rem;font-weight:700;letter-spacing:.09em;text-transform:uppercase;color:var(--cyan);margin-bottom:.65rem}
.kicker-dot{width:8px;height:8px;border-radius:999px;background:#10B981;box-shadow:0 0 0 3px rgba(16,185,129,.22)}
.radar-shell h1{font-size:clamp(1.85rem,3.1vw,2.5rem);color:#FFFFFF;margin-bottom:.6rem}
.radar-lead{font-size:1rem;color:#CBD5E1;margin:0 0 .9rem;max-width:62ch}
.probe-box{background:rgba(8,21,33,.68);border:1px solid var(--bezel-line);border-radius:12px;padding:1rem}
.audit-form{display:flex;gap:.55rem;flex-wrap:wrap;background:var(--bezel-2);padding:.45rem;border-radius:10px;border:1px solid var(--bezel-line)}
.audit-form input{flex:1 1 230px;min-height:42px;padding:0 .85rem;border-radius:7px;border:1px solid #334E68;background:#FFFFFF;color:var(--ink);font-size:.96rem}
.radar-shell .samples{color:var(--bezel-muted)}
.radar-shell .chip{background:rgba(14,32,51,.9);border-color:#294663;color:#E2E8F0}
.radar-shell .chip:hover{background:#17324D;border-color:var(--cyan)}
.specimen{background:#06101A;border:1px solid var(--bezel-line);border-radius:12px;padding:1rem;font-size:.83rem}
.spec-hdr{display:flex;justify-content:space-between;align-items:center;gap:.5rem;flex-wrap:wrap;padding-bottom:.65rem;margin-bottom:.7rem;border-bottom:1px solid var(--bezel-line)}
.spec-title{font-weight:700;color:#E2E8F0;letter-spacing:.03em;font-size:.78rem;text-transform:uppercase}
.spec-delta{font-weight:700;color:#34D399;background:rgba(16,185,129,.14);border:1px solid rgba(52,211,153,.35);padding:.15rem .5rem;border-radius:5px;font-size:.76rem}
.spec-list{display:grid;gap:.55rem;margin:0;padding:0;list-style:none}
.spec-row{padding:.55rem .65rem;border-radius:8px;background:rgba(14,32,51,.72);border-left:3px solid var(--cyan)}
.spec-row.is-fail{border-left-color:#F87171}
.spec-row.is-fix{border-left-color:#34D399;background:rgba(16,185,129,.08)}
.spec-top{display:flex;justify-content:space-between;gap:.5rem;font-weight:700;color:#F8FAFC;margin-bottom:.15rem}
.spec-pts-bad{color:#FCA5A5}
.spec-pts-good{color:#6EE7B7}
.spec-note{color:#94A8BE;line-height:1.4;margin:0}
.spec-note code{color:#E2E8F0;background:rgba(255,255,255,.07);padding:.05rem .3rem;border-radius:4px}
.card{background:var(--surface);border-radius:14px;padding:1.25rem;border:1px solid var(--line);box-shadow:0 1px 3px rgba(15,23,42,.05)}
.card+.card{margin-top:1.15rem}
#live-result-mount{overflow-wrap:anywhere;scroll-margin-top:1rem}
@media(max-width:860px){.radar-grid{grid-template-columns:minmax(0,1fr)}}
@media(max-width:600px){.hdr-in{gap:.25rem}.audit-form>*{width:100%;min-width:0}}
#activation{margin-block:1.5rem}
#activation summary{cursor:pointer;font-weight:650}
#activation[open]{border-left:5px solid var(--signal)}
#activation p{margin:.5rem 0 .9rem;color:var(--ink-2)}
#activation .audit-form{background:var(--muted-bg);border-color:var(--line)}
#activation [role=status]:not(:empty){margin-top:.75rem;font-weight:600}
.pack-panel{display:flex;gap:1rem;flex-wrap:wrap;align-items:center;justify-content:space-between;background:var(--muted-bg);border:1px solid var(--line);border-radius:12px;padding:1rem;margin-top:.75rem}
.pack-panel>div:first-child{flex:1 1 320px}
.pack-panel p{margin:0;color:var(--ink-2)}
.pack-panel h3{margin-bottom:.3rem}
.grid-3>.card+.card{margin-top:0}
.pro-panel{margin-top:1.25rem;padding:1rem;background:var(--muted-bg);border:1px solid var(--line);border-radius:12px;overflow-wrap:anywhere}
.hero{display:grid;gap:1.25rem;margin-bottom:1.5rem}
.hero h1{font-size:clamp(1.8rem,3.2vw,2.45rem)}
.lead{font-size:1.02rem;color:var(--ink-2);max-width:72ch;margin:0}
.samples{display:flex;align-items:center;gap:.45rem;flex-wrap:wrap;margin-top:.65rem;font-size:.84rem;color:var(--ink-3)}
.chip{display:inline-flex;align-items:center;min-height:36px;padding:0 .68rem;border-radius:7px;border:1px solid var(--line);background:var(--surface);color:var(--ink);font-size:.83rem;cursor:pointer;text-decoration:none;transition:background-color .14s}
.chip:hover{background:var(--muted-bg)}
.grid-3{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:1rem}
.grid-5{display:grid;grid-template-columns:repeat(auto-fit,minmax(185px,1fr));gap:.8rem}
.pillar-tile{background:var(--muted-bg);border:1px solid var(--line);padding:.9rem;border-radius:10px}
.pillar-tile h3{font-size:.95rem;margin-bottom:.3rem}
.pillar-tile p{font-size:.84rem;color:var(--ink-2);margin:0}
.score-hero{display:flex;align-items:center;justify-content:space-between;gap:1.25rem;flex-wrap:wrap}
.score-box{display:inline-flex;align-items:baseline;gap:.6rem;padding:.75rem 1.1rem;border-radius:10px;background:var(--bezel);color:#FFFFFF;border:1px solid var(--bezel-line)}
.score-big{font-size:2.25rem;font-weight:800;line-height:1}
.grade-pill{display:inline-flex;align-items:center;justify-content:center;padding:.2rem .55rem;border-radius:6px;font-weight:700;font-size:.86rem;background:var(--signal);color:#0B1320}
.st{display:inline-flex;align-items:center;gap:.35rem;padding:.2rem .55rem;border-radius:6px;font-size:.78rem;font-weight:700}
.st-pass{background:var(--pass-bg);color:var(--pass)}
.st-warn{background:var(--warn-bg);color:var(--warn)}
.st-fail{background:var(--fail-bg);color:var(--fail)}
.table-wrapper{overflow:auto;max-inline-size:100%;container-type:inline-size;border-radius:10px;border:1px solid var(--line)}
table{width:100%;border-collapse:separate;border-spacing:0;font-size:.9rem}
caption{text-align:left;padding:.7rem 1rem;font-weight:700;background:var(--muted-bg);border-bottom:1px solid var(--line)}
thead{position:sticky;inset-block-start:0;z-index:1;background:var(--muted-bg)}
th,td{text-align:left;padding:.68rem .9rem;border-bottom:1px solid var(--line);vertical-align:top}
tbody tr:last-child th,tbody tr:last-child td{border-bottom:none}
tbody th{background:var(--surface);font-weight:600}
@container (width < 640px){
  table,thead,tbody,tr,th,td{display:block}
  thead{display:none}
  tr{border-bottom:2px solid var(--line);padding:.4rem 0}
  th,td{border-bottom:none;padding:.35rem .85rem}
  td[data-label]::before{content:attr(data-label) ": ";font-weight:700;color:var(--ink-2)}
}
.tablist{display:flex;overflow-x:auto;border-bottom:1px solid var(--line);gap:.25rem}
[role="tab"]{position:relative;flex:none;min-height:42px;padding:0 1rem;background:transparent;border:none;font-size:.9rem;font-weight:650;color:var(--ink-3);cursor:pointer}
[role="tab"][aria-selected="true"]{color:var(--ink)}
[role="tab"][aria-selected="true"]::after{content:"";position:absolute;inset:auto 0 0;border-block-end:3px solid var(--ink)}
.panel-in{padding:1rem 0 0}
pre{background:var(--bezel);color:#E2E8F0;padding:1rem;border-radius:8px;overflow:auto;font-size:.83rem;line-height:1.5;margin:.5rem 0 0}
.diff-banner{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap;padding:1rem;border-radius:10px;background:var(--warn-bg);border:1px solid var(--warn)}
.ftr{border-top:1px solid var(--line);padding:1.75rem 0;background:var(--surface);font-size:.86rem;color:var(--ink-3)}
.ftr-in{display:flex;justify-content:space-between;gap:1rem;flex-wrap:wrap}
.ftr a{color:var(--ink-2);text-decoration:none;padding:.25rem .4rem}
.ftr a:hover{text-decoration:underline}
.err-box{padding:.8rem 1rem;border-radius:8px;background:var(--fail-bg);color:var(--fail);font-weight:600;margin-top:.75rem}
[hidden]{display:none !important}
.checkout-banner{display:flex;align-items:flex-start;justify-content:space-between;gap:1rem;flex-wrap:wrap;padding:1rem 1.25rem;margin-bottom:1.25rem;border-radius:12px;background:var(--pass-bg);border:1px solid var(--pass);color:var(--ink)}
.checkout-banner strong{color:var(--pass)}
.pro-actions{display:flex;align-items:center;gap:.6rem;flex-wrap:wrap;margin-top:.85rem}
dialog.wise-dialog{width:min(520px,calc(100vw - 2rem));max-width:100%;border:1px solid var(--ink);border-radius:14px;padding:1.5rem;background:var(--surface);color:var(--ink);box-shadow:0 20px 50px rgba(15,23,42,.25)}
dialog.wise-dialog::backdrop{background:rgba(8,21,33,.55)}
.wise-hdr{display:flex;align-items:flex-start;justify-content:space-between;gap:1rem;margin-bottom:.75rem}
.wise-form{display:grid;gap:.85rem;margin-top:1rem}
.wise-row{display:grid;grid-template-columns:1fr 1fr;gap:.75rem}
.wise-field{display:grid;gap:.3rem}
.wise-field label{font-size:.86rem;font-weight:600;color:var(--ink)}
.wise-field input,.wise-field select,.wise-field textarea{width:100%;min-height:40px;padding:.5rem .75rem;border-radius:7px;border:1px solid var(--line);background:var(--surface);color:var(--ink);font:inherit;font-size:.93rem}
.wise-field textarea{min-height:80px;resize:vertical}
.wise-hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
.wise-status{font-size:.88rem;font-weight:600;margin-top:.25rem}
.wise-status a{color:inherit;text-decoration:underline}
.upload-disclosure{margin-top:.85rem;padding-top:.75rem;border-top:1px solid var(--bezel-line);font-size:.86rem;color:var(--bezel-muted)}
.upload-disclosure summary{cursor:pointer;color:#E2E8F0;font-weight:600;list-style:revert}
.upload-disclosure summary:hover{color:var(--cyan)}
.upload-panel{margin-top:.75rem;display:grid;gap:.7rem;background:rgba(6,16,26,.7);padding:.85rem;border-radius:10px;border:1px solid var(--bezel-line)}
.dropzone-label{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:.3rem;padding:1rem;border:1.5px dashed #38BDF8;border-radius:9px;background:rgba(14,32,51,.65);color:#F1F5F9;cursor:pointer;text-align:center}
.dropzone-label:hover{background:rgba(14,32,51,.95)}
.dropzone-label input[type="file"]{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}
.upload-row{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center}
.upload-row input[type="text"]{flex:1 1 200px;min-height:38px;padding:0 .75rem;border-radius:7px;border:1px solid #334E68;background:#FFFFFF;color:var(--ink);font-size:.9rem}
.upload-file-list{display:grid;gap:.4rem;font-size:.82rem}
.upload-file-item{display:flex;align-items:center;justify-content:space-between;gap:.5rem;flex-wrap:wrap;padding:.45rem .6rem;border-radius:7px;background:rgba(14,32,51,.85);border:1px solid var(--bezel-line);color:#E2E8F0}
.upload-file-item select{padding:.25rem .45rem;border-radius:6px;border:1px solid #334E68;background:#FFFFFF;color:var(--ink);font-size:.8rem}
.advisor-bar{display:flex;align-items:center;gap:.55rem;flex-wrap:wrap;margin-top:1rem;padding:.85rem 1rem;border-radius:10px;background:#F8FAFC;border:1px solid var(--line)}
@media(max-width:600px){.wise-row{grid-template-columns:1fr}}
`;

export type LayoutOptions = {
  title: string;
  description: string;
  canonicalUrl: string;
  currentPath: string;
  polarCheckoutUrl: string;
  jsonLd?: Record<string, unknown>;
  bodyHtml: string;
};

export function renderLayout(opts: LayoutOptions): string {
  const jsonLdObj = opts.jsonLd ?? {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        name: "AgentReady by PiStack",
        url: "https://agentready.pistacks.com",
        logo: "https://agentready.pistacks.com/logo.png",
        contactPoint: {
          "@type": "ContactPoint",
          contactType: "technical support",
          email: "hello@pistacks.com",
          url: "https://agentready.pistacks.com/docs",
        },
      },
      {
        "@type": "SoftwareApplication",
        name: "AgentReady",
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Web, Model Context Protocol (Streamable HTTP)",
        url: "https://agentready.pistacks.com",
        description: opts.description,
        offers: [
          { "@type": "Offer", name: "Domain Fix-Pack · One-time", price: "19.00", priceCurrency: "USD", url: "https://agentready.pistacks.com/checkout/fix-pack" },
          { "@type": "Offer", name: "Agency · Monthly", price: "29.00", priceCurrency: "USD", url: "https://agentready.pistacks.com/checkout/agency" },
        ],
      },
    ],
  };

  const navLink = (href: string, label: string) =>
    `<a href="${href}"${opts.currentPath === href ? ' aria-current="page"' : ""}>${escapeHtml(label)}</a>`;

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(opts.title)}</title>
  <meta name="description" content="${escapeHtml(opts.description)}">
  <link rel="canonical" href="${escapeHtml(opts.canonicalUrl)}">
  <link rel="icon" type="image/png" href="/favicon.png">
  <meta property="og:type" content="website">
  <meta property="og:title" content="${escapeHtml(opts.title)}">
  <meta property="og:description" content="${escapeHtml(opts.description)}">
  <meta property="og:url" content="${escapeHtml(opts.canonicalUrl)}">
  <meta property="og:image" content="https://agentready.pistacks.com/logo.png">
  <style>${COMPACT_CSS.replace(/^[ \t]+/gm, "").replace(/\n+/g, "")}</style>
  <script type="application/ld+json">${JSON.stringify(jsonLdObj)}</script>
  <script defer src="https://ops.pistacks.com/beacon.js" data-app="agentready"></script>
  <script defer src="/assets/home-app.js?v=1"></script>
</head>
<body>
  <header class="hdr">
    <div class="wrap hdr-in">
      <a class="brand" href="/">
        <img src="/logo.png" alt="AgentReady brand mark" width="30" height="30">
        <span>AgentReady</span>
        <span class="brand-tag mono">AI Search &amp; Agent Check</span>
      </a>
      <nav class="nav" aria-label="Primary navigation">
        ${navLink("/", "Live Probe")}
        ${navLink("/leaderboard", "Benchmark")}
        ${navLink("/b2b-agency-api", "Agencies")}
        ${navLink("/docs", "MCP & API")}
        ${navLink("/pricing", "Pricing")}
        ${opts.currentPath === "/pricing" ? offer("fix-pack", "header") : ""}
      </nav>
    </div>
  </header>
  <main class="wrap">
    <section id="checkout-success-banner" class="checkout-banner" role="status" aria-live="polite" hidden>
      <div>
        <strong>Payment received</strong>
        <p style="margin:.35rem 0 0;color:var(--ink-2)">For the <strong>$19 Fix-Pack</strong> or <strong>$29/mo Agency Monitor</strong>, open <a href="/purchases">your purchases</a> in this same browser to download your ZIP or manage monitored sites. For <strong>Pro</strong>, paste the <code>AGRD-</code> key from your Polar receipt email below.</p>
      </div>
      <div style="display:flex;gap:.5rem;flex-wrap:wrap;align-items:center">
        <a href="/purchases" class="btn btn-sig">Open your purchases</a>
        <button type="button" id="checkout-success-dismiss" class="btn btn-sec">Dismiss</button>
      </div>
    </section>
    ${opts.bodyHtml}
    <details class="card" id="activation">
      <summary>Activate Polar License Key (<code>AGRD-…</code>)</summary>
      <p>Paste the AGRD- key from your Polar customer portal to unlock AgentReady Pro in this browser.</p>
      <form class="audit-form" id="activate-license" method="post">
        <input type="password" aria-label="Polar license key" placeholder="AGRD-..." required maxlength="255" autocomplete="off">
        <button class="btn btn-sig" type="submit">Activate Pro</button>
      </form>
      <div role="status"></div>
    </details>
  </main>
  <dialog id="wise-invoice-dialog" class="wise-dialog" aria-labelledby="wise-dialog-title">
    <div class="wise-hdr">
      <div>
        <h2 id="wise-dialog-title" style="margin:0;font-size:1.25rem">Request a Wise B2B invoice</h2>
        <p style="margin:.35rem 0 0;color:var(--ink-2);font-size:.92rem">Pay by local bank transfer in USD, EUR, GBP, or CAD. We send a PDF invoice within 1 business day and activate your <code>AGRD-</code> license key on settlement.</p>
      </div>
      <button type="button" class="btn btn-sec" id="wise-dialog-close" aria-label="Close invoice request dialog">&times;</button>
    </div>
    <form id="wise-invoice-form" class="wise-form">
      <div class="wise-field">
        <label for="wise-email">Work email</label>
        <input id="wise-email" name="email" type="email" required maxlength="254" autocomplete="email" placeholder="finance@company.com">
      </div>
      <div class="wise-field">
        <label for="wise-company">Company or team name</label>
        <input id="wise-company" name="company" type="text" required maxlength="120" autocomplete="organization" placeholder="Acme Cloud Inc.">
      </div>
      <div class="wise-row">
        <div class="wise-field">
          <label for="wise-plan">Plan</label>
          <select id="wise-plan" name="plan">
            <option value="pro">AgentReady Pro</option>
            <option value="agency">AgentReady Agency (20–200 domains)</option>
            <option value="team">AgentReady Team</option>
            <option value="enterprise">AgentReady Enterprise (custom)</option>
          </select>
        </div>
        <div class="wise-field">
          <label for="wise-currency">Billing currency</label>
          <select id="wise-currency" name="currency">
            ${BILLING_CURRENCIES.map((ccy) => `<option value="${ccy}">${ccy}</option>`).join("")}
          </select>
        </div>
      </div>
      <div class="wise-field">
        <label for="wise-notes">Domains or billing notes (optional)</label>
        <textarea id="wise-notes" name="notes" maxlength="1000" placeholder="Domains to cover, PO number, or annual billing request"></textarea>
      </div>
      <div class="wise-hp" aria-hidden="true">
        <label for="wise-website">Website</label>
        <input id="wise-website" name="website" type="text" tabindex="-1" autocomplete="off">
      </div>
      <div class="pro-actions" style="margin-top:.25rem">
        <button type="submit" id="wise-submit-btn" class="btn btn-sig">Send Wise invoice request</button>
        <button type="button" id="wise-cancel-btn" class="btn btn-sec">Cancel</button>
      </div>
      <div id="wise-invoice-status" class="wise-status" role="status" aria-live="polite"></div>
    </form>
  </dialog>
  <footer class="ftr">
    <div class="wrap ftr-in">
      <div>AgentReady probes live HTTP headers, crawler directives, SSR markup, <code>/llms.txt</code>, and MCP discovery across 25 rules.<br>We keep scrubbed run diagnostics for 30 days. <a href="/b2b-agency-api">Request an invoice or purchase approval</a></div>
      <div>
        <a href="/docs">API &amp; MCP Docs</a>
        <a href="/leaderboard">Benchmark</a>
        <a href="/pricing">Pricing</a>
        <a href="/purchases">Purchases</a>
        <a href="/privacy">Privacy</a>
        <a href="/terms">Terms</a>
        <a href="https://hub.pistacks.com">by PiStack</a>
      </div>
    </div>
  </footer>
  <script>
    document.addEventListener("submit", async function(event) {
      const form = event.target;
      if (!form.matches(".price-feedback form")) return;
      event.preventDefault();
      const button = form.querySelector("button");
      if (button.disabled) return;
      const status = form.querySelector("[role=status]");
      button.disabled = true;
      status.textContent = "Sending…";
      try {
        const response = await fetch(form.action, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(Object.fromEntries(new FormData(form)))
        });
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error);
        form.reset();
        status.textContent = "Thanks for sharing your feedback.";
      } catch (error) {
        status.textContent = error.message || "Please try again.";
      } finally {
        button.disabled = false;
      }
    });
    function runEndpoint(path) {
      const params = new URLSearchParams(location.search);
      if (navigator.webdriver || ["qa", "internal", "preview"].some(k => params.getAll(k).includes("1"))) return path + "?internal=1";
      try { if (localStorage.getItem("pistack_internal") === "1") return path + "?internal=1"; } catch {}
      return path;
    }

    (function() {
      const banner = document.getElementById("checkout-success-banner");
      const dismissBtn = document.getElementById("checkout-success-dismiss");
      const panel = document.getElementById("activation");
      const form = document.getElementById("activate-license");
      const input = form.querySelector("input");
      const button = form.querySelector("button");
      const status = panel.querySelector("[role=status]");
      if (new URLSearchParams(location.search).get("checkout") === "success") {
        if (banner) banner.hidden = false;
        if (banner && banner.parentNode) {
          banner.parentNode.insertBefore(panel, banner.nextSibling);
        } else {
          panel.parentNode.prepend(panel);
        }
        panel.open = true;
        input.focus({ preventScroll: true });
      }
      if (dismissBtn && banner) {
        dismissBtn.addEventListener("click", function() {
          banner.hidden = true;
          try {
            const url = new URL(location.href);
            url.searchParams.delete("checkout");
            history.replaceState(null, "", url.pathname + url.search + url.hash);
          } catch {}
        });
      }
      form.addEventListener("submit", async function(event) {
        event.preventDefault();
        button.disabled = true;
        status.textContent = "Checking your key with Polar…";
        try {
          const response = await fetch("/api/v1/billing/activate-license", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ licenseKey: input.value.trim() })
          });
          const result = await response.json();
          if (!response.ok || !result.ok) {
            status.textContent = result.error || "Check your key and try again.";
            return;
          }
          form.reset();
          form.style.display = "none";
          panel.querySelector("p").hidden = true;
          status.textContent = "AgentReady Pro is active in this browser.";
          status.style.color = "var(--pass)";
        } catch {
          status.textContent = "Could not check your key. Please try again.";
        } finally {
          button.disabled = false;
        }
      });

      const wiseDialog = document.getElementById("wise-invoice-dialog");
      const wiseForm = document.getElementById("wise-invoice-form");
      const wiseStatus = document.getElementById("wise-invoice-status");
      const wiseSubmit = document.getElementById("wise-submit-btn");
      const wiseClose = document.getElementById("wise-dialog-close");
      const wiseCancel = document.getElementById("wise-cancel-btn");
      const wisePlan = document.getElementById("wise-plan");
      const wiseNotes = document.getElementById("wise-notes");
      const wiseEmail = document.getElementById("wise-email");

      function openWiseModal(trigger) {
        if (!wiseDialog) return;
        const planAttr = trigger && trigger.getAttribute ? trigger.getAttribute("data-wise-plan") : "";
        const domainAttr = trigger && trigger.getAttribute ? trigger.getAttribute("data-wise-domain") : "";
        if (wisePlan && planAttr) wisePlan.value = planAttr;
        if (wiseNotes && domainAttr && !wiseNotes.value.trim()) {
          wiseNotes.value = "Domain: " + domainAttr;
        }
        if (wiseStatus) {
          wiseStatus.textContent = "";
          wiseStatus.style.color = "";
        }
        if (typeof wiseDialog.showModal === "function") {
          if (!wiseDialog.open) wiseDialog.showModal();
        } else {
          wiseDialog.setAttribute("open", "");
        }
        if (wiseEmail) wiseEmail.focus();
      }
      function closeWiseModal() {
        if (!wiseDialog) return;
        if (typeof wiseDialog.close === "function" && wiseDialog.open) wiseDialog.close();
        else wiseDialog.removeAttribute("open");
      }
      if (wiseClose) wiseClose.addEventListener("click", closeWiseModal);
      if (wiseCancel) wiseCancel.addEventListener("click", closeWiseModal);
      if (wiseDialog) {
        wiseDialog.addEventListener("click", function(ev) {
          if (ev.target === wiseDialog) closeWiseModal();
        });
      }
      if (wiseForm) {
        wiseForm.addEventListener("submit", async function(ev) {
          ev.preventDefault();
          if (wiseSubmit) wiseSubmit.disabled = true;
          if (wiseStatus) {
            wiseStatus.style.color = "var(--ink-2)";
            wiseStatus.textContent = "Sending Wise invoice request…";
          }
          const fd = new FormData(wiseForm);
          const payload = {
            email: String(fd.get("email") || "").trim(),
            company: String(fd.get("company") || "").trim(),
            plan: String(fd.get("plan") || "pro").trim(),
            currency: String(fd.get("currency") || "USD").trim(),
            notes: String(fd.get("notes") || "").trim(),
            website: String(fd.get("website") || "").trim(),
          };
          try {
            const res = await fetch("/api/v1/lead", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            });
            const data = await res.json();
            if (res.ok && data.ok) {
              if (wiseStatus) {
                wiseStatus.style.color = "var(--pass)";
                wiseStatus.textContent = data.nextSteps || "Invoice request sent.";
              }
              wiseForm.reset();
            } else {
              if (wiseStatus) {
                wiseStatus.style.color = "var(--fail)";
                wiseStatus.textContent = data.error || "Could not submit your invoice request.";
              }
            }
          } catch {
            if (wiseStatus) {
              wiseStatus.style.color = "var(--fail)";
              wiseStatus.textContent = "Network error. Please try again.";
            }
          } finally {
            if (wiseSubmit) wiseSubmit.disabled = false;
          }
        });
      }

      try {
        if (navigator.webdriver || localStorage.getItem("pistack_internal") === "1" ||
            new URLSearchParams(location.search).get("internal") === "1") {
          const tpl = document.getElementById("pro-template");
          for (const root of [document, tpl && tpl.content]) {
            if (root) root.querySelectorAll("[data-polar-checkout]").forEach(link => link.search = "?internal=1");
          }
        }
      } catch {}

      document.body.addEventListener("click", function(ev) {
        var wiseBtn = ev.target && ev.target.closest ? ev.target.closest("[data-open-wise-modal]") : null;
        if (wiseBtn) {
          ev.preventDefault();
          openWiseModal(wiseBtn);
          return;
        }
        var up = ev.target && ev.target.closest ? ev.target.closest("[data-upgrade-cta]") : null;
        if (up) ev.stopPropagation();
        var cp = ev.target && ev.target.closest ? ev.target.closest("[data-copy-target]") : null;
        if (cp) {
          var id = cp.getAttribute("data-copy-target");
          var el = id ? document.getElementById(id) : null;
          if (el && navigator.clipboard) {
            navigator.clipboard.writeText(el.textContent || "").then(function() {
              var prev = cp.textContent;
              cp.textContent = "Copied to clipboard";
              setTimeout(function() { cp.textContent = prev; }, 1600);
            });
          }
        }
      });
    })();
    document.querySelectorAll('[role="tablist"]').forEach(function(list) {
      var tabs = Array.from(list.querySelectorAll('[role="tab"]'));
      function activate(selected) {
        tabs.forEach(function(t) {
          var on = t === selected;
          t.setAttribute("aria-selected", on ? "true" : "false");
          var panel = document.querySelector('[role="tabpanel"][aria-labelledby="' + t.id + '"]');
          if (panel) {
            if (on) { panel.removeAttribute("hidden"); }
            else { panel.setAttribute("hidden", "until-found"); }
          }
        });
      }
      tabs.forEach(function(tab, idx) {
        tab.addEventListener("click", function() { activate(tab); });
        tab.addEventListener("keydown", function(e) {
          if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
            e.preventDefault();
            var next = tabs[(idx + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
            next.focus();
            activate(next);
          }
        });
      });
    });
  </script>
</body>
</html>`;
  return html.replace(/<script>([\s\S]*?)<\/script>/g, (_, js: string) => `<script>${js.replace(/^[ \t]+/gm, "").replace(/\n{2,}/g, "\n")}</script>`);
}

function renderStatusBadge(status: RuleResult["status"]): string {
  if (status === "pass") return `<span class="st st-pass">${ICONS.check} PASS</span>`;
  if (status === "warn") return `<span class="st st-warn">${ICONS.warn} WARN</span>`;
  return `<span class="st st-fail">${ICONS.fail} FAIL</span>`;
}

export function renderDynamicBadgeSvg(domain: string, score: number | null, grade: Grade | null): string {
  const leftText = "Agent Readiness";
  const rightText = score !== null && grade ? `${score}/100 (${grade})` : "unverified";

  let rightBg = "#475569";
  let rightFg = "#FFFFFF";
  if (score !== null) {
    if (score >= 80) {
      rightBg = "#0F6E43";
      rightFg = "#FFFFFF";
    } else if (score >= 65) {
      rightBg = "#F5B700";
      rightFg = "#0B1320";
    } else if (score >= 50) {
      rightBg = "#925400";
      rightFg = "#FFFFFF";
    } else {
      rightBg = "#B42318";
      rightFg = "#FFFFFF";
    }
  }

  const leftWidth = 108;
  const rightWidth = Math.max(82, rightText.length * 7 + 18);
  const totalWidth = leftWidth + rightWidth;
  const leftCenter = Math.round(leftWidth / 2);
  const rightCenter = Math.round(leftWidth + rightWidth / 2);
  const ariaTitle = `${domain} ${leftText}: ${rightText}`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="20" role="img" aria-label="${escapeHtml(ariaTitle)}">
  <title>${escapeHtml(ariaTitle)}</title>
  <clipPath id="r"><rect width="${totalWidth}" height="20" rx="4" fill="#fff"/></clipPath>
  <g clip-path="url(#r)">
    <rect width="${leftWidth}" height="20" fill="#081521"/>
    <rect x="${leftWidth}" width="${rightWidth}" height="20" fill="${rightBg}"/>
  </g>
  <g text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11" font-weight="600">
    <text x="${leftCenter}" y="14" fill="#F1F5F9">${escapeHtml(leftText)}</text>
    <text x="${rightCenter}" y="14" fill="${rightFg}">${escapeHtml(rightText)}</text>
  </g>
</svg>`;
}

export const diagnostics = [
  {
    path: "/llms-txt-validator",
    title: "llms.txt Validator",
    description: "Check /llms.txt syntax before publishing. Catch HTML soft-404 responses, missing Markdown structure and files over the size budget.",
    first: 11,
    checks: [
      "Serve /llms.txt as plain text or Markdown with HTTP 200. A fallback HTML page can hide a missing file.",
      "Start with one H1 naming your product, such as # Acme.",
      "Add a blockquote summary starting with > so readers know what the links cover.",
      "Group resources under H2 headings such as ## Documentation.",
      "Use Markdown links with absolute URLs, such as [Guide](https://example.com/guide).",
      "Keep the file under 32 KB. Link to long guides instead of embedding them.",
    ],
  },
  {
    path: "/ai-crawler-robots-txt-checker",
    title: "AI Crawler robots.txt Checker",
    description: "See whether robots.txt lets GPTBot, OAI-SearchBot, ClaudeBot and PerplexityBot reach your homepage. Check access after a site migration or a change to crawler policy.",
    first: 1,
    checks: [
      "Check whether /robots.txt is reachable at the site root.",
      "Compare GPTBot and OAI-SearchBot permissions. One can be blocked while the other has access.",
      "Check whether ClaudeBot can crawl the homepage.",
      "Review PerplexityBot and Google-Extended directives separately from OpenAI access.",
      "Look for a Sitemap directive that points crawlers to public pages.",
    ],
  },
  {
    path: "/mcp-server-discovery-checker",
    title: "MCP Server Discovery Checker",
    description: "Can a client find your Streamable HTTP MCP server? Check /.well-known/mcp.json and the discovery metadata clients need before sending a JSON-RPC 2.0 request.",
    first: 21,
    checks: [
      "Fetch /.well-known/mcp.json and check that the response parses as JSON.",
      "Look for a server URL and a Streamable HTTP transport declaration.",
      "Check CORS headers for browser clients fetching discovery files.",
      "Look for tool descriptions or API operations that tell agents what they can call.",
      "Check for support or authentication contact details. The audit inspects published metadata without invoking remote tools.",
    ],
  },
];

function offer(tier: "agency" | "fix-pack", placement: string) {
  const pack = tier === "fix-pack";
  return `<div class="upgrade-choice"><a class="btn ${pack ? "btn-sig" : "btn-sec"}" href="https://agentready.pistacks.com/checkout/${tier}" data-polar-checkout="1" data-upgrade-tier="${tier}" data-upgrade-cta="${placement}">${pack ? "Get the $19 Fix-Pack · One-time" : "Monitor 25 domains · $29/mo"}</a>${pack && placement !== "header" ? feedback : ""}</div>`;
}

function packPanel() {
  return `<div class="pack-panel">
    <div><h3>One-Time Domain Fix-Pack</h3><p>Download a PR-ready ZIP with verified <code>llms.txt</code>, <code>robots.txt</code> AI crawler policy, an MCP server card, and a JSON-LD patch. No auto-renewal.</p></div>
    ${offer("fix-pack", "audit-pack")}
  </div>`;
}

function renderProPanel(domain: string, checkout: string): string {
  return `<aside class="pro-panel">
    <h3>Agency 25-Domain Monitor</h3>
    <p>Track daily score changes across client sites in <a href="/purchases">your purchases</a>.</p>
    ${offer("agency", "audit-agency")}
    <h3 style="margin-top:1.5rem">Keep <span data-domain>${escapeHtml(domain)}</span> agent-ready after every deploy</h3>
    <p>Upgrade to AgentReady Pro to run up to 500 monthly verified updates, receive weekly drift alerts across all 25 rules, and keep your hosted MCP bridge live for Claude, Cursor, and ChatGPT:<br>
      <code data-bridge>https://agentready.pistacks.com/mcp/${escapeHtml(domain)}</code></p>
    <ul>
      <li>Weekly drift alerts across all 25 rules catch <code>robots.txt</code> WAF blocks and empty client-side shell regressions before AI citations drop.</li>
      <li>500 monthly verified <code>/llms.txt</code> and <code>/.well-known/mcp.json</code> updates across your domains.</li>
    </ul>
    <div class="pro-actions">
      <div class="upgrade-choice"><a class="btn btn-sec" href="${escapeHtml(checkout)}" data-upgrade-cta="post-audit-scorecard" data-polar-checkout="1" data-upgrade-tier="pro">View Pro checkout</a></div>
      <button type="button" class="btn btn-sec" data-open-wise-modal="1" data-wise-plan="pro" data-wise-domain="${escapeHtml(domain)}">Pay by Wise B2B invoice (USD/EUR/GBP/CAD)</button>
    </div>
  </aside>`;
}

export function renderHomePage(opts: {
  appOrigin: string;
  polarCheckoutUrl: string;
  leaderboard: LeaderboardEntry[];
  diagnostic?: typeof diagnostics[number];
}): string {
  const diagnostic = opts.diagnostic;

  const checks = diagnostic?.checks.map((text, index) => ({
    id: "AR-" + String(diagnostic.first + index).padStart(2, "0"),
    text,
  })) ?? [];

  const sampleButtons = sampleDomains.filter(domain => domain !== "stripe.com")
    .map(
      (d) =>
        `<button type="button" class="chip mono" data-sample-domain="${escapeHtml(d)}">${escapeHtml(d)}</button>`,
    )
    .join("");

  const topRows =
    opts.leaderboard.length > 0
      ? opts.leaderboard
          .slice(0, 6)
          .map(
            (e) => `<tr>
              <th scope="row"><a href="/audit/${escapeHtml(e.domain)}" class="mono">${escapeHtml(e.domain)}</a></th>
              <td class="num" data-label="Verified Score"><strong>${e.totalScore}/100</strong> (${escapeHtml(e.grade)})</td>
              <td class="num" data-label="Crawlers & SSR">${e.crawlerScore + e.ssrScore}/40</td>
              <td class="num" data-label="llms.txt">${e.llmsTxtScore}/25</td>
              <td class="num" data-label="MCP Readiness">${e.mcpScore}/20</td>
              <td data-label="Scorecard"><a href="/audit/${escapeHtml(e.domain)}">Inspect 25-rule report</a></td>
            </tr>`,
          )
          .join("")
      : `<tr><th scope="row" colspan="6">Run a live domain probe above to record the first public scorecard.</th></tr>`;

  const bodyHtml = `
    <section class="radar-shell" aria-label="Live 25-rule AI crawler and MCP probe">
      <div class="radar-grid">
        <div>
          <div class="kicker mono"><span class="kicker-dot" aria-hidden="true"></span><span>LIVE WEBSITE CHECK · CHATGPT, CLAUDE &amp; PERPLEXITY</span></div>
          <h1>${diagnostic?.title ?? "Catch silent blocks hiding your site from AI search and coding agents"}</h1>
          <p class="radar-lead">${diagnostic?.description ?? "One WAF rule, SPA router fallback, or empty client-rendered shell can wipe your docs out of ChatGPT Search, Claude, and Perplexity overnight. Probe live HTTP responses across 25 rules and generate verified fixes in seconds."}</p>
          <div class="probe-box">
            <button type="button" class="btn btn-sec" style="margin-bottom:.75rem" data-sample-domain="stripe.com">${ICONS.search}<span>Probe live sample: stripe.com</span></button>
            <form id="audit-form" class="audit-form" action="/api/v1/audit" method="post">
              <label for="domain-input" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)">Public domain to audit</label>
              <input id="domain-input" name="domain" type="text" inputmode="url" autocomplete="url" required placeholder="Enter public domain (e.g. stripe.com or docs.acme.io)">
              <button id="audit-submit" type="submit" class="btn btn-ink">${ICONS.search}<span>Run 25-Rule Audit</span></button>
              <button id="compile-submit" type="button" class="btn btn-sig">${ICONS.bolt}<span>Audit + Generate llms.txt &amp; MCP</span></button>
            </form>
            <div class="samples" aria-label="One-click sample domains">
              <span>Live presets:</span>
              ${sampleButtons}
            </div>
            <details id="staging-upload-details" class="upload-disclosure">
              <summary>Audit local or staging files (robots.txt, sitemap.xml, openapi.yaml, HTML, or .zip)</summary>
              <div class="upload-panel">
                <label class="dropzone-label" for="staging-file-input">
                  <strong>Choose files or drop a staging bundle</strong>
                  <span>Up to 10 files (250 KB each, 2 MB total) — stays private, never added to the public leaderboard.</span>
                  <input id="staging-file-input" type="file" multiple accept=".txt,.xml,.json,.yaml,.yml,.html,.htm,.md,.zip">
                </label>
                <div id="upload-preview-list" class="upload-file-list"></div>
                <label style="display:grid;gap:.3rem;color:#E2E8F0;font-size:.83rem">
                  <span>Or paste draft <code>robots.txt</code>, <code>llms.txt</code>, or HTML directly</span>
                  <textarea id="staging-paste-input" rows="3" placeholder="Paste robots.txt directives, llms.txt markdown, or HTML markup..." style="width:100%;padding:.5rem .65rem;border-radius:7px;border:1px solid #334E68;background:#FFFFFF;color:#0F172A;font:inherit"></textarea>
                </label>
                <div class="upload-row">
                  <input id="staging-domain-input" type="text" placeholder="Optional target domain (e.g. docs.acme.io)">
                  <label style="display:inline-flex;align-items:center;gap:.35rem;color:#E2E8F0;cursor:pointer">
                    <input id="staging-merge-checkbox" type="checkbox"> Merge with live site
                  </label>
                  <button type="button" id="staging-upload-btn" class="btn btn-sig">Run Staging Audit</button>
                </div>
              </div>
            </details>
            <div id="audit-status" aria-live="polite"></div>
          </div>
        </div>
        <details class="specimen num" aria-label="Caught regression specimen trace"><summary class="spec-title mono" style="cursor:pointer">See an example caught regression (53/100 → 96/100)</summary><div style="margin-top:.65rem">
          <div class="spec-hdr">
            <span class="spec-title mono">Caught Regression Trace · acmecloud.io</span>
            <span class="spec-delta mono">53/100 (D) &rarr; 96/100 (A)</span>
          </div>
          <ul class="spec-list">
            <li class="spec-row is-fail">
              <div class="spec-top mono"><span>AR-02 / AR-03 · /robots.txt</span><span class="spec-pts-bad">&minus;8 pts</span></div>
              <p class="spec-note">CDN migration left <code>Disallow: /</code> on <code>OAI-SearchBot</code> and <code>ClaudeBot</code>.</p>
            </li>
            <li class="spec-row is-fail">
              <div class="spec-top mono"><span>AR-07 · Empty CSR App Shell</span><span class="spec-pts-bad">&minus;4 pts</span></div>
              <p class="spec-note">Raw <code>GET /</code> returned <code>1.4%</code> visible text-to-HTML (<code>&lt;div id="root"&gt;</code> vs <code>&gt;=8%</code> floor).</p>
            </li>
            <li class="spec-row is-fail">
              <div class="spec-top mono"><span>AR-11 · /llms.txt Soft-404</span><span class="spec-pts-bad">&minus;25 pts</span></div>
              <p class="spec-note"><code>GET /llms.txt</code> served <code>HTTP 200 text/html</code> SPA router shell instead of Markdown.</p>
            </li>
            <li class="spec-row is-fix">
              <div class="spec-top mono"><span>AR-11..25 · Verified Fix Bundle</span><span class="spec-pts-good">+43 pts</span></div>
              <p class="spec-note">Generated spec-checked <code>/llms.txt</code> (25/25) + hosted <code>POST /mcp/acmecloud.io</code> bridge.</p>
            </li>
          </ul></div>
        </details>
      </div>
    </section>

    <template id="pro-template">${renderProPanel("", opts.polarCheckoutUrl)}</template>
    <div id="live-result-mount" aria-live="polite"></div>

    ${diagnostic ? `<section class="card">
      <h2>What the ${diagnostic.title} verifies</h2>
      ${checks.map(({ id, text }) => `<p><strong class="mono">${id}</strong> ${escapeHtml(text)}</p>`).join("")}
    </section>` : `

    <details class="card"><summary id="pillars-heading" style="cursor:pointer;font-weight:700">What the 25-rule check verifies (5 pillars · 100 points)</summary><div style="margin-top:.85rem">
      <div class="score-hero" style="margin-bottom:.85rem">
        <div>
          <h2 style="margin-bottom:.2rem;font-size:1.1rem">Five live HTTP verification pillars (100 points)</h2>
          <p style="margin:0;color:var(--ink-2);font-size:.92rem">Unauthenticated edge requests measure exactly what non-JS crawlers and MCP clients receive.</p>
        </div>
        <div class="samples" style="margin-top:0" aria-label="Focused diagnostic tools">
          ${diagnostics.map(d => `<a class="chip" href="${d.path}">${d.title}</a>`).join("")}
        </div>
      </div>
      <div class="grid-5">
        <div class="pillar-tile">
          <h3>1. AI Crawlers <span class="num">(20)</span></h3>
          <p><code>AR-01..05</code>: <code>/robots.txt</code> plaintext status, <code>GPTBot</code>, <code>OAI-SearchBot</code>, <code>ClaudeBot</code>, <code>PerplexityBot</code>, and <code>Sitemap:</code> pointers.</p>
        </div>
        <div class="pillar-tile">
          <h3>2. SSR Signal <span class="num">(20)</span></h3>
          <p><code>AR-06..10</code>: <code>&gt;= 8%</code> visible text-to-HTML ratio vs empty JS shells, semantic <code>&lt;h1&gt;</code>/<code>&lt;main&gt;</code>, meta summary, and canonical URL.</p>
        </div>
        <div class="pillar-tile">
          <h3>3. llms.txt <span class="num">(25)</span></h3>
          <p><code>AR-11..16</code>: Rejects HTML soft-404s; enforces <code># Title</code>, <code>&gt; Summary</code>, <code>## Sections</code>, absolute links, and <code>&lt; 32 KB</code> budget.</p>
        </div>
        <div class="pillar-tile">
          <h3>4. Entity Graph <span class="num">(15)</span></h3>
          <p><code>AR-17..20</code>: Valid JSON-LD <code>Organization</code> / <code>SoftwareApplication</code> nodes, OpenGraph tags, and <code>/sitemap.xml</code> or <code>/openapi.json</code>.</p>
        </div>
        <div class="pillar-tile">
          <h3>5. MCP Discovery <span class="num">(20)</span></h3>
          <p><code>AR-21..25</code>: <code>/.well-known/mcp.json</code> validity, <code>streamable-http</code> endpoint, CORS headers, tool schemas, and auth contact.</p>
        </div>
      </div></div>
    </details>

    `}

    ${diagnostic ? `<nav class="card samples" aria-label="Diagnostic tools">
      ${diagnostics.map(d => `<a class="chip" href="${d.path}">${d.title}</a>`).join("")}
    </nav>` : ""}

    <details class="card"><summary id="bench-heading" style="cursor:pointer;font-weight:700">Recent public domain scorecards &amp; benchmark</summary><div style="margin-top:.85rem">
      <div class="score-hero" style="margin-bottom:.9rem">
        <div>
          <h2 style="margin-bottom:.2rem;font-size:1.1rem">Live B2B Agent-Readiness Benchmark</h2>
          <p style="margin:0;color:var(--ink-2);font-size:.92rem">Recent verified public scorecards. Click any hostname for rule-by-rule HTTP evidence.</p>
        </div>
        <a class="btn btn-sec" href="/leaderboard">Full Benchmark &amp; Head-to-Head ${ICONS.arrowRight}</a>
      </div>
      <div tabindex="0" role="region" aria-labelledby="home-bench-caption" class="table-wrapper">
        <table>
          <caption id="home-bench-caption">Recently verified public B2B domains</caption>
          <thead>
            <tr>
              <th scope="col">Domain</th>
              <th scope="col">Total Score</th>
              <th scope="col">Crawlers + SSR</th>
              <th scope="col">llms.txt</th>
              <th scope="col">MCP Readiness</th>
              <th scope="col">Public Scorecard</th>
            </tr>
          </thead>
          <tbody>
            ${topRows}
          </tbody>
        </table>
      </div></div>
    </details>

    <details class="card">
      <summary id="pack-heading" style="cursor:pointer;font-weight:700">Need ready-to-merge fix files or daily domain monitoring? View plans</summary>
      <div style="margin-top:.75rem">
        <p>Download a ZIP with verified <code>llms.txt</code>, crawler rules, an MCP server card and a JSON-LD patch. Pay once with no renewal.</p>
        <div class="pro-actions">
          ${offer("fix-pack", "home_card")}
          <a class="btn btn-sec" href="/pricing">Compare plans · Agency Monitor $29/mo</a>
        </div>
      </div>
    </details>

    <script>
      (function() {
        var form = document.getElementById("audit-form");
        var input = document.getElementById("domain-input");
        var statusEl = document.getElementById("audit-status");
        var mount = document.getElementById("live-result-mount");
        var auditBtn = document.getElementById("audit-submit");
        var compileBtn = document.getElementById("compile-submit");

        function esc(s) {
          var d = document.createElement("div");
          d.textContent = String(s || "");
          return d.innerHTML;
        }

        var samples = document.querySelectorAll("[data-sample-domain]");
        var focusRules = ${JSON.stringify(checks.map(c => c.id))};
        async function runFlow(withCompile, source) {
          if (auditBtn.disabled) return;
          var domain = (input.value || "").trim();
          if (!domain) { input.focus(); return; }
          samples.forEach(function(btn) { btn.disabled = true; });
          auditBtn.disabled = true;
          compileBtn.disabled = true;
          statusEl.innerHTML = '<p style="margin:.75rem 0 0;font-weight:600;color:#E2E8F0">Probing live HTTPS endpoints (/, /robots.txt, /sitemap.xml, /llms.txt, /.well-known/mcp.json, /openapi.json)…</p>';

          try {
            var endpoint = withCompile ? "/api/v1/compile" : "/api/v1/audit";
            var res = await fetch(runEndpoint(endpoint), {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ domain: domain, source: source })
            });
            var data = await res.json();
            if (!res.ok || !data.ok) {
              statusEl.innerHTML = '<div class="err-box">' + esc(data.error || "Audit failed.") + '</div>';
              return;
            }
            statusEl.innerHTML = "";
            var rep = data.report;
            var bun = data.bundle;
            var scorecardUrl = "/audit/" + encodeURIComponent(rep.domain);
            var html = '<section class="card" style="margin-bottom:1.5rem">';
            html += '<div class="score-hero">';
            html += '<div><h2 style="margin-bottom:.25rem">Verified Audit: <span class="mono">' + esc(rep.domain) + '</span></h2>';
            html += '<p style="margin:0;color:var(--ink-2)">Audited at ' + esc(rep.auditedAt) + ' — permanent scorecard ready to share or embed.</p></div>';
            html += '<div class="score-box num"><span class="score-big">' + rep.totalScore + '</span><span>/100</span><span class="grade-pill">Grade ' + esc(rep.grade) + '</span></div>';
            html += '</div>';

            html += '<p class="num"><strong>Projected score after remediation</strong> · ' + rep.totalScore + ' → ' + (bun ? bun.afterScore : data.projectedScore) + ' / 100</p>';
            html += ${JSON.stringify(packPanel().replace(feedback, ""))};
            rep.rules.forEach(function(rule) {
              if (focusRules.includes(rule.id)) {
                html += '<p><strong>' + esc(rule.id) + ' · ' + esc(rule.status) + '</strong> ' + esc(rule.evidence) + '</p>';
              }
            });
            html += '<div class="advisor-bar">';
            html += '<button type="button" class="btn btn-ink" data-quick-export="preview-kit.zip">Download Fix Preview</button>';
            html += '<button type="button" class="btn btn-sec" data-quick-export="audit-workbook.xlsx">Download Audit Workbook</button>';
            html += '<button type="button" class="btn btn-sec" data-quick-export="dossier.html">Printable Summary</button>';
            html += '<button type="button" class="btn btn-sec" id="open-advisor-btn">Ask Readiness Advisor</button>';
            html += '</div>';
            html += '<div id="home-advisor-mount"></div>';
            if (bun) {
              html += '<div class="diff-banner num" style="margin-top:1rem">';
              html += '<div><strong>Verified Before &rarr; After Diff:</strong> <strong>' + bun.beforeScore + '/100 (' + esc(bun.beforeGrade) + ')</strong> &rarr; <strong>' + bun.afterScore + '/100 (' + esc(bun.afterGrade) + ')</strong> (+' + bun.scoreDelta + ' pts verified across all 25 rules)</div>';
              html += '<a class="btn btn-ink" href="' + scorecardUrl + '">Open Full 25-Rule Scorecard</a>';
              html += '</div>';
              html += '<div style="margin-top:1rem"><h3 style="font-size:1rem">Verified /llms.txt (25/25 points)</h3><pre id="wb-llms">' + esc(bun.llmsTxt) + '</pre></div>';
              html += '<div style="margin-top:1rem"><h3 style="font-size:1rem">Verified /.well-known/mcp.json + Hosted Bridge (' + esc(bun.hostedMcpEndpoint) + ')</h3><pre id="wb-mcp">' + esc(bun.mcpManifestJson) + '</pre></div>';
            } else {
              html += '<div style="display:flex;gap:.65rem;flex-wrap:wrap;margin-top:1rem">';
              if (!data.isStaging) {
                html += '<a class="btn btn-ink" href="' + scorecardUrl + '">Open Permanent 25-Rule Scorecard</a>';
                html += '<button type="button" class="btn btn-sig" id="inline-compile-btn">Generate Verified llms.txt &amp; Hosted MCP Bridge</button>';
              }
              html += '</div>';
            }
            html += '</section>';
            var priceForm = document.querySelector(".price-feedback");
            mount.innerHTML = html;
            if (priceForm) mount.querySelector(".pack-panel .upgrade-choice").append(priceForm);
            var activeWsId = data.workspaceId || null;
            var activeWsState = data.state || null;
            var advisorMount = document.getElementById("home-advisor-mount");
            var openAdvBtn = document.getElementById("open-advisor-btn");
            if (openAdvBtn && advisorMount) {
              openAdvBtn.addEventListener("click", async function() {
                openAdvBtn.disabled = true;
                var loaded = await window.__loadAdvisorIsland(advisorMount, rep.domain, activeWsId, activeWsState);
                if (loaded && loaded.workspaceId) {
                  activeWsId = loaded.workspaceId;
                  activeWsState = loaded.state;
                }
              });
            }
            mount.querySelectorAll("[data-quick-export]").forEach(function(btn) {
              btn.addEventListener("click", async function() {
                var artifact = btn.getAttribute("data-quick-export");
                btn.disabled = true;
                try {
                  if (!activeWsId) {
                    var wsRes = await fetch("/api/v1/workspace", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ domain: rep.domain })
                    });
                    var wsData = await wsRes.json();
                    if (wsRes.ok && wsData.ok) {
                      activeWsId = wsData.workspaceId;
                      activeWsState = wsData.state;
                    }
                  }
                  if (activeWsId) {
                    location.assign("/api/v1/workspace/" + activeWsId + "/export/" + artifact);
                  }
                } finally {
                  btn.disabled = false;
                }
              });
            });
            var panel = document.getElementById("pro-template").content.cloneNode(true);
            panel.querySelector("[data-domain]").textContent = rep.domain;
            panel.querySelector("[data-bridge]").textContent += rep.domain;
            var wiseTrigger = panel.querySelector("[data-wise-domain]");
            if (wiseTrigger) wiseTrigger.setAttribute("data-wise-domain", rep.domain);
            var upCta = panel.querySelector("[data-upgrade-tier=pro]");
            if (upCta) upCta.setAttribute("data-upgrade-cta", bun ? "post-compile-inline" : "post-audit-inline");
            var card = mount.firstElementChild;
            card.insertBefore(panel, card.querySelector("#wb-llms")?.parentElement || null);
            if (mount.getBoundingClientRect().top > window.innerHeight / 2) {
              mount.scrollIntoView();
            }
            var inlineBtn = document.getElementById("inline-compile-btn");
            if (inlineBtn) {
              inlineBtn.addEventListener("click", function() { runFlow(true); });
            }
          } catch (err) {
            statusEl.innerHTML = '<div class="err-box">Network error while contacting edge verifier.</div>';
          } finally {
            samples.forEach(function(btn) { btn.disabled = false; });
            auditBtn.disabled = false;
            compileBtn.disabled = false;
          }
        }

        form.addEventListener("submit", function(e) {
          e.preventDefault();
          runFlow(false);
        });
        compileBtn.addEventListener("click", function() {
          runFlow(true);
        });
        samples.forEach(function(btn) {
          btn.addEventListener("click", function() {
            input.value = btn.getAttribute("data-sample-domain") || "";
            runFlow(false, "sample");
          });
        });
      })();
    </script>
  `;

  return renderLayout({
    title: diagnostic ? diagnostic.title + " | AgentReady" : "AgentReady — Check If AI Search & Agents Can Read Your Site",
    description: diagnostic?.description ??
      "Audit any public domain across 25 AI crawler, SSR, llms.txt, JSON-LD, and MCP discovery rules, and generate a verified llms.txt + hosted MCP bridge.",
    canonicalUrl: opts.appOrigin + (diagnostic?.path ?? "/"),
    currentPath: diagnostic?.path ?? "/",
    polarCheckoutUrl: opts.polarCheckoutUrl,
    bodyHtml,
  });
}

export function renderAuditScorecardPage(opts: {
  appOrigin: string;
  polarCheckoutUrl: string;
  report: AuditReport;
  bundle: CompiledBundle | null;
}): string {
  const { report, bundle, appOrigin, polarCheckoutUrl } = opts;
  const badgeUrl = `${appOrigin}/badge/${report.domain}.svg`;
  const scorecardUrl = `${appOrigin}/audit/${report.domain}`;
  const markdownSnippet = `[![Agent Readiness: ${report.totalScore}/100 (${report.grade})](${badgeUrl})](${scorecardUrl})`;

  const pillarCards = report.pillars
    .map((p) => {
      const afterP = bundle?.afterPillars.find((ap) => ap.id === p.id);
      const deltaNote =
        afterP && afterP.pointsEarned > p.pointsEarned
          ? `<div class="num" style="font-size:.82rem;color:var(--pass);font-weight:700;margin-top:.25rem">Verified Fix: ${afterP.pointsEarned}/${afterP.maxPoints} (+${afterP.pointsEarned - p.pointsEarned})</div>`
          : "";
      return `<div class="pillar-tile">
        <div style="font-size:.86rem;color:var(--ink-2);font-weight:650">${escapeHtml(p.title)}</div>
        <div class="num" style="font-size:1.55rem;font-weight:800;margin-top:.2rem">${p.pointsEarned}<span style="font-size:.95rem;color:var(--ink-3)">/${p.maxPoints}</span></div>
        ${deltaNote}
      </div>`;
    })
    .join("");

  const ruleRows = report.rules
    .map(
      (r) => `<tr>
        <th scope="row" class="mono num">${escapeHtml(r.id)}</th>
        <td data-label="Rule"><strong>${escapeHtml(r.title)}</strong></td>
        <td data-label="Status">${renderStatusBadge(r.status)}</td>
        <td class="num" data-label="Points">${r.pointsEarned}/${r.maxPoints}</td>
        <td data-label="Measured Evidence">${escapeHtml(r.evidence)}</td>
        <td data-label="Remediation">${escapeHtml(r.fix)}</td>
      </tr>`,
    )
    .join("");

  const bundleHtml = bundle
    ? `
      <div class="diff-banner num" style="margin-bottom:1rem">
        <div>
          <strong>Verified Before &rarr; After Score Diff:</strong>
          <span>${bundle.beforeScore}/100 (${escapeHtml(bundle.beforeGrade)})</span>
          &rarr;
          <strong>${bundle.afterScore}/100 (${escapeHtml(bundle.afterGrade)})</strong>
          <span class="st st-pass" style="margin-left:.4rem">+${bundle.scoreDelta} pts verified</span>
        </div>
        <div class="mono" style="font-size:.83rem">Hosted MCP: ${escapeHtml(bundle.hostedMcpEndpoint)}</div>
      </div>
      <div class="tabs">
        <div role="tablist" class="tablist" aria-label="Verified remediation files">
          <button type="button" role="tab" id="tab-llms" aria-selected="true">Verified /llms.txt (25/25)</button>
          <button type="button" role="tab" id="tab-mcp" aria-selected="false">/.well-known/mcp.json (20/20)</button>
          <button type="button" role="tab" id="tab-curl" aria-selected="false">Test Hosted MCP Bridge</button>
        </div>
        <div role="tabpanel" aria-labelledby="tab-llms" tabindex="0">
          <div class="panel-in">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:.5rem;flex-wrap:wrap">
              <span>Serve at <code>${escapeHtml(report.originUrl)}/llms.txt</code> with <code>Content-Type: text/markdown; charset=utf-8</code>.</span>
              <button type="button" class="btn btn-sec" data-copy-target="compiled-llms-code">${ICONS.copy}<span>Copy llms.txt</span></button>
            </div>
            <pre id="compiled-llms-code">${escapeHtml(bundle.llmsTxt)}</pre>
          </div>
        </div>
        <div role="tabpanel" aria-labelledby="tab-mcp" hidden="until-found">
          <div class="panel-in">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:.5rem;flex-wrap:wrap">
              <span>Serve at <code>${escapeHtml(report.originUrl)}/.well-known/mcp.json</code> with <code>Access-Control-Allow-Origin: *</code>.</span>
              <button type="button" class="btn btn-sec" data-copy-target="compiled-mcp-code">${ICONS.copy}<span>Copy mcp.json</span></button>
            </div>
            <pre id="compiled-mcp-code">${escapeHtml(bundle.mcpManifestJson)}</pre>
          </div>
        </div>
        <div role="tabpanel" aria-labelledby="tab-curl" hidden="until-found">
          <div class="panel-in">
            <span>Your live hosted Streamable HTTP MCP bridge for <code>${escapeHtml(report.domain)}</code> responds immediately to JSON-RPC 2.0 MCP clients:</span>
            <pre id="compiled-curl-code">curl -sS -X POST ${escapeHtml(bundle.hostedMcpEndpoint)} \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_domain_knowledge","arguments":{"query":"overview"}}}'</pre>
          </div>
        </div>
      </div>
    `
    : `<p style="margin:0 0 1rem;color:var(--ink-2)">Generate a spec-checked <code>/llms.txt</code> and <code>/.well-known/mcp.json</code> plus a live hosted Streamable HTTP MCP bridge (<code>${escapeHtml(appOrigin)}/mcp/${escapeHtml(report.domain)}</code>). AgentReady dry-runs all 25 rules against the generated files to prove your After Score.</p>`;

  const bodyHtml = `
    <section class="card">
      <div class="score-hero">
        <div>
          <h1 style="font-size:clamp(1.55rem,2.8vw,2.15rem);margin-bottom:.35rem">Agent-Readiness Scorecard: <span class="mono">${escapeHtml(report.domain)}</span></h1>
          <p style="margin:0;color:var(--ink-2)">Verified against 25 rules at <span class="num">${escapeHtml(report.auditedAt)}</span> &middot; Origin <a href="${escapeHtml(report.originUrl)}" rel="noopener">${escapeHtml(report.originUrl)}</a></p>
          <div style="margin-top:.75rem">
            <img src="/badge/${escapeHtml(report.domain)}.svg" alt="Agent Readiness badge for ${escapeHtml(report.domain)}" height="20">
          </div>
        </div>
        <div class="score-box num">
          <span class="score-big">${report.totalScore}</span>
          <span>/100</span>
          <span class="grade-pill">Grade ${escapeHtml(report.grade)}</span>
        </div>
      </div>
      ${packPanel()}
      <div class="advisor-bar">
        <button type="button" class="btn btn-ink" data-scorecard-export="preview-kit.zip">Download Fix Preview</button>
        <button type="button" class="btn btn-sec" data-scorecard-export="audit-workbook.xlsx">Download Audit Workbook</button>
        <button type="button" class="btn btn-sec" data-scorecard-export="dossier.html">Printable Summary</button>
        <button type="button" class="btn btn-sec" id="scorecard-open-advisor">Ask Readiness Advisor</button>
      </div>
      <div id="scorecard-advisor-mount"></div>
      <div class="grid-5" style="margin-top:1.25rem">
        ${pillarCards}
      </div>
    </section>

    <section class="card" aria-labelledby="compiler-section-heading">
      <div class="score-hero" style="margin-bottom:.85rem">
        <h2 id="compiler-section-heading" style="margin:0">Verified llms.txt &amp; Hosted Streamable HTTP MCP Generator</h2>
        <div style="display:flex;gap:.5rem;flex-wrap:wrap">
          <button type="button" id="scorecard-compile-btn" class="btn btn-sig">${ICONS.bolt}<span>${bundle ? "Regenerate Verified llms.txt & MCP Bridge" : "Generate Verified llms.txt & Hosted MCP Bridge"}</span></button>
        </div>
      </div>
      <div id="compile-feedback" aria-live="polite"></div>
      <div id="compiled-mount">
        ${renderProPanel(report.domain, polarCheckoutUrl)}
        ${bundleHtml}
      </div>
    </section>

    <section class="card" aria-labelledby="rules-table-heading">
      <div class="score-hero" style="margin-bottom:.85rem">
        <div>
          <h2 id="rules-table-heading" style="margin-bottom:.2rem">25-Rule HTTP Evidence &amp; Remediation Ledger</h2>
          <p style="margin:0;color:var(--ink-2);font-size:.92rem">Every rule reports measured HTTP response evidence and exact engineering fixes.</p>
        </div>
        <button type="button" id="reaudit-btn" class="btn btn-sec">${ICONS.search}<span>Re-run Live Probe</span></button>
      </div>
      <div tabindex="0" role="region" aria-labelledby="rules-caption" class="table-wrapper">
        <table>
          <caption id="rules-caption">25 Agent-Readiness rules evaluated on ${escapeHtml(report.domain)}</caption>
          <thead>
            <tr>
              <th scope="col">ID</th>
              <th scope="col">Verification Rule</th>
              <th scope="col">Status</th>
              <th scope="col">Score</th>
              <th scope="col">Measured Evidence</th>
              <th scope="col">Concrete Remediation</th>
            </tr>
          </thead>
          <tbody>
            ${ruleRows}
          </tbody>
        </table>
      </div>
    </section>

    <section class="card" aria-labelledby="badge-embed-heading">
      <div class="score-hero">
        <div>
          <h2 id="badge-embed-heading" style="margin-bottom:.2rem">Embed Verified Agent-Readiness Badge in README or Docs</h2>
          <p style="margin:0;color:var(--ink-2);font-size:.92rem">Edge-cached SVG reflects your latest live audit score and links straight to this public report.</p>
        </div>
        <button type="button" class="btn btn-sec" data-copy-target="badge-md-snippet">${ICONS.copy}<span>Copy Markdown Badge</span></button>
      </div>
      <pre id="badge-md-snippet">${escapeHtml(markdownSnippet)}</pre>
    </section>

    <script>
      (function() {
        var domain = ${JSON.stringify(report.domain)};
        var compileBtn = document.getElementById("scorecard-compile-btn");
        var reauditBtn = document.getElementById("reaudit-btn");
        var feedback = document.getElementById("compile-feedback");
        var openAdvisorBtn = document.getElementById("scorecard-open-advisor");
        var advisorMount = document.getElementById("scorecard-advisor-mount");
        var savedWs = null;
        try { savedWs = JSON.parse(sessionStorage.getItem("ar_ws_live_" + domain) || "null"); } catch {}

        if (openAdvisorBtn && advisorMount) {
          if (savedWs && savedWs.workspaceId) {
            openAdvisorBtn.textContent = "Resume Readiness Engineer Chat";
          }
          openAdvisorBtn.addEventListener("click", async function() {
            openAdvisorBtn.disabled = true;
            var loaded = await window.__loadAdvisorIsland(advisorMount, domain, savedWs && savedWs.workspaceId, savedWs && savedWs.state);
            if (loaded && loaded.workspaceId) {
              savedWs = loaded;
            }
          });
        }
        document.querySelectorAll("[data-scorecard-export]").forEach(function(btn) {
          btn.addEventListener("click", async function() {
            var artifact = btn.getAttribute("data-scorecard-export");
            btn.disabled = true;
            try {
              var wsId = savedWs && savedWs.workspaceId;
              if (!wsId) {
                var wsRes = await fetch("/api/v1/workspace", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ domain: domain })
                });
                var wsData = await wsRes.json();
                if (wsRes.ok && wsData.ok) {
                  wsId = wsData.workspaceId;
                  savedWs = { workspaceId: wsId, state: wsData.state };
                  try { sessionStorage.setItem("ar_ws_live_" + domain, JSON.stringify(savedWs)); } catch {}
                }
              }
              if (wsId) location.assign("/api/v1/workspace/" + wsId + "/export/" + artifact);
            } finally {
              btn.disabled = false;
            }
          });
        });

        if (compileBtn) {
          compileBtn.addEventListener("click", async function() {
            compileBtn.disabled = true;
            feedback.innerHTML = '<p style="font-weight:600">Generating spec-compliant /llms.txt + /.well-known/mcp.json and dry-running all 25 rules…</p>';
            try {
              var res = await fetch(runEndpoint("/api/v1/compile"), {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ domain: domain })
              });
              var data = await res.json();
              if (!res.ok || !data.ok) {
                var div = document.createElement("div");
                div.className = "err-box";
                div.textContent = data.error || "Quota reached or generation error.";
                feedback.innerHTML = "";
                feedback.appendChild(div);
                compileBtn.disabled = false;
                return;
              }
              window.location.reload();
            } catch (e) {
              feedback.innerHTML = '<div class="err-box">Network error while generating bundle.</div>';
              compileBtn.disabled = false;
            }
          });
        }
        if (reauditBtn) {
          reauditBtn.addEventListener("click", async function() {
            reauditBtn.disabled = true;
            try {
              var res = await fetch(runEndpoint("/api/v1/audit"), {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ domain: domain })
              });
              if (res.ok) window.location.reload();
            } finally {
              reauditBtn.disabled = false;
            }
          });
        }
      })();
    </script>
  `;

  return renderLayout({
    title: `${report.domain} Agent-Readiness Score: ${report.totalScore}/100 (${report.grade}) — AgentReady`,
    description: `Verified 25-rule Agent-Readiness audit for ${report.domain} (${report.totalScore}/100, Grade ${report.grade}): AI crawler access, SSR text ratio, llms.txt, JSON-LD, and MCP discovery.`,
    canonicalUrl: scorecardUrl,
    currentPath: `/audit/${report.domain}`,
    polarCheckoutUrl,
    bodyHtml,
  });
}

export function renderLeaderboardPage(opts: {
  appOrigin: string;
  polarCheckoutUrl: string;
  entries: LeaderboardEntry[];
}): string {
  const rows =
    opts.entries.length > 0
      ? opts.entries
          .map(
            (e, idx) => `<tr>
              <td class="num" data-label="Rank">#${idx + 1}</td>
              <th scope="row"><a class="mono" href="/audit/${escapeHtml(e.domain)}">${escapeHtml(e.domain)}</a></th>
              <td class="num" data-label="Total Score"><strong>${e.totalScore}/100</strong> <span class="grade-pill" style="font-size:.78rem;padding:.1rem .4rem">${escapeHtml(e.grade)}</span></td>
              <td class="num" data-label="Crawlers">${e.crawlerScore}/20</td>
              <td class="num" data-label="SSR">${e.ssrScore}/20</td>
              <td class="num" data-label="llms.txt">${e.llmsTxtScore}/25</td>
              <td class="num" data-label="Structured">${e.structuredScore}/15</td>
              <td class="num" data-label="MCP">${e.mcpScore}/20</td>
              <td class="num" data-label="After Fix">${e.compiledAfterScore !== null ? `<strong>${e.compiledAfterScore}/100</strong>` : `<a href="/audit/${escapeHtml(e.domain)}">Inspect</a>`}</td>
            </tr>`,
          )
          .join("")
      : `<tr><th scope="row" colspan="9">No audited domains recorded yet. Run a live domain audit on the home page to add the first entry.</th></tr>`;

  const bodyHtml = `
    <section class="card">
      <div class="score-hero" style="margin-bottom:1.25rem">
        <div>
          <h1>Public B2B Agent-Readiness Benchmark</h1>
          <p class="lead">Live 100-point verification rankings measuring how cleanly public SaaS and developer platforms expose server-rendered content, <code>/llms.txt</code> indexes, and hosted Model Context Protocol servers.</p>
        </div>
        <a class="btn btn-ink" href="/">${ICONS.search}<span>Audit Another Domain</span></a>
      </div>
      <h2>Head-to-head comparisons</h2>
      <form id="compare" class="audit-form" style="background:var(--muted-bg);border-color:var(--line)">
        <input required name="first" aria-label="First domain" placeholder="cloudflare.com" spellcheck="false">
        <input required name="second" aria-label="Second domain" placeholder="stripe.com" spellcheck="false">
        <button class="btn btn-sig">Compare domains</button>
      </form>
      <script>
        document.getElementById("compare").addEventListener("submit", function(event) {
          event.preventDefault();
          const hosts = Array.from(this.querySelectorAll("input"), input => encodeURIComponent(input.value.trim()));
          location.assign("/compare/" + hosts.join("/"));
        });
      </script>
      <div class="samples" style="margin-bottom:1.25rem">
        ${comparisons.map(c => `<a class="chip" href="${c.path}">${c.label}</a>`).join("")}
      </div>
      <div tabindex="0" role="region" aria-labelledby="lb-caption" class="table-wrapper">
        <table>
          <caption id="lb-caption">Live Agent-Readiness benchmark (${opts.entries.length} verified domains)</caption>
          <thead>
            <tr>
              <th scope="col">Rank</th>
              <th scope="col">Domain</th>
              <th scope="col">Live Score</th>
              <th scope="col">Crawlers</th>
              <th scope="col">SSR</th>
              <th scope="col">llms.txt</th>
              <th scope="col">Entities</th>
              <th scope="col">MCP</th>
              <th scope="col">Verified After</th>
            </tr>
          </thead>
          <tbody>
            ${rows}
          </tbody>
        </table>
      </div>
    </section>
  `;

  return renderLayout({
    title: "B2B Agent-Readiness Leaderboard & Benchmark — AgentReady",
    description:
      "Compare real verified 25-rule Agent-Readiness scores across B2B SaaS, developer infrastructure, and AI platforms.",
    canonicalUrl: `${opts.appOrigin}/leaderboard`,
    currentPath: "/leaderboard",
    polarCheckoutUrl: opts.polarCheckoutUrl,
    bodyHtml,
  });
}

export function renderPricingPage(opts: { appOrigin: string; polarCheckoutUrl: string }): string {
  const bodyHtml = `
    <section class="hero">
      <div>
        <h1>Audit free. Choose how to ship your fixes.</h1>
        <p class="lead">Run unlimited free audits with shareable scorecards, SVG badges, and 3 fix previews per domain each month. After checkout, open <a href="/purchases">your purchases</a> in the same browser for downloads and monitoring.</p>
      </div>
    </section>
    <div class="grid-3">
      <section class="card" id="fix-pack" style="border:2px solid var(--ink)">
        <h2>One-Time Domain Fix-Pack</h2>
        <p class="num" style="font-size:2rem;font-weight:800;margin:.25rem 0">$19 <small style="font-size:1rem">once</small></p>
        <p>Choose one domain and download a PR-ready ZIP. No auto-renewal.</p>
        <ul><li>Verified <code>llms.txt</code></li><li><code>robots.txt</code> AI crawler policy</li><li>MCP server card and manifest</li><li>JSON-LD patch</li></ul>
        ${offer("fix-pack", "pricing-pack")}
      </section>
      <section class="card" id="agency">
        <h2>Agency 25-Domain Monitor</h2>
        <p class="num" style="font-size:2rem;font-weight:800;margin:.25rem 0">$29 <small style="font-size:1rem">/ month</small></p>
        <p>Monitor up to 25 client domains. Compare each daily audit with the previous score and swap sites as your roster changes.</p>
        ${offer("agency", "pricing-agency")}
      </section>
      <section class="card" id="upgrade-pro" aria-labelledby="tier-pro">
        <h2 id="tier-pro">AgentReady Pro · Hosted MCP &amp; CI</h2>
        <p style="color:var(--ink-2)">For B2B SaaS teams keeping verified <code>/llms.txt</code> and hosted MCP endpoints live after every deploy.</p>
        <ul>
          <li><code>AGRD</code> license key activating instant Pro entitlements</li>
          <li>500 monthly verified <code>llms.txt</code> and MCP updates</li>
          <li>Production hosted <code>/mcp/:domain</code> MCP endpoint</li>
          <li>CI/CD REST API &amp; remote MCP tool access for deploy-time regression gates</li>
        </ul>
        <div class="pro-actions">
          <div class="upgrade-choice"><a class="btn btn-sec" href="${escapeHtml(opts.polarCheckoutUrl)}" data-polar-checkout="1" data-upgrade-tier="pro" data-upgrade-cta="pricing_pro">View Pro checkout ${ICONS.arrowRight}</a></div>
          <button type="button" class="btn btn-sec" data-open-wise-modal="1" data-wise-plan="pro">Request Wise B2B invoice (USD/EUR/GBP/CAD)</button>
        </div>
      </section>
    </div>
  `;

  return renderLayout({
    title: "Pricing — $19 One-Time Fix-Pack and $29/mo Agency Monitor",
    description:
      "Free audits, $19 one-time domain fixes, and $29/mo monitoring for up to 25 domains.",
    canonicalUrl: `${opts.appOrigin}/pricing`,
    currentPath: "/pricing",
    polarCheckoutUrl: opts.polarCheckoutUrl,
    bodyHtml,
  });
}

export function renderDocsPage(opts: { appOrigin: string; polarCheckoutUrl: string }): string {
  const bodyHtml = `
    <section class="card">
      <h1>REST API, Streamable HTTP MCP Server &amp; 25-Rule Specification</h1>
      <p class="lead">Automate Agent-Readiness verification from CI pipelines, Claude Desktop, Cursor, or any Model Context Protocol client supporting Streamable HTTP.</p>

      <h2 style="margin-top:1.5rem">1. Connect to the Global AgentReady MCP Server</h2>
      <p>Point any Streamable HTTP MCP client at <code>${escapeHtml(opts.appOrigin)}/mcp</code> to invoke <code>audit_domain_agent_readiness</code> and <code>compile_verified_llms_txt</code> inside your coding agent:</p>
      <pre>{
  "mcpServers": {
    "agentready": {
      "type": "streamable-http",
      "url": "${escapeHtml(opts.appOrigin)}/mcp"
    }
  }
}</pre>

      <h2 style="margin-top:1.5rem">2. Per-Domain Hosted MCP Bridge (<code>POST /mcp/:domain</code>)</h2>
      <p>Every generated domain receives an isolated hosted MCP server at <code>${escapeHtml(opts.appOrigin)}/mcp/&lt;domain&gt;</code> exposing <code>get_domain_overview</code> and <code>search_domain_knowledge</code> over JSON-RPC 2.0 Streamable HTTP.</p>
      <pre>curl -sS -X POST ${escapeHtml(opts.appOrigin)}/mcp/cloudflare.com \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'</pre>

      <h2 style="margin-top:1.5rem">3. REST Audit &amp; Remediation Endpoints</h2>
      <ul>
        <li><code>POST /api/v1/audit</code> — Body: <code>{"domain": "example.com"}</code>. Executes SSRF-safe 6s concurrent probes and returns the full 25-rule <code>AuditReport</code> JSON.</li>
        <li><code>POST /api/v1/billing/activate-license</code> — Send <code>{"licenseKey":"AGRD-..."}</code> to validate your Polar key. Pro access lasts up to 30 days or until the key expires, whichever comes first.</li>
        <li><code>POST /api/v1/compile</code> — Body: <code>{"domain": "example.com"}</code> (optional header <code>X-AgentReady-License: AGRD-...</code>). Generates <code>/llms.txt</code> and <code>/.well-known/mcp.json</code>, dry-runs the 25-rule verifier, and returns the Before &rarr; After diff.</li>
        <li><code>GET /badge/:domain.svg</code> — Edge-cached dynamic SVG badge for GitHub READMEs and documentation footers.</li>
      </ul>
    </section>
  `;

  return renderLayout({
    title: "MCP & REST API Documentation — AgentReady",
    description:
      "Documentation for AgentReady's Streamable HTTP MCP server (/mcp), per-domain hosted MCP bridges (/mcp/:domain), and 25-rule REST audit API.",
    canonicalUrl: `${opts.appOrigin}/docs`,
    currentPath: "/docs",
    polarCheckoutUrl: opts.polarCheckoutUrl,
    bodyHtml,
  });
}

export function renderLegalPage(opts: {
  appOrigin: string;
  polarCheckoutUrl: string;
  kind: "privacy" | "terms";
}): string {
  const isPrivacy = opts.kind === "privacy";
  const title = isPrivacy ? "Privacy Policy — AgentReady" : "Terms of Service — AgentReady";
  const path = isPrivacy ? "/privacy" : "/terms";
  const bodyHtml = isPrivacy
    ? `<article class="card">
        <h1>Privacy Policy</h1>
        <p>Effective date: December 1, 2026. AgentReady (operated by PiStack, contact <code>hello@pistacks.com</code>) processes only publicly reachable web documents when verifying public domain Agent-Readiness scores.</p>
        <h2>Data We Process</h2>
        <ul>
          <li><strong>Public Domain Metadata:</strong> Public HTTP responses from <code>/</code>, <code>/robots.txt</code>, <code>/sitemap.xml</code>, <code>/llms.txt</code>, <code>/.well-known/mcp.json</code>, and <code>/openapi.json</code> capped at 250 KB per document.</li>
          <li><strong>Billing &amp; Entitlements:</strong> Polar.sh processes Fix-Pack, Agency and Pro payments. Your browser stores a purchase cookie for up to one year. We use its hash to link downloads and monitored domains to your purchase. We store customer email, subscription status, and cryptographic SHA-256 hashes of <code>AGRD</code> license keys to enforce Pro quotas.</li>
          <li><strong>Operational Telemetry:</strong> First-party operational metrics sent to <code>ops.pistacks.com</code> measure verifier latency, rule failure rates, and reliability without third-party ad trackers.</li>
        </ul>
      </article>`
    : `<article class="card">
        <h1>Terms of Service</h1>
        <p>Effective date: December 1, 2026. By using AgentReady (<code>${escapeHtml(opts.appOrigin)}</code>), you agree to these B2B software service terms.</p>
        <h2>Acceptable Use &amp; Public Endpoints</h2>
        <ul>
          <li>AgentReady probes only public HTTP/HTTPS domains on standard ports using <code>User-Agent: AgentReadyVerifier/1.0</code>. Internal IPs, loopback ranges, and private networks are strictly blocked.</li>
          <li>The $19 Fix-Pack covers one domain with no renewal. Agency monitoring costs $29 per month for up to 25 domains. Keep your checkout browser cookie to access these purchases.</li>
          <li>AgentReady Pro ($99/mo) subscriptions are billed monthly through Polar.sh and activate 500 monthly updates and hosted MCP bridge capacity for licensed domains.</li>
          <li>You retain full ownership of your domain content and may self-host any generated <code>/llms.txt</code> and <code>/.well-known/mcp.json</code> files without restriction.</li>
        </ul>
      </article>`;

  return renderLayout({
    title,
    description: isPrivacy
      ? "Privacy policy covering public domain verification, Polar.sh billing metadata, and first-party telemetry for AgentReady."
      : "Terms of service for AgentReady public domain audits, llms.txt generation, and AgentReady Pro subscriptions.",
    canonicalUrl: `${opts.appOrigin}${path}`,
    currentPath: path,
    polarCheckoutUrl: opts.polarCheckoutUrl,
    bodyHtml,
  });
}

export const comparisons = [
  ["cloudflare.com", "stripe.com"],
  ["monday.com", "linear.app"],
  ["resend.com", "twilio.com"],
  ["vercel.com", "github.com"],
].map(([a, b]) => ({ path: `/compare/${a}/${b}`, label: `${a} vs ${b}` }));

type PageOptions = { appOrigin: string; polarCheckoutUrl: string };

export function renderComparisonPage({ a, b, appOrigin, polarCheckoutUrl }: PageOptions & {
  a: AuditReport;
  b: AuditReport;
}): string {
  const delta = Math.abs(a.totalScore - b.totalScore);
  const winner = delta === 0 ? null : a.totalScore > b.totalScore ? a : b;
  const result = winner ? `${winner.domain} leads by ${delta} point${delta === 1 ? "" : "s"}` : "Tie · 0 points apart";
  const url = `${appOrigin}/compare/${a.domain}/${b.domain}`;
  const badge = `[![AgentReady: ${a.domain} vs ${b.domain}](${appOrigin}/badge/${(winner ?? a).domain}.svg)](${url})`;
  const score = (report: AuditReport) => `
    <div>
      <a class="mono" href="/audit/${escapeHtml(report.domain)}">${escapeHtml(report.domain)}</a>
      <div><strong class="score-big">${report.totalScore}</strong> /100
        ${winner === report ? '<span class="grade-pill">Winner</span>' : ""}</div>
      <div class="track"><div style="width:${report.totalScore}%"></div></div>
      <small>Audited ${escapeHtml(report.auditedAt.slice(0, 10))}</small>
    </div>`;
  const cell = (report: AuditReport, rule: RuleResult, other: RuleResult) => {
    const gap = other.pointsEarned - rule.pointsEarned;
    return `<td data-label="${escapeHtml(report.domain)}">
      ${renderStatusBadge(rule.status)} <b>${rule.pointsEarned}/${rule.maxPoints}</b>
      ${gap > 0 ? `<strong style="color:var(--fail)">−${gap} pts</strong>` : ""}
      <details ${gap > 0 ? "open" : ""}>
        <summary>${gap > 0 ? "How to close the gap" : "Evidence"}</summary>
        ${escapeHtml(rule.evidence)}
        ${rule.status !== "pass" ? `<div><b>Fix</b> · ${escapeHtml(rule.fix)}</div>` : ""}
      </details>
    </td>`;
  };
  const byId = new Map(b.rules.map(rule => [rule.id, rule]));
  const rows = a.pillars.map(pillar => `
    <tbody>
      <tr><th scope="rowgroup" colspan="3" style="background:var(--muted-bg)">${escapeHtml(pillar.title)} · ${pillar.maxPoints} pts</th></tr>
      ${a.rules.filter(rule => rule.pillar === pillar.id).map(left => {
        const right = byId.get(left.id)!;
        return `<tr data-rule="${left.id}">
          <th scope="row"><small class="mono">${left.id}</small><br>${escapeHtml(left.title)}</th>
          ${cell(a, left, right)}${cell(b, right, left)}
        </tr>`;
      }).join("")}
    </tbody>`).join("");
  return renderLayout({
    title: `${a.domain} vs ${b.domain} — AgentReady`,
    description: `${result} across 25 agent-readiness checks. Compare evidence and fixes for both domains.`,
    canonicalUrl: url,
    currentPath: "/leaderboard",
    polarCheckoutUrl,
    bodyHtml: `
      <style>
        .battle{overflow-wrap:anywhere}
        style+.battle{margin-top:1.25rem}
        .battle a.mono{color:var(--ink);font-weight:bold}
        .scores{display:grid;grid-template-columns:1fr 1fr;gap:6%;margin:1.25rem 0}
        .scores>div{display:grid;grid-row:span 4;grid-template-rows:subgrid;row-gap:0}
        .scores .score-big{display:inline-block;margin:.5rem 0}
        .track{background:var(--muted-bg);border-radius:5px;overflow:hidden}
        .track div{background:var(--ink);height:8px}
        .scores .grade-pill{margin-bottom:.4rem}
        .scores :has(>.grade-pill)+.track div{background:var(--signal)}
        .battle small,.battle details{color:var(--ink-3)}
        .battle summary{cursor:pointer;color:var(--ink-2);margin:.3rem 0}
        .battle .btn{text-align:center;padding:.55rem .85rem}
      </style>
      <section class="card battle">
        <div class="mono">AGENT READINESS / HEAD-TO-HEAD</div>
        <h1>${escapeHtml(result)}</h1>
        <div class="scores">${score(a)}${score(b)}</div>
        <div class="samples">
          ${offer("fix-pack", "compare-page")}
          <a class="btn btn-sec" href="/pricing">Compare plans · Agency Monitor $29/mo</a>
          <button class="btn btn-sec" data-copy-target="share-url">Copy share URL</button>
          <button class="btn btn-sec" data-copy-target="share-badge">Copy Markdown badge</button>
        </div>
        <details><summary>Share link and Markdown</summary>
          <code id="share-url">${escapeHtml(url)}</code><br>
          <code id="share-badge">${escapeHtml(badge)}</code>
        </details>
      </section>
      <section class="card battle">
        <h2>25 rules, side by side</h2>
        <p>Point gaps show where agents may struggle to crawl, read or use a site. They don’t measure traffic lost.</p>
        <div class="table-wrapper"><table style="table-layout:fixed">
          <thead><tr><th scope="col">Rule</th><th scope="col">${escapeHtml(a.domain)}</th><th scope="col">${escapeHtml(b.domain)}</th></tr></thead>
          ${rows}
        </table></div>
      </section>`,
  });
}

export function renderAgencyPage({ appOrigin, polarCheckoutUrl }: PageOptions): string {
  return renderLayout({
    title: "Bulk agent-readiness audits for DevRel and AI-SEO agencies — AgentReady",
    description: "Audit 20–200 client domains with REST or MCP, generate llms.txt and connect a hosted MCP bridge for each client.",
    canonicalUrl: appOrigin + "/b2b-agency-api",
    currentPath: "/b2b-agency-api",
    polarCheckoutUrl,
    bodyHtml: `
      <section class="card" style="margin-top:1.25rem">
        <div class="mono">FOR DEVREL TEAMS &amp; AI-SEO AGENCIES</div>
        <h1>Audit your clients’ sites for AI agents</h1>
        <p class="lead">Managing 20–200 client domains? Check all 25 rules across your portfolio, then open each scorecard to see which fixes to prioritize.</p>
        <form id="bulk" style="margin-top:1rem">
          <label for="domains"><b>Client domains</b> · one per line or comma-separated</label>
          <textarea id="domains" required rows="4" spellcheck="false" class="mono" style="display:block;width:100%;padding:.8rem;border:1px solid var(--line);border-radius:8px;margin:.5rem 0" placeholder="example.com&#10;example.org"></textarea>
          <div class="samples">
            <button class="btn btn-ink">Run bulk audit</button>
            Audits appear on the public benchmark. Submit only public domains.
          </div>
        </form>
        <div id="progress" role="status"></div>
        <ol id="results" style="overflow-wrap:anywhere"></ol>
      </section>
      <section class="card" style="overflow-wrap:anywhere">
        <h2>Agency 25-Domain Monitor</h2>
        <p>Track score changes every day for up to 25 sites in <a href="/purchases">your purchases</a>.</p>
        ${offer("agency", "agency-monitor")}
        <h2 style="margin-top:1.5rem">Automate audits with REST or MCP</h2>
        <p>Send one <code>POST /api/v1/audit</code> per domain. Save <code>report.totalScore</code> and <code>report.rules</code> before each release and rerun after deployment.</p>
        <pre>curl -sS ${escapeHtml(appOrigin)}/api/v1/audit \\
  -H 'Content-Type: application/json' -d '{"domain":"example.com"}'</pre>
        <p>Connect your Streamable HTTP client to <code>${escapeHtml(appOrigin)}/mcp</code>. Call <code>audit_domain_agent_readiness</code> to check a site.</p>
        <h2>Publish a verified index and hosted MCP bridge</h2>
        <p>Call <code>compile_verified_llms_txt</code> or <code>POST /api/v1/compile</code> with the same domain. For Pro REST calls, send your key in <code>X-AgentReady-License</code> from your server.</p>
        <p>Host <code>bundle.llmsTxt</code> at the client’s <code>/llms.txt</code>. AgentReady hosts the bridge at <code>/mcp/:domain</code>. Give the client <code>bundle.hostedMcpEndpoint</code> to connect their tools.</p>
        <div class="samples">
          <div class="upgrade-choice"><a class="btn btn-sec" data-polar-checkout="1" data-upgrade-tier="pro" data-upgrade-cta="agency-page" href="${escapeHtml(polarCheckoutUrl)}">Get AgentReady Pro · $99/mo</a></div>
          <button type="button" class="btn btn-sec" data-open-wise-modal="1" data-wise-plan="agency">Request Wise B2B invoice</button>
          <a class="btn btn-sec" href="/docs">REST &amp; MCP docs</a>
        </div>
      </section>
      <script>
        document.getElementById("bulk").addEventListener("submit", async function(event) {
          event.preventDefault();
          const input = document.getElementById("domains");
          const domains = [...new Set(input.value.toLowerCase().split(/[\\s,]+/).filter(Boolean))];
          const progress = document.getElementById("progress");
          const results = document.getElementById("results");
          if (!domains.length || domains.length > 200) {
            progress.textContent = "Enter 1 to 200 unique domains.";
            return;
          }
          const button = this.querySelector("button");
          button.disabled = input.disabled = true;
          results.replaceChildren();
          let passed = 0;
          for (const domain of domains) {
            progress.textContent = "Auditing " + (results.childElementCount + 1) + " of " + domains.length;
            const item = document.createElement("li");
            try {
              const response = await fetch(runEndpoint("/api/v1/audit"), {
                method: "POST", headers: {"Content-Type": "application/json"},
                body: JSON.stringify({domain})
              });
              const data = await response.json();
              if (!response.ok || !data.ok) throw new Error(data.error || "Audit failed");
              const link = document.createElement("a");
              link.href = "/audit/" + encodeURIComponent(data.report.domain);
              link.textContent = data.report.domain + " · " + data.report.totalScore + "/100";
              item.append(link);
              passed++;
            } catch (error) {
              item.textContent = domain + " · " + error.message;
            }
            results.append(item);
          }
          progress.textContent = passed + " of " + domains.length + " audits completed successfully.";
          button.disabled = input.disabled = false;
        });
      </script>`,
  });
}
