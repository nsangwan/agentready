import { Unzip, UnzipInflate } from "fflate";
import { parseOpenApiDocument } from "./openapi";
import type { AuditReport, FetchedResource, ResourceMap } from "./types";
import { evaluateDomainResources, fetchDomainResources, normalizeAndValidateDomain } from "./verifier";

export const MAX_UPLOAD_BODY_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_UPLOAD_FILES = 10;
export const MAX_UPLOAD_FILE_BYTES = 250 * 1024; // 250 KB
export const MAX_ZIP_ENTRIES = 32;
export const MAX_ZIP_RATIO = 20;
const ZIP_CHUNK_BYTES = 32 * 1024;

export const ALLOWED_TARGET_PATHS = [
  "/",
  "/robots.txt",
  "/sitemap.xml",
  "/llms.txt",
  "/llms-full.txt",
  "/openapi.json",
  "/openapi.yaml",
  "/.well-known/mcp.json",
  "/.well-known/mcp/server-card.json",
  "/.well-known/agent.json",
  "/.well-known/security.txt",
] as const;

export type AllowedTargetPath = (typeof ALLOWED_TARGET_PATHS)[number];

export type UploadedFileRecord = {
  filename: string;
  targetPath: AllowedTargetPath;
  contentType: string;
  body: string;
  byteLength: number;
  confidence: "high" | "medium" | "low";
  overridden?: boolean;
};

export type UploadClassificationReport = {
  ok: true;
  domain: string;
  originUrl: string;
  isStaging: boolean;
  mergedWithLive: boolean;
  report: AuditReport;
  resources: ResourceMap;
  uploadedFiles: Array<{
    filename: string;
    targetPath: AllowedTargetPath;
    byteLength: number;
    confidence: "high" | "medium" | "low";
  }>;
  warnings: string[];
};

export type UploadError = {
  ok: false;
  status: number;
  error: string;
};

function readU16(buf: Uint8Array, off: number): number {
  return buf[off] | (buf[off + 1] << 8);
}

