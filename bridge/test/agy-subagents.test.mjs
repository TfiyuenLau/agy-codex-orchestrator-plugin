import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  buildAgyReadableReport,
  detectClientSurface,
  extractAgyObjective,
  extractModelShortName,
  extractSubagentSpawnsFromTranscript,
  formatAgyModelBadge,
  formatModelHumanName,
  formatRoleWithModelPrefix,
  getActiveSuperagentInfo,
  parseAgyTranscriptTelemetry,
  readLastModelFromTranscript,
  syncAgySubagentsState,
  upsertAgySubagent,
} from '../agy-subagents.mjs';
import { createStateStore, writeAtomicJson } from '../state-store.mjs';

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('agy-subagents dynamic model formatting & role tagging', () => {
  it('formats current and future model IDs dynamically without a hardcoded list', () => {
    assert.equal(formatModelHumanName('gemini-4-hydrogen-tiered-high'), 'Gemini 4 Hydrogen');
    assert.equal(formatModelHumanName('gemini-4-krypton-tiered-low'), 'Gemini 4 Krypton');
    assert.equal(formatModelHumanName('gemini-4-neon-high'), 'Gemini 4 Neon');
    assert.equal(formatModelHumanName('gpt-6.3-sol'), 'GPT-6.3 Sol');
    assert.equal(formatModelHumanName('claude-opus-4-6'), 'Claude Opus 4.6');
    assert.equal(formatModelHumanName('auto'), null);

    assert.equal(extractModelShortName('gemini-4-hydrogen-tiered-high'), 'Hydrogen');
    assert.equal(extractModelShortName('gemini-4-krypton-high'), 'Krypton');
    assert.equal(extractModelShortName('gpt-6.2-sol'), 'sol 6.2');

    const badge = formatAgyModelBadge('flash', 'gemini-4-hydrogen-tiered-high');
    assert.equal(badge.text, 'flash · Hydrogen');
    assert.match(badge.title, /gemini-4-hydrogen-tiered-high/);
  });

  it('adds model prefix to untagged native Role and stays idempotent when already tagged', () => {
    const tagged = formatRoleWithModelPrefix('Codebase Researcher', 'flash');
    assert.equal(tagged.changed, true);
    assert.equal(tagged.role, '[Flash] Codebase Researcher');
    assert.equal(tagged.cleanRole, 'Codebase Researcher');

    const inheritTagged = formatRoleWithModelPrefix('Frontend Builder', 'inherit', 'gemini-4-neon-high');
    assert.equal(inheritTagged.changed, true);
    assert.equal(inheritTagged.role, '[Inherit · Neon] Frontend Builder');

    const alreadyBracketed = formatRoleWithModelPrefix('[Flash] Unified UI Upgrader', 'flash');
    assert.equal(alreadyBracketed.changed, false);
    assert.equal(alreadyBracketed.role, '[Flash] Unified UI Upgrader');
    assert.equal(alreadyBracketed.cleanRole, 'Unified UI Upgrader');

    const alreadyParen = formatRoleWithModelPrefix('UI Console Upgrader (Flash)', 'flash');
    assert.equal(alreadyParen.changed, false);
  });

  it('detects antigravity-cli vs IDE surfaces and extracts objectives', () => {
    assert.equal(
      detectClientSurface({ transcriptPath: 'C:\\Users\\u\\.gemini\\antigravity-cli\\brain\\abc\\transcript.jsonl' }),
      'cli',
    );
    assert.equal(
      detectClientSurface({ transcriptPath: 'C:\\Users\\u\\.gemini\\antigravity\\brain\\abc\\transcript.jsonl' }),
      'ide',
    );
    assert.equal(
      extractAgyObjective('Closed-World Task Contract (family: gemini):\n- objective: Upgrade UI badges\n- nonGoals: none'),
      'Upgrade UI badges',
    );
  });
});

