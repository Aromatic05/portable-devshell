# portable-devshell Web Research Extension

Worker-side web research extension (`devshell web` / `devshell.web`) providing:

- **`search`**: deterministic normalized fallback chain (`searxng` -> `brave` -> `exa` -> `ddgs` -> `bing-rss`) with 429 circuit breaker, materializing a real read-only directory Artifact (`index.md`, `meta.json`, `results.json`, `results.md`).
- **`fetch`**: SSRF-hardened HTTP(S) fetcher with redirect tracking, byte/time budgets, HTML Readability + Turndown, PDF page-indexed extraction (`pdfjs-dist`), arXiv HTML/PDF normalization, URL cache, optional `browser.render-extract@1` fallback, and real read-only directory Artifact (`index.md`, `meta.json`, `content.md`, `source/`).
- **`repo`**: DeepWiki primary + GitHub API fallback repository research.

## Secrets

Configure optional API keys in the Control Secret Vault under scope `extension:web`:

```bash
devshell secret slots --extension web
devshell secret set BRAVE_API_KEY --scope extension:web --visibility model-hidden
devshell secret set GITHUB_TOKEN --scope extension:web --visibility model-hidden
```

## Packaging

```bash
pnpm --filter @portable-devshell/web-extension package-product /tmp/web-product
devshell extension install /tmp/web-product/extension
devshell web runtime install <instance> /tmp/web-product/runtime
```
