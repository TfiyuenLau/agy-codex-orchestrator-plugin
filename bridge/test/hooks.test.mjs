import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createStateStore } from '../state-store.mjs';
import { detectActiveSwarm } from '../hooks/session-gate.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const HOOKS_DIR = path.resolve(__dirname, '..', 'hooks');

function runHook(hookFile, payload, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(HOOKS_DIR, hookFile);
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...envOverrides },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        const parsed = JSON.parse(stdout.trim() || '{}');
        resolve({ code, parsed, stdout, stderr });
      } catch (err) {
        reject(new Error(`Hook ${hookFile} emitted invalid JSON (${err.message}): stdout=${stdout} stderr=${stderr}`));
      }
    });

    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

describe('AGY lifecycle hooks & session isolation (real child processes)', () => {
  let tmpDir;
  let dataDir;
  let workspaceDir;
  let store;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hooks-test-'));
    dataDir = path.join(tmpDir, 'plugin-data');
    workspaceDir = path.join(tmpDir, 'workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    store = createStateStore(dataDir);
    store.ensureDirs();
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('session-gate fast-exits {} on normal prompts without touching disk', async () => {
    const res = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-normal',
        modelName: 'gemini-4-neon-high',
        lastUserInput: 'Explain how promises work in Node.js',
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(res.code, 0);
    assert.deepEqual(res.parsed, {});
    assert.equal(store.getSession('conv-normal'), null);
  });

  it('injects the /codex system message once across same-turn PreInvocation steps', async () => {
    const payload = {
      conversationId: 'conv-multi-step',
      modelName: 'gemini-4-neon-high',
      lastUserInput: '/codex implement the parser',
      workspacePaths: [workspaceDir],
      initialNumSteps: 12,
      invocationNum: 1,
    };
    const invoke = (step) => runHook('session-gate.mjs', { ...payload, ...step }, { PLUGIN_DATA: dataDir });
    const first = await invoke({});
    assert.equal(first.code, 0);
    assert.match(first.parsed.injectSteps[0].systemMessage.systemMessage, /orchestration mode is active/);
    const session = store.getSession(payload.conversationId);
    assert.equal(session.lastInitialNumSteps, 12);

    const laterInvocation = await invoke({ invocationNum: '2', initialNumSteps: 13 });
    assert.equal(laterInvocation.code, 0);
    assert.deepEqual(laterInvocation.parsed, {});
    const repeatedStep = await invoke({ invocationNum: undefined });
    assert.equal(repeatedStep.code, 0);
    assert.deepEqual(repeatedStep.parsed, {});
    assert.deepEqual(store.getSession(payload.conversationId), session);

    const newTurn = await invoke({ initialNumSteps: 20 });
    assert.equal(newTurn.code, 0);
    assert.ok(newTurn.parsed.injectSteps[0].systemMessage);
    assert.equal(store.getSession(payload.conversationId).lastInitialNumSteps, 20);
  });

  it('session-gate REJECTS /codex in native Orchestrator mode (gemini-pro-orchestrator-neon)', async () => {
    const res = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-orch',
        modelName: 'gemini-pro-orchestrator-neon',
        lastUserInput: '/codex implement auth queue',
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(res.code, 0);
    assert.equal(res.parsed.terminationBehavior, 'terminate');
    assert.ok(res.parsed.injectSteps?.[0]?.errorMessage?.userMessage);
    assert.match(res.parsed.injectSteps[0].errorMessage.userMessage, /Orchestrator/i);
    assert.equal(store.getSession('conv-orch'), null);
  });

  it('session-gate allows /codex when transcript prose mentions /swarm or mid-sentence /swarm appears in prompt', async () => {
    const proseTranscript = path.join(tmpDir, 'prose-transcript.jsonl');
    fs.writeFileSync(
      proseTranscript,
      '{"role":"assistant","text":"Read skills/codex/SKILL.md: NEVER activate in /swarm sessions."}\n' +
        '{"role":"user","text":"How does /swarm differ from /codex?"}\n',
      'utf8',
    );

    // 1. Transcript prose discussing /swarm MUST NOT block /codex
    const res1 = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-prose-ok',
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/codex implement parser',
        transcriptPath: proseTranscript,
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(res1.code, 0);
    assert.equal(res1.parsed.terminationBehavior, undefined);
    assert.equal(store.getSession('conv-prose-ok')?.enabled, true);

    // 2. Mid-sentence /swarm inside a /codex prompt MUST NOT block /codex
    const res2 = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-midsentence-codex',
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/codex compare /swarm and /codex architectures',
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(res2.code, 0);
    assert.equal(res2.parsed.terminationBehavior, undefined);
    assert.equal(store.getSession('conv-midsentence-codex')?.enabled, true);

    // 3. Mid-sentence /codex inside a /swarm prompt MUST NOT activate /codex
    const res3 = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-midsentence-swarm',
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/swarm refactor the /codex bridge module',
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(res3.code, 0);
    assert.deepEqual(res3.parsed, {});
    assert.equal(store.getSession('conv-midsentence-swarm'), null);

    // 4. Combining start-of-line /codex and /swarm in the same prompt IS rejected
    const res4 = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-combined-cmd',
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/codex build backend\n/swarm build frontend',
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(res4.code, 0);
    assert.equal(res4.parsed.terminationBehavior, 'terminate');
    assert.equal(store.getSession('conv-combined-cmd'), null);

    // 5. Leading consecutive slash command chains activate /codex and /codex-off cleanly
    const resChainOn = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-chain-cmd',
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/grill-me /codex design the queue',
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(resChainOn.code, 0);
    assert.equal(resChainOn.parsed.terminationBehavior, undefined);
    assert.equal(store.getSession('conv-chain-cmd')?.enabled, true);

    const resChainOff = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-chain-cmd',
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/plan /codex-off back to normal',
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(resChainOff.code, 0);
    assert.equal(store.getSession('conv-chain-cmd')?.enabled, false);

    // 6. Chaining /swarm with /codex at start of prompt IS rejected, while prose mentions remain ignored
    const resChainConflict = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-chain-conflict',
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/grill-me /swarm /codex do both',
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(resChainConflict.parsed.terminationBehavior, 'terminate');
    assert.equal(store.getSession('conv-chain-conflict'), null);

    const resChainProse = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-chain-prose',
        modelName: 'gemini-4-neon-high',
        lastUserInput: 'Compare /grill-me /codex with /plan',
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.deepEqual(resChainProse.parsed, {});
    assert.equal(store.getSession('conv-chain-prose'), null);
  });

  it('session-gate allows /codex after concluded or all-killed swarm with anti-swarm-tool reminder', async () => {
    // 1. Concluded swarm: idle workers in members.json + board.jsonl ending with coordinator [done]
    const concludedArt = path.join(tmpDir, 'conv-concluded-swarm');
    const concludedSwarmDir = path.join(concludedArt, '.system_generated', 'swarm');
    fs.mkdirSync(concludedSwarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(concludedSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'old-swarm',
        members: {
          coordinator: { conversation_id: 'conv-concluded', role: 'coordinator', wake_mode: 'mentions', killed: false },
          worker1: { conversation_id: 'conv-w1', role: 'worker', wake_mode: 'mentions', killed: false },
          monitor: { conversation_id: 'conv-mon', role: 'worker', wake_mode: 'mentions', killed: false },
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(concludedSwarmDir, 'board.jsonl'),
      '{"seq":1,"agent":"coordinator","text":"@worker1 do task"}\n' +
        '{"seq":2,"agent":"coordinator","text":"[done] All tasks verified."}\n',
      'utf8',
    );

    const resConcluded = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-concluded',
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/codex add unit tests',
        artifactDirectoryPath: concludedArt,
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(resConcluded.code, 0);
    assert.equal(resConcluded.parsed.terminationBehavior, undefined);
    assert.equal(store.getSession('conv-concluded')?.enabled, true);
    const sysMsg1 = resConcluded.parsed.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(sysMsg1.includes('SKILL.md'));
    assert.ok(
      sysMsg1.includes('Do not invoke swarm/post_message/read_board/swarm_wait tools while /codex mode is active.'),
      `Expected anti-swarm-tool reminder, got: ${sysMsg1}`,
    );

    // 2. All-killed swarm (only utility monitor left unkilled) MUST allow /codex
    const killedArt = path.join(tmpDir, 'conv-killed-swarm');
    const killedSwarmDir = path.join(killedArt, '.system_generated', 'swarm');
    fs.mkdirSync(killedSwarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(killedSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'killed-swarm',
        members: {
          coordinator: { conversation_id: 'conv-killed', role: 'coordinator', wake_mode: 'mentions', killed: false },
          author: { conversation_id: 'conv-a1', role: 'worker', wake_mode: 'mentions', killed: true },
          monitor: { conversation_id: 'conv-m1', role: 'worker', wake_mode: 'mentions', killed: false },
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(killedSwarmDir, 'board.jsonl'),
      '{"seq":1,"agent":"coordinator","text":"@author start"}\n',
      'utf8',
    );

    const resKilled = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-killed',
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/codex fix bug',
        artifactDirectoryPath: killedArt,
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(resKilled.code, 0);
    assert.equal(resKilled.parsed.terminationBehavior, undefined);
    assert.equal(store.getSession('conv-killed')?.enabled, true);
    assert.ok(
      (resKilled.parsed.injectSteps?.[0]?.systemMessage?.systemMessage || '').includes(
        'Do not invoke swarm/post_message/read_board/swarm_wait tools',
      ),
    );
  });

  it('session-gate BLOCKS /codex during active working/unfinished swarm and inside swarm worker conversations', async () => {
    // 1. Active working worker (wake_mode: "working")
    const workingArt = path.join(tmpDir, 'conv-working-swarm');
    const workingSwarmDir = path.join(workingArt, '.system_generated', 'swarm');
    fs.mkdirSync(workingSwarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(workingSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'live-swarm',
        members: {
          coordinator: { conversation_id: 'conv-live-coord', role: 'coordinator', wake_mode: 'mentions', killed: false },
          'core-infra': { conversation_id: 'conv-live-worker', role: 'worker', wake_mode: 'working', killed: false },
        },
      }),
      'utf8',
    );

    const resWorking = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-live-coord',
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/codex do work',
        artifactDirectoryPath: workingArt,
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(resWorking.parsed.terminationBehavior, 'terminate');
    assert.match(resWorking.parsed.injectSteps?.[0]?.errorMessage?.userMessage || '', /core-infra/);
    assert.equal(store.getSession('conv-live-coord'), null);

    // 2. Unfinished swarm: live waiting task worker without coordinator [done]
    const unfinishedArt = path.join(tmpDir, 'conv-unfinished-swarm');
    const unfinishedSwarmDir = path.join(unfinishedArt, '.system_generated', 'swarm');
    fs.mkdirSync(unfinishedSwarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(unfinishedSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'unfinished-swarm',
        members: {
          coordinator: { conversation_id: 'conv-unfin-coord', role: 'coordinator', wake_mode: 'mentions', killed: false },
          'ui-dev': { conversation_id: 'conv-unfin-ui', role: 'worker', wake_mode: 'mentions', killed: false },
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(unfinishedSwarmDir, 'board.jsonl'),
      '{"seq":1,"agent":"ui-dev","text":"@coordinator working on styles"}\n',
      'utf8',
    );

    const resUnfinished = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-unfin-coord',
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/codex take over',
        artifactDirectoryPath: unfinishedArt,
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(resUnfinished.parsed.terminationBehavior, 'terminate');
    assert.match(resUnfinished.parsed.injectSteps?.[0]?.errorMessage?.userMessage || '', /ui-dev/);
    assert.equal(store.getSession('conv-unfin-coord'), null);

    // 3. Swarm worker conversation detected via members.json conversation_id
    const resWorkerById = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-unfin-ui',
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/codex hijack',
        artifactDirectoryPath: unfinishedArt,
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(resWorkerById.parsed.terminationBehavior, 'terminate');
    assert.match(resWorkerById.parsed.injectSteps?.[0]?.errorMessage?.userMessage || '', /worker/i);
    assert.equal(store.getSession('conv-unfin-ui'), null);

    // 4. Swarm worker conversation detected via <swarm_worker> runtime marker in transcript
    const workerTranscript = path.join(tmpDir, 'worker-transcript.jsonl');
    fs.writeFileSync(
      workerTranscript,
      '{"role":"system","text":"<swarm_worker>\\nYou are verifier, one agent in a swarm."}\n',
      'utf8',
    );
    const detected = detectActiveSwarm({
      conversationId: 'conv-worker-rt',
      lastUserInput: '/codex hijack',
      transcriptPath: workerTranscript,
    });
    assert.equal(detected.active, true);
    assert.match(detected.reason || '', /worker/i);

    const resWorkerTranscript = await runHook(
      'session-gate.mjs',
      {
        conversationId: 'conv-worker-rt',
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/codex hijack',
        transcriptPath: workerTranscript,
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(resWorkerTranscript.parsed.terminationBehavior, 'terminate');
    assert.equal(store.getSession('conv-worker-rt'), null);
  });

  it('session-gate auto-disables /codex session lock when user switches from /codex to /swarm', async () => {
    const convId = 'conv-switch-to-swarm';
    // Activate /codex first
    const onRes = await runHook(
      'session-gate.mjs',
      {
        conversationId: convId,
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/codex implement auth',
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(onRes.code, 0);
    assert.equal(store.getSession(convId)?.enabled, true);

    // Switch to /swarm at start of prompt -> auto-disables lock & exits {}
    const switchRes = await runHook(
      'session-gate.mjs',
      {
        conversationId: convId,
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/swarm run multi-agent audit',
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(switchRes.code, 0);
    assert.deepEqual(switchRes.parsed, {});
    const sessAfter = store.getSession(convId);
    assert.equal(sessAfter?.enabled, false);
    assert.equal(sessAfter?.disabledReason, 'switched_to_swarm');

    // Verify pre-guard now denies codex_dispatch cleanly
    const guardRes = await runHook(
      'pre-guard.mjs',
      {
        conversationId: convId,
        workspacePaths: [workspaceDir],
        toolCall: { name: 'codex_dispatch', args: { scopeKey: 'auth' } },
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(guardRes.parsed.decision, 'deny');
  });

  it('session-gate unlocks single-model conversation and pre-guard isolates Master vs subagents, UI tools, and paths', async () => {
    const masterConv = 'conv-master-01';
    const subagentConv = 'conv-gemini-subagent-99';

    // 1. Before unlock: pre-guard denies codex_dispatch, ALLOWS codex_ui_open, app_get_state, and codex_manage config actions
    const denyBefore = await runHook(
      'pre-guard.mjs',
      {
        conversationId: masterConv,
        workspacePaths: [workspaceDir],
        toolCall: { name: 'codex_dispatch', args: { scopeKey: 'auth', cwd: workspaceDir } },
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(denyBefore.parsed.decision, 'deny');

    const allowConfigBefore = await runHook(
      'pre-guard.mjs',
      {
        conversationId: masterConv,
        workspacePaths: [workspaceDir],
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'codex-orchestrator_bridge', ToolName: 'codex_manage', Arguments: { action: 'set_config', defaultEffort: 'auto' } },
        },
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(allowConfigBefore.parsed.decision, 'allow');

    const denyCancelBefore = await runHook(
      'pre-guard.mjs',
      {
        conversationId: masterConv,
        workspacePaths: [workspaceDir],
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'codex-orchestrator_bridge', ToolName: 'codex_manage', Arguments: { action: 'cancel', jobId: 'job-1' } },
        },
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(denyCancelBefore.parsed.decision, 'deny');

    const allowUiDirect = await runHook(
      'pre-guard.mjs',
      {
        conversationId: masterConv,
        workspacePaths: [workspaceDir],
        toolCall: { name: 'codex_ui_open', args: {} },
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(allowUiDirect.parsed.decision, 'allow');

    const allowAppWrapped = await runHook(
      'pre-guard.mjs',
      {
        conversationId: masterConv,
        workspacePaths: [workspaceDir],
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'codex-orchestrator_codex-bridge', ToolName: 'app_get_state', Arguments: {} },
        },
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(allowAppWrapped.parsed.decision, 'allow');

    // 2. Unlock via /codex in single-model mode
    const unlockRes = await runHook(
      'session-gate.mjs',
      {
        conversationId: masterConv,
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/codex implement incremental queue',
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(unlockRes.code, 0);
    assert.equal(unlockRes.parsed.terminationBehavior, undefined);
    assert.match(unlockRes.parsed.injectSteps?.[0]?.systemMessage?.systemMessage || '', /SKILL\.md/);
    assert.equal(store.getSession(masterConv)?.enabled, true);

    // 3. Unlocked Master call (direct) -> ALLOWED
    const allowMasterDirect = await runHook(
      'pre-guard.mjs',
      {
        conversationId: masterConv,
        workspacePaths: [workspaceDir],
        toolCall: {
          name: 'codex_dispatch',
          args: { scopeKey: 'queue', cwd: workspaceDir, contract: { targetFiles: ['src/queue.mjs'] } },
        },
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(allowMasterDirect.parsed.decision, 'allow');

    // 4. Unlocked Master call (call_mcp_tool wrapped with plugin namespace) -> ALLOWED
    const allowMasterWrapped = await runHook(
      'pre-guard.mjs',
      {
        conversationId: masterConv,
        workspacePaths: [workspaceDir],
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'codex-orchestrator_codex-bridge',
            ToolName: 'codex_dispatch',
            Arguments: { scopeKey: 'queue', cwd: workspaceDir, targetFiles: ['src/a.mjs'] },
          },
        },
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(allowMasterWrapped.parsed.decision, 'allow');

    // 5. Gemini subagent with DIFFERENT conversationId -> DENIED!
    const denySubagent = await runHook(
      'pre-guard.mjs',
      {
        conversationId: subagentConv,
        workspacePaths: [workspaceDir],
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'codex-bridge', ToolName: 'codex_dispatch', Arguments: { scopeKey: 'hack' } },
        },
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(denySubagent.parsed.decision, 'deny');

    // 6. Path traversal outside workspacePaths -> DENIED!
    const denyTraversal = await runHook(
      'pre-guard.mjs',
      {
        conversationId: masterConv,
        workspacePaths: [workspaceDir],
        toolCall: {
          name: 'codex_dispatch',
          args: {
            scopeKey: 'escape',
            cwd: workspaceDir,
            contract: { targetFiles: ['../../outside-secret.txt'] },
          },
        },
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(denyTraversal.parsed.decision, 'deny');
    assert.match(denyTraversal.parsed.reason || '', /boundary|outside/i);

    const denyOutsideCwd = await runHook(
      'pre-guard.mjs',
      {
        conversationId: masterConv,
        workspacePaths: [workspaceDir],
        toolCall: {
          name: 'codex_run',
          args: { scopeKey: 'escape-cwd', cwd: os.tmpdir() },
        },
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(denyOutsideCwd.parsed.decision, 'deny');

    // 7. /codex-off disables lock
    const offRes = await runHook(
      'session-gate.mjs',
      {
        conversationId: masterConv,
        modelName: 'gemini-4-neon-high',
        lastUserInput: '/codex-off',
        workspacePaths: [workspaceDir],
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(offRes.code, 0);
    assert.equal(store.getSession(masterConv)?.enabled, false);

    const denyAfterOff = await runHook(
      'pre-guard.mjs',
      {
        conversationId: masterConv,
        workspacePaths: [workspaceDir],
        toolCall: { name: 'codex_dispatch', args: { scopeKey: 'queue' } },
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(denyAfterOff.parsed.decision, 'deny');
  });

  it('post-audit + post-invocation emits 0-token metadata.user_markdown once after codex_dispatch and {} otherwise', async () => {
    const convId = 'conv-post-inv';
    store.setSession(convId, { enabled: true });

    // Normal turn with no marker -> {}
    const normalRes = await runHook(
      'post-invocation.mjs',
      { conversationId: convId },
      { PLUGIN_DATA: dataDir },
    );
    assert.deepEqual(normalRes.parsed, {});

    // Record active running job + post-audit for codex_dispatch
    store.upsertActiveJob({
      jobId: 'job_pi_1',
      conversationId: convId,
      scopeKey: 'backend-sync',
      model: 'gpt-6.2-sol',
      effort: 'medium',
      objective: 'Implement incremental queue sync',
      status: 'running',
      phase: 'testing',
      liveActivity: 'Running npm test',
      reasoningLines: ['Checking retry backoff invariants'],
      timeline: ['Edited src/queue.mjs', 'Command: node --test'],
      liveUsage: { inputTokens: 12000, cachedInputTokens: 9600, outputTokens: 450 },
    });

    const auditRes = await runHook(
      'post-audit.mjs',
      {
        conversationId: convId,
        stepIdx: 4,
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'codex-orchestrator_bridge',
            ToolName: 'codex_dispatch',
            Arguments: { scopeKey: 'backend-sync' },
          },
        },
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.deepEqual(auditRes.parsed, {});

    const postInvRes = await runHook(
      'post-invocation.mjs',
      { conversationId: convId },
      { PLUGIN_DATA: dataDir },
    );
    const sysStep = postInvRes.parsed.injectSteps?.[0]?.systemMessage;
    assert.ok(sysStep, 'Expected injected systemMessage step');
    assert.equal(sysStep.systemMessage, '');
    assert.ok(typeof sysStep.metadata?.user_markdown === 'string' && sysStep.metadata.user_markdown.length > 0);
    assert.ok(sysStep.metadata.user_markdown.includes('backend-sync'));
    assert.ok(sysStep.metadata.user_markdown.includes('Implement incremental queue sync'));
    assert.ok(sysStep.metadata.user_markdown.includes('Checking retry backoff invariants'));
    assert.ok(sysStep.metadata.user_markdown.includes('Edited src/queue.mjs'));
    assert.ok(sysStep.metadata.user_markdown.includes('codex-orch watch'));
    assert.equal(sysStep.metadata.user_markdown.includes('sidecar://'), false);

    // Subsequent invocation without another codex tool call -> {} (marker consumed)
    const secondRes = await runHook(
      'post-invocation.mjs',
      { conversationId: convId },
      { PLUGIN_DATA: dataDir },
    );
    assert.deepEqual(secondRes.parsed, {});
  });

  it('stop-check returns continue only for matching unlocked conversationId with active jobs and continuationActive=false', async () => {
    const convWithJob = 'conv-stop-active';
    const convOther = 'conv-stop-other';
    store.setSession(convWithJob, { enabled: true });
    store.setSession(convOther, { enabled: true });
    store.upsertActiveJob({
      jobId: 'job_stop_1',
      conversationId: convWithJob,
      scopeKey: 'db-migration',
      status: 'running',
    });

    // Active job + NO_TOOL_CALL + continuationActive=false -> continue
    const shouldContinue = await runHook(
      'stop-check.mjs',
      {
        conversationId: convWithJob,
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.equal(shouldContinue.parsed.decision, 'continue');
    assert.match(shouldContinue.parsed.reason || '', /job_stop_1/);

    // continuationActive=true -> {}
    const alreadyContinuing = await runHook(
      'stop-check.mjs',
      {
        conversationId: convWithJob,
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: true,
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.deepEqual(alreadyContinuing.parsed, {});

    // Different conversationId -> {}
    const otherConvRes = await runHook(
      'stop-check.mjs',
      {
        conversationId: convOther,
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.deepEqual(otherConvRes.parsed, {});

    // Non-NO_TOOL_CALL termination -> {}
    const otherTermRes = await runHook(
      'stop-check.mjs',
      {
        conversationId: convWithJob,
        terminationReason: 'USER_CANCELLED',
        continuationActive: false,
      },
      { PLUGIN_DATA: dataDir },
    );
    assert.deepEqual(otherTermRes.parsed, {});
  });
});