function readU32(buf: Uint8Array, off: number): number {
  return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

function sanitizeZipPath(rawName: string): { ok: true; normalized: string } | { ok: false; error: string } {
  if (!rawName || rawName.includes("\0")) {
    return { ok: false, error: "Archive contains invalid NUL filename." };
  }
  if (rawName.startsWith("/") || rawName.startsWith("\\")) {
    return { ok: false, error: `Archive entry "${rawName}" uses an absolute path.` };
  }
  const normalized = rawName.replace(/\\/g, "/");
  if (!normalized || normalized.endsWith("/")) {
    return { ok: true, normalized: "" }; // directory entry
  }
  if (/^[a-zA-Z]:/.test(normalized)) {
    return { ok: false, error: `Archive entry "${rawName}" uses a drive-letter path.` };
  }
  const segs = normalized.split("/");
  for (const seg of segs) {
    if (seg === ".." || seg === ".") {
      return { ok: false, error: `Archive entry "${rawName}" contains unsafe path traversal.` };
    }
  }
  if (normalized.toLowerCase().endsWith(".zip")) {
    return { ok: false, error: `Nested archive "${rawName}" is not permitted.` };
  }
  return { ok: true, normalized };
}

type ValidatedZipMeta = {
  entryCount: number;
  entries: Map<string, { compSize: number; uncompSize: number; method: number }>;
};

/**
 * Validates ZIP End-of-Central-Directory, Central Directory headers, and Local File headers
 * BEFORE any decompression occurs, returning reconciled per-entry metadata.
 */
function prevalidateZipHeaders(bytes: Uint8Array): { ok: true; meta: ValidatedZipMeta } | { ok: false; error: string } {
  if (bytes.byteLength < 22 || bytes.byteLength > MAX_UPLOAD_BODY_BYTES) {
    return { ok: false, error: "ZIP archive is empty or exceeds 2 MB limit." };
  }

  const minOffset = Math.max(0, bytes.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (readU32(bytes, i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    return { ok: false, error: "Invalid ZIP archive: missing End-of-Central-Directory record." };
  }

  const totalEntries = readU16(bytes, eocdOffset + 10);
  const cdSize = readU32(bytes, eocdOffset + 12);
  const cdOffset = readU32(bytes, eocdOffset + 16);

  if (totalEntries > MAX_ZIP_ENTRIES) {
    return { ok: false, error: `ZIP archive contains ${totalEntries} entries (max ${MAX_ZIP_ENTRIES}).` };
  }
  if (cdOffset + cdSize > eocdOffset) {
    return { ok: false, error: "Corrupted ZIP archive: central directory out of bounds." };
  }

  const decoder = new TextDecoder("utf-8");
  let pos = cdOffset;
  let totalDeclaredUncompressed = 0;
  const entries = new Map<string, { compSize: number; uncompSize: number; method: number }>();

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdOffset + cdSize || readU32(bytes, pos) !== 0x02014b50) {
      return { ok: false, error: "Corrupted ZIP central directory header." };
    }
    const flags = readU16(bytes, pos + 8);
    const method = readU16(bytes, pos + 10);
    const compSize = readU32(bytes, pos + 20);
    const uncompSize = readU32(bytes, pos + 24);
    const nameLen = readU16(bytes, pos + 28);
    const extraLen = readU16(bytes, pos + 30);
    const commentLen = readU16(bytes, pos + 32);
    const externalAttr = readU32(bytes, pos + 38);
    const localHeaderOffset = readU32(bytes, pos + 42);

    if ((flags & 1) !== 0) {
      return { ok: false, error: "Encrypted ZIP entries are not supported." };
    }
    if (method !== 0 && method !== 8) {
      return { ok: false, error: `Unsupported ZIP compression method (${method}); only Store and Deflate are allowed.` };
    }
    if (((externalAttr >>> 16) & 0o170000) === 0o120000) {
      return { ok: false, error: "Symbolic links inside ZIP archives are rejected." };
    }

    const nameEnd = pos + 46 + nameLen;
    if (nameEnd > cdOffset + cdSize) {
      return { ok: false, error: "Corrupted ZIP entry filename." };
    }
    const rawName = decoder.decode(bytes.subarray(pos + 46, nameEnd));
    const safePath = sanitizeZipPath(rawName);
    if (!safePath.ok) return safePath;

    if (safePath.normalized) {
      const lowerNorm = safePath.normalized.toLowerCase();
      if (entries.has(lowerNorm)) {
        return { ok: false, error: `Duplicate archive entry "${safePath.normalized}" is not allowed.` };
      }
      if (uncompSize > MAX_UPLOAD_FILE_BYTES) {
        return { ok: false, error: `Archive entry "${safePath.normalized}" exceeds 250 KB limit.` };
      }
      if (compSize > 0 && uncompSize / compSize > MAX_ZIP_RATIO) {
        return { ok: false, error: `Archive entry "${safePath.normalized}" exceeds maximum compression ratio (${MAX_ZIP_RATIO}x).` };
      }
      totalDeclaredUncompressed += uncompSize;
      if (totalDeclaredUncompressed > MAX_UPLOAD_BODY_BYTES) {
        return { ok: false, error: "Total uncompressed archive size exceeds 2 MB limit." };
      }
      entries.set(lowerNorm, { compSize, uncompSize, method });
    }

    // Reconcile local file header (signature, flags, method, filename, sizes) with central directory
    if (localHeaderOffset + 30 > cdOffset || readU32(bytes, localHeaderOffset) !== 0x04034b50) {
      return { ok: false, error: "Corrupted ZIP local file header." };
    }
    const localFlags = readU16(bytes, localHeaderOffset + 6);
    const localMethod = readU16(bytes, localHeaderOffset + 8);
    const localCompSize = readU32(bytes, localHeaderOffset + 18);
    const localUncompSize = readU32(bytes, localHeaderOffset + 22);
    const localNameLen = readU16(bytes, localHeaderOffset + 26);
    if ((localFlags & 1) !== 0) {
      return { ok: false, error: "Encrypted ZIP local header rejected." };
    }
    if (localMethod !== method) {
      return { ok: false, error: "ZIP local header compression method does not match central directory." };
    }
    if (localHeaderOffset + 30 + localNameLen > cdOffset) {
      return { ok: false, error: "Corrupted ZIP local header filename." };
    }
    const localRawName = decoder.decode(bytes.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + localNameLen));
    if (localRawName !== rawName) {
      return { ok: false, error: "ZIP local header filename does not match central directory." };
    }
    if ((localFlags & 8) === 0 && (localCompSize !== compSize || localUncompSize !== uncompSize)) {
      return { ok: false, error: "ZIP local header sizes do not match central directory." };
    }

    pos = nameEnd + extraLen + commentLen;
  }

  return { ok: true, meta: { entryCount: totalEntries, entries } };
}

