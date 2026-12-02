/**
 * dsh-remote-shell — 给 agent 三个远程工具，走系统 `ssh.exe`。
 *
 * 为什么不替换 fs / subprocess：
 * 这两个在宿主里是**单槽位服务**，一个 profile 只能有一个。`dsh-ssh` 那类插件
 * 是「换执行世界」，装上之后本机的 read/write/bash 背后全变成远程主机，
 * 而且路径会静默映射过去、不报错。这里反过来：**只注册工具，不碰服务**，
 * 本机那套一点不动，远程是额外多出来的能力。
 *
 * 为什么走 ssh.exe 而不是 ssh2 库：
 * `~/.ssh/config` 里已经有 IdentityFile / Port / ProxyJump / ServerAliveInterval，
 * ssh.exe 免费继承这些；ssh2 库得把 OpenSSH 配置语法再抄一遍，还认不全。
 *
 * 12D 那台的默认 shell 是 cmd、输出 GBK，中文在管道里会烂成 `��`。所以
 * kind=windows 的主机一律走 `powershell -EncodedCommand`（参数是 base64 的
 * UTF-16LE，不经过 cmd 解析），并且用 -NoProfile 保证输出是 UTF-8。
 */

import { spawn } from 'node:child_process';

/** 一个主机条目允许的 kind。 */
const KINDS = new Set(['posix', 'windows']);

/** 默认配置。 */
const DEFAULTS = {
  hosts: {},
  defaultTimeoutMs: 60000,
  maxTimeoutMs: 300000,
  sshPath: '',
  maxOutputBytes: 200000,
};

/** 合并用户配置。 */
function mergeConfig(raw) {
  const cfg = { ...DEFAULTS };
  if (raw && typeof raw === 'object') {
    if (raw.hosts && typeof raw.hosts === 'object') cfg.hosts = raw.hosts;
    if (Number.isFinite(raw.defaultTimeoutMs)) cfg.defaultTimeoutMs = raw.defaultTimeoutMs;
    if (Number.isFinite(raw.maxTimeoutMs)) cfg.maxTimeoutMs = raw.maxTimeoutMs;
    if (typeof raw.sshPath === 'string') cfg.sshPath = raw.sshPath;
    if (Number.isFinite(raw.maxOutputBytes)) cfg.maxOutputBytes = raw.maxOutputBytes;
  }
  return cfg;
}

/** 解析一个主机别名到 { name, kind }，不在白名单就抛。 */
function resolveHost(cfg, name) {
  const key = typeof name === 'string' ? name.trim() : '';
  if (!key) throw new Error('remote: host 必填（白名单里没有空名字）');
  const entry = cfg.hosts[key];
  if (!entry) {
    const allowed = Object.keys(cfg.hosts).join(', ') || '（未配置任何主机）';
    throw new Error(`remote: 主机 "${key}" 不在白名单里。允许的有：${allowed}`);
  }
  const kind = typeof entry === 'string' ? entry : entry?.kind;
  if (!KINDS.has(kind)) {
    throw new Error(`remote: 主机 "${key}" 的 kind 非法（${JSON.stringify(kind)}），只能是 posix 或 windows`);
  }
  return { name: key, kind, entry: typeof entry === 'object' ? entry : {} };
}

/** 定位 ssh.exe：配置优先，其次 PATH，最后 Windows 自带路径。 */
function resolveSshPath(cfg) {
  if (cfg.sshPath) return cfg.sshPath;
  return 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';
}

/** 把一段脚本编码成 PowerShell -EncodedCommand 需要的 base64(UTF-16LE)。 */
function encodePowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * 按主机类型把一段「逻辑命令」封装成真正的远程命令行参数数组。
 *
 * posix：交给 bash -lc，脚本原样传，只做单引号转义。
 * windows：PowerShell -EncodedCommand，完全绕开 cmd 的转义和 GBK。
 */
