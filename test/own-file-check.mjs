// #1648 适配单测：自己的指令文件（~/.dsh/*.md、~/.agents/skills/*.md）
// cat/read 整段放行；其余大输出照常替换（判据返回 false）。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isOwnFileDump, isOwnInstructionFile, isOwnToolCall } from '../lib/own-file.js';

const home = mkdtempSync(join(tmpdir(), 'dsh-cm-home-'));
const project = mkdtempSync(join(tmpdir(), 'dsh-cm-proj-'));
const env = { HOME: home };
try {
  mkdirSync(join(home, '.dsh', 'skills', 'demo'), { recursive: true });
  mkdirSync(join(home, '.agents', 'skills', 'shared'), { recursive: true });
  mkdirSync(join(home, '.dsh', 'dir with space'), { recursive: true });
  const agents = join(home, '.dsh', 'AGENTS.md');
  const skill = join(home, '.dsh', 'skills', 'demo', 'SKILL.md');
  const shared = join(home, '.agents', 'skills', 'shared', 'SKILL.md');
  const spaced = join(home, '.dsh', 'dir with space', 'prompt-inject.md');
  const projMd = join(project, 'AGENTS.md');
  for (const f of [agents, skill, shared, spaced, projMd]) writeFileSync(f, 'x'.repeat(6000));

  // 放行：绝对/引号/~/$HOME/cd+相对/带空格/共享技能/head 计数
  const whole = [
    `cat ${agents}`,
    `cat '${skill}'`,
    `cat "${spaced}"`,
    'cat ~/.dsh/AGENTS.md',
    'cat $HOME/.dsh/AGENTS.md',
    'cat ${HOME}/.dsh/prompt-inject.md',
    `cd ${join(home, '.dsh')} && cat AGENTS.md`,
    `cd ~/.dsh/skills/demo && cat SKILL.md`,
    `head -n 200 ${agents}`,
    `cat -- ${shared}`,
    `bat ${agents}`,
  ];
  for (const cmd of whole) assert.equal(isOwnFileDump(project, cmd, env), true, cmd);

  // 不放行（照常替换）：项目 .md、普通大日志、两文件、链式、管道、重定向、
  // 命令替换、grep、引号内 ~ 不展开、.. 逃逸、非 .md、stdin
  const replaced = [
    `cat ${projMd}`,
    `cat ${join(project, 'big.log')}`,
    `cat ${agents} ${projMd}`,
    `cat ${agents} && cat ${projMd}`,
    `cat ${agents} | sort`,
    `cat ${agents} > /tmp/out.md`,
    `cat $(echo ${agents})`,
    `grep -r rule ${join(home, '.dsh')}`,
    "cat '~/.dsh/AGENTS.md'",
    `cat ${home}/.dsh/../secret.md`,
    `cat ${join(home, '.dsh', 'config.yaml')}`,
    'cat -',
    `echo hi && cat ${agents}`,
    `cat ${agents}; echo done`,
  ];
  for (const cmd of replaced) assert.equal(isOwnFileDump(project, cmd, env), false, cmd);

  // read 工具：自己的放行，项目的/相对项目的不放行，相对 .dsh 内放行
  assert.equal(isOwnToolCall('read', { path: agents }, project, env), true);
  assert.equal(isOwnToolCall('read', { file_path: skill }, project, env), true);
  assert.equal(isOwnToolCall('read', { path: projMd }, project, env), false);
  assert.equal(isOwnToolCall('read', { path: 'AGENTS.md' }, join(home, '.dsh'), env), true);
  assert.equal(isOwnToolCall('read', { path: 'AGENTS.md' }, project, env), false);
  assert.equal(isOwnToolCall('grep', { pattern: 'x', path: join(home, '.dsh') }, project, env), false);
  assert.equal(isOwnInstructionFile(project, join(home, '.dsh', 'missing.md'), env), true, '字面在 .dsh 内即算（文件不存在时工具本身会报错）');

  // DSH_HOME 覆盖：自己的目录随之走，~/.dsh 不再算
  const alt = mkdtempSync(join(tmpdir(), 'dsh-cm-alt-'));
  try {
    writeFileSync(join(alt, 'AGENTS.md'), 'x');
    const env2 = { HOME: home, DSH_HOME: alt };
    assert.equal(isOwnFileDump(project, `cat ${join(alt, 'AGENTS.md')}`, env2), true);
    assert.equal(isOwnFileDump(project, `cat ${agents}`, env2), false);
  } finally {
    rmSync(alt, { recursive: true, force: true });
  }

  console.log(`own-file ok: ${whole.length} whole, ${replaced.length} replaced, read/grep/DSH_HOME ok`);
} finally {
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
}
