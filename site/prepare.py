"""Stage portable-devshell Markdown documentation for Formlight Folio."""

import argparse
import json
import os
import posixpath
import re
import shutil
from pathlib import Path

UPSTREAM_REPO = "https://github.com/Aromatic05/portable-devshell"

# Curated user-facing documents shown in the homepage feed, categories, tags, and RSS.
ARTICLE_METADATA = {
    "README.md": {
        "title": "portable-devshell 项目总览",
        "description": "了解 portable-devshell 的核心能力、3 分钟快速开始、客户端 MCP URL 选型与安全默认红线。",
        "category": ["入门"],
        "tags": ["快速开始", "总览", "MCP"],
        "star": False,
    },
    "docs/getting-started/quickstart.md": {
        "title": "快速开始",
        "description": "使用 devshell init 预设完成首次初始化、启动 local-pc 实例、执行 devshell doctor 自检并打开 TUI。",
        "category": ["入门"],
        "tags": ["快速开始", "CLI", "TUI"],
        "star": False,
    },
    "docs/getting-started/installation.md": {
        "title": "安装与升级",
        "description": "Linux、macOS 与 Windows 的 Release 一键安装、SHA-256 校验、源码构建、升级与卸载指南。",
        "category": ["入门"],
        "tags": ["安装", "Release", "升级"],
        "star": False,
    },
    "docs/getting-started/clients.md": {
        "title": "客户端接入",
        "description": "Claude Code、Cursor、Codex、Gemini Web、ChatGPT 与 agy 的 MCP Endpoint 选型与复制即用配置。",
        "category": ["入门"],
        "tags": ["MCP", "客户端", "Claude Code", "Cursor", "ChatGPT"],
        "star": True,
    },
    "docs/getting-started/agent.md": {
        "title": "Agent 接入",
        "description": "通过 Agent Extension 启用 Pi 1.9.0 原生工具投影、内置 MD3 pi-web、Code Mode 与免 HTTP/OAuth 的本地 MCP Shim。",
        "category": ["入门"],
        "tags": ["Agent", "pi-web", "MCP Shim", "Code Mode"],
        "star": False,
    },
    "docs/concepts/architecture.md": {
        "title": "系统架构",
        "description": "深入理解 TypeScript Control Daemon、Rust devshell-worker、Provider 路由与扩展体系边界。",
        "category": ["核心概念"],
        "tags": ["架构", "Control", "Worker"],
        "star": True,
    },
    "docs/concepts/object-capability.md": {
        "title": "Object-Capability 与空间投影",
        "description": "理解统一对象树、EffectiveSpace 空间隔离、无信息泄漏、RevocationLease 与 install = trust 模型。",
        "category": ["核心概念"],
        "tags": ["Object-Capability", "权限", "架构"],
        "star": True,
    },
    "docs/concepts/security-model.md": {
        "title": "分层安全与信任模型",
        "description": "拆解认证通道、ObjectCore 空间隔离、ToolCall 审批脱敏与 OS 进程沙箱四层纵深防护体系。",
        "category": ["核心概念"],
        "tags": ["安全", "权限", "沙箱", "架构"],
        "star": False,
    },
    "docs/concepts/process-and-runtime.md": {
        "title": "进程托管、终端与长任务模型",
        "description": "了解自研 Rust Process Host、Pipe/PTY 统一四原语、增量游标、180 秒 Durable Wait 与人机接管。",
        "category": ["核心概念"],
        "tags": ["终端", "PTY", "架构"],
        "star": False,
    },
    "docs/concepts/network-and-transport.md": {
        "title": "网络拓扑、Provider 与传输协议",
        "description": "梳理五种 Provider、Protobuf Envelope、统一 [network] TLS、Reverse 直连升级与 WebRTC 穿透。",
        "category": ["核心概念"],
        "tags": ["网络", "Reverse", "传输协议"],
        "star": False,
    },
    "docs/tools/code.md": {
        "title": "Code Mode",
        "description": "基于 QuickJS-NG 的 devshell code 与 code_eval，用一段 JavaScript 组合多次工具调用降低延迟与上下文开销。",
        "category": ["核心工具"],
        "tags": ["Code Mode", "QuickJS", "MCP 工具"],
        "star": True,
    },
    "docs/operations/security.md": {
        "title": "安全、审批与 OS 沙箱",
        "description": "配置独立工具审批、Workspace 边界、跨机 ACL、加密 Secret Vault 与 Linux Landlock / macOS Seatbelt 沙箱。",
        "category": ["运维与安全"],
        "tags": ["安全", "审批", "沙箱", "Secret Vault"],
        "star": True,
    },
    "docs/operations/troubleshooting.md": {
        "title": "故障排查指南",
        "description": "利用 devshell doctor 进行离线/在线分层诊断，快速定位 Worker、MCP、OAuth、沙箱与扩展常见问题。",
        "category": ["运维与安全"],
        "tags": ["排错", "doctor", "诊断"],
        "star": False,
    },
    "docs/tools/process.md": {
        "title": "进程与终端工具",
        "description": "自研 Pipe / PTY 进程托管、180 秒自动转后台持久终端、WebUI / TUI 人机接管与 durable Wait。",
        "category": ["核心工具"],
        "tags": ["终端", "PTY", "长任务"],
        "star": True,
    },
    "docs/tools/file.md": {
        "title": "文件读取与编辑",
        "description": "使用 file_read、file_edit、file_glob 与 file_grep 进行源码阅读、多模态读取（图片 / PDF / .ipynb）、搜索与有序补丁编辑。",
        "category": ["核心工具"],
        "tags": ["文件工具", "多模态", "补丁", "搜索"],
        "star": False,
    },
    "docs/tools/browser.md": {
        "title": "Browser Use",
        "description": "按需启用真实 Chrome / Edge 或无头 Chromium 控制，支持实时 Screencast 与 WebUI 人工接管。",
        "category": ["核心工具"],
        "tags": ["Browser Use", "Chromium", "扩展"],
        "star": False,
    },
    "docs/tools/computer.md": {
        "title": "Computer Use",
        "description": "跨平台图形桌面操作（Linux X11/Wayland 含 niri、macOS ScreenCaptureKit、Windows），无障碍树优先加截屏回退。",
        "category": ["核心工具"],
        "tags": ["Computer Use", "桌面自动化", "扩展"],
        "star": False,
    },
    "docs/tools/web.md": {
        "title": "Web Research",
        "description": "Worker 侧网络抓取、SSRF 防护、多级搜索降级链、HTML/PDF/arXiv 解析与目录型 Artifact 落盘。",
        "category": ["核心工具"],
        "tags": ["Web Research", "Artifact", "扩展"],
        "star": False,
    },
    "docs/tools/artifacts.md": {
        "title": "Artifact 分享与传输",
        "description": "文件与目录级只读 Artifact、图片预览、受控分享链接与跨实例安全传输。",
        "category": ["核心工具"],
        "tags": ["Artifact", "文件工具"],
        "star": False,
    },
    "docs/tools/skills.md": {
        "title": "Agent Skills",
        "description": "分层 Skills 目录结构、跨机同步机制与按需加载策略。",
        "category": ["核心工具"],
        "tags": ["Skills", "Agent"],
        "star": False,
    },
    "docs/tools/debug.md": {
        "title": "运行时 Debug Patch",
        "description": "仅限本机所有者的可回滚运行时调试补丁机制与安全约束。",
        "category": ["核心工具"],
        "tags": ["调试", "运行时"],
        "star": False,
    },
    "docs/operations/control-plane.md": {
        "title": "Control 管理面",
        "description": "通过 CLI、全屏 TUI 与 WebUI 管理多实例状态、实时监控、审计日志与人工审批。",
        "category": ["运维与安全"],
        "tags": ["Control", "TUI", "WebUI"],
        "star": False,
    },
    "docs/operations/configuration.md": {
        "title": "配置与运行目录",
        "description": "详解 config.toml、instances/*.toml、运行目录布局与各类 Worker 目标配置。",
        "category": ["运维与安全"],
        "tags": ["配置", "TOML", "Worker"],
        "star": True,
    },
    "docs/operations/oauth.md": {
        "title": "OAuth 与公网暴露",
        "description": "配置 OAuth2（CIMD）、一次性审批码与反向代理要求，安全对外暴露 MCP 端点。",
        "category": ["运维与安全"],
        "tags": ["OAuth2", "公网接入", "安全"],
        "star": False,
    },
    "docs/operations/chatgpt-tunnels.md": {
        "title": "公网隧道示例",
        "description": "结合 Cloudflare Tunnel、Nginx 与 FRP 安全发布本地 Control 端点，适配 ChatGPT 与远程客户端。",
        "category": ["运维与安全"],
        "tags": ["Cloudflare Tunnel", "Nginx", "FRP", "ChatGPT"],
        "star": False,
    },
    "docs/operations/reverse-connections.md": {
        "title": "反向 Worker 连接协议",
        "description": "NAT 后设备的反向注册、多设备邀请、入口迁移、原生用户服务、单端口 TLS 复用与局域网直连升级。",
        "category": ["运维与安全"],
        "tags": ["Reverse Worker", "Peer 路由", "网络"],
        "star": False,
    },
    "docs/operations/android.md": {
        "title": "Android 客户端与本地 Arch 运行环境",
        "description": "分架构 APK 安装与应用内更新、二维码配对（devshell mobile）、原生终端接管、轻量 Worker 与本地 Arch Linux（Root 容器 / 无 Root PRoot）。",
        "category": ["运维与安全"],
        "tags": ["Android", "移动端", "PRoot", "Arch Linux"],
        "star": False,
    },
    "docs/operations/windows.md": {
        "title": "Windows 平台说明",
        "description": "Windows 客户端与 Worker 能力边界、原生 PTY 托管及 WSL2 沙箱协作说明。",
        "category": ["运维与安全"],
        "tags": ["Windows", "WSL2"],
        "star": False,
    },
    "docs/concepts/mcp.md": {
        "title": "MCP 协议与路由",
        "description": "对比 stateless、explicit、OpenAI 与 agy-session 等 Endpoint 模式、工具目录、认证与长调用保活。",
        "category": ["核心概念"],
        "tags": ["MCP", "协议", "Endpoint"],
        "star": False,
    },
    "docs/concepts/context.md": {
        "title": "Context",
        "description": "会话上下文绑定、跨实例附着（environ_remote）、环境变量投影与生命周期管理。",
        "category": ["核心概念"],
        "tags": ["Context", "架构"],
        "star": False,
    },
    "docs/concepts/workspace.md": {
        "title": "Workspace",
        "description": "围绕工作区组织的 MCP App、Goal、Agent Memory、durable Wait 与审批协作模型。",
        "category": ["核心概念"],
        "tags": ["Workspace", "MCP", "协作"],
        "star": False,
    },
    "docs/concepts/extensions.md": {
        "title": "Extension ABI 与扩展体系",
        "description": "扩展安装与隔离模型、依赖 DAG、capability.objects 统一投影、objects 跨扩展调用与 ABI 约束。",
        "category": ["核心概念"],
        "tags": ["扩展", "ABI", "架构"],
        "star": False,
    },
    "docs/releases/v1.3.0.md": {
        "title": "portable-devshell v1.3.0",
        "description": "查看 v1.3.0 的 Android 客户端、多模态文件读取、pi-web 与远程 Worker 更新。",
        "category": ["版本与开发"],
        "tags": ["Release", "v1.3.0"],
        "star": False,
    },
    "docs/development/README.md": {
        "title": "开发、架构设计与验收归档",
        "description": "面向维护者与贡献者的核心协议规范、设计方案、门禁测试矩阵与历史版本归档入口。",
        "category": ["版本与开发"],
        "tags": ["开发", "架构", "验收"],
        "star": False,
    },
}

