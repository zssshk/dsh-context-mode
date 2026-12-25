/**
 * dsh-context-mode：把 Context Mode（省上下文插件）接进 DeepSeek Harness。
 *
 * 机制：
 * - 引擎是 fork 版 context-mode（加了 dsh agent 适配）的构建产物，vendored
 *   在 vendor/（server.mjs + hook.mjs），Elastic-2.0，本地运行、零遥测，
 *   索引库在 ~/.context-mode。
 * - ctx_execute / ctx_batch / ctx_index / ctx_search / ctx_resume / ctx_stats
 *   六个工具原生注册，转发给按项目 cwd 缓存的引擎 MCP 进程
 *   （server.mjs --agent dsh）。不暴露 ctx_upgrade / ctx_purge。
 * - tools/pre-execute：read/bash/grep/glob 先过引擎 hook，大文件 read 会被
 *   deny 并给出 ctx_execute 改道指令（与 Claude Code 版同一套 policy）。
 * - tools/post-execute：大工具结果（默认 ≥4KB）过引擎 hook，全文进 FTS5
 *   索引，模型只拿到截断片段 + ctx_search 句柄；write/edit 始终过 hook
 *   记 journal（供 ctx_resume）。
 * - agent/created：注入使用指引段，并跑 SessionStart hook（resume/compact
 *   时把引擎的恢复提示注入系统提示段）。
 * - 全部 fail-open：引擎挂了、hook 超时、解析失败，一律放行原工具调用，
 *   绝不挡 agent 干活。
 *
 * @module dsh-context-mode
 */

import type { Context } from '@deepseek-ai/cordis';
import { isVolatile, type Volatile } from '@deepseek-ai/cosmokit';
import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import { EnginePool, defaultEngineDir, hookOutputText, runHook } from './engine.js';
import { isOwnToolCall } from './own-file.js';

export const name = 'dsh-context-mode';
export const inject = ['tools', 'systemPrompt', 'agents'];
export const VERSION = '0.1.2';

type MaybeVolatile<T> = T | Volatile<T> | undefined;

function unwrap<T>(value: MaybeVolatile<T>): T | undefined {
  return isVolatile(value) ? (value.get() as T | undefined) : value;
}

export interface Config {
  /** 总开关（默认 true）。关掉后不拦截、不替换，ctx_* 工具仍可手动调。 */
  enabled?: MaybeVolatile<boolean>;
  /** post-execute 替换阈值字节（默认 4096，与引擎 REPLACE_TRIGGER 一致）。 */
  replaceMinBytes?: MaybeVolatile<number>;
  /** hook 超时毫秒（默认 15000），超时 fail-open。 */
  hookTimeoutMs?: MaybeVolatile<number>;
  /** 引擎目录（默认包内 vendor/）。 */
  engineDir?: MaybeVolatile<string>;
}

export const Config = z.object({
  enabled: z.boolean().default(true)
    .description('启用 Context Mode 拦截：大文件 read 改道 ctx_execute、大工具结果截断进索引。关掉后只保留 ctx_* 工具手动调用。')
    .volatile(),
  replaceMinBytes: z.number().min(1024).step(1024).default(4096)
    .description('大结果替换阈值（字节）：工具结果达到此大小才过引擎截断+索引，默认 4096。')
    .volatile(),
  hookTimeoutMs: z.number().min(1000).max(60_000).step(1000).default(15_000)
    .description('hook 超时（毫秒）：超时放行原调用，默认 15000。')
    .volatile(),
  engineDir: z.string().default('')
    .description('引擎目录：留空用包内 vendor/（fork 版 context-mode 构建产物）。')
    .volatile(),
});

interface Settings {
  enabled: boolean;
  replaceMinBytes: number;
  hookTimeoutMs: number;
  engineDir: string;
}

function resolveSettings(config: Config): Settings {
  const engineDir = unwrap(config.engineDir)?.trim();
  return {
    enabled: unwrap(config.enabled) ?? true,
    replaceMinBytes: unwrap(config.replaceMinBytes) ?? 4096,
    hookTimeoutMs: unwrap(config.hookTimeoutMs) ?? 15_000,
    engineDir: engineDir ? engineDir : defaultEngineDir(),
  };
}