function buildRemoteArgv(host, command, cwd) {
  if (host.kind === 'windows') {
    const lines = [];
    // 输出统一 UTF-8，否则中文一过管道就成 ??。
    lines.push('[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)');
    lines.push('$OutputEncoding = [System.Text.UTF8Encoding]::new($false)');
    lines.push('$ProgressPreference = "SilentlyContinue"');
    if (cwd) lines.push(`Set-Location -LiteralPath ${psQuote(cwd)}`);
    lines.push(command);
    return ['powershell', '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(lines.join('\n'))];
  }
  // posix：脚本 base64 后再解码执行，而不是 `bash -lc '<script>'`。
  // 2026-11-23 实测：Termux 的 sshd 会把 `bash -lc 'exit 7'` 的退出码抹成 0，
  // 而 `base64 -d | bash -s` 能原样传出 7。顺带也免掉了引号层数。
  const script = cwd ? `cd -- ${shQuote(cwd)} && ${command}` : command;
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  // ⚠️ ssh.exe 把 argv 用空格**拼接后**发出去，远端再自己解析，引号不保留。
  // 所以这里必须手动带引号，否则 `bash -c echo xxx | base64 -d` 会被拆散。
  // base64 字符集是 [A-Za-z0-9+/=]，单引号里绝对安全。
  return ['bash', '-c', `'echo ${b64} | base64 -d | bash -s'`];
}

/** POSIX 单引号转义。 */
function shQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

/** PowerShell 单引号字面量转义（单引号内只有 ' 需要写成 ''）。 */
function psQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

/**
 * 跑一次远程命令，收集 stdout/stderr/退出码。
 *
 * 用 spawn + 参数数组，不拼字符串：路径里有空格也只是参数的一部分。
 */
function runSsh({ sshPath, host, remoteArgv, timeoutMs, stdin, signal }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(sshPath, [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=10',
      host,
      ...remoteArgv,
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

    const chunks = [];
    const errs = [];
    let truncated = false;
    const limit = 8 * 1024 * 1024; // 硬上限，防止 pid 挂住时把内存吃穿
    let total = 0;

    const pushOut = (buf) => {
      total += buf.length;
      if (total > limit) { truncated = true; return; }
      chunks.push(buf);
    };

    child.stdout.on('data', pushOut);
    child.stderr.on('data', (buf) => { if (errs.length < 4096) errs.push(buf); });

    if (stdin !== undefined && stdin !== null) child.stdin.end(stdin);
    else child.stdin.end();

    const timer = setTimeout(() => {
      if (settled) return;
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`remote: 启动 ssh 失败：${error?.message ?? error}`));
    });

    child.on('close', (code, sig) => {
      finish({
        exitCode: typeof code === 'number' ? code : -1,
        signal: sig ?? null,
        stdout: Buffer.concat(chunks).toString('utf8'),
        stderr: Buffer.concat(errs).toString('utf8'),
        truncated,
        timedOut: sig === 'SIGTERM' || (code === null && sig !== null),
      });
    });

    if (signal) {
      if (signal.aborted) {
        try { child.kill(); } catch { /* ignore */ }
      } else {
        signal.addEventListener('abort', () => { try { child.kill(); } catch { /* ignore */ } }, { once: true });
      }
    }
  });
}

/** 截断超长输出，保留头尾，中间说明省略了多少。 */
function clip(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return text;
  const size = Buffer.byteLength(text, 'utf8');
  if (size <= maxBytes) return text;
  const half = Math.floor(maxBytes / 2);
  const head = text.slice(0, half);
  const tail = text.slice(-half);
  return `${head}\n\n…（省略 ${size - maxBytes} 字节）…\n\n${tail}`;
}

/** POSIX 单引号转义，供远端 sed/cat 使用。 */
function normalizeTimeout(cfg, value) {
  const wanted = Number.isFinite(value) ? value : cfg.defaultTimeoutMs;
  const floor = Math.max(1000, Math.floor(wanted));
  return Math.min(floor, cfg.maxTimeoutMs);
}

/**
 * 把远程读写文件也用命令实现，而不是 SFTP。
 *
 * 理由：SFTP 在 Windows 目标上路径要先过一遍 MSYS 转换（C:\Users → C://Users），
 * 反而更碎；用 PowerShell / cat 读写，编码由我们自己的 -EncodedCommand 控制。
 */

/** 生成「读文件前 N 行」的远程脚本。 */
function readScript(kind, path, offset, limit) {
  if (kind === 'windows') {
    return [
      `$p = ${psQuote(path)}`,
      'if (-not (Test-Path -LiteralPath $p)) { Write-Error "no such file: $p"; exit 3 }',
      'if (Test-Path -LiteralPath $p -PathType Container) { Write-Error "is a directory: $p"; exit 4 }',
      `$lines = Get-Content -LiteralPath $p -Encoding UTF8`,
      `$lines | Select-Object -Skip ${Math.max(0, offset - 1)} -First ${limit} | ForEach-Object { $_ }`,
    ].join('\n');
  }
  return [
    `p=${shQuote(path)}`,
    '[ -e "$p" ] || { echo "no such file: $p" >&2; exit 3; }',
    '[ -d "$p" ] && { echo "is a directory: $p" >&2; exit 4; }',
    `tail -n +${Math.max(1, offset)} "$p" | head -n ${limit} | cat -n`,
  ].join('\n');
}

