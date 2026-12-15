'use strict';
// AgentConfig the controller sends (contract §3, spec 3.4.0 §2.2).
const test = require('node:test');
const assert = require('node:assert');
const { buildAgentConfig } = require('../src/main/agentconfig');
const { DEFAULT_SETTINGS } = require('../src/main/store');
const danger = require('../src/shared/danger');

test('preset: real context / max output, reasoningField, tools.hwinfoDir (unexpanded)', () => {
  const settings = DEFAULT_SETTINGS();
  assert.strictEqual(buildAgentConfig({ settings, apiKey: '', targetVersion: '2.4.3' }), null);
  const cfg = buildAgentConfig({ settings, apiKey: 'sk-1', targetVersion: '2.4.3' });
  assert.deepStrictEqual(cfg.model, { format: 'openai', baseUrl: 'https://api.deepseek.com', apiKey: 'sk-1', model: 'deepseek-flash', vision: true, context: 1048576, maxOutput: 393216, reasoningField: 'reasoning_content' });
  assert.deepStrictEqual(cfg.tools, { hwinfoDir: '%LOCALAPPDATA%\\AfterSale\\tools\\HWiNFO' });
  assert.strictEqual(cfg.targetVersion, '2.4.3');
  assert.strictEqual(cfg.defaultAction, 'allow');
  assert.ok(cfg.rules.includes('被控端 Agent 規則'));
  assert.deepStrictEqual(cfg.danger, danger.buildDangerRules({ overrides: {}, custom: [], unknownAsk: true }));
  assert.ok(cfg.danger.some(r => r.pattern === '*stress-run.ps1*' && r.action === 'ask'));
  // the whole thing must survive JSON (what goes over the wire)
  assert.deepStrictEqual(JSON.parse(JSON.stringify(cfg)), cfg);
});

test('MiniMax (Anthropic format), 自訂 and a custom HWiNFO folder', () => {
  const settings = DEFAULT_SETTINGS();
  settings.model.provider = 'minimax'; settings.model.region = 'global'; settings.model.model = 'MiniMax-M4';
  settings.hwinfo.dest = 'D:\\Tools\\HWiNFO';
  settings.defaultAction = 'ask';
  const m = buildAgentConfig({ settings, apiKey: 'k', targetVersion: '2.4.3' });
  assert.deepStrictEqual(m.model, { format: 'anthropic', baseUrl: 'https://api.minimax.io/anthropic/v1', apiKey: 'k', model: 'MiniMax-M4', vision: true, context: 1000000, maxOutput: 262144, reasoningField: null });
  assert.strictEqual(m.tools.hwinfoDir, 'D:\\Tools\\HWiNFO');
  assert.strictEqual(m.defaultAction, 'ask');
  settings.model.provider = 'custom';
  settings.model.custom = { format: 'openai', baseUrl: 'http://10.0.0.5:8000/v1', model: 'qwen', vision: false, context: 32768 };
  const c = buildAgentConfig({ settings, apiKey: 'k', targetVersion: '2.4.3' });
  assert.deepStrictEqual(c.model, { format: 'openai', baseUrl: 'http://10.0.0.5:8000/v1', apiKey: 'k', model: 'qwen', vision: false, context: 32768, maxOutput: null, reasoningField: null });
  settings.model.custom.context = null;
  assert.strictEqual(buildAgentConfig({ settings, apiKey: 'k', targetVersion: '2.4.3' }).model.context, null);
  settings.model.custom.model = '';
  assert.strictEqual(buildAgentConfig({ settings, apiKey: 'k', targetVersion: '2.4.3' }), null);
});

test('3.5.0: AgentConfig per agent kind — agent + targetVersion of that kind; thinkingFormat only for DSH', () => {
  const settings = DEFAULT_SETTINGS();
  const oc = buildAgentConfig({ settings, apiKey: 'sk-1', agent: 'opencode', targetVersion: '2.4.3' });
  assert.strictEqual(oc.agent, 'opencode');
  assert.strictEqual(oc.targetVersion, '2.4.3');
  // OpenCode tabs keep the 3.4.0 model shape
  assert.deepStrictEqual(oc.model, { format: 'openai', baseUrl: 'https://api.deepseek.com', apiKey: 'sk-1', model: 'deepseek-flash', vision: true, context: 1048576, maxOutput: 393216, reasoningField: 'reasoning_content' });
  const d = buildAgentConfig({ settings, apiKey: 'sk-1', agent: 'dsh', targetVersion: '0.3.0-rc.2' });
  assert.strictEqual(d.agent, 'dsh');
  assert.strictEqual(d.targetVersion, '0.3.0-rc.2');
  assert.deepStrictEqual(d.model, { ...oc.model, thinkingFormat: 'deepseek' });
  assert.deepStrictEqual(d.danger, oc.danger);
  assert.deepStrictEqual(d.tools, oc.tools);
  assert.strictEqual(d.rules, oc.rules);
  // GLM → zai, Kimi / MiniMax / 自訂 → null (the controlled side omits compat.thinkingFormat)
  settings.model.provider = 'glm'; settings.model.region = 'cn'; settings.model.model = 'glm-5.4';
  assert.strictEqual(buildAgentConfig({ settings, apiKey: 'k', agent: 'dsh', targetVersion: 'x' }).model.thinkingFormat, 'zai');
  settings.model.provider = 'kimi'; settings.model.region = 'global'; settings.model.model = 'kimi-k3.1-pro';
  assert.strictEqual(buildAgentConfig({ settings, apiKey: 'k', agent: 'dsh', targetVersion: 'x' }).model.thinkingFormat, null);
  settings.model.provider = 'minimax'; settings.model.model = 'MiniMax-M4';
  const mm = buildAgentConfig({ settings, apiKey: 'k', agent: 'dsh', targetVersion: 'x' });
  assert.strictEqual(mm.model.thinkingFormat, null);
  assert.strictEqual(mm.model.baseUrl, 'https://api.minimax.io/anthropic/v1', 'the controlled side strips /v1 for DSH');
  settings.model.provider = 'custom';
  settings.model.custom = { format: 'openai', baseUrl: 'http://10.0.0.5:8000/v1', model: 'qwen', vision: false, context: null };
  assert.strictEqual(buildAgentConfig({ settings, apiKey: 'k', agent: 'dsh', targetVersion: 'x' }).model.thinkingFormat, null);
  // no kind given → OpenCode (3.4.0 callers)
  assert.strictEqual(buildAgentConfig({ settings, apiKey: 'k', targetVersion: '2.4.3' }).agent, 'opencode');
  assert.strictEqual('thinkingFormat' in buildAgentConfig({ settings, apiKey: 'k', targetVersion: '2.4.3' }).model, false);
  const j = JSON.parse(JSON.stringify(d));
  assert.deepStrictEqual(j, d);
});
