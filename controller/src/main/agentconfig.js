'use strict';
// AgentConfig sent with PUT /__as/v1/agent/config (contract §3; spec 3.4.0 §2.2 adds model.context / maxOutput /
// reasoningField and tools.hwinfoDir — all optional, older controlled programs ignore them).

const danger = require('../shared/danger');
const { resolveModel } = require('../shared/providers');
const { DEST_DEFAULT } = require('./hwinfo');

// settings = store.settings, apiKey = key of the chosen provider. → AgentConfig | null (model API incomplete)
function buildAgentConfig({ settings, apiKey, targetVersion }) {
  const s = settings || {};
  const model = resolveModel(s.model, apiKey);
  if (!model) return null;
  const d = s.danger || {};
  const hw = s.hwinfo || {};
  return {
    model,
    rules: s.rules || '',
    danger: danger.buildDangerRules({ overrides: d.overrides, custom: d.custom, unknownAsk: d.unknownAsk }),
    defaultAction: s.defaultAction === 'ask' ? 'ask' : 'allow',
    targetVersion,
    // No context cap (M, 2026-12-10): the model's real context / max output are sent as they are.
    tools: { hwinfoDir: typeof hw.dest === 'string' && hw.dest ? hw.dest : DEST_DEFAULT }
  };
}

module.exports = { buildAgentConfig };
