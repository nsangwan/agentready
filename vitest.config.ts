import { Response } from "miniflare";
import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      // Cover SELF.fetch and default fetchers, including background waitUntil tasks.
      miniflare: {
        bindings: {
          POLAR_FIXPACK_19_PRODUCT_ID: "product_pack",
          POLAR_AGENCY_29_PRODUCT_ID: "product_agency",
        },
        outboundService(request) {
          const ops = new URL(request.url).hostname === "ops.pistacks.com";
          return new Response(null, {
            status: ops ? 202 : 403,
            headers: { "X-Test-Outbound": "intercepted" },
          });
        },
      },
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
});
