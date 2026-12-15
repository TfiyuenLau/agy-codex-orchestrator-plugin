import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getSessionFilePath,
  readJsonSafe,
  readStdinJson,
  resolvePluginDataDir,
  writeAtomicJsonSync,
  writeOutput,
} from './common.mjs';

// Match leading consecutive slash commands at the start of any line (e.g. "/agy-orch", "/grill-me /agy-orch").
// Mid-sentence mentions like "compare /swarm and /agy-orch" are ignored.
export const CODEX_OFF_RE = /^\s*(?:\/[a-z0-9_-]+\s+)*\/(?:agy-orch|codex)-off(?=$|\s|[.,!?;:])/im;
export const CODEX_ON_RE = /^\s*(?:\/[a-z0-9_-]+\s+)*\/(?:agy-orch|codex)(?=$|\s|[.,!?;:])/im;
export const SWARM_CMD_RE = /^\s*(?:\/[a-z0-9_-]+\s+)*\/swarm(?=$|\s|[.,!?;:])/im;

const ORCHESTRATOR_MODEL_RE = /orchestrator/i;
const SWARM_WORKER_RUNTIME_RE = /<swarm_worker>/i;
const UTILITY_WORKER_NAME_RE = /^(?:monitor|narrator)(?:-|$)/i;
const COORDINATOR_DONE_RE = /^\[done\]/i;

function readLastBoardMessage(boardPath) {
  try {
    if (!fs.existsSync(boardPath)) return null;
    const stat = fs.statSync(boardPath);
    if (stat.size === 0) return null;
    const maxRead = 65536;
    let text = '';
    if (stat.size <= maxRead) {
      text = fs.readFileSync(boardPath, 'utf8');
    } else {
      const fd = fs.openSync(boardPath, 'r');
      try {
        const buf = Buffer.alloc(maxRead);
        fs.readSync(fd, buf, 0, maxRead, stat.size - maxRead);
        text = buf.toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    }

    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') {
          return parsed;
        }
      } catch {
        // skip partial/corrupt trailing line
      }
    }
  } catch {
    // ignore read errors
  }
  return null;
}

function isCoordinatorDone(lastMsg) {
  return Boolean(
    lastMsg &&
      lastMsg.agent === 'coordinator' &&
      COORDINATOR_DONE_RE.test(String(lastMsg.text || '').trim()),
  );
}

function findSwarmDir(payload) {
  const candidates = [];
  const seen = new Set();
  const addCandidate = (dir) => {
    if (!dir || typeof dir !== 'string') return;
    const resolved = path.resolve(dir);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      candidates.push(resolved);
    }
  };

  if (payload?.artifactDirectoryPath) {
    const artDir = payload.artifactDirectoryPath;
    addCandidate(path.join(artDir, '.system_generated', 'swarm'));
    addCandidate(path.join(path.dirname(artDir), '.system_generated', 'swarm'));
    addCandidate(path.join(artDir, 'swarm'));
  }

  if (payload?.transcriptPath) {
    const tDir = path.dirname(payload.transcriptPath);
    const parent1 = path.dirname(tDir);
    const parent2 = path.dirname(parent1);
    addCandidate(path.join(parent1, 'swarm'));
    addCandidate(path.join(tDir, 'swarm'));
    addCandidate(path.join(tDir, '.system_generated', 'swarm'));
    addCandidate(path.join(parent1, '.system_generated', 'swarm'));
    addCandidate(path.join(parent2, '.system_generated', 'swarm'));
  }

  let boardOnlyFallback = null;
  for (const dir of candidates) {
    try {
      const membersPath = path.join(dir, 'members.json');
      const boardPath = path.join(dir, 'board.jsonl');
      if (fs.existsSync(membersPath)) {
        return { swarmDir: dir, membersPath, boardPath, hasMembers: true };
      }
      if (!boardOnlyFallback && fs.existsSync(boardPath)) {
        boardOnlyFallback = { swarmDir: dir, membersPath, boardPath, hasMembers: false };
      }
    } catch {
      // ignore fs errors
    }
  }

  return boardOnlyFallback;
}

