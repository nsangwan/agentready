export type PillarId = "crawler" | "ssr" | "llms_txt" | "structured" | "mcp";

export type RuleStatus = "pass" | "warn" | "fail";

export type Grade = "A" | "B" | "C" | "D" | "F";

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
};

export type FetchDiagnostic = {
  status: number;
  contentType: string;
  byteLength: number;
  durationMs: number;
  error?: string;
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

export type EntitlementRecord = {
  licenseKeyPrefix: string;
  customerEmail: string;
  domain: string;
  status: "active" | "revoked";
  productId: string;
  updatedAt: string;
};

export type DoResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; status: number; message: string };
