'use strict';
// 3.5.0 agent kinds (spec §5): kind selection at connect (incl. older controlled programs), versions, connect step,
// Computer Use warnings from real Status data.
const test = require('node:test');
const assert = require('node:assert');
const A = require('../src/shared/agents');

test('cmpVer: numeric core, pre-release before release, rc.2 < rc.10', () => {
  assert.strictEqual(A.cmpVer('2.4.3', '2.4.3'), 0);
  assert.ok(A.cmpVer('2.4.3', '2.4.4') < 0);
  assert.ok(A.cmpVer('2.10.0', '2.9.9') > 0);
  assert.ok(A.cmpVer('0.3.0-rc.2', '0.3.0') < 0);
  assert.ok(A.cmpVer('0.3.0', '0.3.0-rc.2') > 0);
  assert.ok(A.cmpVer('0.3.0-rc.2', '0.3.0-rc.10') < 0);
  assert.ok(A.cmpVer('0.3.0-rc.2', '0.2.9') > 0);
  assert.ok(A.cmpVer('0.3.0-beta.1', '0.3.0-rc.1') < 0);
  assert.strictEqual(A.cmpVer('v2.4.3', '2.4.3'), 0);
  assert.deepStrictEqual(['0.3.0', '0.3.0-rc.10', '0.2.1', '0.3.0-rc.2'].sort(A.cmpVer), ['0.2.1', '0.3.0-rc.2', '0.3.0-rc.10', '0.3.0']);
});

test('pickKind: the default if the controlled end lists it, else OpenCode (no Info.agents = older program)', () => {
  assert.strictEqual(A.pickKind('dsh', ['opencode', 'dsh']), 'dsh');
  assert.strictEqual(A.pickKind('opencode', ['opencode', 'dsh']), 'opencode');
  assert.strictEqual(A.pickKind('dsh', undefined), 'opencode', '3.4.0 controlled');
  assert.strictEqual(A.pickKind('dsh', null), 'opencode');
  assert.strictEqual(A.pickKind('dsh', ['opencode']), 'opencode');
  assert.strictEqual(A.pickKind('opencode', undefined), 'opencode');
  assert.strictEqual(A.pickKind(undefined, ['opencode', 'dsh']), 'dsh', 'no stored kind = DSH');
  assert.strictEqual(A.pickKind('bogus', ['opencode', 'dsh']), 'dsh');
  assert.strictEqual(A.fallbackReason('dsh', undefined), 'old');
  assert.strictEqual(A.fallbackReason('dsh', ['opencode']), 'unsupported');
  assert.strictEqual(A.fallbackReason('dsh', ['opencode', 'dsh']), null);
  assert.strictEqual(A.fallbackReason('opencode', undefined), null);
  assert.strictEqual(A.FALLBACK_TEXT.old, '客戶程式是舊版，不支援 DSH，這台使用 OpenCode');
});

test('installedVersion: components.<kind>, else agent.version of the same kind (3.4.0 status = OpenCode)', () => {
  assert.strictEqual(A.installedVersion({ components: { opencode: '2.4.3', dsh: '0.3.0-rc.2' } }, 'dsh'), '0.3.0-rc.2');
  assert.strictEqual(A.installedVersion({ components: { opencode: '2.4.3', dsh: null } }, 'dsh'), null);
  assert.strictEqual(A.installedVersion({ components: { opencode: null }, agent: { version: '2.4.3' } }, 'opencode'), '2.4.3', '3.4.0: no agent.kind');
  assert.strictEqual(A.installedVersion({ components: {}, agent: { kind: 'dsh', version: '0.3.0-rc.2' } }, 'dsh'), '0.3.0-rc.2');
  assert.strictEqual(A.installedVersion({ components: {}, agent: { kind: 'dsh', version: '0.3.0-rc.2' } }, 'opencode'), null);
  assert.strictEqual(A.installedVersion(null, 'dsh'), null);
});

test('last connect step: one wording true either way until the agent is known to be installed (VM 3.5.0 O-1)', () => {
  // the connect dialog shows it before the first Status (undefined), so missing (null) and unknown read the same
  assert.strictEqual(A.agentStep('dsh', null), '客戶電腦啟動 Agent（第一次要先下載 DSH 約 180 MB、解壓約 1 分鐘）');
  assert.strictEqual(A.agentStep('dsh', undefined), '客戶電腦啟動 Agent（第一次要先下載 DSH 約 180 MB、解壓約 1 分鐘）');
  assert.strictEqual(A.agentStep('dsh', '0.3.0-rc.2'), '啟動 Agent');
  assert.strictEqual(A.agentStep('opencode', null), '客戶電腦啟動 Agent（第一次要先下載 OpenCode 約 130 MB）');
  assert.strictEqual(A.agentStep('opencode', undefined), '客戶電腦啟動 Agent（第一次要先下載 OpenCode 約 130 MB）');
  assert.strictEqual(A.agentStep('opencode', '2.4.3'), '啟動 Agent');
});

test('Computer Use warnings from real data: Windows 10, CaptureService disabled, ARM', () => {
  const st = (build, arch, cap) => ({ system: { os: { caption: 'Windows', build, arch }, captureService: cap } });
  assert.deepStrictEqual(A.cuProblems(st('26100.4061', 'x64', 'ok')), []);
  assert.deepStrictEqual(A.cuProblems(st('26100', 'x64', 'unknown')), [], 'unknown is not a warning');
  const w10 = A.cuProblems(st('19045.6456', 'x64', 'ok'));
  assert.strictEqual(w10.length, 1); assert.match(w10[0], /只支援 Windows 11/);
  const vm = A.cuProblems(st('26300.9974', 'arm64', 'disabled')); // the test VM
  assert.strictEqual(vm.length, 2);
  assert.match(vm[0], /畫面擷取服務.*CaptureService.*被停用/);
  assert.match(vm[1], /ARM 電腦用模擬執行（未實測）/);
  assert.deepStrictEqual(A.cuProblems(st('', '', 'ok'), { arch: 'arm64' }).length, 1, 'Info.arch when the status has no arch');
  assert.deepStrictEqual(A.cuProblems(st('', 'x64', 'ok')), [], 'no build → no Windows 10 guess');
  assert.deepStrictEqual(A.cuProblems(null), []);
  assert.strictEqual(A.osBuild(st('22000.1', 'x64')), 22000);
  assert.strictEqual(A.machineArch(st('1', 'ARM64')), 'arm64');
});
