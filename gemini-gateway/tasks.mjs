import { createHash, randomUUID } from 'node:crypto';
import { defaultVerifyCommands, sanitizeGatewayText as sanitizeText, isProjectPath, normalizeFile, projectRoot, projectScopeMode, readProjectFiles,
  validateVerifyCommand, validateWriteTargets } from './store.mjs';
import { bridgeDirectory, coreDirectory } from './paths.mjs';
import { withWorktreeLock, WorkerError } from './workers.mjs';

const { AGY_RECOMMENDED_MODELS, buildCodexCatalogSummary } = await import(new URL('model-routing.mjs', coreDirectory));
const { createStateStore } = await import(new URL('state-store.mjs', coreDirectory));
const { resolveCliDataDir } = await import(new URL('cli.mjs', bridgeDirectory));

function publicTask(task) {
  const { id, projectId, worker, targetFiles, status, summary, errorCode, resetAt, approvalReason,
    mode = 'read', selectedWorker, filesChanged, insertions, deletions, diffStat, verifyCommand,
    verifyPassed, verifyOutputSummary, worktreeStatus, resumedFromTaskId, model, effort, routingReason } = task;
  return { taskId: id, createdAt: task.createdAt, updatedAt: task.updatedAt, projectId, worker, targetFiles, status, effort,
    model: model === undefined ? undefined : sanitizeText(model),
    routingReason: routingReason === undefined ? undefined : sanitizeText(routingReason),
    summary: summary === undefined ? undefined : sanitizeText(summary), errorCode, resetAt, approvalReason,
    mode, selectedWorker: selectedWorker ?? (worker === 'auto' ? undefined : worker),
    filesChanged: filesChanged?.filter(isProjectPath), insertions, deletions,
    diffStat: diffStat === undefined ? undefined : sanitizeText(diffStat),
    verifyCommand: verifyCommand === undefined ? undefined : sanitizeText(verifyCommand),
    verifyPassed, verifyOutputSummary: verifyOutputSummary === undefined ? undefined : sanitizeText(verifyOutputSummary),
    worktreeStatus, resumedFromTaskId };
}

function summaryForGemini(summary, files, mode, localPaths) {
  // Worker output is untrusted. Omit fenced code and lines copied from the supplied files.
  const sourceLines = files.flatMap(({ text }) => text.split(/\r?\n/))
    .map((line) => line.trim()).filter((line) => line.length >= 12);
  const prose = String(summary ?? '').replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, '')
    .split(/\r?\n/).filter((line) => !sourceLines.some((source) => line.includes(source)))
    .join('\n');
  return sanitizeText(prose, localPaths).trim().slice(0, 1600) || (mode === 'write'
    ? 'The write task finished. Review the changes locally.'
    : 'The read-only review finished. Details are available locally.');
}

const hasQuota = (quota) => Number.isFinite(quota?.fiveHourRemainingPct) && Number.isFinite(quota?.weeklyRemainingPct);
const poolHealth = (quota) => Math.min(quota?.fiveHourRemainingPct ?? -1, quota?.weeklyRemainingPct ?? -1);

export function selectAutoWorker({ agyQuota, codexQuota, codexCircuit, threshold }) {
  const cooldown = codexCircuit?.status === 'cooldown';
  const codexHealth = cooldown ? -1 : poolHealth(codexQuota);
  const agyHealth = poolHealth(agyQuota);
  const agyEligible = hasQuota(agyQuota) && agyHealth > threshold;
  return agyEligible && (cooldown || (hasQuota(codexQuota) && agyHealth > codexHealth)) ? 'agy' : 'codex';
}

