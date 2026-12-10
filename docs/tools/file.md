# 文件读取与编辑

`file_*` 的模型输入接受 workspace 裸相对路径并归一化为 `./...`。例如 `src/lib.rs` 等价于 `./src/lib.rs`；`.` 归一化为 `./`。绝对路径仍使用平台原生绝对路径。`..`、`././...`、`~/...` 等含糊或越界写法仍按 `file.invalidPath` 拒绝，底层路径安全规则不放宽。

## `file_read`

`file_read` 批量读取文本/源码文件、图片（PNG/JPEG/GIF/WebP）、PDF、Jupyter Notebook（`.ipynb`）、代码结构纲要、路径元数据或保留的工具输出。正文读取会为实际返回的源码行建立隐式编辑 coverage；outline 只为实际渲染出来且来自源码的精确 signature 行建立 coverage，不等于读过整个文件。metadata 与多模态（图片/PDF/Notebook）只读视图不建立编辑 coverage。调用方不需要复制 snapshot ID、tag 或 revision。

输入：

```json
{
    "files": [
        {
            "path": "./src/lib.rs",
            "view": "content",
            "selector": "50-100"
        }
    ]
}
```

`view` 可以省略，默认是 `auto`：

- 小文本文件返回完整 `content`。
- 较大的受支持源文件返回 Tree-sitter outline。
- 其他较大文本文件返回前 200 行正文。
- 栅格图片（PNG / JPEG / GIF / WebP）返回原生图像内容块与元数据（SVG 保持文本源码读取）。
- PDF 默认优先提取文本层（每次最多 5 页），纯扫描页自动栅格化为图像（每次默认 2 页）。
- Jupyter Notebook（`.ipynb`）渲染为带 cell 编号与输出的 Markdown 视图，并提取 cell 内嵌图像输出。

可选模式：

```text
auto
content
raw
image
metadata
outline
```

`metadata` 不跟随最后一级符号链接，并允许路径不存在。它返回稳定的 `exists` 布尔值，以及存在时的 `type`、`sizeBytes`、`modifiedAtMs`、`mode` 和可选 `targetType`。`type` / `targetType` 取值为 `file | directory | symlink | other`。对受支持的多模态文件，还会按类型补充 `mediaType`、图片尺寸（`width` / `height`）、PDF 元数据（`pageCount`、`title`、`hasTextLayer`、`hasEmbeddedImages`）或 Notebook 元数据（`cellCount`），且不返回二进制载荷。metadata 不接受 `selector`。

`view=raw` 返回不带 `N:` 行号前缀的文本，仍支持 selector、输出预算、分页及已观察源码的编辑 coverage。对 `.ipynb` 传 `view=raw` 会回退为原始未编号 JSON 源码；它不支持 PDF 或二进制图片。`selector=raw` / `50-100:raw` 控制范围的上下文扩展，与 `view=raw` 去除行号前缀不是同一个参数。

`view=image` 用于直接读取图片，或在读取 PDF 时显式将指定页渲染为视觉图像（同时保留该页已提取的文本层），适合查看包含图表、公式或图文混排的 PDF 页面。

输出中的 `view` 为实际解析后的 `content`、`raw`、`image`、`outline` 或 `metadata`，不会返回 `auto`。

`bash_run` 还可能返回 `/.devshell/tool-results/<id>/stdout` 或 `/.devshell/tool-results/<id>/stderr`。这些是 Worker 内部 ResultStore 的只读虚拟路径，不是宿主绝对路径，也不要求 `AbsoluteRead` 权限。`file_read` 对它们同样支持文本（`auto` / `content` / `raw` 及 selector 分页）以及保留的二进制图片/PDF 多模态读取（替代已退役的 `artifact_viewImage`），但不支持 `metadata` / `outline`，也不会建立 `file_edit` snapshot/coverage。引用受内部 ArtifactStore TTL 与配额约束；过期后按 `file.notFound` 处理。

`content` selector 使用一基行号：

```text
50
50-100
50+100
5-16,960-973
50-100:raw
raw
```

