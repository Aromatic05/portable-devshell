import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

import { defineConfig } from "vite";

export default defineConfig({
    base: "./",
    build: {
        assetsInlineLimit: 0,
    },
    plugins: [react()],
    resolve: {
        alias: {
            "@portable-devshell/shared/transport/frame": resolve(
                import.meta.dirname,
                "../shared/src/transport/frame/Protocol.ts",
            ),
            "@portable-devshell/shared/transport/error": resolve(
                import.meta.dirname,
                "../shared/src/transport/Error.ts",
            ),
            "@portable-devshell/shared": resolve(
                import.meta.dirname,
                "../shared/src/index.ts",
            ),
        },
    },
    test: {
        environment: "jsdom",
        setupFiles: ["./test/setup.ts"],
    },
});
