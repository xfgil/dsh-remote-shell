/**
 * 冒烟：用假的 ctx 跑一遍 apply()，确认三个工具都真的注册上了、schema 合法。
 * 跑法：node test/host-smoke.mjs
 *
 * 为什么要这一步：宿主 `tools.register()` 只校验 output.schema 和 name，
 * `parameters` 写错**不会当场报错**，而是静默漏到上游，那次会话此后每次请求都 400。
 * 所以这里把注册拿到的对象逐条验一遍。
 */
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const m = await import(pathToFileURL(join(here, '..', 'lib', 'index.js')).href);

const registered = [];
const fakeTools = {
  register(tool) {
    registered.push(tool);
    return () => {};
  },
};

const fakeCtx = {
  get: (name) => (name === 'tools' ? fakeTools : undefined),
  inject: () => { throw new Error('不该走到 inject 兜底（get 已拿到 tools）'); },
  logger: { info: () => {} },
};

m.apply(fakeCtx, {
  hosts: { mix2s: { kind: 'posix' }, dsh: { kind: 'windows' } },
});

assert.equal(registered.length, 3, `应该注册 3 个工具，实际 ${registered.length}`);

const names = registered.map((t) => t.name).sort();
assert.deepEqual(names, ['remote_exec', 'remote_read', 'remote_write'], `工具名不对：${names}`);

for (const tool of registered) {
  // 裸 register 的硬规矩：parameters 必须是完整 JSON Schema。
  assert.equal(tool.parameters?.type, 'object', `${tool.name}: parameters.type 必须是 object`);
  assert.ok(tool.parameters?.properties, `${tool.name}: parameters.properties 缺失`);
  assert.ok(Array.isArray(tool.parameters?.required), `${tool.name}: required 必须是数组`);
  for (const key of tool.parameters.required) {
    assert.ok(tool.parameters.properties[key], `${tool.name}: required 里的 ${key} 没在 properties 里定义`);
  }
  // output.schema 不能是 { type: 'json' }（defineTool 的私有简写）。
  assert.notEqual(tool.output?.schema?.type, 'json', `${tool.name}: output.schema 不能写 { type: 'json' }`);
  assert.equal(typeof tool.execute, 'function', `${tool.name}: 缺 execute`);
  assert.equal(typeof tool.description, 'string', `${tool.name}: 缺 description`);
  assert.ok(tool.description.length > 20, `${tool.name}: description 太短，模型看不懂`);
}
console.log('✔ 三个工具注册通过，schema 合法');

// get 拿到了 tools，inject 兜底就不该再走一遍 —— 否则工具会注册两份。
// 这是真实撞过的坑：两条路都成的时候没去重，模型会看到两个同名工具。
{
  let injectCalled = false;
  const seen = [];
  const ctx3 = {
    get: (n) => (n === 'tools' ? { register: (t) => { seen.push(t); return () => {}; } } : undefined),
    inject: () => { injectCalled = true; },
    logger: { info: () => {} },
  };
  m.apply(ctx3, { hosts: { mix2s: { kind: 'posix' } } });
  assert.equal(seen.length, 3, `应注册 3 个，实际 ${seen.length}（说明两条路都跑了）`);
  assert.equal(injectCalled, false, 'get 已成功时不该再走 inject');
  console.log('✔ 两条注册路径不重复');
}

// 白名单为空时，任何调用都该被拒 —— 这是安全底线
const empty = [];
const fakeCtx2 = {
  get: () => ({ register: (t) => { empty.push(t); return () => {}; } }),
  inject: () => {}, logger: { info: () => {} },
};
// 新模块实例才能绕过 registered 去重，这里直接验 resolveHost
assert.throws(() => m.resolveHost(m.mergeConfig({}), 'mix2s'), /不在白名单/);
console.log('✔ 未配置白名单时拒绝一切主机');

console.log('\n全部通过');