describe('agy-subagents transcript parsing, reports, and idempotent metric sync', () => {
  it('binds child transcript from parent log, tails live telemetry, and generates .md report on completion', () => {
    const tmpDir = mkTmpDir('agy-subagents-test-');
    try {
      const dataDir = path.join(tmpDir, 'plugin-data');
      const store = createStateStore(dataDir);
      const convId = 'master-conv-1';
      const childId = 'child-subagent-12345678';
      const parentTranscript = path.join(tmpDir, 'parent-transcript.jsonl');
      const childTranscript = path.join(tmpDir, 'child-transcript.jsonl');

      writeAtomicJson(path.join(dataDir, 'sessions', `${convId}.json`), {
        conversationId: convId,
        enabled: true,
        transcriptPath: parentTranscript,
        clientSurface: 'ide',
        updatedAt: Date.now(),
      });

      const parentLines = [
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', status: 'DONE' }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content:
            'Created the following subagent:\n' +
            JSON.stringify({
              conversationId: childId,
              logAbsoluteUri: pathToFileURL(childTranscript).href,
            }),
        }),
      ];
      fs.writeFileSync(parentTranscript, `${parentLines.join('\n')}\n`, 'utf8');

      // Initial running child transcript (tool call in progress)
      const runningChild = [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date().toISOString(),
          model: 'gemini-4-hydrogen-tiered-high',
          input_tokens: 4000,
          cache_read_tokens: 3000,
          output_tokens: 200,
          thinking: '**Inspecting styles.css**\nChecking bundle headroom',
          tool_calls: [{ name: 'read_file', args: { Path: '"d:\\\\repo\\\\styles.css"' } }],
        }),
      ];
      fs.writeFileSync(childTranscript, `${runningChild.join('\n')}\n`, 'utf8');

      assert.equal(readLastModelFromTranscript(parentTranscript), 'gemini-4-neon-high');
      const superInfo = getActiveSuperagentInfo(dataDir);
      assert.equal(superInfo?.shortName, 'Neon');
      assert.equal(superInfo?.displayName, 'Gemini 4 Neon');

      const spawns = extractSubagentSpawnsFromTranscript(parentTranscript);
      assert.equal(spawns.length, 1);
      assert.equal(spawns[0].childConversationId, childId);

      upsertAgySubagent(dataDir, convId, {
        toolCallId: 'tool-call-1',
        role: '[Flash] UI Upgrader',
        cleanRole: 'UI Upgrader',
        typeName: 'unified-ui-upgrader',
        requestedModel: 'flash',
        objective: 'Upgrade side-pane UI badges',
        routingReason: 'Hydrogen for scoped UI work',
        parentTranscriptPath: parentTranscript,
        status: 'running',
      });

      const liveSync = syncAgySubagentsState(dataDir, { stateStore: store });
      assert.equal(liveSync.activeJobs.length, 1);
      assert.equal(liveSync.activeJobs[0].family, 'agy');
      assert.equal(liveSync.activeJobs[0].routingReason, 'Hydrogen for scoped UI work');
      assert.equal(liveSync.activeJobs[0].resolvedModel, 'gemini-4-hydrogen-tiered-high');
      assert.equal(liveSync.activeJobs[0].timeline[0], 'read_file styles.css');
      assert.equal(liveSync.activeJobs[0].liveUsage?.inputTokens, 4000);
      assert.equal(store.readMetrics().length, 0);

      // Child completes and sends final response
      const doneLine = JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date().toISOString(),
        model: 'gemini-4-hydrogen-tiered-high',
        input_tokens: 2000,
        cache_read_tokens: 1500,
        output_tokens: 300,
        content: 'Updated UI badges and verified tests pass.',
      });
      fs.appendFileSync(childTranscript, `${doneLine}\n`, 'utf8');

      const parsedDone = parseAgyTranscriptTelemetry(childTranscript);
      assert.equal(parsedDone?.status, 'succeeded');

      const doneSync1 = syncAgySubagentsState(dataDir, { stateStore: store });
      assert.equal(doneSync1.activeJobs.length, 0);
      const metrics1 = store.readMetrics();
      assert.equal(metrics1.length, 1);
      assert.equal(metrics1[0].family, 'agy');
      assert.equal(metrics1[0].routingReason, 'Hydrogen for scoped UI work');
      assert.equal(metrics1[0].resolvedModel, 'gemini-4-hydrogen-tiered-high');
      assert.ok(metrics1[0].reportPath && fs.existsSync(metrics1[0].reportPath));
      const md = fs.readFileSync(metrics1[0].reportPath, 'utf8');
      assert.match(md, /AGY Subagent Run: UI Upgrader/);
      assert.match(md, /flash · Hydrogen/);

      // Second sync MUST be idempotent (no duplicate metric)
      const doneSync2 = syncAgySubagentsState(dataDir, { stateStore: store });
      assert.equal(doneSync2.activeJobs.length, 0);
      assert.equal(store.readMetrics().length, 1);

      const reportPreview = buildAgyReadableReport({
        jobId: 'agy-123',
        cleanRole: 'Auditor',
        requestedModel: 'flash',
        resolvedModel: 'gemini-4-hydrogen-tiered-high',
        routingReason: 'Independent implementation review',
        elapsedSec: 9,
      });
      assert.match(reportPreview, /Routing Reason.*Independent implementation review/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
