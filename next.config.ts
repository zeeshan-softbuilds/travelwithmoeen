import path from "path";
import { fileURLToPath } from "url";
import type { NextConfig } from "next";

const projectRoot = path.dirname(fileURLToPath(import.meta.url));

const nextConfig: NextConfig = {
  env: {
    API_BASE_URL: process.env.API_BASE_URL ?? "",
  },
  turbopack: {
    root: projectRoot,
  },
  outputFileTracingIncludes: {
    // T-80: the Help page reads the office manual on the server.
    "/office/help": ["./docs/help/office-manual.md", "./public/help/*.png"],
  },
  // T-78 (BR-145, BR-147): the guest PDF page /quote/[code] is served by /api/quote/pdf/[code], which checks the code.
  // A rewrite, not a route that fetches the site again, so a code holding "../" cannot reach another address.
  async rewrites() {
    return [{ source: "/quote/:code", destination: "/api/quote/pdf/:code" }];
  },
};

export default nextConfig;