export function extractZipSafely(
  bytes: Uint8Array,
  remainingCumulativeBudget: number = MAX_UPLOAD_BODY_BYTES,
): { ok: true; files: Array<{ name: string; content: string; byteLength: number }> } | { ok: false; error: string } {
  const precheck = prevalidateZipHeaders(bytes);
  if (!precheck.ok) return precheck;

  const extracted: Array<{ name: string; content: string; byteLength: number }> = [];
  const seenExtracted = new Set<string>();
  let seenEntriesCount = 0;
  let totalExpanded = 0;
  let abortError: string | null = null;
  const decoder = new TextDecoder("utf-8");

  const unzipper = new Unzip((file) => {
    if (abortError) return;
    seenEntriesCount++;
    if (seenEntriesCount > MAX_ZIP_ENTRIES) {
      abortError = `ZIP archive exceeded maximum ${MAX_ZIP_ENTRIES} entries during extraction.`;
      return;
    }
    const safePath = sanitizeZipPath(file.name);
    if (!safePath.ok) {
      abortError = safePath.error;
      return;
    }
    if (!safePath.normalized) return;
    if (safePath.normalized.startsWith("__MACOSX/") || safePath.normalized.endsWith("/.DS_Store") || safePath.normalized === ".DS_Store") {
      return;
    }

    const lowerNorm = safePath.normalized.toLowerCase();
    if (seenExtracted.has(lowerNorm)) {
      abortError = `Duplicate entry "${safePath.normalized}" encountered during extraction.`;
      return;
    }
    const cdEntry = precheck.meta.entries.get(lowerNorm);
    if (!cdEntry) {
      abortError = `Archive entry "${safePath.normalized}" not present in central directory.`;
      return;
    }
    seenExtracted.add(lowerNorm);

    const chunks: Uint8Array[] = [];
    let fileBytes = 0;

    file.ondata = (err, data, final) => {
      if (abortError) return;
      if (err) {
        abortError = `Failed to decompress "${safePath.normalized}": ${err.message}`;
        return;
      }
      if (data && data.byteLength > 0) {
        fileBytes += data.byteLength;
        totalExpanded += data.byteLength;
        if (fileBytes > MAX_UPLOAD_FILE_BYTES) {
          abortError = `Decompressed entry "${safePath.normalized}" exceeded 250 KB limit.`;
          return;
        }
        if (totalExpanded > remainingCumulativeBudget) {
          abortError = "Cumulative decompressed ZIP size exceeded 2 MB limit.";
          return;
        }
        if (cdEntry.compSize > 0 && fileBytes / cdEntry.compSize > MAX_ZIP_RATIO) {
          abortError = `Entry "${safePath.normalized}" exceeded ${MAX_ZIP_RATIO}x compression ratio.`;
          return;
        }
        chunks.push(data);
      }
      if (final) {
        const merged = new Uint8Array(fileBytes);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        extracted.push({
          name: safePath.normalized,
          content: decoder.decode(merged),
          byteLength: fileBytes,
        });
      }
    };
    file.start();
  });
  unzipper.register(UnzipInflate);

  for (let offset = 0; offset < bytes.byteLength; offset += ZIP_CHUNK_BYTES) {
    if (abortError) break;
    const end = Math.min(bytes.byteLength, offset + ZIP_CHUNK_BYTES);
    const isFinal = end === bytes.byteLength;
    try {
      unzipper.push(bytes.subarray(offset, end), isFinal);
    } catch (err) {
      return { ok: false, error: `ZIP decompression failed: ${err instanceof Error ? err.message : "invalid archive"}` };
    }
  }

  if (abortError) {
    return { ok: false, error: abortError };
  }

  return { ok: true, files: extracted };
}

