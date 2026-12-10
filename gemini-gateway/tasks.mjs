import { createHash, randomUUID } from 'node:crypto';
import { normalizeFile, readProjectFiles } from './store.mjs';
import { WorkerError } from './workers.mjs';

function publicTask(task) {
  const { id, projectId, worker, targetFiles, status, summary, errorCode, resetAt, approvalReason } = task;
  return { taskId: id, projectId, worker, targetFiles, status, summary, errorCode, resetAt, approvalReason };
}

function summaryForGemini(summary, files) {
  // Worker output is untrusted. Omit fenced code and lines copied from the supplied files.
  const sourceLines = files.flatMap(({ text }) => text.split(/\r?\n/))
    .map((line) => line.trim()).filter((line) => line.length >= 12);
  return String(summary ?? '').replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, '')
    .split(/\r?\n/).filter((line) => !sourceLines.some((source) => line.includes(source)))
    .join('\n').replace(/\b(?:https?:\/\/|file:\/\/)[^\s)>`]+/gi, '[link omitted]')
    .replace(/(?:[A-Z]:[\\/]|\\\\|\/(?:home|Users|var|tmp|etc|mnt)\/)[^\s)>`]+/gi, '[path omitted]')
    .trim().slice(0, 1600) || 'The read-only review finished. Details are available locally.';
}

export function createTasks({ store, workers, account }) {
  const scheduled = new Set();
  const waiters = new Map();
  const awaitingApproval = new Map(store.listAwaitingApprovals()
    .filter((task) => task.account === account).map((task) => [task.id, task]));
  let queue = Promise.resolve();

  function load(projectId, id) {
    const task = store.getTask(id);
    if (!task || task.projectId !== projectId) return null;
    if ((task.status === 'running' || task.status === 'queued') && !scheduled.has(id)) {
      task.status = 'interrupted';
      store.putTask(task);
    }
    return task;
  }

  async function execute(task) {
    try {
      if (task.worker === 'agy') {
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
      const files = readProjectFiles(project, task.targetFiles);
      task.status = 'running';
      store.putTask(task);
      const result = await workers[task.worker](task, files, {
        setWorkerJobId(id) {
          task.workerJobId = id;
          store.putTask(task);
        },
      });
      task.summary = summaryForGemini(result, files);
      task.status = 'completed';
    } catch (error) {
      task.status = error.code === 'rate_limited' ? 'rate_limited' : 'failed';
      task.errorCode = error instanceof WorkerError ? error.code : 'task_failed';
      task.resetAt = error instanceof WorkerError ? error.resetAt : null;
    } finally {
      store.putTask(task);
      for (const done of waiters.get(task.id) ?? []) done();
    }
  }

  function schedule(task) {
    if (scheduled.has(task.id)) return;
    task.status = 'queued';
    store.putTask(task);
    scheduled.add(task.id);
    awaitingApproval.delete(task.id);
    queue = queue.then(() => execute(task)).catch((error) => {
      process.stderr.write(`Task state could not be saved (${error.code || 'unknown'}).\n`);
    }).finally(() => scheduled.delete(task.id));
  }

  return {
    submit({ projectId, requestId, worker = 'codex', objective, targetFiles }) {
      const id = `T-${createHash('sha256').update(JSON.stringify([projectId, requestId])).digest('hex').slice(0, 16)}`;
      const files = [...new Set(targetFiles.map(normalizeFile))];
      const existing = load(projectId, id);
      if (existing) {
        if (JSON.stringify([existing.worker, existing.objective, existing.targetFiles]) !== JSON.stringify([worker, objective, files])) {
          throw new Error('The request ID was already used for a different task.');
        }
        return this.status(projectId, id);
      }
      const project = store.getProject(projectId);
      if (!project || files.some((name) => !project.files.includes(name))) throw new Error('Select files registered for this project.');
      readProjectFiles(project, files);
      const task = { id, projectId, account, worker, objective, targetFiles: files };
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
      return projects.map(({ id, files }) => ({ projectId: id, targetFiles: files }));
    },
    async quota() {
      const [agy, codex] = await Promise.all([
        workers.agyQuota().catch(() => null),
        workers.codexQuota().catch(() => null),
      ]);
      return {
        agy: { ...agy, weeklyApprovalThreshold: store.getThreshold(account), known: Number.isFinite(agy?.fiveHourRemainingPct) && Number.isFinite(agy?.weeklyRemainingPct) },
        codex: {
          fiveHourRemainingPct: codex?.quota?.fiveHourRemainingPct ?? null,
          weeklyRemainingPct: codex?.quota?.weeklyRemainingPct ?? null,
          cooldownUntil: codex?.circuit?.cooldownUntil ?? null,
        },
      };
    },
    drained: () => queue,
  };
}
