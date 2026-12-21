// 隔离测试：临时 HOME + 临时项目目录，验证引擎 MCP 工具与 hook 桥。
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'dsh-cm-home-'));
const project = mkdtempSync(join(tmpdir(), 'dsh-cm-proj-'));
process.env.HOME = home;

const { EnginePool, defaultEngineDir, runHook, hookOutputText } = await import('../lib/engine.js');
const engineDir = defaultEngineDir();

let logText = '';
for (let i = 0; i < 12000; i++) {
  logText += i % 3000 === 777
    ? `2026-12-22 ERROR needle-xyzzy database connection refused shard=${i}\n`
    : `2026-12-22 INFO worker-${i % 16} processed request id=${i} status=200 path=/api/v1/items/${i}\n`;
}
writeFileSync(join(project, 'big.log'), logText);
const bigBytes = Buffer.byteLength(logText);
console.log(`big.log ${bigBytes} B, home=${home}, project=${project}`);

const pool = new EnginePool(engineDir, (m) => console.log('  [engine]', m));
const client = pool.clientFor(project);
try {
  const exec = await client.callTool('ctx_execute', {
    language: 'shell', code: 'grep -c ERROR big.log; grep ERROR big.log', intent: 'count errors',
  });
  assert.equal(exec.isError, false, exec.text);
  assert.match(exec.text, /^exit 0/);
  assert.match(exec.text, /\n4\n/);
  assert.equal((exec.text.match(/needle-xyzzy/g) ?? []).length, 4);
  console.log(`ctx_execute ok, reply ${Buffer.byteLength(exec.text)} B`);

  const index = await client.callTool('ctx_index', { path: 'big.log' });
  assert.equal(index.isError, false, index.text);
  assert.match(index.text, /Indexed 1 source/);
  console.log(`ctx_index ok: ${index.text.trim()}`);

  const search = await client.callTool('ctx_search', { queries: ['needle-xyzzy database'] });
  assert.equal(search.isError, false, search.text);
  assert.match(search.text, /needle-xyzzy/);
  console.log(`ctx_search ok, reply ${Buffer.byteLength(search.text)} B`);

  const stats = await client.callTool('ctx_stats', {});
  assert.match(stats.text, /kept out/);
  console.log(`ctx_stats ok: ${stats.text.split('\n')[0]}`);

  // pre-execute: 大文件 read 应 deny 并改道 ctx_execute
  const pre = await runHook(engineDir, project, {
    hook_event_name: 'PreToolUse', session_id: 'test-session', cwd: project,
    tool_name: 'read', tool_input: { file_path: 'big.log', path: 'big.log' },
  });
  assert.equal(pre?.permissionDecision, 'deny', JSON.stringify(pre));
  assert.match(pre.permissionDecisionReason, /ctx_execute/);
  console.log(`pre hook deny ok: ${pre.permissionDecisionReason.slice(0, 110)}...`);

  // pre-execute: 小命令放行（无 reply 或 allow）
  const preSmall = await runHook(engineDir, project, {
    hook_event_name: 'PreToolUse', session_id: 'test-session', cwd: project,
    tool_name: 'bash', tool_input: { command: 'ls' },
  });
  assert.notEqual(preSmall?.permissionDecision, 'deny');
  console.log('pre hook small allow ok');

  // post-execute: 大 bash 输出替换为 ctx_search 句柄
  const post = await runHook(engineDir, project, {
    hook_event_name: 'PostToolUse', session_id: 'test-session', cwd: project,
    tool_name: 'bash', tool_input: { command: 'cat big.log' },
    tool_response: { stdout: logText, stderr: '' },
  });
  const replacement = hookOutputText(post?.updatedToolOutput);
  assert.ok(replacement, JSON.stringify(post));
  assert.match(replacement, /ctx_search/);
  assert.ok(Buffer.byteLength(replacement) < bigBytes / 20, `${Buffer.byteLength(replacement)} vs ${bigBytes}`);
  console.log(`post hook replace ok: ${bigBytes} B -> ${Buffer.byteLength(replacement)} B`);

  // SessionStart 不应报错
  const start = await runHook(engineDir, project, {
    hook_event_name: 'SessionStart', session_id: 'test-session', cwd: project, source: 'startup',
  });
  console.log(`sessionstart hook ok: ${JSON.stringify(start)?.slice(0, 120) ?? 'no reply'}`);

  console.log('ALL PASS');
} finally {
  pool.dispose();
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
}