PAGE_DESCRIPTIONS = {
    "docs/README.md": "portable-devshell 全量用户指南、核心工具、安全运维、概念参考与开发归档索引。",
    "README.en.md": "English overview, quick start, client MCP endpoint selection, and security baseline for portable-devshell.",
    "CONTRIBUTING.md": "开发环境搭建、代码规范、静态检查与 Pull Request 提交流程。",
    "SECURITY.md": "安全漏洞披露渠道与响应流程。",
    "docs/tools/tmux.md": "旧版 tmux 工具兼容参考（现代持久终端已由内置 Pipe/PTY 托管取代）。",
}

README_ASCII_ARCH = """```text
AI Clients (MCP / Agent) · CLI · TUI · WebUI
                    │
                    ▼
        TypeScript Control Daemon
  (配置 · 审批 · 审计 · OAuth2 · Secret Vault · 路由)
                    │
        ┌───────────┼───────────┬───────────┐
        ▼           ▼           ▼           ▼
      local        ssh     docker/podman  reverse (LAN 直连 / Peer 路由)
        └───────────┴───────────┴───────────┘
                    ▼
         Rust devshell-worker Daemon
    (自研 PTY / Pipe · 文件 · 沙箱 · 扩展能力)
```"""

README_MERMAID_ARCH = """```mermaid
flowchart TD
    Clients["AI Clients (MCP / Agent) · CLI · TUI · WebUI"] --> Control["TypeScript Control Daemon (审批 · 审计 · OAuth2 · 路由)"]
    Control --> Local["local 本机"]
    Control --> Ssh["ssh 远程主机"]
    Control --> Container["docker / podman 容器"]
    Control --> Reverse["reverse 反向连接"]
    Local --> Worker["Rust devshell-worker (自研 PTY · 文件 · 沙箱 · 扩展)"]
    Ssh --> Worker
    Container --> Worker
    Reverse --> Worker
```"""

