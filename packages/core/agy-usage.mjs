import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_QUOTA_POLICY } from './state-store.mjs';
import { isWindows } from './platform.mjs';

export function parseAgyUsageWindows(text, nowMs = Date.now()) {
  if (!text || typeof text !== 'string') return null;
  const gemini = {
    fiveHourRemainingPct: null,
    fiveHourResetsInSec: null,
    weeklyRemainingPct: null,
    weeklyResetsInSec: null,
  };
  const claudeGpt = {
    fiveHourRemainingPct: null,
    fiveHourResetsInSec: null,
    weeklyRemainingPct: null,
    weeklyResetsInSec: null,
  };
  let parsedAny = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const [group, label, pctRaw, resetRaw] = cols;
    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(pctRaw);
    if (!pctMatch) continue;
    const pct = Math.max(0, Math.min(100, Math.round(Number(pctMatch[1]))));

    let resetsInSec = null;
    if (resetRaw) {
      const ts = Date.parse(resetRaw);
      if (Number.isFinite(ts) && ts > 86400 * 1000 * 365) {
        resetsInSec = Math.max(0, Math.round((ts - nowMs) / 1000));
      }
    }

    const target = /gemini/i.test(group)
      ? gemini
      : /claude|gpt/i.test(group)
        ? claudeGpt
        : null;
    if (!target) continue;

    if (/five\s*hour|5h/i.test(label)) {
      target.fiveHourRemainingPct = pct;
      target.fiveHourResetsInSec = resetsInSec;
      parsedAny = true;
    } else if (/weekly|7d|week/i.test(label)) {
      target.weeklyRemainingPct = pct;
      target.weeklyResetsInSec = resetsInSec;
      parsedAny = true;
    }
  }

  const hasGemini = gemini.fiveHourRemainingPct !== null || gemini.weeklyRemainingPct !== null;
  return parsedAny ? { source: 'agy-cli', gemini: hasGemini ? gemini : null, claudeGpt } : null;
}

export function parseAgyUsageOutput(text, policy = DEFAULT_QUOTA_POLICY, nowMs = Date.now()) {
  const windows = parseAgyUsageWindows(text, nowMs);
  if (!windows?.gemini) return windows && { ...windows, pressure: 'unknown' };
  const { gemini } = windows;
  const agyLow = Number(policy?.agyLowQuotaPct) || DEFAULT_QUOTA_POLICY.agyLowQuotaPct;
  const agyCrit = Math.min(10, agyLow);
  const minGemini = Math.min(
    gemini.fiveHourRemainingPct ?? Infinity,
    gemini.weeklyRemainingPct ?? Infinity,
  );
  const pressure = !Number.isFinite(minGemini)
    ? 'normal'
    : minGemini <= agyCrit
      ? 'critical'
      : minGemini <= agyLow
        ? 'low'
        : 'normal';

  return {
    ...windows,
    pressure,
  };
}

export function resolveAgyCommand(env = process.env) {
  const override = env?.AGY_CLI_PATH?.trim();
  if (override) return override;
  if (isWindows) {
    const home = env?.USERPROFILE || env?.HOME || os.homedir();
    const localAppData = env?.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const winCandidate = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    if (fs.existsSync(winCandidate)) return winCandidate;
  } else {
    const homeCandidate = path.join(env?.HOME || os.homedir(), '.local', 'bin', 'agy');
    if (fs.existsSync(homeCandidate)) return homeCandidate;
  }
  return 'agy';
}