function log(message: string): void {
  console.info(`[dsh-context-mode] ${message}`);
}

const PRE_HOOK_TOOLS = new Set(['read', 'bash', 'grep', 'glob']);
const POST_HOOK_TOOLS = new Set(['bash', 'read', 'grep', 'glob', 'write', 'edit']);
const JOURNAL_ALWAYS_TOOLS = new Set(['write', 'edit']);

const GUIDANCE = [
  'Context Mode is active: large tool output is kept out of your context.',
  'When a step counts, sums, filters or finds something in over about 20 lines of data (logs, test or build output, big JSON or CSV, long files, web pages), use ctx_execute and print only the answer, not a raw bash or read result.',
  'A large tool result is indexed and cut to its best-matching parts; ctx_search finds the rest. A large file read is denied: use offset/limit, or ctx_execute with file set.',
  'Use ctx_index + ctx_search for documentation or large files you will query more than once. After a compaction, call ctx_resume to recover session state. Use normal tools for small output and edits.',
].join('\n');

function cwdOf(agent: Agent | undefined): string {
  const cwd = agent?.session?.header?.cwd;
  return typeof cwd === 'string' && cwd ? cwd : process.cwd();
}

function sessionIdOf(agent: Agent | undefined): string {
  return agent ? String(agent.id) : 'unknown';
}

/** DSH 工具参数 → hook payload 的 tool_input（补 file_path 别名）。 */
function hookToolInput(exec: Readonly<ToolExecution>): Record<string, unknown> {
  const args = (typeof exec.arguments === 'object' && exec.arguments !== null && !Array.isArray(exec.arguments))
    ? { ...(exec.arguments as Record<string, unknown>) }
    : {};
  if (args.file_path === undefined && typeof args.path === 'string') args.file_path = args.path;
  return args;
}

function resultText(result: Readonly<ToolExecutionResult>): { text: string; hasNonText: boolean } {
  let text = '';
  let hasNonText = false;
  for (const block of result.content ?? []) {
    if (block.type === 'text' && typeof (block as { text?: unknown }).text === 'string') {
      text += (block as { text: string }).text;
    } else {
      hasNonText = true;
    }
  }
  return { text, hasNonText };
}

const asJson = (value: unknown): JsonValue => value as JsonValue;

function textRender(_args: unknown, value: JsonValue): Array<{ type: 'text'; text: string }> {
  const record = value as { text?: unknown };
  return [{ type: 'text', text: typeof record.text === 'string' ? record.text : JSON.stringify(value) }];
}