LINK_PATTERN = re.compile(r"(!?\[[^\]]*\])\(([^)\s]+)([^)]*)\)")
HTML_IMG_SRC_PATTERN = re.compile(r"""(<img\b[^>]*?\bsrc=["'])([^"']+)(["'])""", re.IGNORECASE)

# GitHub strips punctuation (like `、` and `（`) when generating heading anchors,
# while Formlight Folio collapses punctuation runs to `-`. Map known GitHub-style
# fragments to Folio's anchor IDs during staging so original docs stay untouched.
GITHUB_TO_FOLIO_ANCHORS = {
    ("docs/development/extension-code-mode-unified-design.md", "4-devshell-动态词法岛-cfg-约束解码增强层"): (
        "4-devshell-动态词法岛-cfg-约束解码-增强层"
    ),
    ("docs/concepts/extensions.md", "executionmcp-与-toolcall-points"): (
        "execution-mcp-与-toolcall-points"
    ),
}


def collect_markdown_sources(repo):
    sources = []
    for top in ("README.md", "README.en.md", "CONTRIBUTING.md", "SECURITY.md"):
        candidate = repo / top
        if candidate.is_file():
            sources.append(candidate)
    for candidate in sorted((repo / "docs").rglob("*.md")):
        sources.append(candidate)
    return sources