function hasSwarmWorkerRuntimeMarker(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return false;
  try {
    if (!fs.existsSync(transcriptPath)) return false;
    const stat = fs.statSync(transcriptPath);
    const chunkLimit = 65536;
    if (stat.size <= chunkLimit * 2) {
      const text = fs.readFileSync(transcriptPath, 'utf8');
      return SWARM_WORKER_RUNTIME_RE.test(text);
    }
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const headBuf = Buffer.alloc(chunkLimit);
      fs.readSync(fd, headBuf, 0, chunkLimit, 0);
      if (SWARM_WORKER_RUNTIME_RE.test(headBuf.toString('utf8'))) {
        return true;
      }
      const tailBuf = Buffer.alloc(chunkLimit);
      fs.readSync(fd, tailBuf, 0, chunkLimit, stat.size - chunkLimit);
      return SWARM_WORKER_RUNTIME_RE.test(tailBuf.toString('utf8'));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Inspects prompt, authoritative `.system_generated/swarm/` state (`members.json` / `board.jsonl`),
 * and swarm-worker runtime markers to determine whether an active `/swarm` session should block `/agy-orch`.
 *
 * @param {object} payload
 * @returns {{ active: boolean, reason: string | null, hadConcludedSwarm: boolean }}
 */
export function detectActiveSwarm(payload = {}) {
  const userInput = String(payload.lastUserInput || '');
  if (SWARM_CMD_RE.test(userInput)) {
    return {
      active: true,
      reason: 'Cannot combine `/swarm` and `/agy-orch` in the same prompt.',
      hadConcludedSwarm: false,
    };
  }

  const found = findSwarmDir(payload);

  // Authoritative path: members.json exists -> never fall back to transcript prose scanning
  if (found && found.hasMembers) {
    const data = readJsonSafe(found.membersPath);
    const membersObj =
      data && typeof data.members === 'object' && data.members !== null ? data.members : {};
    const entries = Object.entries(membersObj);
    const convId = String(payload.conversationId || '').trim();

    if (convId) {
      for (const [, member] of entries) {
        if (!member || typeof member !== 'object') continue;
        const memberConvId = String(member.conversation_id || member.conversationId || '').trim();
        if (member.role === 'worker' && memberConvId && memberConvId === convId) {
          return {
            active: true,
            reason: 'This conversation is a `/swarm` worker.',
            hadConcludedSwarm: false,
          };
        }
      }
    }

    const liveWorkers = entries.filter(
      ([, m]) => m && typeof m === 'object' && m.role === 'worker' && m.killed !== true,
    );

    const workingWorkers = liveWorkers
      .filter(([, m]) => (m.wake_mode || m.wakeMode) === 'working')
      .map(([name]) => name);
    if (workingWorkers.length > 0) {
      return {
        active: true,
        reason: `Swarm worker(s) currently working: ${workingWorkers.join(', ')}.`,
        hadConcludedSwarm: false,
      };
    }

    const taskWorkers = liveWorkers
      .filter(([name]) => !UTILITY_WORKER_NAME_RE.test(name))
      .map(([name]) => name);

    if (taskWorkers.length === 0) {
      return {
        active: false,
        reason: null,
        hadConcludedSwarm: true,
      };
    }

    const lastMsg = readLastBoardMessage(found.boardPath);
    if (isCoordinatorDone(lastMsg)) {
      return {
        active: false,
        reason: null,
        hadConcludedSwarm: true,
      };
    }

    return {
      active: true,
      reason:
        `An unfinished \`/swarm\` session still has active/waiting workers (${taskWorkers.join(', ')}) ` +
        'without a coordinator `[done]` post. Finish or kill the swarm, or start a new single-model conversation.',
      hadConcludedSwarm: false,
    };
  }

  // Fallback when only swarm/board.jsonl exists without members.json
  if (found && !found.hasMembers) {
    const lastMsg = readLastBoardMessage(found.boardPath);
    if (isCoordinatorDone(lastMsg)) {
      return {
        active: false,
        reason: null,
        hadConcludedSwarm: true,
      };
    }
    return {
      active: true,
      reason:
        'An unfinished `/swarm` board exists for this conversation without a coordinator `[done]` post. Finish the swarm or start a new single-model conversation.',
      hadConcludedSwarm: false,
    };
  }

  // No swarm directory for this conversation: check ONLY for genuine AGY `<swarm_worker>` runtime marker
  if (hasSwarmWorkerRuntimeMarker(payload.transcriptPath)) {
    return {
      active: true,
      reason: 'This conversation is a `/swarm` worker.',
      hadConcludedSwarm: false,
    };
  }

  return {
    active: false,
    reason: null,
    hadConcludedSwarm: false,
  };
}

async function main() {
  const payload = await readStdinJson();
  const userInput = String(payload.lastUserInput || '');

  const wantsOff = CODEX_OFF_RE.test(userInput);
  const wantsOn = !wantsOff && CODEX_ON_RE.test(userInput);
  const wantsSwarm = SWARM_CMD_RE.test(userInput);

  // Fast exit (<5ms, zero disk I/O) for all normal conversations
  if (!wantsOff && !wantsOn && !wantsSwarm) {
    writeOutput({});
    return;
  }

  const dataDir = resolvePluginDataDir(process.env);
  const conversationId = String(payload.conversationId || 'default');
  const sessionPath = getSessionFilePath(dataDir, conversationId);

  // Clean switch from /agy-orch -> /swarm: auto-disable /agy-orch session lock silently
  if (wantsSwarm && !wantsOn && !wantsOff) {
    const existing = readJsonSafe(sessionPath);
    if (existing && existing.enabled === true) {
      writeAtomicJsonSync(sessionPath, {
        conversationId,
        enabled: false,
        disabledReason: 'switched_to_swarm',
        disabledAt: Date.now(),
        updatedAt: Date.now(),
      });
    }
    writeOutput({});
    return;
  }

  if (wantsOff) {
    writeAtomicJsonSync(sessionPath, {
      conversationId,
      enabled: false,
      disabledAt: Date.now(),
      updatedAt: Date.now(),
    });
    writeOutput({
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              '`/agy-orch` orchestration mode disabled for this conversation. Resume normal single-model mode and do not invoke `codex_*` tools.',
          },
        },
      ],
    });
    return;
  }

  const existingSession = readJsonSafe(sessionPath);
  const invocationNum = Number(payload.invocationNum);
  if (wantsOn && existingSession?.enabled === true && (
    (Number.isFinite(invocationNum) && invocationNum > 1) ||
    (payload.initialNumSteps !== undefined && existingSession.lastInitialNumSteps === payload.initialNumSteps)
  )) {
    writeOutput({});
    return;
  }

  // Exclusion 1: Native Orchestrator mode
  const modelName = String(payload.modelName || '');
  if (ORCHESTRATOR_MODEL_RE.test(modelName)) {
    writeOutput({
      injectSteps: [
        {
          errorMessage: {
            userMessage:
              '`/agy-orch` cannot be activated in native Orchestrator mode (detected model `' +
              modelName +
              '`). Switch to a single-model conversation (e.g., Gemini Neon, Carbon, or Claude Opus) to use `/agy-orch`.',
          },
        },
      ],
      terminationBehavior: 'terminate',
    });
    return;
  }

  // Exclusion 2: Active /swarm mode
  const swarmState = detectActiveSwarm(payload);
  if (swarmState.active) {
    writeOutput({
      injectSteps: [
        {
          errorMessage: {
            userMessage:
              `\`/agy-orch\` cannot be activated: ${swarmState.reason || 'Active `/swarm` session detected.'}`,
          },
        },
      ],
      terminationBehavior: 'terminate',
    });
    return;
  }

  // Activate /agy-orch session lock for this Master conversationId
  const { detectClientSurface, readLastModelFromTranscript } = await import('../agy-subagents.mjs');
  writeAtomicJsonSync(sessionPath, {
    conversationId,
    enabled: true,
    lastInitialNumSteps: payload.initialNumSteps ?? null,
    modelName: modelName || null,
    transcriptPath: payload.transcriptPath || null,
    clientSurface: detectClientSurface(payload),
    superagentModel: readLastModelFromTranscript(payload.transcriptPath)
      || (modelName && !/^auto$/i.test(modelName) ? modelName : null),
    workspacePaths: Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [],
    activatedAt: Date.now(),
    updatedAt: Date.now(),
  });

  const baseInstruction =
    '`/agy-orch` orchestration mode is active for this session. Load `skills/agy-orch/SKILL.md` and follow its heterogeneous 1-hop routing, disjoint write-set, and <=3.5KB receipt rules.';
  const concludedSwarmReminder = swarmState.hadConcludedSwarm
    ? ' Do not invoke swarm/post_message/read_board/swarm_wait tools while /agy-orch mode is active.'
    : '';

  writeOutput({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: `${baseInstruction}${concludedSwarmReminder}`,
        },
      },
    ],
  });
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  main().catch((err) => {
    process.stderr.write(`[codex-orchestrator:session-gate] ${err?.message || err}\n`);
    writeOutput({});
  });
}