多个显式范围可以乱序、重叠或相邻；Worker 会先排序并合并。结束行超过 EOF 时自动截到文件末尾；起始行已经超过 EOF、反向范围或非法行号仍返回 `file.invalidRange`。Batch 中单个 path 的 `notFound`、`notFile`、`invalidRange`、`outlineUnavailable` 等读取错误不会丢掉其他成功项，而是写入该项的 `error` 字段。

outline 返回符号的起止行、层级、语言和 `parseStatus`。outline 中实际展示的精确 signature 行算作已观察源码，因此可以直接用于这些行的后续编辑；符号 body 或仅作为范围信息出现、但没有展示源码内容的行不进入 coverage。outline 不使用正文分页式 `nextSelector`；根据符号范围再次调用 `view=content` 即可读取实现。

### 多模态读取（图片、PDF 与 Jupyter Notebook）

`file_read` 在 Worker 侧原生处理图片、PDF 与 `.ipynb`，结果同时返回**不含 base64 的结构化元信息**（`files[].images[]`，包含 `mediaType`、`bytes`、`width`、`height` 及可选原始尺寸、`page`、`label`）与原生 MCP `ImageContent` 呈现块：

- **图片（PNG / JPEG / GIF / WebP）**：严格通过文件头 magic bytes 识别，SVG 与其他 XML/文本格式保持源码读取。输入上限为单图 20 MiB、64M 像素；超过 1568px 长边或 1.5 MiB 输出上限时自动按方向规范化并缩放/重编码。单次 batch 最多返回 **6 张图**、图像总载荷不超过 **3 MiB**（超限时返回 `file.imageBatchLimitExceeded`，拆批读取即可）。
- **PDF**：支持最大 50 MiB PDF。
  - `selector` 对 PDF 按一基页码范围解析（如 `1-5`、`3,7`），未读完时返回 `nextSelector` 供继续翻页。
  - 文本层页默认每次读取 5 页（文本上限 128 KiB）；若页面检测到显著内嵌图片，会在输出中提示可改用 `view=image` 查看视觉排版。
  - 纯扫描页或显式 `view=image` 使用目标环境上的 `pdftoppm` 或 `mutool` 栅格化（默认 2 页、单次最多 3 页，单次渲染超时 15 秒，遵循 batch 图像预算）。
  - `view=outline` 返回 PDF 书签目录（最多 200 条、12 层深度）；`view=metadata` 返回 `pageCount`、`title`、`hasTextLayer` 与 `hasEmbeddedImages`。
