// 插件层隔离测试：fake ctx 捕获工具注册与事件监听，模拟 pre/post/agent-created。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'dsh-cm-phome-'));
const project = mkdtempSync(join(tmpdir(), 'dsh-cm-pproj-'));
process.env.HOME = home;

let logText = '';
for (let i = 0; i < 12000; i++) {
  logText += i % 3000 === 777
    ? `2026-12-22 ERROR needle-xyzzy shard=${i}\n`
    : `2026-12-22 INFO worker-${i % 16} processed request id=${i} status=200 path=/api/v1/items/${i}\n`;
}
writeFileSync(join(project, 'big.log'), logText);

const plugin = await import('../lib/index.js');

const tools = new Map();
const listeners = new Map();
const sections = [];
const fakeAgent = {
  id: 'test-session',
  session: { header: { cwd: project } },
  ctx: {
    systemPrompt: {
      section: (s) => { sections.push(s); },
    },
  },
};
const ctx = {
  tools: { register: (def) => { tools.set(def.name, def); } },
  on: (event, handler) => { listeners.set(event, handler); },
  effect: () => {},
};

try {
  plugin.apply(ctx, { enabled: true, replaceMinBytes: 4096, hookTimeoutMs: 15000 });
  assert.deepEqual(
    [...tools.keys()].sort(),
    ['ctx_batch', 'ctx_execute', 'ctx_index', 'ctx_resume', 'ctx_search', 'ctx_stats'],
  );
  console.log('tools registered:', [...tools.keys()].join(', '));

  // ctx_execute 工具本体
  const execDef = tools.get('ctx_execute');
  const value = await execDef.execute(
    { language: 'shell', code: 'grep -c ERROR big.log', intent: 'count' },
    { agent: fakeAgent },
  );
  assert.match(value.text, /\n4/);
  assert.equal(value.isError, false);
  const rendered = execDef.output.render({}, value);
  assert.match(rendered[0].text, /exit 0/);
  console.log('ctx_execute tool ok:', value.text.trim().split('\n').join(' | '));

  // pre-execute: 大 read deny
  const pre = listeners.get('tools/pre-execute');
  let nextCalled = false;
  const decision = await pre(
    { name: 'read', arguments: { path: 'big.log' }, agent: fakeAgent },
    async () => { nextCalled = true; return { kind: 'allow' }; },
  );
  assert.equal(decision.kind, 'deny', JSON.stringify(decision));
  assert.match(decision.reason, /ctx_execute/);
  assert.equal(nextCalled, false);
  console.log('pre-execute deny ok');

  // pre-execute: 小 bash 放行
  nextCalled = false;
  const allow = await pre(
    { name: 'bash', arguments: { command: 'ls' }, agent: fakeAgent },
    async () => { nextCalled = true; return { kind: 'allow' }; },
  );
  assert.equal(allow.kind, 'allow');
  assert.equal(nextCalled, true);
  console.log('pre-execute allow ok');

  // post-execute: 大 bash 结果替换
  const post = listeners.get('tools/post-execute');
  const replaced = await post(
    { name: 'bash', arguments: { command: 'cat big.log' }, agent: fakeAgent },
    { isError: false, content: [{ type: 'text', text: logText }] },
    async () => ({ kind: 'accept' }),
  );
  assert.equal(replaced.kind, 'accept');
  assert.ok(replaced.content, JSON.stringify(replaced));
  assert.match(replaced.content[0].text, /ctx_search/);
  assert.ok(Buffer.byteLength(replaced.content[0].text) < Buffer.byteLength(logText) / 20);
  console.log(`post-execute replace ok: ${Buffer.byteLength(logText)} B -> ${Buffer.byteLength(replaced.content[0].text)} B`);

  // post-execute: 小结果不动
  nextCalled = false;
  const kept = await post(
    { name: 'bash', arguments: { command: 'ls' }, agent: fakeAgent },
    { isError: false, content: [{ type: 'text', text: 'a\nb' }] },
    async () => { nextCalled = true; return { kind: 'accept' }; },
  );
  assert.equal(kept.kind, 'accept');
  assert.equal(kept.content, undefined);
  assert.equal(nextCalled, true);
  console.log('post-execute small keep ok');

  // #1648: cat/read 自己的指令文件（~/.dsh/AGENTS.md）大输出整段放行，不替换
  mkdirSync(join(home, '.dsh'), { recursive: true });
  const ownText = '# instructions\n' + 'rule line\n'.repeat(1000);
  writeFileSync(join(home, '.dsh', 'AGENTS.md'), ownText);
  for (const exec of [
    { name: 'bash', arguments: { command: `cat ${join(home, '.dsh', 'AGENTS.md')}` }, agent: fakeAgent },
    { name: 'bash', arguments: { command: 'cat ~/.dsh/AGENTS.md' }, agent: fakeAgent },
    { name: 'read', arguments: { path: join(home, '.dsh', 'AGENTS.md') }, agent: fakeAgent },
  ]) {
    nextCalled = false;
    const keptOwn = await post(exec, { isError: false, content: [{ type: 'text', text: ownText }] },
      async () => { nextCalled = true; return { kind: 'accept' }; });
    assert.equal(nextCalled, true, JSON.stringify(exec.arguments));
    assert.equal(keptOwn.content, undefined, JSON.stringify(exec.arguments));
  }
  // 对照：grep 命中 .dsh 的大输出仍替换；cat 项目大日志已在上面验过替换
  const grepReplaced = await post(
    { name: 'grep', arguments: { pattern: 'rule', path: join(home, '.dsh') }, agent: fakeAgent },
    { isError: false, content: [{ type: 'text', text: logText }] },
    async () => ({ kind: 'accept' }),
  );
  assert.ok(grepReplaced.content, 'grep big output still replaced');
  assert.match(grepReplaced.content[0].text, /ctx_search/);
  console.log('own instruction file whole + grep still replaced ok');

  // agent/created: 指引段注入
  const created = listeners.get('agent/created');
  await created({ agent: fakeAgent, source: 'startup' });
  assert.ok(sections.some((s) => s.name === 'context-mode:guidance'), JSON.stringify(sections.map((s) => s.name)));
  console.log('agent/created sections:', sections.map((s) => s.name).join(', '));

  console.log('ALL PASS');
} finally {
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
  // 引擎子进程由 pool 持有，测试进程直接退出
  setTimeout(() => process.exit(0), 200);
}
