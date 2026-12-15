import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AGY_RECOMMENDED_MODELS,
  DEFAULT_ROUTING_PROFILE,
  MIN_SUBAGENT_EFFORT,
  ROUTING_PROFILES,
  buildCodexCatalogSummary,
  enforceMinimumEffort,
  findLatestCodexFamily,
  normalizeRoutingProfile,
  parseModelVersion,
  resolveDefaultCodexModel,
} from '../../packages/core/model-routing.mjs';

describe('packages/core/model-routing.mjs', () => {
  it('normalizes routing profiles and aliases cleanly', () => {
    assert.deepEqual(ROUTING_PROFILES, ['balanced', 'quality', 'saver']);
    assert.equal(DEFAULT_ROUTING_PROFILE, 'balanced');
    assert.equal(normalizeRoutingProfile('quality_first'), 'quality');
    assert.equal(normalizeRoutingProfile('quota-saver'), 'saver');
    assert.equal(normalizeRoutingProfile('auto'), 'balanced');
    assert.equal(normalizeRoutingProfile('unknown'), 'balanced');
  });

  it('dynamically selects highest-version Sol and Astra and defaults omitted model to latest Astra', () => {
    const available = [
      { id: 'gpt-6.3-astra', isDefault: true },
      { id: 'gpt-6.2-sol', isDefault: false },
      { id: 'gpt-6.2-astra', isDefault: false },
      { id: 'gpt-6.1-sol', isDefault: false },
      { id: 'gpt-6.1-terra', isDefault: false },
      { id: 'gpt-6-luna', isDefault: false },
    ];

    assert.deepEqual(parseModelVersion('gpt-6.3-astra'), [6, 3]);
    assert.equal(findLatestCodexFamily(available, 'astra')?.id, 'gpt-6.3-astra');
    assert.equal(findLatestCodexFamily(available, 'sol')?.id, 'gpt-6.2-sol');
    assert.equal(resolveDefaultCodexModel(available, 'gpt-6.2-sol'), 'gpt-6.3-astra');
    const withoutAstra = available.filter(({ id }) => !id.endsWith('-astra'));
    assert.equal(resolveDefaultCodexModel(withoutAstra, 'cli-default'), 'gpt-6.2-sol');
    assert.equal(resolveDefaultCodexModel([{ id: 'first' }], 'cli-default'), 'cli-default');
    assert.equal(resolveDefaultCodexModel([{ id: 'first' }]), 'first');

    // Future release support (no hardcoded list)
    const future = [...available, { id: 'gpt-6.4-sol' }, { id: 'gpt-7.0-astra' }];
    const summary = buildCodexCatalogSummary(future, 'gpt-7.0-astra');
    assert.equal(summary.latestSol, 'gpt-6.4-sol');
    assert.equal(summary.latestAstra, 'gpt-7.0-astra');
    assert.equal(summary.defaultModel, 'gpt-7.0-astra');
    assert.equal(summary.cliDefaultModel, 'gpt-7.0-astra');
  });

  it('enforces >= medium effort floor across omitted, auto, low, and explicit tiers', () => {
    const efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
    assert.equal(MIN_SUBAGENT_EFFORT, 'medium');
    assert.equal(enforceMinimumEffort(undefined, efforts), 'medium');
    assert.equal(enforceMinimumEffort('auto', efforts), 'medium');
    assert.equal(enforceMinimumEffort('none', efforts), 'medium');
    assert.equal(enforceMinimumEffort('low', efforts), 'medium');
    assert.equal(enforceMinimumEffort('medium', efforts), 'medium');
    assert.equal(enforceMinimumEffort('high', efforts), 'high');
    assert.equal(enforceMinimumEffort('persistent', efforts), 'persistent');
    assert.equal(enforceMinimumEffort('low', ['high', 'xhigh']), 'high');
    assert.deepEqual(AGY_RECOMMENDED_MODELS.avoidedFamilies, ['carbon']);
  });
});