export function classifyUploadedFile(
  filename: string,
  content: string,
  overridePath?: string,
): { targetPath: AllowedTargetPath | null; contentType: string; confidence: "high" | "medium" | "low" } {
  const mimeFor = (target: AllowedTargetPath): string => {
    switch (target) {
      case "/":
        return "text/html; charset=utf-8";
      case "/robots.txt":
      case "/.well-known/security.txt":
        return "text/plain; charset=utf-8";
      case "/sitemap.xml":
        return "application/xml; charset=utf-8";
      case "/llms.txt":
      case "/llms-full.txt":
        return "text/markdown; charset=utf-8";
      case "/openapi.yaml":
        return "application/yaml; charset=utf-8";
      default:
        return "application/json; charset=utf-8";
    }
  };

  if (overridePath && (ALLOWED_TARGET_PATHS as readonly string[]).includes(overridePath)) {
    const target = overridePath as AllowedTargetPath;
    return { targetPath: target, contentType: mimeFor(target), confidence: "high" };
  }

  const base = filename.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
  const fullLower = filename.replace(/\\/g, "/").toLowerCase();
  const sample = content.replace(/^\uFEFF/, "").trimStart().slice(0, 1024);

  if (base === "robots.txt" || base.endsWith("-robots.txt") || base.endsWith("_robots.txt")) {
    return { targetPath: "/robots.txt", contentType: mimeFor("/robots.txt"), confidence: "high" };
  }
  if (base === "llms-full.txt" || base.endsWith("llms-full.md")) {
    return { targetPath: "/llms-full.txt", contentType: mimeFor("/llms-full.txt"), confidence: "high" };
  }
  if (base === "llms.txt" || base.endsWith("-llms.txt")) {
    return { targetPath: "/llms.txt", contentType: mimeFor("/llms.txt"), confidence: "high" };
  }
  if (base === "server-card.json" || fullLower.includes("mcp/server-card.json")) {
    return { targetPath: "/.well-known/mcp/server-card.json", contentType: mimeFor("/.well-known/mcp/server-card.json"), confidence: "high" };
  }
  if (base === "mcp.json" || fullLower.includes(".well-known/mcp.json")) {
    return { targetPath: "/.well-known/mcp.json", contentType: mimeFor("/.well-known/mcp.json"), confidence: "high" };
  }
  if (base === "agent.json" || fullLower.includes(".well-known/agent.json")) {
    return { targetPath: "/.well-known/agent.json", contentType: mimeFor("/.well-known/agent.json"), confidence: "high" };
  }
  if (base === "security.txt") {
    return { targetPath: "/.well-known/security.txt", contentType: mimeFor("/.well-known/security.txt"), confidence: "high" };
  }
  if (base.includes("sitemap") && base.endsWith(".xml")) {
    return { targetPath: "/sitemap.xml", contentType: mimeFor("/sitemap.xml"), confidence: "high" };
  }
  if (base.endsWith(".yaml") || base.endsWith(".yml")) {
    const parsed = parseOpenApiDocument(content, "application/yaml", base);
    if (parsed.valid) {
      return { targetPath: "/openapi.yaml", contentType: mimeFor("/openapi.yaml"), confidence: "high" };
    }
  }
  if (base.includes("openapi") || base.includes("swagger")) {
    const target: AllowedTargetPath = base.endsWith(".json") ? "/openapi.json" : "/openapi.yaml";
    return { targetPath: target, contentType: mimeFor(target), confidence: "high" };
  }
  if (base === "index.html" || base === "index.htm" || base.endsWith(".html") || base.endsWith(".htm")) {
    return { targetPath: "/", contentType: mimeFor("/"), confidence: base === "index.html" ? "high" : "medium" };
  }

  // Content sniffing fallback
  if (/^<!doctype html|^<html\b/i.test(sample)) {
    return { targetPath: "/", contentType: mimeFor("/"), confidence: "medium" };
  }
  if (/<(?:[a-z0-9_-]+:)?(?:urlset|sitemapindex)\b/i.test(sample)) {
    return { targetPath: "/sitemap.xml", contentType: mimeFor("/sitemap.xml"), confidence: "medium" };
  }
  if (/^user-agent\s*:/im.test(sample) && /(?:allow|disallow|sitemap)\s*:/im.test(sample)) {
    return { targetPath: "/robots.txt", contentType: mimeFor("/robots.txt"), confidence: "medium" };
  }
  if (/^contact\s*:\s*(?:mailto:|https?:)/im.test(sample)) {
    return { targetPath: "/.well-known/security.txt", contentType: mimeFor("/.well-known/security.txt"), confidence: "medium" };
  }
  if (sample.startsWith("{")) {
    const oa = parseOpenApiDocument(content, "application/json", base);
    if (oa.valid) {
      return { targetPath: "/openapi.json", contentType: mimeFor("/openapi.json"), confidence: "medium" };
    }
    if (/"(?:mcpEndpoint|remotes|serverInfo|protocolVersion)"/.test(sample)) {
      return { targetPath: "/.well-known/mcp.json", contentType: mimeFor("/.well-known/mcp.json"), confidence: "medium" };
    }
  }
  if (/^#\s+\S+/m.test(sample) && /^>\s+\S+/m.test(sample)) {
    return { targetPath: "/llms.txt", contentType: mimeFor("/llms.txt"), confidence: "low" };
  }

  return { targetPath: null, contentType: "application/octet-stream", confidence: "low" };
}

