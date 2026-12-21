/**
 * Context Mode 引擎桥：MCP 客户端（server.mjs --agent dsh，按项目 cwd 缓存）
 * + hook 运行器（hook.mjs --agent dsh，一次性进程，Claude 形状 payload）。
 * 引擎是 fork 版 context-mode 的构建产物，vendored 在 ../vendor/。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export function defaultEngineDir(): string {
  // lib/engine.js -> ../vendor
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, '..', 'vendor');
}

function engineEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  return env;
}

export interface McpToolResult {
  text: string;
  isError: boolean;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** 一个项目 cwd 一个 context-mode MCP server 进程（stdio JSON-RPC）。 */
export class EngineClient {
  private proc: ChildProcessWithoutNullStreams | undefined;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private ready: Promise<void> | undefined;
  private dead = false;

  constructor(
    private readonly engineDir: string,
    private readonly cwd: string,
    private readonly log: (message: string) => void,
  ) {}

  private start(): Promise<void> {
    if (this.ready && !this.dead) return this.ready;
    this.dead = false;
    this.buffer = '';
    const serverPath = path.join(this.engineDir, 'server.mjs');
    const proc = spawn(process.execPath, [serverPath, '--agent', 'dsh'], {
      cwd: this.cwd,
      env: engineEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => this.onData(chunk));
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      const line = chunk.trim().split('\n').at(-1);
      if (line) this.log(`engine stderr (${this.cwd}): ${line.slice(0, 200)}`);
    });
    proc.on('exit', (code) => {
      this.dead = true;
      this.ready = undefined;
      const error = new Error(`context-mode engine exited (code ${code ?? 'signal'})`);
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pending.clear();
    });
    proc.on('error', (error) => {
      this.dead = true;
      this.ready = undefined;
      this.log(`engine spawn failed (${this.cwd}): ${String(error)}`);
    });
    this.ready = (async () => {
      await this.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'dsh-context-mode', version: '0.1.0' },
      }, 30_000);
      this.notify('notifications/initialized', {});
    })();
    return this.ready;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf('\n');
      if (!line) continue;
      let message: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue;
      }
      if (typeof message.id !== 'number') continue;
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message ?? 'engine RPC error'));
      else pending.resolve(message.result);
    }
  }

  private notify(method: string, params: unknown): void {
    this.proc?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const proc = this.proc;
    if (!proc || this.dead) return Promise.reject(new Error('context-mode engine not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`context-mode ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (error) => {
        if (error) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(error);
        }
      });
    });
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = 120_000): Promise<McpToolResult> {
    await this.start();
    const result = (await this.request('tools/call', { name, arguments: args }, timeoutMs)) as {
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
    };
    const text = (result.content ?? [])
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
      .join('\n');
    return { text, isError: result.isError === true };
  }

  dispose(): void {
    this.dead = true;
    this.ready = undefined;
    try {
      this.proc?.stdin.end();
      this.proc?.kill();
    } catch {
      /* 已退出 */
    }
    this.proc = undefined;
  }
}

/** 按 cwd 缓存引擎客户端；进程死了下次调用自动重拉。 */
export class EnginePool {
  private clients = new Map<string, EngineClient>();

  constructor(
    private readonly engineDir: string,
    private readonly log: (message: string) => void,
  ) {}

  clientFor(cwd: string): EngineClient {
    let client = this.clients.get(cwd);
    if (!client) {
      client = new EngineClient(this.engineDir, cwd, this.log);
      this.clients.set(cwd, client);
    }
    return client;
  }

  dispose(): void {
    for (const client of this.clients.values()) client.dispose();
    this.clients.clear();
  }
}

export interface HookReply {
  permissionDecision?: string;
  permissionDecisionReason?: string;
  updatedToolOutput?: unknown;
  additionalContext?: string;
}

/**
 * 跑一次 context-mode hook（PreToolUse/PostToolUse/SessionStart 等）。
 * 失败一律返回 undefined，调用方 fail-open，绝不挡工具执行。
 */
export function runHook(
  engineDir: string,
  cwd: string,
  payload: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<HookReply | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: HookReply | undefined): void => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    let proc: ChildProcessWithoutNullStreams;
    try {
      proc = spawn(process.execPath, [path.join(engineDir, 'hook.mjs'), '--agent', 'dsh'], {
        cwd,
        env: engineEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      done(undefined);
      return;
    }
    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* ignore */ }
      done(undefined);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    let stdout = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      if (stdout.length < 1_000_000) stdout += chunk;
    });
    proc.stderr.resume();
    proc.on('error', () => {
      clearTimeout(timer);
      done(undefined);
    });
    proc.on('exit', () => {
      clearTimeout(timer);
      const line = stdout.trim().split('\n').at(-1) ?? '';
      if (!line) {
        done(undefined);
        return;
      }
      try {
        const parsed = JSON.parse(line) as { hookSpecificOutput?: HookReply };
        done(parsed.hookSpecificOutput);
      } catch {
        done(undefined);
      }
    });
    proc.stdin.on('error', () => { /* hook 提前退出 */ });
    proc.stdin.end(JSON.stringify(payload));
  });
}

/** updatedToolOutput 可能是字符串或 {stdout, stderr} 形状，统一成文本。 */
export function hookOutputText(updated: unknown): string | undefined {
  if (typeof updated === 'string') return updated;
  if (typeof updated === 'object' && updated !== null) {
    const record = updated as Record<string, unknown>;
    if (typeof record.stdout === 'string') {
      const stderr = typeof record.stderr === 'string' ? record.stderr : '';
      return stderr ? `${record.stdout}\n${stderr}` : record.stdout;
    }
    if (typeof record.content === 'string') return record.content;
  }
  return undefined;
}
