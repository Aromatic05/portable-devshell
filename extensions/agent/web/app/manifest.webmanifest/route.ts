import type { MetadataRoute } from "next";
import { PI_WEB_BASE_PATH, withBasePath } from "@/lib/devshell/base-path-shim";

export const dynamic = "force-dynamic";

export function GET() {
  const appName = process.env.PI_WEB_APP_NAME?.trim() || "Pi Web";
  const rootUrl = PI_WEB_BASE_PATH ? `${PI_WEB_BASE_PATH}/` : "/";
  const manifest: MetadataRoute.Manifest = {
    id: rootUrl,
    name: appName,
    short_name: appName,
    description: "Local web interface for the pi coding agent",
    start_url: rootUrl,
    scope: rootUrl,
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#1a1a1a",
    categories: ["developer", "productivity"],
    lang: "en",
    icons: [
      {
        src: withBasePath("/icons/icon-192.png"),
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: withBasePath("/icons/icon-512.png"),
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
    ],
  };

  return Response.json(manifest, {
    headers: { "content-type": "application/manifest+json" },
  });
}
