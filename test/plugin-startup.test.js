'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { launchThenRestore, restoreEnabledPagePlugins } = require('../src/core/plugin-startup.js');

test('ChatGPT launch begins before gateway and plugin prerequisites finish', async () => {
  const calls = [];
  let finishLaunch;
  let finishPrerequisites;
  const launchTask = new Promise((resolve) => { finishLaunch = resolve; });
  const prerequisites = new Promise((resolve) => { finishPrerequisites = resolve; });
  const task = launchThenRestore({
    launch: () => { calls.push('launch'); return launchTask; },
    prerequisites,
    restore: async (result) => { calls.push(['restore', result]); },
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['launch']);
  finishLaunch({ ok: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['launch']);
  finishPrerequisites();
  await task;
  assert.deepEqual(calls, ['launch', ['restore', { ok: true }]]);
});

test('enabled page plugins restore after launch in order on the same CDP port', async () => {
  const calls = [];
  const result = await restoreEnabledPagePlugins({
    ctx: {
      plugins: {
        isActive: (id) => ['usage-statusline', 'voice-input'].includes(id),
        config: () => ({ balance: { enabled: true } }),
      },
    },
    cdpPort: 9338,
    resumeUsageStatusline: async (options) => { calls.push(['usage', await options.findPort()]); return { ok: true }; },
    resumeChatGptBalance: async (options) => { calls.push(['balance', await options.findPort()]); return { ok: true }; },
    resumeVoiceInput: async (options) => { calls.push(['voice', await options.findPort()]); return { ok: true }; },
  });

  assert.deepEqual(calls, [['usage', 9338], ['balance', 9338], ['voice', 9338]]);
  assert.deepEqual(result.map(({ id, ok }) => [id, ok]), [
    ['usage-statusline', true], ['balance', true], ['voice-input', true],
  ]);
});

test('客户端进程确认后立即返回，插件失败可单独重试且不会再次启动客户端', async (t) => {
  t.mock.method(require('../src/core/chatgpt-install.js'), 'resolveChatGptExe', async () => null);
  t.mock.method(require('../src/core/chatgpt-launch.js'), 'relaunchChatGpt', async () => { throw new Error('禁止真实重启'); });
  const handlers = new Map(), logs = [];
  let started = 0, attempts = 0, finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const ctx = {
    paths: {APP_DIR:'unused'}, store: {get:()=>({})}, onLogEvent(){}, log:entry=>logs.push(entry),
    plugins:{isActive:id=>id==='voice-input'},
  };
  require('../src/core/ipc.js').registerIpc({
    ipcMain:{handle:(key,fn)=>handlers.set(key,fn)}, ctx,
    resolveExe:async()=> 'test.exe',
    restartClient:async()=>{started++;return {ok:true,pid:77,exe:'test.exe'};},
    restorePagePlugins:async()=> ++attempts === 1 ? pending : [{id:'voice-input',ok:true}],
  });
  let reply;
  const launch = handlers.get('gptplus:chatgpt:relaunch')(null).then(r=>{reply=r;});
  for(let i=0;i<12&&!reply;i++) await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reply?.ok,true);
  assert.equal(attempts,1);
  finish([{id:'voice-input',ok:false,error:'模拟页面超时'}]);
  await launch;
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(logs.some(e=>e.pluginWarning && /语音输入/.test(e.msg)));
  const result = await handlers.get('gptplus:chatgpt:plugins:retry')(null);
  assert.equal(result.ok,true);
  assert.equal(attempts,2);
  assert.equal(started,1);
});

test('新的重启完成后，旧插件任务的超时不再打扰用户', async () => {
  const handlers = new Map(), logs = [];
  let attempts = 0, finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const ctx = {
    paths: { APP_DIR: 'unused' }, store: { get: () => ({}) }, onLogEvent() {}, log: entry => logs.push(entry),
    plugins: { isActive: id => id === 'voice-input' },
  };
  require('../src/core/ipc.js').registerIpc({
    ipcMain: { handle: (key, fn) => handlers.set(key, fn) }, ctx,
    resolveExe: async () => 'test.exe',
    restartClient: async () => ({ ok: true, pid: 88, exe: 'test.exe' }),
    restorePagePlugins: async () => ++attempts === 1 ? pending : [{ id: 'voice-input', ok: true }],
  });
  const restart = handlers.get('gptplus:chatgpt:relaunch');
  await restart(null);
  await restart(null);
  finish([{ id: 'voice-input', ok: false, error: '旧窗口超时' }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(logs.some(e => e.pluginWarning), false);
});
