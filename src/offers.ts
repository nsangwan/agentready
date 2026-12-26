import { strToU8, zipSync } from "fflate";
import { buildProductionKitZip, buildWorkspaceArtifacts } from "./artifacts";
import type { AuditReport, CompiledBundle, ResourceMap, WorkspaceCuration } from "./types";

export const origin = "https://agentready.pistacks.com";
export type Offers = {
  POLAR_FIXPACK_19_CHECKOUT_URL?: string;
  POLAR_FIXPACK_19_PRODUCT_ID?: string;
  POLAR_AGENCY_29_CHECKOUT_URL?: string;
  POLAR_AGENCY_29_PRODUCT_ID?: string;
};

export function productTier(env: Pick<Env, "POLAR_PRODUCT_ID"> & Offers, id: string) {
  const ids = [env.POLAR_PRODUCT_ID, env.POLAR_FIXPACK_19_PRODUCT_ID, env.POLAR_AGENCY_29_PRODUCT_ID];
  if (!id || ids.filter(value => value === id).length !== 1) return null;
  return (["pro", "fix-pack", "agency"] as const)[ids.indexOf(id)];
}

export function fixPack(
  bundle: CompiledBundle,
  context?: { report?: AuditReport; resources?: ResourceMap; curation?: Partial<WorkspaceCuration>; revision?: number },
) {
  let zip: Uint8Array;
  if (context?.report && context?.resources) {
    const artifacts = buildWorkspaceArtifacts({
      report: context.report,
      resources: context.resources,
      bundle,
      curation: context.curation,
      appOrigin: origin,
      revision: context.revision ?? 1,
    });
    zip = buildProductionKitZip(artifacts);
  } else {
    const url = "https://" + bundle.domain + "/";
    const schema = JSON.stringify({ "@context": "https://schema.org", "@type": "WebSite", url, name: bundle.domain }, null, 2);
    zip = zipSync({
      "llms.txt": strToU8(bundle.llmsTxt),
      "robots.txt": strToU8("# Merge with existing rules after reviewing access to private paths.\nUser-agent: GPTBot\nUser-agent: ClaudeBot\nUser-agent: PerplexityBot\nAllow: /\n"),
      ".well-known/mcp/server-card.json": strToU8(bundle.mcpManifestJson),
      ".well-known/mcp.json": strToU8(bundle.mcpManifestJson),
      "json-ld.patch.html": strToU8('<script type="application/ld+json">\n' + schema + '\n</script>\n'),
      "README.md": strToU8(`# ${bundle.domain}\nProjected score from the llms.txt and MCP overlay: ${bundle.beforeScore} → ${bundle.afterScore}/100.\n\nReview the generated content and contact details. Serve llms.txt and .well-known at the site root with public CORS. Merge the optional robots.txt rules only if you intend to allow these crawlers. Merge the JSON-LD snippet into the homepage head. Re-audit after deployment.\n`),
    });
  }
  return new Response(new Uint8Array(zip), { headers: {
    "Content-Type": "application/zip", "Cache-Control": "private, no-store",
    "Content-Disposition": `attachment; filename="${bundle.domain}-fix-pack.zip"`,
  } });
}
