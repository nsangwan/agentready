import { Response } from "miniflare";
import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      // Cover SELF.fetch and default fetchers, including background waitUntil tasks.
      miniflare: {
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
