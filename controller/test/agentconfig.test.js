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
