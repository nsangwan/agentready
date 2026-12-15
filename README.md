# AgentReady

[![Agent Readiness](https://agentready.pistacks.com/badge/agentready.pistacks.com.svg)](https://agentready.pistacks.com/audit/agentready.pistacks.com)

**AgentReady** (`https://agentready.pistacks.com`) is a deterministic 25-rule Agent-Readiness auditor, self-verifying `llms.txt` compiler, and hosted Streamable HTTP Model Context Protocol (MCP) bridge built on Cloudflare Workers, SQLite Durable Objects, and Workers AI.

## Core Capabilities

1. **SSRF-Safe 25-Rule Deterministic Verifier (`AR-01`..`AR-25`, 100 pts):**
   - **AI Crawler Access (`20 pts`):** RFC 9309 `/robots.txt` parsing for `GPTBot`, `OAI-SearchBot`, `ClaudeBot`, `PerplexityBot`, `Google-Extended`, and `Sitemap:` discovery.
   - **SSR & Content Signal (`20 pts`):** Server-rendered visible text-to-HTML ratio (`>= 8%` vs empty CSR shells), `<title>`, `<meta name="description">`, single `<h1>` + `<main>`/`<article>` landmark, and `<link rel="canonical">`.
   - **`llms.txt` Standard (`25 pts`):** Rejects SPA HTML soft-404 fallbacks and validates `# Title`, `> Summary` blockquote, `## Section` headings, absolute Markdown links, and `< 32 KB` context budget.
   - **Structured Entity & API Metadata (`15 pts`):** JSON-LD `Organization` / `SoftwareApplication` / `Product` / `WebSite` entities, OpenGraph tags, and `/sitemap.xml` or `/openapi.json`.
   - **MCP & Agent Tool Readiness (`20 pts`):** `/.well-known/mcp.json` validity, `streamable-http` remote endpoint, cross-origin CORS header, described tools, and structured support/auth contacts.
2. **Self-Verifying `llms.txt` + Hosted MCP Bridge Compiler:**
   - Synthesizes spec-compliant `/llms.txt` and `/.well-known/mcp.json` using Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) with a deterministic structural fallback, then dry-runs all 25 verifier rules to prove the exact **Before → After** score gain.
3. **Streamable HTTP MCP Endpoints:**
   - Global MCP server: `POST https://agentready.pistacks.com/mcp` (`audit_domain_agent_readiness`, `compile_verified_llms_txt`)
   - Per-domain hosted MCP bridges: `POST https://agentready.pistacks.com/mcp/:domain` (`get_domain_overview`, `search_domain_knowledge`)

## Local Development & Verification

```bash
npm install
npm run types
npm run typecheck
npm test
```
