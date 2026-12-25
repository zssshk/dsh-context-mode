# dsh-context-mode

把 [Context Mode](https://github.com/mksglu/context-mode)（省上下文插件）接进 DeepSeek Harness（DSH）的原生 Cordis 插件。

Context Mode 官方支持 Claude Code、Codex、Gemini CLI 等 11 个 agent，不支持 DSH。本插件 + fork 版引擎补上这一块：

- **引擎**：fork 版 context-mode 新增 `dsh` agent 适配（第 12 个 agent，in-process、bare `ctx_*` 工具名、DSH 小写原生工具名映射、replace + recall），构建产物 vendored 在 `vendor/`（`server.mjs` + `hook.mjs` + `run.mjs` + `search.mjs`）。本地运行、零遥测，索引库在 `~/.context-mode`，许可 Elastic-2.0（见 `vendor/LICENSE-context-mode`）。
- **工具**：`ctx_execute`（沙箱执行只回打印结果）、`ctx_batch`、`ctx_index`、`ctx_search`（FTS5 按需检索）、`ctx_resume`（压缩后恢复）、`ctx_stats`。不暴露 `ctx_upgrade` / `ctx_purge`。
- **拦截**（与官方宿主同一套 policy，经引擎 hook）：
  - `tools/pre-execute`：大文件 `read` 被 deny 并给出 `ctx_execute` 改道指令。
  - `tools/post-execute`：大工具结果（默认 ≥4KB）全文进索引，模型只拿到截断片段 + `ctx_search` 句柄；`write`/`edit` 始终记 journal 供 `ctx_resume`。
  - 自己的指令文件整段放行（上游 #1648 适配，插件层实现）：`~/.dsh`（或 `$DSH_HOME`）与 `~/.agents/skills` 内的 `.md`（如 `AGENTS.md`、`prompt-inject.md`、SKILL.md）用 `read` 或单文件 `cat` 等 dump 命令读时不 deny、不替换，原文整段到达模型；项目里的 `.md`、grep、管道/链式命令照常替换。
  - `agent/created`：注入使用指引段；resume/compact 时注入引擎恢复提示。
- **fail-open**：引擎挂了、hook 超时、解析失败，一律放行原工具调用。

## 安装

```sh
dsh plugin --profile web add ./dsh-context-mode-0.1.2.tgz
# 重启 dsh-web 后生效；新会话系统提示里会出现 Context Mode 指引段，
# 工具列表里出现 ctx_execute 等 6 个工具。
```

配置（`cordis.patch.yml` 或 App 插件页，volatile 热更新）：

| 配置 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关掉后不拦截、不替换，`ctx_*` 仍可手动调 |
| `replaceMinBytes` | `4096` | 大结果替换阈值（字节） |
| `hookTimeoutMs` | `15000` | hook 超时，超时放行 |
| `engineDir` | 包内 `vendor/` | 引擎目录 |

## 要求

- DSH `>=0.3.0-rc.2 <0.4.0-0`，Node `>=24.15.0`（引擎用 `node:sqlite`）。
- 「沙箱」不隔离权限：`ctx_execute` 代码以 DSH 进程用户身份运行，与官方宿主一致。

## 开发

```sh
npm install --legacy-peer-deps
npm test   # 构建 + 隔离引擎测试（临时 HOME/项目，1MB 日志全链路）
```

更新 vendored 引擎：先在 context-mode fork（`dsh-support` 分支）跑
`node build/build.mjs --out release-out --version <x.y.z>`，再
`scripts/vendor-engine.sh <release-out 目录>`。
