import { parse as parseYaml } from "yaml";
import type { OpenApiOperation } from "./types";

const MAX_SPEC_BYTES = 250 * 1024;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;

export type ParsedOpenApiResult = {
  valid: boolean;
  format: "json" | "yaml" | null;
  version: string | null;
  operations: OpenApiOperation[];
  contactEmail: string | null;
  contactUrl: string | null;
  warning?: string;
};

function sanitizeRecord(val: unknown, depth = 0): unknown {
  if (depth > 8 || val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.slice(0, 100).map((item) => sanitizeRecord(item, depth + 1));
  const out: Record<string, unknown> = Object.create(null);
  let count = 0;
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    if (++count > 250) break;
    out[k] = sanitizeRecord(v, depth + 1);
  }
  return out;
}

export function parseOpenApiDocument(
  rawBody: string,
  contentType = "",
  sourceHint = "",
): ParsedOpenApiResult {
  const empty: ParsedOpenApiResult = {
    valid: false,
    format: null,
    version: null,
    operations: [],
    contactEmail: null,
    contactUrl: null,
  };

  if (!rawBody) return empty;
  const trimmed = rawBody.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return empty;
  if (new TextEncoder().encode(trimmed).byteLength > MAX_SPEC_BYTES) {
    return { ...empty, warning: "OpenAPI document exceeds 250 KB limit." };
  }

  let parsed: unknown = null;
  let format: "json" | "yaml" | null = null;

  const looksJson =
    trimmed.startsWith("{") ||
    contentType.includes("json") ||
    sourceHint.toLowerCase().endsWith(".json");

  if (looksJson && trimmed.startsWith("{")) {
    try {
      parsed = JSON.parse(trimmed);
      format = "json";
    } catch {
      // Fall through to YAML parser in case of JSON-like YAML or comments
    }
  }

  if (!parsed) {
    try {
      parsed = parseYaml(trimmed, {
        maxAliasCount: 25,
        strict: false,
        uniqueKeys: false,
      });
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        format = looksJson && trimmed.startsWith("{") ? "json" : "yaml";
      }
    } catch (err) {
      return {
        ...empty,
        warning: `Failed to parse OpenAPI specification: ${err instanceof Error ? err.message : "invalid syntax"}`,
      };
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return empty;
  }

  const safeDoc = sanitizeRecord(parsed) as Record<string, unknown>;
  const oaVer =
    (typeof safeDoc.openapi === "string" && safeDoc.openapi.trim()) ||
    (typeof safeDoc.swagger === "string" && safeDoc.swagger.trim()) ||
    null;

  if (!oaVer) {
    return empty;
  }

  const operations: OpenApiOperation[] = [];
  const paths = safeDoc.paths;
  if (paths && typeof paths === "object" && !Array.isArray(paths)) {
    for (const [routePath, methodsObj] of Object.entries(paths as Record<string, unknown>)) {
      if (!methodsObj || typeof methodsObj !== "object" || Array.isArray(methodsObj)) continue;
      for (const method of HTTP_METHODS) {
        const op = (methodsObj as Record<string, unknown>)[method];
        if (!op || typeof op !== "object" || Array.isArray(op)) continue;
        const opRec = op as Record<string, unknown>;
        const summary =
          (typeof opRec.summary === "string" && opRec.summary.replace(/\s+/g, " ").trim()) ||
          (typeof opRec.description === "string" && opRec.description.replace(/\s+/g, " ").trim().slice(0, 120)) ||
          (typeof opRec.operationId === "string" && opRec.operationId.trim()) ||
          "";
        operations.push({
          path: routePath,
          method: method.toUpperCase(),
          summary,
        });
        if (operations.length >= 24) break;
      }
      if (operations.length >= 24) break;
    }
  }

  const info = safeDoc.info as Record<string, unknown> | undefined;
  const contact = info?.contact as Record<string, unknown> | undefined;
  const contactEmail = typeof contact?.email === "string" && contact.email.trim() ? contact.email.trim() : null;
  const contactUrl = typeof contact?.url === "string" && /^https?:\/\//i.test(contact.url.trim()) ? contact.url.trim() : null;

  return {
    valid: true,
    format,
    version: oaVer,
    operations,
    contactEmail,
    contactUrl,
  };
}