def rewrite_repo_links(body, rel_path, repo, staged_rels):
    """Rewrite relative links pointing to non-staged source files/dirs to GitHub URLs."""
    source_dir = posixpath.dirname(rel_path)

    def resolve_static_asset(target):
        if re.match(r"^(?:https?://|mailto:|#|data:)", target, re.IGNORECASE):
            return None
        path_part, sep, fragment = target.partition("#")
        if not path_part:
            return None
        normalized = posixpath.normpath(posixpath.join(source_dir, path_part))
        if normalized.startswith("site/static/"):
            fs_target = repo / Path(*normalized.split("/"))
            if fs_target.is_file():
                static_rel = normalized[len("site/static/"):]
                mapped = posixpath.relpath(static_rel, source_dir or ".")
                return f"{mapped}#{fragment}" if sep else mapped
        return None

    def replace_in_segment(segment):
        def repl(match):
            prefix, target, tail = match.group(1), match.group(2), match.group(3)
            if re.match(r"^(?:https?://|mailto:|#|data:)", target, re.IGNORECASE):
                return match.group(0)
            static_target = resolve_static_asset(target)
            if static_target is not None:
                return f"{prefix}({static_target}{tail})"
            path_part, sep, fragment = target.partition("#")
            if not path_part:
                return match.group(0)

            normalized = posixpath.normpath(posixpath.join(source_dir, path_part))
            if normalized.startswith("../") or normalized == "..":
                return match.group(0)
            if normalized in staged_rels:
                if sep and (normalized, fragment) in GITHUB_TO_FOLIO_ANCHORS:
                    mapped = GITHUB_TO_FOLIO_ANCHORS[(normalized, fragment)]
                    return f"{prefix}({path_part}#{mapped}{tail})"
                return match.group(0)

            fs_target = repo / Path(*normalized.split("/"))
            if fs_target.is_dir():
                gh_url = f"{UPSTREAM_REPO}/tree/main/{normalized}"
                return f"{prefix}({gh_url}{tail})"
            if fs_target.is_file():
                frag = f"#{fragment}" if sep else ""
                gh_url = f"{UPSTREAM_REPO}/blob/main/{normalized}{frag}"
                return f"{prefix}({gh_url}{tail})"
            return match.group(0)

        def repl_html_img(match):
            prefix, target, suffix = match.group(1), match.group(2), match.group(3)
            static_target = resolve_static_asset(target)
            if static_target is not None:
                return f"{prefix}{static_target}{suffix}"
            return match.group(0)

        # Preserve inline code spans inside normal lines
        parts = re.split(r"(`[^`\n]+`)", segment)
        for i in range(0, len(parts), 2):
            parts[i] = LINK_PATTERN.sub(repl, parts[i])
            parts[i] = HTML_IMG_SRC_PATTERN.sub(repl_html_img, parts[i])
        return "".join(parts)

    # Walk line-by-line so fenced code blocks are untouched
    out = []
    in_fence = False
    fence_char = ""
    fence_len = 0
    for line in body.splitlines(keepends=True):
        stripped = line.lstrip()
        fence_match = re.match(r"^(`{3,}|~{3,})", stripped)
        if fence_match:
            marker = fence_match.group(1)
            if not in_fence:
                in_fence = True
                fence_char = marker[0]
                fence_len = len(marker)
            elif marker[0] == fence_char and len(marker) >= fence_len and stripped.strip() == marker:
                in_fence = False
            out.append(line)
            continue
        if in_fence:
            out.append(line)
        else:
            out.append(replace_in_segment(line))
    return "".join(out)


