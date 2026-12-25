/**
 * 自己的指令文件整段放行（上游 context-mode #1648 / D-1648-OWN-CAT-1 的
 * DSH 插件层适配，引擎 vendored 不动）。
 *
 * 口径与上游 isOwnFile 一致：.md 文件，且位于 agent 自己的配置目录内
 * （DSH：$DSH_HOME 或 ~/.dsh，如 AGENTS.md、prompt-inject.md、插件包内
 * SKILL.md）或共享技能目录 ~/.agents/skills。项目里的 AGENTS.md 等
 * .md 不算自己的指令文件，照常走替换（上游测试同口径）。
 *
 * Bash 侧与上游 ownFileDump 一致：整条命令的输出就是这一个文件——
 * 一个 dump 命令（cat/head/tail/bat/less/more，上游另含 sed/jq，此处
 * 不做：sed 脚本形态多、jq 对 .md 无意义，命中时照旧替换、无回归）、
 * 一个文件参数、前面只允许 cd 步骤、无管道/重定向/命令替换/其它链式
 * 命令。本地多认未加引号的 $HOME/ 与 ${HOME}/ 前缀（上游只认 ~/）。
 *
 * 判断全程不抛错：任何异常/不确定一律返回 false，回到正常 hook 流程
 * （该替换的仍替换），绝不因放行逻辑关掉正常替换。
 */

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';

const DUMP_COMMANDS = new Set(['cat', 'head', 'tail', 'bat', 'less', 'more']);

function ownDirs(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME?.trim() ? env.HOME : homedir();
  const dshHome = env.DSH_HOME?.trim() ? resolve(env.DSH_HOME) : join(home, '.dsh');
  return [dshHome, join(home, '.agents', 'skills')];
}

function isInside(dir: string, abs: string): boolean {
  return abs === dir || abs.startsWith(dir + sep);
}

/** p（相对 cwd）是不是自己的指令文件。 */
export function isOwnInstructionFile(cwd: string, p: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    if (!p || extname(p).toLowerCase() !== '.md') return false;
    const dirs = ownDirs(env);
    const abs = resolve(cwd, p);
    // 含 .. 的路径不走字面判断（link/.. 在 OS 上是链接目标的父目录），只认 realpath。
    const hasParentStep = p.split(/[\\/]/).includes('..');
    if (!hasParentStep && dirs.some((d) => isInside(d, abs))) return true;
    try {
      const real = realpathSync.native(abs);
      return dirs.some((d) => {
        try {
          return isInside(realpathSync.native(d), real);
        } catch {
          return isInside(d, real);
        }
      });
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}

interface Word {
  text: string;
  /** 首字符被引号包住：shell 不展开 ~/ 与 $HOME。 */
  quotedStart: boolean;
}

/** 把命令切成 && 分隔的段、段内切词（认单/双引号与反斜杠转义）。
 *  出现管道/重定向/替换/分号/后台/换行等一律返回 null（不放行）。 */
function parseCommand(command: string): Word[][] | null {
  const segments: Word[][] = [[]];
  let word: Word | null = null;
  const endWord = () => {
    if (word) segments[segments.length - 1].push(word);
    word = null;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === ' ' || c === '\t') { endWord(); continue; }
    if (c === '&' && command[i + 1] === '&') { endWord(); segments.push([]); i++; continue; }
    if ('|;<>`\n\r'.includes(c) || c === '&') return null;
    if (c === '$' && command[i + 1] === '(') return null;
    if (!word) word = { text: '', quotedStart: c === "'" || c === '"' };
    if (c === "'" || c === '"') {
      const close = command.indexOf(c, i + 1);
      if (close < 0) return null;
      const inner = command.slice(i + 1, close);
      if (c === '"' && (inner.includes('$(') || inner.includes('`'))) return null;
      word.text += inner;
      i = close;
      continue;
    }
    if (c === '\\' && i + 1 < command.length) { word.text += command[++i]; continue; }
    word.text += c;
  }
  endWord();
  return segments.some((s) => s.length === 0) ? null : segments;
}

/** 未加引号的 ~/、$HOME/、${HOME}/ 按 shell 展开；其余原样。 */
function expandHome(word: Word, env: NodeJS.ProcessEnv): string {
  if (word.quotedStart) return word.text;
  const home = env.HOME?.trim() ? env.HOME : homedir();
  for (const prefix of ['~/', '$HOME/', '${HOME}/']) {
    if (word.text.startsWith(prefix)) return join(home, word.text.slice(prefix.length));
  }
  return word.text === '~' ? home : word.text;
}

/** 整条 Bash 命令的输出是不是一个自己的指令文件。 */
export function isOwnFileDump(cwd: string, command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    if (!command.toLowerCase().includes('.md')) return false;
    const segments = parseCommand(command);
    if (!segments) return false;
    let dir = cwd;
    for (let s = 0; s < segments.length; s++) {
      const words = segments[s];
      const name = words[0].text.split('/').pop() ?? '';
      if (name === 'cd' && s < segments.length - 1) {
        if (words.length !== 2) return false;
        dir = resolve(dir, expandHome(words[1], env));
        continue;
      }
      if (s !== segments.length - 1 || !DUMP_COMMANDS.has(name)) return false;
      const files: Word[] = [];
      for (let k = 1; k < words.length; k++) {
        const t = words[k].text;
        if (['-n', '-c', '--lines', '--bytes'].includes(t)) { k++; continue; }
        if (t.startsWith('-') && t !== '-') continue;
        files.push(words[k]);
      }
      if (files.length !== 1 || files[0].text === '-') return false;
      return isOwnInstructionFile(dir, expandHome(files[0], env), env);
    }
    return false;
  } catch {
    return false;
  }
}

/** read/bash 工具调用的目标是不是自己的指令文件（整段放行判据）。 */
export function isOwnToolCall(
  toolName: string,
  args: Record<string, unknown>,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    if (toolName === 'bash') {
      return typeof args.command === 'string' && isOwnFileDump(cwd, args.command, env);
    }
    if (toolName === 'read') {
      const p = typeof args.path === 'string' ? args.path
        : typeof args.file_path === 'string' ? args.file_path : '';
      return p !== '' && isOwnInstructionFile(cwd, expandHome({ text: p, quotedStart: false }, env), env);
    }
    return false;
  } catch {
    return false;
  }
}