export function createTasks({ store, workers, account, dataDir = store.dataDir, maxConcurrency = 3,
  routingStore = createStateStore(resolveCliDataDir()) }) {
  const scheduled = new Set();
  const waiters = new Map();
  const awaitingApproval = new Map(store.listAwaitingApprovals()
    .filter((task) => task.account === account).map((task) => [task.id, task]));
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) throw new Error('Invalid concurrency limit.');
  const active = new Set();
  const queue = [];
  const drains = new Set();

  function save(task) {
    task.updatedAt = new Date().toISOString();
    task.createdAt ??= task.updatedAt;
    store.putTask(task);
  }

  function load(projectId, id) {
    const task = store.getTask(id);
    if (!task || task.projectId !== projectId) return null;
    if ((task.status === 'running' || task.status === 'queued') && !scheduled.has(id)) {
      task.status = 'interrupted';
      save(task);
    }
    return task;
  }

  function pendingResume(projectId, id) {
    const previous = store.listPendingWorktrees().find((task) => task.id === id && task.projectId === projectId);
    if (!previous?.worktreePath || previous.worktreeBlocked) {
      throw new Error('Select a resumable pending-review worktree from this project.');
    }
    return previous;
  }

  function resumeSource(projectId, id) {
    const jobs = [...active, ...queue];
    const current = jobs.find(({ task }) => task.projectId === projectId && task.mode === 'write'
      && (task.requestedResumeTaskId === id || task.resumedFromTaskId === id || task.id === id));
    if (!current) return pendingResume(projectId, id);
    return jobs.findLast((job) => job.worktree === current.worktree).task;
  }

  function fail(task, error) {
    task.status = error?.code === 'rate_limited' ? 'rate_limited' : 'failed';
    task.errorCode = error instanceof WorkerError ? error.code : 'task_failed';
    task.resetAt = error instanceof WorkerError ? error.resetAt : null;
  }

  function retire(previous, task) {
    if (!previous) return;
    delete previous.worktreeStatus;
    previous.supersededByTaskId = task.id;
    save(previous);
  }

  async function executeWrite(task, project, setWorkerJobId, previous) {
    validateWriteTargets(project, task.targetFiles);
    if (task.verifyCommand !== undefined) validateVerifyCommand(project, task.verifyCommand);
    const root = projectRoot(project);
    const { worktreeId, worktreePath, worktreeBase } = previous ?? {};
    const worktreeTargetFiles = [...new Set([...(previous?.worktreeTargetFiles ?? previous?.targetFiles ?? []), ...task.targetFiles])];
    Object.assign(task, { worktreeId, worktreePath, worktreeBase, worktreeTargetFiles });
    const setWorktree = (worktree) => {
      Object.assign(task, worktree);
      save(task);
    };
    try {
      const { summary, workerError, ...writeResult } = await workers.write({
        task, project, projectRoot: root, existingWorktreePath: worktreePath,
        verifyCommand: task.verifyCommand, workerName: task.selectedWorker, setWorkerJobId, setWorktree,
      });
      Object.assign(task, writeResult);
      if (workerError) fail(task, workerError);
      else task.status = 'completed';
      task.summary = summaryForGemini(summary, [], 'write', [root, task.worktreePath]);
    } catch (error) {
      fail(task, error);
      if (task.worktreePath) task.worktreeBlocked = true;
    }
    // Local review cannot race a worker whose termination was never confirmed.
    if (task.worktreePath && task.errorCode !== 'worker_termination_unconfirmed') {
      task.worktreeStatus = 'pending_review';
    }
    task.history = [...(previous?.history ?? []), {
      taskId: task.id, worker: task.selectedWorker, status: task.status, targetFiles: task.targetFiles,
      verifyCommand: task.verifyCommand, verifyPassed: task.verifyPassed,
    }];
    save(task);
    retire(previous, task);
  }

  async function execute(task) {
    let persisted = false;
    try {
      if (!task.selectedWorker) {
        if (task.worker === 'auto') {
          const [agyQuota, codex] = await Promise.all([
            workers.agyQuota().catch(() => null), workers.codexQuota().catch(() => null),
          ]);
          task.selectedWorker = selectAutoWorker({
            agyQuota, codexQuota: codex?.quota, codexCircuit: codex?.circuit, threshold: store.getThreshold(account),
          });
        } else task.selectedWorker = task.worker ?? 'codex';
      }
      if (task.selectedWorker === 'agy') {
        const quota = await workers.agyQuota().catch(() => null);
        const remaining = quota?.weeklyRemainingPct;
        const shortRemaining = quota?.fiveHourRemainingPct;
        const threshold = store.getThreshold(account);
        const reasons = [];
        for (const [label, value] of [['five-hour', shortRemaining], ['weekly', remaining]]) {
          if (!Number.isFinite(value)) reasons.push(`Gemini ${label} quota is unavailable.`);
          else if (value <= threshold) reasons.push(`Gemini ${label} quota is ${value}% (threshold ${threshold}%).`);
        }
        if (reasons.length && !store.isApproved(task)) {
          task.status = 'awaiting_approval';
          task.approvalReason = reasons.join(' ');
          task.approvalRequest ||= randomUUID();
          awaitingApproval.set(task.id, task);
          return;
        }
        if (remaining === 0 || shortRemaining === 0) {
          const seconds = Math.max(
            remaining === 0 ? quota.weeklyResetsInSec ?? 0 : 0,
            shortRemaining === 0 ? quota.fiveHourResetsInSec ?? 0 : 0,
          );
          throw new WorkerError('rate_limited', seconds ? new Date(Date.now() + seconds * 1000).toISOString() : null);
        }
      }
      const project = store.getProject(task.projectId);
      delete task.approvalReason;
      task.status = 'running';
      save(task);
      const setWorkerJobId = (id) => {
        task.workerJobId = id;
        save(task);
      };
      if (task.mode === 'write') {
        if (task.resumedFromTaskId) {
          const previous = pendingResume(task.projectId, task.resumedFromTaskId);
          await withWorktreeLock(dataDir, previous.worktreeId, () => executeWrite(
            task, project, setWorkerJobId, pendingResume(task.projectId, task.resumedFromTaskId),
          ));
        } else await executeWrite(task, project, setWorkerJobId);
        persisted = true;
        return;
      }
      const files = readProjectFiles(project, task.targetFiles);
      const result = await workers[task.selectedWorker](task, files, { setWorkerJobId });
      task.summary = summaryForGemini(result, files, 'read', [project.root]);
      task.status = 'completed';
    } catch (error) {
      fail(task, error);
    } finally {
      if (!persisted) save(task);
      for (const done of waiters.get(task.id) ?? []) done();
    }
  }

  function schedule(task) {
    if (scheduled.has(task.id)) return;
    const previous = task.resumedFromTaskId && store.getTask(task.resumedFromTaskId);
    const predecessor = [...active, ...queue].find((job) => job.task.id === task.resumedFromTaskId);
    const files = new Set([...task.targetFiles, ...(previous?.worktreeTargetFiles ?? previous?.targetFiles ?? [])]
      .map((file) => process.platform === 'win32' ? file.toLowerCase() : file));
    for (const file of predecessor?.files ?? []) files.add(file);
    task.status = 'queued';
    save(task);
    scheduled.add(task.id);
    awaitingApproval.delete(task.id);
    queue.push({ task, files, root: store.getProject(task.projectId)?.root,
      worktree: predecessor?.worktree ?? previous?.worktreeId ?? previous?.worktreePath ?? task.id });
    pump();
  }

  function conflicts(a, b) {
    if (a.task.mode !== 'write' || b.task.mode !== 'write') return false;
    if (a.worktree === b.worktree) return true;
    return a.root === b.root && [...a.files].some((file) => b.files.has(file));
  }

  function pump() {
    while (active.size < maxConcurrency && queue.length) {
      const index = queue.findIndex((job) => ![...active].some((other) => conflicts(job, other)));
      if (index < 0) return;
      const [job] = queue.splice(index, 1);
      active.add(job);
      Promise.resolve().then(() => execute(job.task)).catch((error) => {
        process.stderr.write(`Task state could not be saved (${error.code || 'unknown'}).\n`);
      }).finally(() => {
        scheduled.delete(job.task.id);
        active.delete(job);
        pump();
      });
    }
    if (!scheduled.size) {
      for (const resolve of drains) resolve();
      drains.clear();
    }
  }

  return {
    submit({ projectId, requestId, mode = 'read', worker = 'auto', objective, targetFiles, verifyCommand, resumeTaskId,
      model, effort, routingReason }) {
      const id = `T-${createHash('sha256').update(JSON.stringify([projectId, requestId])).digest('hex').slice(0, 16)}`;
      const existing = load(projectId, id);
      const submittedFiles = [...new Set(targetFiles.map(normalizeFile))];
      const contract = (task) => [task.mode ?? 'read', task.worker, task.objective,
        task.submittedFiles ?? task.targetFiles, task.verifyCommand, task.requestedResumeTaskId ?? task.resumedFromTaskId,
        task.model, task.effort, task.routingReason];
      const task = { id, projectId, account, mode, worker, objective, submittedFiles,
        resumedFromTaskId: resumeTaskId, verifyCommand, model, effort, routingReason, history: [] };
      if (existing) {
        if (!existing.mode && existing.worker === 'codex' && worker === 'auto') task.worker = 'codex';
        if (JSON.stringify(contract(existing)) !== JSON.stringify(contract(task))) {
          throw new Error('The request ID was already used for a different task.');
        }
        return this.status(projectId, id);
      }
      const project = store.getProject(projectId);
      if (!project) throw new Error('Unknown project.');
      if (mode === 'write') {
        const previous = resumeTaskId ? resumeSource(projectId, resumeTaskId) : null;
        if (previous && previous.id !== resumeTaskId) {
          task.requestedResumeTaskId = resumeTaskId;
          task.resumedFromTaskId = previous.id;
        }
        task.targetFiles = submittedFiles.length ? submittedFiles : previous?.targetFiles ?? [];
        if (!task.targetFiles.length || targetFiles.length > 24 || !objective?.trim()) {
          throw new Error('Write tasks require an objective and 1 to 24 target files.');
        }
        validateWriteTargets(project, task.targetFiles);
        if (verifyCommand !== undefined) validateVerifyCommand(project, verifyCommand);
      } else {
        if (resumeTaskId !== undefined || verifyCommand !== undefined) throw new Error('Resume and verification require write mode.');
        if (!submittedFiles.length || targetFiles.length > 12) throw new Error('Read tasks require 1 to 12 tracked files.');
        task.targetFiles = submittedFiles;
        readProjectFiles(project, task.targetFiles);
      }
      if (worker !== 'auto') task.selectedWorker = worker;
      schedule(task);
      return publicTask(task);
    },
    status(projectId, id) {
      const task = load(projectId, id);
      if (!task) throw new Error('Task not found in this project.');
      return publicTask(task);
    },
    async waitStatus(projectId, id, waitSec = 15) {
      const task = this.status(projectId, id);
      const ms = Math.min(25, Math.max(0, waitSec)) * 1000;
      if (!ms || !['queued', 'running'].includes(task.status)) return task;
      await new Promise((resolve) => {
        const listeners = waiters.get(id) ?? new Set();
        function done() {
          clearTimeout(timer);
          listeners.delete(done);
          if (!listeners.size) waiters.delete(id);
          resolve();
        }
        const timer = setTimeout(done, ms);
        listeners.add(done);
        waiters.set(id, listeners);
      });
      return this.status(projectId, id);
    },
    processApprovals() {
      for (const task of awaitingApproval.values()) {
        if (store.isApproved(task)) schedule(task);
      }
    },
    projects(projectId) {
      const projects = projectId ? [store.getProject(projectId)].filter(Boolean) : store.listProjects();
      const pending = store.listPendingWorktrees();
      const approvals = store.listAwaitingApprovals();
      return projects.map((project) => {
        let git = null;
        try {
          const { branch, headShort, clean } = store.getProjectGitStatus(project.id, { commitLimit: 1 });
          git = { branch, headShort, clean };
        } catch { /* Keep registered projects visible when a checkout is unavailable. */ }
        const summaries = (rows) => rows.filter((task) => task.projectId === project.id)
          .map(({ id, targetFiles, status, worker, verifyPassed, approvalReason }) =>
            ({ taskId: id, targetFiles, status, worker, verifyPassed, approvalReason }));
        return {
          projectId: project.id, scopeMode: projectScopeMode(project), targetFiles: project.files,
          allowedVerifyCommands: project.allowedVerifyCommands ?? [...defaultVerifyCommands], git,
          pendingWorktrees: summaries(pending), awaitingApprovals: summaries(approvals),
        };
      });
    },
    projectSearch: (projectId, options) => store.searchProject(projectId, options),
    projectGitStatus: (projectId, options) => store.getProjectGitStatus(projectId, options),
    listTasks(options) {
      const result = store.listTasks(options);
      return { ...result, tasks: result.tasks.map(publicTask) };
    },
    projectTree: (projectId, options) => store.getProjectTree(projectId, options),
    async quota() {
      const [agy, codex] = await Promise.all([
        workers.agyQuota().catch(() => null),
        workers.codexQuota().catch(() => null),
      ]);
      const { latestSol, latestAstra, defaultModel, available } = codex?.models ?? buildCodexCatalogSummary();
      return {
        routingProfile: routingStore.getConfig().routingProfile,
        agy: {
          ...agy, weeklyApprovalThreshold: store.getThreshold(account), known: hasQuota(agy),
          recommendedModels: AGY_RECOMMENDED_MODELS.preferredCliModels,
          avoidedFamilies: AGY_RECOMMENDED_MODELS.avoidedFamilies,
        },
        codex: {
          fiveHourRemainingPct: codex?.quota?.fiveHourRemainingPct ?? null,
          weeklyRemainingPct: codex?.quota?.weeklyRemainingPct ?? null,
          cooldownUntil: codex?.circuit?.cooldownUntil ?? null,
          models: { latestSol, latestAstra, defaultModel, available },
        },
      };
    },
    drained: () => scheduled.size ? new Promise((resolve) => drains.add(resolve)) : Promise.resolve(),
  };
}