- **Jupyter Notebook（`.ipynb`）**：支持最大 32 MiB；`view=auto` / `content` 按 cell 渲染为带代码围栏与截断输出的 Markdown（支持行级 `selector` 分页，渲染正文上限 256 KiB），并延迟解码当前可见范围内的 cell 图片输出；`view=outline` 返回 cell 纲要；`view=raw` 回退为原始未编号 JSON 文本。
- **审计快照持久化与多端透传**：经宿主审计路径执行 `file_read` 返回的图片会在 outbound hook 之后按 BLAKE3 内容寻址保存到 Control `ArtifactImageStore`，供 WebUI / TUI / MCPApp 历史审计预览（详见 [Artifact 文档](artifacts.md#图片查看与审计快照)）；图片内容块也会透传至 Pi、ExplicitMcpShim 与 OpenCode。

## `file_glob`

`file_glob` 按 exact path 或 glob pattern 查找文件和目录，并支持 `file` / `directory` / `any` 类型过滤。第一页使用 `patterns`：

```json
{
    "patterns": ["./src/**/*.ts", "./packages/*/package.json"],
    "type": "file"
}
```

不存在的 exact path 和不存在的 glob root 都是合法的 discovery miss，返回空结果而不是把整个 tool call 标记为 `file.notFound`。多个 pattern 中某个目标缺失也不会影响其他 pattern 的结果。

每页最多返回 200 个 entry。出现 `nextCursor` 时，cursor 保存实际 traversal continuation，包括目录 DFS 栈、当前 entry index、ignore 规则、类型过滤条件和去重状态。下一页只传 `cursor`，不再重复 `patterns`、`type`、`hidden` 或 `gitignore`；它会从上次停止的位置继续，而不是重新遍历根目录。

Cursor 绑定当前 `ctxId + workspace + worker process`，并受 LRU 容量限制。续页响应如果丢失，原 cursor 仍可重试；只有当调用方实际使用由它派生出的后续 `nextCursor` 时，旧 cursor 才会被回收。跨 Context/workspace 使用、worker restart 或 cursor 被淘汰后返回 `file.invalidCursor`；此时重新发起原始查询即可。

所有输入 path / glob root 会在第一页先完成解析、权限和基础合法性检查；continuation 只延迟递归 traversal 本身，不延迟输入错误。

Traversal 使用已经解析并锚定的目录能力。因此第一页之后即使路径名被替换，后续 cursor 仍沿着原来已经打开的目录树继续，而不会静默切换到新目标。

## `file_grep`

`file_grep` 在 exact file、目录或 glob 中搜索 UTF-8 文本：

```json
{
    "paths": ["./src"],
    "pattern": "TODO",
    "syntax": "literal",
    "context": 2
}
```

不存在的搜索 path 贡献 0 个匹配，不会拖垮其他搜索根。`syntax` 省略时仍优先按 regex 解释；如果 pattern 无法编译成 regex，则自动按 literal 重试。显式 `syntax="regex"` 时保持严格，非法表达式仍返回 `file.invalidRegex`。

一页最多返回 20 个匹配文件。与 `file_glob` 相同，`nextCursor` 保存完整 discovery/search continuation；下一页只传 `cursor`，此时不得重复 `pattern`、`paths`、`syntax`、`caseSensitive`、`hidden`、`gitignore`、`context` 或 `startLine`。它会继续扫描尚未访问的候选文件。恰好一页结束时已经没有更多匹配，则不会额外返回一个只会产生空页的 cursor。

为了约束单个文件的返回规模，每个文件最多展示：

```text
exact single-file search   200 matches
directory/glob search       20 matches per file
```

达到上限本身不代表发生信息损失；只有文件中确实存在更多匹配时，该结果才显式返回：

```json
{
    "path": "./src/large.rs",
    "content": "...",
    "truncated": true,
    "nextLine": 841
}
```

`nextLine` 是第一条未展示的匹配行。继续该文件时，重新对这个 exact file 搜索并传 `startLine=nextLine`。`startLine` 只用于一个 exact file，不用于目录或 glob。这样“只展示前 N 个匹配”和“总共恰好 N 个匹配”不会被混淆，也不会出现知道有遗漏却无法继续读取的断头结果。

搜索结果还受 RPC 序列化输出预算约束。因为预算而留到下一页的文件不会提前建立编辑快照；只有本次真正出现在 `files` 数组中的源码行才算已经被 agent 观察，并进入 `file_edit` coverage。

### 旧 MCP 名称兼容

`0.7.2` 引入新名称后，缓存旧 schema 的 MCP 客户端仍可在 `0.7.2` 和 `0.7.3` 调用 `file_find`、`file_search`、`file_info`。这些旧名称不会继续出现在新的 `tools/list`：`file_find` 映射到 `file_glob`，`file_search` 映射到 `file_grep`，`file_info` 映射到 `file_read view=metadata` 并保持旧输入/输出 shape。兼容入口在 `0.7.4` 删除。

## 隐式快照

快照按以下边界隔离：

```text
worker instance + ctxId + normalized path
```

以下调用会建立或更新快照：

```text
file_read
file_grep
Unix 上可映射到源码行的 bash_run / task_input 输出
成功的 file_edit 子操作
```

knowledge progression 的规则是：`file_read` / `file_grep` 建立 knowledge；成功的 `file_edit` 将 knowledge 推进到新 revision；失败的 `file_edit` 不创建新的 knowledge，也不丢弃原先有效的 knowledge。Write/Rewrite 成功后结果正文全部 known；Patch 成功后原 coverage 随行号变化 remap，并把本次生成的源码行计入 coverage；Move 将 snapshot 随路径迁移；Delete 清除该路径 snapshot。

Unix Worker 还会识别静态的 Bash 读取命令及由白名单过滤器组成的管道，包括 `cat`、`head`、`tail`、`sed -n`、`grep`、`rg` 等。执行方式、返回结构均不改变；仅在已返回的命令输出能够按文件路径、行号或原文内容精确验证时，把对应完整行并入现有 Context coverage。`rg -n` 的目录搜索结果可通过 `path:line:content` 对应多个文件；`task_input` 使用先前 `bash_run` 的任务来源映射。`grep -n`、`uniq -c` 等会改变文本形态的管道阶段暂不作为透明过滤器。单次映射最多处理 11 KiB 的输出、4 MiB 的源文件；bash_run 还要求完整序列化结果不超过默认 4,000-token 模型预算对应的 12,000 字节。目录搜索最多映射 64 个文件、扫描 32 MiB 源码。超出内部预算、动态路径或无法确认的输出不增加 coverage，但命令仍正常执行。此机制不监听文件系统写入，也不在 Windows 启用。当前 Worker 观察发生在 MCP 最终模型输出投影之前；自定义较小模型预算、额外的 MCP presentation 文本或出站 Hook 修改输出时，最终已读范围尚不能与协议可见内容严格同步。

MCP/RPC transport session 关闭不会清理 Context 快照；重连后只要仍解析到同一个内部 `ctxId` 就可以继续使用。`file_grep` 只为本次实际返回在 `files` 数组中的结果建立或更新快照，分页之外或因输出预算未返回的匹配文件不会获得快照。`file_read view=metadata` 不建立快照。没有有效快照时，Rewrite、Delete、仅 Move 等依赖已读状态的操作返回 `file.snapshotRequired`。符合下文自锚定条件的 Update 可从当前文件建立完整快照后应用；已有快照的编辑仍遵循 revision、coverage 与冲突检测，非自锚定的未读范围可能返回 `file.unreadRange`。因此成功 edit 后不需要机械地重新 read；只有 coverage 缺失、因外部修改失效，或下一次 edit 需要尚未观察的既有源码行时才需要重新读取或搜索。

## `file_edit`

`file_edit` 是唯一公开写工具，输入一个有序 change set。Canonical 语法以 GPT 的 apply_patch 为基础：

```json
{
    "changes": "*** Begin Patch\n*** Add File: ./src/new.rs\n+pub struct NewModule;\n*** End Patch"
}
```

四种顶层文件指令：

```text
Add File
Update File
Delete File
Rewrite File
```

Rewrite File 和 Beginning of File 是 DevShell 扩展。旧 Begin Edit / End Edit 输入仍作为兼容入口接受旧 Write/Patch/Rewrite/Delete/Move 语法，不再作为 canonical 或工具描述的一部分。

### Add File

只创建不存在的文件。Worker 接受两种正文形式：每行使用 `+` 前缀（包括空行），或直接提供普通原文（raw body）。前者只移除一层 `+`；后者保留字面正文。不要混合两种格式，也不要把带 `-`/`+` 的 diff 作为完整文件正文。全体有效正文行均以 `+` 开头时会被识别为前缀格式。

Pi 的 `file_edit` Freeform / Lark 入口仍要求 Add / Rewrite 的每行以 `+` 开头，因而带前缀格式是跨入口的通用写法。

```text
*** Add File: ./src/new.rs
+pub struct NewModule;
+
```

普通原文的 Add 示例（Worker / JSON ToolCall）：

```text
*** Begin Patch
*** Add File: ./src/new.rs
pub struct NewModule;
*** End Patch
```

目标父目录不存在时会在真正执行该 Add 时自动递归创建；语义预演阶段不会提前创建目录。无正文的 Add 创建空文件。

### Rewrite File

完整覆盖已存在且已读取的文件；正文同 Add，支持每行 `+` 前缀或普通原文：

```text
*** Rewrite File: ./src/generated.rs
+// generated
+pub const VERSION: usize = 2;
```

revision 由 context 快照自动校验。Rewrite 不进行三方合并。

### Update File

对已存在的文件应用精确 context patch：

```text
*** Update File: ./src/lib.rs
@@
 mod old_module;
+mod new_module;
```

Patch 行前缀：空格表示保留的 context，`-` 表示删除，`+` 表示新增。首个 `@@` 可以省略。GPT 风格的无前缀空行表示空白 context 行。

可使用 `@@ 文本锚点`：锚点必须与原始快照中的完整一行精确且唯一地匹配，随后只在其后的内容中定位 hunk；锚点行不属于该 hunk 的替换正文。若正文 context 仍存在多个匹配，返回歧义错误。

自锚定 Update：每个 hunk 均包含至少一条旧行（context 或删除行）时，可以在未先读且文件不超过 4 MiB 的情况下，用当前文件的完整快照执行精确匹配和 revision CAS。只有 `@@` 文本锚点而没有旧行、或纯新增 hunk，不满足此条件；超过完整快照上限的文件仍需要先读。并发写入、歧义和不匹配不能被这一入口绕过。已有完整或稀疏快照时仍按其对应的并发与 coverage 规则处理。

```text
*** Update File: ./src/lib.rs
@@ fn initialize() {
-    let value = 1;
+    let value = 2;
```

文件头和文件尾定位使用 hunk 末尾的边界标记：

```text
*** Update File: ./src/lib.rs
@@
+use std::sync::Arc;
*** Beginning of File
@@
+mod tests;
*** End of File
```

无 context 的纯新增默认追加到文件尾。Canonical 的 `@@ BOF` 和 `@@ EOF` 是普通文本锚点；旧 Begin Edit 中仍表示文件头、文件尾。所有 hunk 在同一原始快照中定位，必须精确且唯一，不进行模糊匹配。完整快照遇到非冲突外部修改时可以三方合并；稀疏快照 revision 变化时要求重新读取。

### Update File + Move to

```text
*** Update File: ./src/old.rs
*** Move to: ./src/new.rs
@@
-fn old() {}
+fn new() {}
```

省略 hunk 即为仅移动文件。源文件必须存在，目标必须不存在。仅移动文件需要有效的已读快照；带 hunk 的 Update + Move to 先按 Update 契约处理 patch，再使用调用内快照执行 Move。目标父目录不存在时在真正执行 Move 时自动递归创建。Move 仅使用同一文件系统内的原子 no-clobber rename；不退化为复制后删除。

带 hunk 的 Update + Move to 在执行层展开为有序的 Patch、Move 两步，结果仍按现有内部操作类型分别报告。两步共同进行语义预演；不新增文件系统级事务保证。

### Delete File

```text
*** Delete File: ./src/unused.rs
```

目标必须存在并已读取；删除前自动校验 revision。

## 执行语义

完整 change set 先进行解析、权限、路径和快照静态预检。对于包含多个子操作的 change set，Worker 还会在虚拟文件状态中完整进行语义预演：Patch 定位、coverage、revision/merge、Write/Move/Delete 的目标关系以及调用内依赖全部通过后，才开始真实写盘。因此这些可预见的语义错误保证 workspace **0 落盘**；失败 section 返回 `failed`，其余 section 返回 `notExecuted`。

进入真实 commit 后仍按 section 顺序执行，每个单文件子操作自身原子；若发生磁盘 I/O、权限、设备故障等 OS 级错误，则立即 fail-stop，后续 section 标记为 `notExecuted`，已经提交的 section 可能保留。当前语义因此是 **semantic atomicity**，不是文件系统级多文件 ACID 事务。单文件 Write/Patch/Rewrite 继续使用临时 sibling + revision CAS + 原子发布；如果未来需要强化物理 commit 原子性，应增加 staging/rollback journal，而不是改回 best-effort continue。

同一 change set 内可以依赖前面的结果：

```text
Write A
Patch A
Move A -> B
Patch B
```

这些依赖使用调用内局部快照链，不会在子操作之间误用其他并发调用发布的新快照。

## 取消语义

`file_read`、`file_glob` 和 `file_grep` 会在目录遍历、文件读取及结果组装的安全点响应取消。

`file_edit` 的取消是协作式的：解析、静态预检以及多操作 change set 的语义预演阶段可以直接停止且不会写盘；开始真实执行后只在子操作边界检查取消。当前正在进行的原子 Write/Patch/Rewrite/Delete/Move 不会被截断，先前已经成功提交的子操作也不会回滚。取消发生后，当前 section 返回取消错误，后续 section 标记为 `notExecuted`。

## 正文中的控制标记

Add/Rewrite 的带前缀格式与 Update 的新增行使用 `+`；例如 `+*** Delete File: text.txt` 表示正文中的字面文本，不是文件操作。raw body 中的独立文件操作标记可能被解释为下一 section；若正文包含保留的控制行、密集的 `+`/`-` 行或容易与前缀格式混淆的内容，应使用逐行 `+` 前缀的格式。
