import { kvs } from '@forge/kvs';

const DECISION_LOG_KEY = 'decision-log';
const MAX_LOGS = 50;

export async function saveDecisionLog(entry) {
  const existing = (await kvs.get(DECISION_LOG_KEY)) ?? [];
  const updated = [entry, ...existing].slice(0, MAX_LOGS);

  await kvs.set(DECISION_LOG_KEY, updated);

  if (entry.issueKey) {
    await kvs.set(`issue:${entry.issueKey}`, entry);
  }

  return entry;
}

export async function getDecisionLogs() {
  return (await kvs.get(DECISION_LOG_KEY)) ?? [];
}

export async function getIssueDecision(issueKey) {
  if (!issueKey) return null;
  return (await kvs.get(`issue:${issueKey}`)) ?? null;
}

export async function updateDecisionStatus(issueKey, newStatus, extraFields = {}) {
  const current = await getIssueDecision(issueKey);
  if (!current) return null;

  const updatedEntry = { ...current, status: newStatus, ...extraFields };
  await kvs.set(`issue:${issueKey}`, updatedEntry);

  const logs = await getDecisionLogs();
  const updatedLogs = logs.map((item) =>
    item.issueKey === issueKey ? { ...item, status: newStatus, ...extraFields } : item
  );
  await kvs.set(DECISION_LOG_KEY, updatedLogs);

  return updatedEntry;
}