export function apply(ctx: Context, config: Config): void {
  const current = (): Settings => resolveSettings(config);
  const initial = current();
  const pool = new EnginePool(initial.engineDir, log);
  let disposed = false;

  ctx.effect(() => () => {
    disposed = true;
    pool.dispose();
  }, 'dsh-context-mode engine pool');

  const callEngine = async (
    tool: string,
    args: Record<string, unknown>,
    agent: Agent | undefined,
    timeoutMs?: number,
  ): Promise<JsonValue> => {
    const settings = current();
    const client = pool.clientFor(cwdOf(agent));
    // engineDir 配置改了就换池子里的目录（下次调用生效）
    void settings;
    const result = await client.callTool(tool, args, timeoutMs);
    return asJson({ text: result.text, isError: result.isError });
  };

  const registerCtxTool = (
    toolName: string,
    description: string,
    parameters: Record<string, unknown>,
    timeoutMs: number,
    timeoutOf?: (args: Record<string, unknown>) => number | undefined,
  ): void => {
    ctx.tools.register(defineTool({
      name: toolName,
      description,
      parameters: parameters as never,
      output: { schema: { type: 'json' }, render: textRender },
      timeoutMs,
      async execute(args: Record<string, unknown>, exec: { agent?: Agent }) {
        try {
          return await callEngine(toolName, args, exec.agent, timeoutOf?.(args) ?? timeoutMs);
        } catch (error) {
          return asJson({ text: `context-mode engine error: ${error instanceof Error ? error.message : String(error)}`, isError: true });
        }
      },
    }));
  };

  registerCtxTool(
    'ctx_execute',
    'Run code or a shell command in the Context Mode sandbox and return only what it prints. Use for logs, test/build output, big JSON/CSV, long files: write code that prints only the answer (count, filter, extract), never dump raw data. Runs on the host as the user in the project directory. For a large file set file to its path; the code receives it as $CTX_FILE (shell) or the file content variable. Example: ctx_execute({language:"shell", code:"grep -c ERROR big.log", intent:"count errors"}).',
    {
      language: { type: 'string', required: true, description: 'shell, javascript, typescript, python, or another runtime on PATH.' },
      code: { type: 'string', required: true, description: 'Code that prints only the answer.' },
      file: { type: 'string', description: 'Local file path the code reads instead of dumping it into context.' },
      intent: { type: 'string', description: 'What you need from the output; used to pick the best-matching parts when output is large.' },
      timeoutMs: { type: 'integer', description: 'Timeout in milliseconds (max 600000).' },
      background: { type: 'boolean', description: 'Run in background and return a handle.' },
      summary: { type: 'boolean', description: 'Return a summary of large output.' },
    },
    660_000,
    (args) => (typeof args.timeoutMs === 'number' ? args.timeoutMs + 30_000 : undefined),
  );

  registerCtxTool(
    'ctx_batch',
    'Run several shell commands, index their combined output, and answer several search queries over it in one call. Use to collect facts from multiple commands (tests + git log + config) without dumping full output. Example: ctx_batch({commands:["git log --oneline -5"], queries:["recent changes"]}).',
    {
      commands: { type: 'array', items: { type: 'string' }, required: true, description: 'Shell commands to run.' },
      queries: { type: 'array', items: { type: 'string' }, required: true, description: 'Search queries over the combined output.' },
    },
    660_000,
  );

  registerCtxTool(
    'ctx_index',
    'Index a local file/folder, raw text, or URL into the Context Mode store so ctx_search can query it later without re-reading. One of path, content, url is required. Example: ctx_index({path:"docs/api.md"}).',
    {
      path: { type: 'string', description: 'Local file or folder path (nested .gitignore respected).' },
      content: { type: 'string', description: 'Raw text to index.' },
      url: { type: 'string', description: 'URL to fetch, convert to Markdown, and index.' },
      source: { type: 'string', description: 'Label for the indexed source.' },
    },
    180_000,
  );

  registerCtxTool(
    'ctx_search',
    'Search content stored by ctx_index and earlier sandbox/tool output in this project; returns only matching parts. Pass several queries in one call. Example: ctx_search({queries:["auth middleware"]}).',
    {
      queries: { type: 'array', items: { type: 'string' }, required: true, description: 'Search queries.' },
      scope: { type: 'string', enum: ['session', 'worktree', 'project'], description: 'Default worktree.' },
      source: { type: 'string', description: 'Restrict to one indexed source label.' },
      offset: { type: 'integer', description: 'Result offset for paging.' },
      sort: { type: 'string', enum: ['relevance', 'timeline'], description: 'Ranking order.' },
    },
    60_000,
  );

  registerCtxTool(
    'ctx_resume',
    'Return the Context Mode session state block (up to 2 KB): last task, files changed, open errors, search terms. Call after a compaction or when resuming work. ctx_resume({seq:N}) reads one full journal row.',
    {
      session: { type: 'string', description: 'Session id (default current).' },
      seq: { type: 'integer', description: 'Journal row number to read in full.' },
    },
    60_000,
  );

  registerCtxTool(
    'ctx_stats',
    'Report how much tool output Context Mode kept out of context (bytes and percent, per tool). Use when the user asks what it saved; show the report unchanged.',
    {},
    60_000,
  );

  // --- pre-execute：大文件 read 等改道（fail-open）---
  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      const settings = current();
      if (disposed || !settings.enabled || !PRE_HOOK_TOOLS.has(exec.name)) return next();
      const reply = await runHook(settings.engineDir, cwdOf(exec.agent), {
        hook_event_name: 'PreToolUse',
        session_id: sessionIdOf(exec.agent),
        cwd: cwdOf(exec.agent),
        tool_name: exec.name,
        tool_input: hookToolInput(exec),
      }, settings.hookTimeoutMs);
      // 自己的指令文件整段放行（#1648 适配）：hook 照跑记 journal，deny/ask 不生效。
      if (isOwnToolCall(exec.name, hookToolInput(exec), cwdOf(exec.agent))) return next();
      if (reply?.permissionDecision === 'deny') {
        return { kind: 'deny' as const, reason: reply.permissionDecisionReason ?? 'context-mode: use ctx_execute instead' };
      }
      if (reply?.permissionDecision === 'ask') {
        return { kind: 'ask' as const, reason: reply.permissionDecisionReason };
      }
    } catch (error) {
      log(`pre-execute hook failed, allowing (${String(error)})`);
    }
    return next();
  });

  // --- post-execute：大结果截断进索引（fail-open）---
  ctx.on('tools/post-execute', async (exec, result, next) => {
    try {
      const settings = current();
      if (disposed || !settings.enabled || !POST_HOOK_TOOLS.has(exec.name)) return next();
      const { text, hasNonText } = resultText(result);
      const bytes = Buffer.byteLength(text);
      if (bytes < settings.replaceMinBytes && !JOURNAL_ALWAYS_TOOLS.has(exec.name)) return next();
      const reply = await runHook(settings.engineDir, cwdOf(exec.agent), {
        hook_event_name: 'PostToolUse',
        session_id: sessionIdOf(exec.agent),
        cwd: cwdOf(exec.agent),
        tool_name: exec.name,
        tool_input: hookToolInput(exec),
        tool_response: exec.name === 'bash' ? { stdout: text, stderr: '' } : text,
      }, settings.hookTimeoutMs);
      // 同上：自己的指令文件不做 post 替换，原文整段到达模型。
      if (isOwnToolCall(exec.name, hookToolInput(exec), cwdOf(exec.agent))) return next();
      const replacement = hookOutputText(reply?.updatedToolOutput);
      if (replacement !== undefined && !hasNonText && Buffer.byteLength(replacement) < bytes) {
        return { kind: 'accept' as const, content: [{ type: 'text' as const, text: replacement }] };
      }
    } catch (error) {
      log(`post-execute hook failed, keeping result (${String(error)})`);
    }
    return next();
  });

  // --- agent/created：指引段 + SessionStart 恢复提示 ---
  ctx.on('agent/created', async (payload): Promise<undefined> => {
    try {
      const settings = current();
      if (!settings.enabled) return undefined;
      const agent = payload.agent;
      try {
        agent.ctx.systemPrompt.section({
          name: 'context-mode:guidance',
          order: 860,
          text: GUIDANCE,
          interpolate: false,
        });
      } catch (error) {
        log(`guidance section failed (${String(error)})`);
      }
      const reply = await runHook(settings.engineDir, cwdOf(agent), {
        hook_event_name: 'SessionStart',
        session_id: sessionIdOf(agent),
        cwd: cwdOf(agent),
        source: payload.source,
      }, settings.hookTimeoutMs);
      const hint = reply?.additionalContext?.trim();
      if (hint) {
        try {
          agent.ctx.systemPrompt.section({
            name: 'context-mode:resume-hint',
            order: 861,
            text: hint,
            interpolate: false,
          });
        } catch (error) {
          log(`resume hint section failed (${String(error)})`);
        }
      }
    } catch (error) {
      log(`agent/created handler failed (${String(error)})`);
    }
    return undefined;
  });

  log(`loaded v${VERSION} (enabled=${initial.enabled}, replaceMinBytes=${initial.replaceMinBytes}, engine=${initial.engineDir})`);
}
