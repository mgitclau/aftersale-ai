'use strict';
// AgentConfig sent with PUT /__as/v1/agent/config (contract §3; spec 3.4.0 §2.2 adds model.context / maxOutput /
// reasoningField and tools.hwinfoDir; spec 3.5.0 §1.3 adds agent and, for DSH, model.thinkingFormat — all optional,
// older controlled programs ignore them).

const danger = require('../shared/danger');
const { resolveModel, thinkingFormatOf } = require('../shared/providers');
const { DEST_DEFAULT } = require('./hwinfo');

// settings = store.settings, apiKey = key of the chosen provider, agent = the tab's agent kind ('dsh' | 'opencode'),
// targetVersion = the target version of that kind. → AgentConfig | null (model API incomplete)
function buildAgentConfig({ settings, apiKey, targetVersion, agent }) {
  const s = settings || {};
  const model = resolveModel(s.model, apiKey);
  if (!model) return null;
  const kind = agent === 'dsh' ? 'dsh' : 'opencode';
  const d = s.danger || {};
  const hw = s.hwinfo || {};
  return {
    agent: kind,
    // DSH only: pi-ai compat.thinkingFormat (OpenCode tabs keep the 3.4.0 model shape).
    model: kind === 'dsh' ? { ...model, thinkingFormat: thinkingFormatOf(s.model) } : model,
    rules: s.rules || '',
    danger: danger.buildDangerRules({ overrides: d.overrides, custom: d.custom, unknownAsk: d.unknownAsk }),
    defaultAction: s.defaultAction === 'ask' ? 'ask' : 'allow',
    targetVersion,
    // No context cap (M, 2026-12-10): the model's real context / max output are sent as they are.
    tools: { hwinfoDir: typeof hw.dest === 'string' && hw.dest ? hw.dest : DEST_DEFAULT }
  };
}

module.exports = { buildAgentConfig };
