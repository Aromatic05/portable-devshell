# Web Research (`devshell web` / `devshell.web`)

`extensions/web` 是 Worker 侧的 Web 研究扩展：Control 扩展仅作为轻量编排层，实际的网络抓取、SSRF 防护、HTML/PDF/arXiv 解析与搜索降级链运行在目标 Worker 的便携 Node Runtime Helper（通过 `assets + worker.process` 投影，与 `extensions/browser` / `extensions/computer` 一致）。

## 核心设计：真实目录型 Artifact

`search` 与 `fetch` 不会把大段网页正文、PDF 全文或冗长搜索结果直接塞进模型上下文，而是在目标 Worker 上原子提交一份**不可变只读真实目录 Artifact**（`<artifacts_dir>/bundles/<artifact-id>/`），工具返回值只包含轻量元数据信封（`artifactId`、`path`、`indexPath`、`contentPath`、`sourcePath`、`outline` / `topResults`）。

模型随后可直接用 `file_read` / `file_grep` / `file_glob` 按需读取真实目录内容（在 `security.mode = "workspace"` 与 OS 沙箱下均已显式只读放行，写入与删除一律拒绝）：

- **`web-fetch` 目录布局**：
  - `index.md`：标题、最终 URL、状态码、解析器、页数与章节大纲
  - `meta.json`：完整结构化元数据（含 `redirects`、`needsBrowser`、`renderedByBrowser`、`cached`）
  - `content.md`：清洗后的 Markdown（PDF 按 `## Page N` 分页索引）
  - `source/original.<ext>`：未改动的原件（如 `.pdf`、`.html`、`.json`）
- **`web-search` 目录布局**：
  - `index.md`：查询、命中后端、排序结果索引
  - `meta.json`：后端尝试链路（`attempts`）与统计信息
  - `results.json`：规范化结构化结果数组
  - `results.md`：完整可读摘要列表
- **`web-repo`**：默认返回紧凑结构化答案与引用链接（DeepWiki 优先，失败自动回退 GitHub API）；内容超出阈值或显式传 `--artifact` / `asArtifact: true` 时自动溢出为目录型 Artifact。

## 接口

### Code Mode（推荐）

```ts
const s = await devshell.web.search({ query: "linux landlock sandbox", limit: 8 });
const f = await devshell.web.fetch({ url: "https://arxiv.org/abs/2301.00001" });
const r = await devshell.web.repo({ repo: "owner/repo", question: "How does routing work?" });
```

### CLI（Native 与 Model 同核）

```bash
# Native CLI（单机或存在默认本机实例时可省略 --instance；选项支持 GNU getopt 风格任意位置）
devshell web search "linux landlock" --limit 8
devshell web fetch https://example.com --instance remote-box
devshell web repo owner/repo "How does routing work?"
devshell web doctor
devshell web status

# Model CLI（自动绑定当前 instance）
devshell web search "linux landlock"
devshell web fetch https://arxiv.org/abs/2301.00001
devshell web repo owner/repo "How does routing work?"
devshell web doctor
```

## 确定性搜索降级链

`web.search` 按确定性顺序尝试后端（无需模型原生 Web Search 能力）：

1. `searxng`（配置了 `SEARXNG_URL` 时）
2. `brave`（配置了 `BRAVE_API_KEY` 时）
3. `exa`（免 Key 公共 MCP 端点 `https://mcp.exa.ai/mcp`，短超时 + HTTP 429 自动熔断冷却）
4. `ddgs`（DuckDuckGo HTML 解析）
5. `bing-rss`（Bing RSS XML 解析）

## Secret 凭据管理

所有可选 API Key 统一由 Control Secret Vault 保管，按 `extension:web` 命名空间隔离，仅在请求时通过内存 IPC 传给 Worker Helper，绝不落盘到 Worker，也绝不进入 `meta.json` / `index.md` 或模型返回：

```bash
devshell secret slots --extension web
devshell secret set BRAVE_API_KEY --scope extension:web --visibility model-hidden
devshell secret set GITHUB_TOKEN --scope extension:web --visibility model-hidden
```

## 可选 Browser 渲染回退

`extensions/web` 通过 `optionalExtensionDependencies: { "browser": "^0.1.0" }` 可选消费 `extensions/browser` 提供的 `browser.render-extract@1` 类型化服务契约：

- 当 `web.fetch` 检测到 JS-shell / 空 SPA 页面（`needsBrowser: true`）且已启用 `browser` 扩展时，自动调用 `browser.render-extract@1.renderExtract` 获取渲染后 DOM，再交回 Worker Helper 解析为标准目录型 Artifact。
- 未安装或禁用 `browser` 时平滑降级，仍正常返回 HTTP 抓取 Artifact 并附带 `needsBrowser: true` 提示。

## SSRF 防护与只读研究子代理

- **SSRF 防护**：Worker Helper 强制拦截非 HTTP(S) 协议、内嵌凭据、本机回环、RFC1918 私网、链路本地与云元数据地址（含 IPv4-mapped IPv6），并在每一次重定向前重新校验解析后的 IP；企业内网主机可通过 `devshell web config set allowPrivateHosts host1,host2` 显式放行。
- **只读 `research` Pi Agent Profile**：`extensions/agent` 内置 `research` 只读 Profile 模板（`readOnly: true`），自动移除写文件、Shell 与终端等变更类工具，降低外部网页间接提示注入风险；用户可在 `~/.pi/agent/agents/research.md` 或项目 `.pi/agents/research.md` 中覆盖 `models` 以指定低成本模型。

## 构建与部署 Worker Runtime

```bash
pnpm --filter @portable-devshell/web-extension package-product /tmp/web-product
# 一步安装：自动识别产品目录中的 extension/ 与 runtime/，并默认安装到本机/默认实例
devshell extension install /tmp/web-product
```

若存在多台同架构实例，首次调用时会自动从 Control 已缓存的 runtime generation 按需投影；如需手动指定实例或跳过自动安装 runtime，可使用 `--instance <name>` / `--no-runtime` 或 `devshell web runtime install [instance] <runtime-directory>`。
