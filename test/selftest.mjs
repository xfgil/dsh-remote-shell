/**
 * 自测：走插件自己的代码路径（buildRemoteArgv + runSsh），真连两台主机。
 * 跑法：node test/selftest.mjs
 *
 * 这不是 mock 测试 —— 连不上、编码坏了、退出码被吞了，它都要红给你看。
 */
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const m = await import(pathToFileURL(join(here, '..', 'lib', 'index.js')).href);

const cfg = m.mergeConfig({
  hosts: { mix2s: { kind: 'posix' }, dsh: { kind: 'windows' } },
  defaultTimeoutMs: 60000,
});

const SSH = 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';

/** 走插件自己的封装跑一次。 */
function run(hostName, command, opts = {}) {
  const host = m.resolveHost(cfg, hostName);
  const argv = m.buildRemoteArgv(host, command, opts.cwd ?? '');
  return m.runSsh({ sshPath: SSH, host: host.name, remoteArgv: argv, timeoutMs: opts.timeoutMs ?? 60000 });
}

// ── 1. 白名单：不在名单里必须抛，错误里带可用名单 ────────────────
{
  assert.throws(() => m.resolveHost(cfg, 'nope'), /不在白名单/);
  assert.throws(() => m.resolveHost(cfg, '  '), /必填/);
  assert.equal(m.resolveHost(cfg, 'mix2s').kind, 'posix');
  console.log('✔ 白名单校验');
}

// ── 2. mix2s：命令跑通，中文原样 ─────────────────────────────────
{
  const r = await run('mix2s', 'uname -m; echo MARK-中文');
  assert.equal(r.exitCode, 0, `mix2s 应退出 0，实际 ${r.exitCode}：${r.stderr}`);
  assert.match(r.stdout, /aarch64/, 'uname -m 应含 aarch64');
  assert.match(r.stdout, /MARK-中文/, '中文应原样返回');
  console.log('✔ mix2s 真连，中文完好');
}

// ── 3. 12D：PowerShell 编码走通 ──────────────────────────────────
{
  const r = await run('dsh', 'Write-Output "MARK-中文"');
  assert.equal(r.exitCode, 0, `12D 应退出 0，实际 ${r.exitCode}：${r.stderr}`);
  assert.match(r.stdout, /MARK-中文/, `12D 中文应完好，实际：${JSON.stringify(r.stdout)}`);
  console.log('✔ 12D 真连，中文完好');
}

// ── 4. 退出码必须原样传回（不能吞成 0） ──────────────────────────
// 这一条是 2026-11-23 的真坑：Termux 上 `bash -lc 'exit 7'` 回来的是 0。
{
  const r = await run('mix2s', 'exit 7');
  assert.equal(r.exitCode, 7, `退出码应原样返回，实际 ${r.exitCode}`);
  console.log('✔ 退出码传递（posix）');
}

// ── 5. 12D 的退出码 ─────────────────────────────────────────────
{
  const r = await run('dsh', 'exit 7');
  assert.equal(r.exitCode, 7, `12D 退出码应原样返回，实际 ${r.exitCode}`);
  console.log('✔ 退出码传递（windows）');
}

// ── 6. cwd 真的生效 ────────────────────────────────────────────
{
  const r = await run('mix2s', 'pwd', { cwd: '/data/data/com.termux/files/home' });
  assert.match(r.stdout, /com\.termux\/files\/home/, `cwd 未生效：${r.stdout}`);
  console.log('✔ cwd 生效（posix）');
}

console.log('\n全部通过');