/** 把内容写成 base64 再在远端解码，避免引号、换行、编码三重麻烦。 */
function writeScript(kind, path, base64) {
  if (kind === 'windows') {
    return [
      `$p = ${psQuote(path)}`,
      '$dir = Split-Path -Parent $p',
      'if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }',
      `$b64 = ${psQuote(base64)}`,
      '$text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))',
      '[IO.File]::WriteAllText($p, $text, [Text.UTF8Encoding]::new($false))',
      'Write-Output ("written: " + $p)',
    ].join('\n');
  }
  return [
    `p=${shQuote(path)}`,
    'mkdir -p "$(dirname "$p")"',
    `printf '%s' ${shQuote(base64)} | base64 -d > "$p"`,
    'echo "written: $p"',
  ].join('\n');
}

/** 统一的结果形状。 */
function resultOf(host, command, raw) {
  return {
    host,
    command,
    exitCode: raw.exitCode,
    stdout: raw.stdout,
    stderr: raw.stderr,
    timedOut: raw.timedOut === true,
    truncated: raw.truncated === true,
  };
}

export function apply(ctx, rawConfig = {}) {
  const cfg = mergeConfig(rawConfig);
  const sshPath = resolveSshPath(cfg);

  const log = (...args) => {
    try { (ctx.logger ?? ctx.root?.logger)?.info?.('[remote-shell]', ...args); } catch { /* ignore */ }
  };

  let registered = false;

  const mount = (toolCtx) => {
    if (registered === true) return;
    if (!toolCtx || typeof toolCtx.tools?.register !== 'function') return;
    registered = true;

    try {
      toolCtx.effect(() => toolCtx.tools.register({
        name: 'remote_exec',
        description:
          '在被允许的远程主机上执行一条命令并返回 stdout / stderr / 退出码。'
          + 'host 必须是配置里白名单的别名（当前：' + (Object.keys(cfg.hosts).join(', ') || '无') + '）。'
          + 'posix 主机走 bash -lc，windows 主机走 PowerShell（已自动处理编码，中文不会乱码）。'
          + '要读文件内容用 remote_read，要写文件用 remote_write，别用 echo 拼。'
          + '命令跑超时会返回 timedOut=true 且命令被终止。',
        parameters: {
          type: 'object',
          properties: {
            host: { type: 'string', description: '主机别名，必须在白名单内（如 mix2s / dsh）。' },
            command: { type: 'string', description: '要执行的命令。posix 按 bash 语法，windows 按 PowerShell 语法。' },
            cwd: { type: 'string', description: '可选工作目录。posix 用绝对路径，windows 用 Win 路径。' },
            timeoutMs: { type: 'number', description: `超时毫秒数，默认 ${cfg.defaultTimeoutMs}，上限 ${cfg.maxTimeoutMs}。` },
          },
          required: ['host', 'command'],
        },
        output: {
          schema: { description: '执行结果：{ host, command, exitCode, stdout, stderr, timedOut, truncated }' },
          render: (_args, value) => [{ type: 'text', text: renderExec(value) }],
        },
        isConcurrencySafe: () => true,
        execute: async (args, execCtx) => {
          const host = resolveHost(cfg, args?.host);
          const command = typeof args?.command === 'string' ? args.command : '';
          if (!command.trim()) throw new Error('remote_exec: command 必填');
          const remoteArgv = buildRemoteArgv(host, command, typeof args?.cwd === 'string' ? args.cwd : '');
          const raw = await runSsh({
            sshPath, host: host.name, remoteArgv,
            timeoutMs: normalizeTimeout(cfg, args?.timeoutMs),
            signal: execCtx?.signal,
          });
          raw.stdout = clip(raw.stdout, cfg.maxOutputBytes);
          raw.stderr = clip(raw.stderr, cfg.maxOutputBytes);
          return resultOf(host.name, command, raw);
        },
      }));
    } catch (error) {
      log(`remote_exec 注册失败: ${error?.message ?? error}`);
    }

    try {
      toolCtx.effect(() => toolCtx.tools.register({
        name: 'remote_read',
        description:
          '读远程主机上的一个文本文件（带行号）。'
          + 'host 必须是白名单别名。path 用该主机本地的绝对路径（windows 主机用 C:\\... 写法）。'
          + 'offset 是 1 起的起始行，limit 最多返回多少行（默认 2000）。'
          + '读不了二进制文件；要 grep 大量内容用 remote_exec 跑 grep / Select-String。',
        parameters: {
          type: 'object',
          properties: {
            host: { type: 'string', description: '主机别名。' },
            path: { type: 'string', description: '远程文件的绝对路径。' },
            offset: { type: 'number', description: '起始行（1 起），默认 1。' },
            limit: { type: 'number', description: '最多返回行数，默认 2000。' },
            timeoutMs: { type: 'number', description: '超时毫秒数。' },
          },
          required: ['host', 'path'],
        },
        output: {
          schema: { description: '读取结果：{ host, path, exitCode, content, stderr }' },
          render: (_args, value) => [{ type: 'text', text: renderRead(value) }],
        },
        isConcurrencySafe: () => true,
        execute: async (args, execCtx) => {
          const host = resolveHost(cfg, args?.host);
          const path = typeof args?.path === 'string' ? args.path.trim() : '';
          if (!path) throw new Error('remote_read: path 必填');
          const offset = Number.isFinite(args?.offset) && args.offset > 0 ? Math.floor(args.offset) : 1;
          const limit = Number.isFinite(args?.limit) && args.limit > 0 ? Math.floor(args.limit) : 2000;
          const script = readScript(host.kind, path, offset, limit);
          const raw = await runSsh({
            sshPath, host: host.name, remoteArgv: buildRemoteArgv(host, script, ''),
            timeoutMs: normalizeTimeout(cfg, args?.timeoutMs),
            signal: execCtx?.signal,
          });
          return {
            host: host.name,
            path,
            exitCode: raw.exitCode,
            content: clip(raw.stdout, cfg.maxOutputBytes),
            stderr: raw.stderr,
          };
        },
      }));
    } catch (error) {
      log(`remote_read 注册失败: ${error?.message ?? error}`);
    }

    try {
      toolCtx.effect(() => toolCtx.tools.register({
        name: 'remote_write',
        description:
          '把文本内容写到远程主机的一个文件（会创建父目录，覆盖已有内容）。'
          + 'host 必须是白名单别名。内容按 UTF-8 写入，中文安全。'
          + '只写文本；要跑脚本改动系统请用 remote_exec。',
        parameters: {
          type: 'object',
          properties: {
            host: { type: 'string', description: '主机别名。' },
            path: { type: 'string', description: '远程文件的绝对路径。' },
            content: { type: 'string', description: '要写入的完整文本（会覆盖原文件）。' },
            timeoutMs: { type: 'number', description: '超时毫秒数。' },
          },
          required: ['host', 'path', 'content'],
        },
        output: {
          schema: { description: '写入结果：{ host, path, exitCode, stdout, stderr }' },
          render: (_args, value) => [{ type: 'text', text: renderWrite(value) }],
        },
        execute: async (args, execCtx) => {
          const host = resolveHost(cfg, args?.host);
          const path = typeof args?.path === 'string' ? args.path.trim() : '';
          if (!path) throw new Error('remote_write: path 必填');
          const content = typeof args?.content === 'string' ? args.content : '';
          const base64 = Buffer.from(content, 'utf8').toString('base64');
          const script = writeScript(host.kind, path, base64);
          const raw = await runSsh({
            sshPath, host: host.name, remoteArgv: buildRemoteArgv(host, script, ''),
            timeoutMs: normalizeTimeout(cfg, args?.timeoutMs),
            signal: execCtx?.signal,
          });
          if (raw.exitCode !== 0) {
            throw new Error(`remote_write 失败（exit ${raw.exitCode}）：${raw.stderr.trim() || '无错误输出'}`);
          }
          return { host: host.name, path, exitCode: raw.exitCode, stdout: raw.stdout, stderr: raw.stderr };
        },
      }));
    } catch (error) {
      log(`remote_write 注册失败: ${error?.message ?? error}`);
    }

    log('三个工具已注册，白名单主机：', Object.keys(cfg.hosts).join(', ') || '无');
  };

  // ① 当场拿 tools（热重载走这条）
  try {
    const immediate = ctx.get?.('tools');
    if (immediate && typeof immediate.register === 'function') {
      mount({ tools: immediate, effect: (fn) => fn() });
    }
  } catch { /* 拿不到就走下面 */ }

  // ② inject 兜底（冷启动、tools 晚于本插件就绪）
  if (registered !== true) {
    try {
      ctx.inject(['tools'], (toolCtx) => mount(toolCtx));
    } catch (error) {
      log(`tools 注入失败: ${error?.message ?? error}`);
    }
  }
}

/** 给模型看的执行结果摘要。 */
function renderExec(value) {
  const head = `[${value.host}] exit=${value.exitCode}${value.timedOut ? ' 超时终止' : ''}${value.truncated ? ' 输出被截断' : ''}`;
  const parts = [head];
  if (value.stdout?.trim()) parts.push('--- stdout ---\n' + value.stdout.trimEnd());
  if (value.stderr?.trim()) parts.push('--- stderr ---\n' + value.stderr.trimEnd());
  if (!value.stdout?.trim() && !value.stderr?.trim()) parts.push('（无输出）');
  return parts.join('\n');
}

function renderRead(value) {
  const head = `[${value.host}] ${value.path} exit=${value.exitCode}`;
  if (value.exitCode !== 0) return `${head}\n${(value.stderr || value.content || '').trim()}`;
  return `${head}\n${value.content}`;
}

function renderWrite(value) {
  return `[${value.host}] 已写入 ${value.path}\n${(value.stdout || '').trim()}`;
}

export { DEFAULTS, mergeConfig, resolveHost, buildRemoteArgv, runSsh, encodePowerShell };