export async function evaluateStagingUpload(options: {
  domainInput?: string;
  mergeWithLive?: boolean;
  rawFiles: Array<{ name: string; bytes: Uint8Array; overridePath?: string }>;
  fetcher?: typeof fetch;
  now?: string;
}): Promise<UploadClassificationReport | UploadError> {
  const { mergeWithLive = false, rawFiles, fetcher = fetch } = options;
  const warnings: string[] = [];

  if (!rawFiles.length) {
    return { ok: false, status: 400, error: "Upload at least one file (robots.txt, sitemap.xml, llms.txt, openapi.yaml/json, index.html, or a .zip bundle)." };
  }

  let domain = "staging-preview.local";
  let originUrl = "https://staging-preview.local";
  let isStaging = true;

  if (options.domainInput && options.domainInput.trim()) {
    const validated = normalizeAndValidateDomain(options.domainInput.trim());
    if (!validated.ok) {
      return { ok: false, status: 400, error: validated.error };
    }
    domain = validated.domain;
    originUrl = validated.originUrl;
  } else if (mergeWithLive) {
    return { ok: false, status: 400, error: "Enter a valid public domain when merging uploaded files with a live site audit." };
  }

  const decoder = new TextDecoder("utf-8");
  const expandedInputs: Array<{ name: string; content: string; byteLength: number; overridePath?: string }> = [];
  let cumulativeBytes = 0;

  for (const rf of rawFiles) {
    if (rf.name.toLowerCase().endsWith(".zip")) {
      const unzipped = extractZipSafely(rf.bytes, Math.max(0, MAX_UPLOAD_BODY_BYTES - cumulativeBytes));
      if (!unzipped.ok) {
        return { ok: false, status: 400, error: unzipped.error };
      }
      for (const entry of unzipped.files) {
        cumulativeBytes += entry.byteLength;
        if (cumulativeBytes > MAX_UPLOAD_BODY_BYTES) {
          return { ok: false, status: 413, error: "Total uploaded content exceeds 2 MB limit." };
        }
        expandedInputs.push(entry);
      }
      continue;
    }

    if (rf.bytes.byteLength > MAX_UPLOAD_FILE_BYTES) {
      return { ok: false, status: 413, error: `File "${rf.name}" exceeds the 250 KB per-file limit.` };
    }
    cumulativeBytes += rf.bytes.byteLength;
    if (cumulativeBytes > MAX_UPLOAD_BODY_BYTES) {
      return { ok: false, status: 413, error: "Total uploaded content exceeds 2 MB limit." };
    }
    expandedInputs.push({
      name: rf.name,
      content: decoder.decode(rf.bytes),
      byteLength: rf.bytes.byteLength,
      overridePath: rf.overridePath,
    });
  }

  const fileMap = new Map<AllowedTargetPath, UploadedFileRecord>();

  for (const item of expandedInputs) {
    if (fileMap.size >= MAX_UPLOAD_FILES) {
      warnings.push(`Ignored "${item.name}" because the maximum of ${MAX_UPLOAD_FILES} files was reached.`);
      continue;
    }
    const classified = classifyUploadedFile(item.name, item.content, item.overridePath);
    if (!classified.targetPath) {
      warnings.push(`Skipped unrecognized file "${item.name}". Use the file type override if this is a site artifact.`);
      continue;
    }
    if (fileMap.has(classified.targetPath)) {
      warnings.push(`Duplicate target "${classified.targetPath}" from "${item.name}" replaced earlier upload.`);
    }
    fileMap.set(classified.targetPath, {
      filename: item.name,
      targetPath: classified.targetPath,
      contentType: classified.contentType,
      body: item.content,
      byteLength: item.byteLength,
      confidence: classified.confidence,
      overridden: Boolean(item.overridePath),
    });
  }

  if (fileMap.size === 0) {
    return {
      ok: false,
      status: 400,
      error: "No recognized web readiness files found. Supported: index.html, robots.txt, sitemap.xml, llms.txt, llms-full.txt, openapi.json/yaml, mcp.json, server-card.json, security.txt.",
    };
  }

  let resources: ResourceMap = {};
  if (mergeWithLive) {
    resources = await fetchDomainResources(originUrl, fetcher);
    isStaging = true; // Merged staging audits remain private!
  }

  // Invalidate superseded live discovery resources when staging overlays replace their parent
  if (fileMap.has("/sitemap.xml")) {
    for (const k of Object.keys(resources)) {
      if (k.startsWith("/sitemap.xml#child-")) delete resources[k];
    }
  }
  if (fileMap.has("/openapi.json") || fileMap.has("/openapi.yaml")) {
    delete resources["/openapi.json"];
    delete resources["/openapi.yaml"];
    delete resources["/swagger.yaml"];
  }

  for (const [targetPath, rec] of fileMap.entries()) {
    const res: FetchedResource = {
      path: targetPath,
      url: `${originUrl}${targetPath}`,
      finalUrl: `${originUrl}${targetPath}`,
      ok: true,
      status: 200,
      contentType: rec.contentType,
      corsOrigin: null, // Local files cannot establish live HTTP CORS headers
      body: rec.body,
      byteLength: rec.byteLength,
      truncated: false,
      durationMs: 0,
      classification: "uploaded",
      confidence: rec.confidence,
      diagnosticEvidence: `Uploaded local file "${rec.filename}" (${rec.byteLength} bytes).`,
      provenance: "uploaded",
    };
    resources[targetPath] = res;
  }

  const report = evaluateDomainResources(
    domain,
    originUrl,
    resources,
    options.now ?? new Date().toISOString(),
  );

  return {
    ok: true,
    domain,
    originUrl,
    isStaging,
    mergedWithLive: mergeWithLive,
    report,
    resources,
    uploadedFiles: [...fileMap.values()].map((f) => ({
      filename: f.filename,
      targetPath: f.targetPath,
      byteLength: f.byteLength,
      confidence: f.confidence,
    })),
    warnings,
  };
}
