export type PillarId = "crawler" | "ssr" | "llms_txt" | "structured" | "mcp";

export type RuleStatus = "pass" | "warn" | "fail";

export type Grade = "A" | "B" | "C" | "D" | "F";

export type FetchClassification =
  | "ok"
  | "not_found"
  | "access_denied"
  | "rate_limited"
  | "challenge_page"
  | "csr_shell"
  | "soft_404"
  | "redirect_loop"
  | "timeout"
  | "network_error"
  | "uploaded";

export type DiagnosticConfidence = "high" | "medium" | "low";

export type RuleResult = {
  id: string;
  pillar: PillarId;
  title: string;
  status: RuleStatus;
  pointsEarned: number;
  maxPoints: number;
  evidence: string;
  fix: string;
};

export type PillarSummary = {
  id: PillarId;
  title: string;
  pointsEarned: number;
  maxPoints: number;
};

export type FetchedResource = {
  path: string;
  url: string;
  ok: boolean;
  status: number;
  contentType: string;
  corsOrigin: string | null;
  body: string;
  byteLength: number;
  truncated: boolean;
  durationMs: number;
  error?: string;
  finalUrl?: string;
  redirectChain?: string[];
  classification?: FetchClassification;
  confidence?: DiagnosticConfidence;
  diagnosticEvidence?: string;
  provenance?: "live" | "uploaded";
};

export type ResourceMap = Record<string, FetchedResource>;

export type ExtractedLink = {
  label: string;
  url: string;
};

export type OpenApiOperation = {
  path: string;
  method: string;
  summary: string;
};

export type SitemapCoverage = {
  sitemapIndexesFound: number;
  childSitemapsFetched: number;
  childSitemapsSkipped: number;
  totalPageUrlsDiscovered: number;
  retainedSampleUrls: number;
  partialCoverage: boolean;
  warnings: string[];
};

export type BotAccessRow = {
  bot: string;
  root: boolean;
  docs: boolean;
  api: boolean;
  pricing: boolean;
  explicitGroup: boolean;
};

export type ExtractedDomainSignals = {
  title: string;
  description: string;
  h1: string;
  headings: string[];
  canonicalUrl: string | null;
  sitemapUrls: string[];
  navLinks: ExtractedLink[];
  openApiOperations: OpenApiOperation[];
  supportContact: string | null;
  jsonLdTypes: string[];
  openApiSourcePath?: string | null;
  openApiFormat?: "json" | "yaml" | null;
  sitemapCoverage?: SitemapCoverage;
  botMatrix?: BotAccessRow[];
  hasLlmsFullTxt?: boolean;
  hasAgentJson?: boolean;
};

export type FetchDiagnostic = {
  status: number;
  contentType: string;
  byteLength: number;
  durationMs: number;
  error?: string;
  finalUrl?: string;
  redirectChain?: string[];
  truncated?: boolean;
  classification?: FetchClassification;
  confidence?: DiagnosticConfidence;
  diagnosticEvidence?: string;
  provenance?: "live" | "uploaded";
};

export type AuditReport = {
  domain: string;
  originUrl: string;
  auditedAt: string;
  totalScore: number;
  grade: Grade;
  pillars: PillarSummary[];
  rules: RuleResult[];
  signals: ExtractedDomainSignals;
  fetchSummary: Record<string, FetchDiagnostic>;
};

export type McpToolDef = {
  title?: string;
  annotations?: {
    title?: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<
      string,
      {
        type: string;
        description: string;
        default?: string | number | boolean | null;
        examples?: string[];
        minLength?: number;
        maxLength?: number;
        pattern?: string;
      }
    >;
    required?: string[];
  };
};

export type KnowledgeEntry = {
  title: string;
  url: string;
  summary: string;
  category: string;
};

export type CompiledBundle = {
  domain: string;
  compiledAt: string;
  generator: "workers-ai-llama-3.3-70b" | "deterministic-structural-compiler";
  llmsTxt: string;
  mcpManifestJson: string;
  hostedMcpEndpoint: string;
  tools: McpToolDef[];
  knowledgeEntries: KnowledgeEntry[];
  beforeScore: number;
  beforeGrade: Grade;
  afterScore: number;
  afterGrade: Grade;
  scoreDelta: number;
  afterPillars: PillarSummary[];
  afterRules: RuleResult[];
  tokensUsed: number;
  tier: "free" | "pro";
};

export type LeaderboardEntry = {
  domain: string;
  totalScore: number;
  grade: Grade;
  crawlerScore: number;
  ssrScore: number;
  llmsTxtScore: number;
  structuredScore: number;
  mcpScore: number;
  hasCompiledBridge: boolean;
  compiledAfterScore: number | null;
  auditedAt: string;
};

export type DoResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; status: number; message: string };

export type CurationUrlEntry = {
  title: string;
  url: string;
  summary: string;
  category: "Product Overview" | "Documentation & APIs" | "Operations & Policies" | "Agent & MCP Endpoints";
  included: boolean;
};

export type RobotsBotPolicy = {
  GPTBot: "allow" | "disallow";
  "OAI-SearchBot": "allow" | "disallow";
  ClaudeBot: "allow" | "disallow";
  PerplexityBot: "allow" | "disallow";
  "Google-Extended": "allow" | "disallow";
};

export type WorkspaceCuration = {
  brandTitle?: string;
  brandSummary?: string;
  replaceCatalog?: boolean;
  excludedUrls: string[];
  excludePatterns?: string[];
  customEntries: CurationUrlEntry[];
  llmsFullNotes: Array<{ heading: string; content: string }>;
  robotsPolicy: Partial<RobotsBotPolicy>;
  mcpTitle?: string;
  mcpDescription?: string;
  mcpContactEmail?: string;
  mcpContactUrl?: string;
  mcpToolDescriptions: Record<string, string>;
  jsonLdType?: "Organization" | "SoftwareApplication" | "WebApplication" | "Product" | "WebSite";
  jsonLdName?: string;
  jsonLdDescription?: string;
  canonicalUrl?: string;
};

export type ProposalKind = "llms_curation" | "robots_patch" | "mcp_update" | "jsonld_fix";

export type WorkspaceProposal = {
  id: string;
  kind: ProposalKind;
  title: string;
  rationale: string;
  affectedFiles: string[];
  affectedRules: string[];
  baseRevision: number;
  status: "pending" | "applied" | "dismissed" | "stale";
  previewDiff: string;
  projectedScoreDelta: number;
  assumptions: string;
  sensitiveWarning?: string;
  patch: Partial<WorkspaceCuration>;
  createdAt: string;
};

export type AdvisorPublicState = {
  workspaceId: string;
  domain: string;
  originUrl: string;
  isStaging: boolean;
  revision: number;
  observedScore: number;
  observedGrade: Grade;
  projectedScore: number;
  projectedGrade: Grade;
  pillars: Array<{ id: PillarId; title: string; observed: number; projected: number; maxPoints: number }>;
  failingRuleIds: string[];
  curatedUrlCount: number;
  excludedUrlCount: number;
  robotsPolicy: RobotsBotPolicy;
  pendingProposals: WorkspaceProposal[];
  appliedCount: number;
  turnsUsed: number;
  maxTurns: number;
  updatedAt: string;
};