def upgrade_containers(body):
    """Convert disclosure tags and key single-line warning quotes to Folio containers."""
    body = re.sub(r"^<details>\s*\n<summary>([^\n]+)</summary>$", r"::: details \1", body, flags=re.MULTILINE)
    body = re.sub(r"^</details>$", ":::", body, flags=re.MULTILINE)

    patterns = [
        (r"^> 重要：(.+)$", "::: warning 重要提示\n\\1\n:::"),
        (r"^> 注意：(.+)$", "::: warning 注意\n\\1\n:::"),
        (r"^> (历史 Beta/RC .+)$", "::: warning 归档说明\n\\1\n:::"),
    ]
    for pattern, replacement in patterns:
        body = re.sub(pattern, replacement, body, flags=re.MULTILINE)
    return body


def format_frontmatter(meta):
    lines = ["+++", f"title = {json.dumps(meta['title'], ensure_ascii=False)}"]
    if meta.get("description"):
        lines.append(f"description = {json.dumps(meta['description'], ensure_ascii=False)}")
    if meta.get("category"):
        items = ", ".join(json.dumps(item, ensure_ascii=False) for item in meta["category"])
        lines.append(f"category = [{items}]")
    if meta.get("tags"):
        items = ", ".join(json.dumps(item, ensure_ascii=False) for item in meta["tags"])
        lines.append(f"tags = [{items}]")
    if meta.get("article") is False:
        lines.append("article = false")
    if meta.get("star"):
        lines.append("star = true")
    lines.append("+++")
    return "\n".join(lines) + "\n\n"


def stage_document(source, destination, rel_path, repo, staged_rels):
    body = source.read_text(encoding="utf-8").replace("\r\n", "\n")
    heading_match = re.search(r"^#\s+(.+)$", body, flags=re.MULTILINE)
    fallback_title = heading_match.group(1).strip() if heading_match else source.stem

    if rel_path == "README.md" and README_ASCII_ARCH in body:
        body = body.replace(README_ASCII_ARCH, README_MERMAID_ARCH, 1)

    body = rewrite_repo_links(body, rel_path, repo, staged_rels)
    body = upgrade_containers(body)

    if rel_path in ARTICLE_METADATA:
        meta = dict(ARTICLE_METADATA[rel_path])
    else:
        meta = {
            "title": fallback_title,
            "article": False,
        }
        if rel_path in PAGE_DESCRIPTIONS:
            meta["description"] = PAGE_DESCRIPTIONS[rel_path]

    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(format_frontmatter(meta) + body, encoding="utf-8", newline="\n")


def prepare(site):
    config = Path(__file__).resolve().parent
    repo = config.parent
    content = site / "content"
    static = site / "static"

    site.mkdir(parents=True)
    for name in ("folio.toml", "theme.toml"):
        shutil.copyfile(config / name, site / name)

    site_static = config / "static"
    if site_static.is_dir():
        shutil.copytree(site_static, static, dirs_exist_ok=True)
    else:
        static.mkdir(parents=True, exist_ok=True)

    sources = collect_markdown_sources(repo)
    staged_rels = {src.relative_to(repo).as_posix() for src in sources}
    for src in sources:
        rel = src.relative_to(repo).as_posix()
        stage_document(src, content / src.relative_to(repo), rel, repo, staged_rels)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("site", type=Path, help="new directory for the Folio site")
    prepare(parser.parse_args().site)
