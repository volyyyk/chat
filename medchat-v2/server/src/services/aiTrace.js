'use strict';

/**
 * AI trace writer. Every model call gets a structured log line plus an
 * ai_runs row when the database model is available. Plaintext prompt/output
 * is only stored with AI_TRACE_STORE_CONTENT=1; otherwise hashes are kept so
 * runs can still be correlated and audited.
 */

const crypto = require('crypto');
const logger = require('../utils/logger');
const metrics = require('../utils/metrics');
const { traceStoreContent } = require('../config/ai');

function sha256(text) {
  if (typeof text !== 'string' || !text) return null;
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function serializeContent(content) {
  if (content === null || content === undefined) return null;
  return typeof content === 'string' ? content : JSON.stringify(content);
}

async function recordAiRun(entry = {}) {
  const prompt = serializeContent(entry.prompt);
  const output = serializeContent(entry.output);
  const row = {
    userId: entry.userId || null,
    chatId: entry.chatId || null,
    kind: String(entry.kind || 'unknown').slice(0, 40),
    provider: String(entry.provider || 'unknown').slice(0, 40),
    model: String(entry.model || 'unknown').slice(0, 160),
    status: entry.status || 'success',
    errorCode: entry.errorCode ? String(entry.errorCode).slice(0, 80) : null,
    latencyMs: Number.isFinite(entry.latencyMs) ? Math.round(entry.latencyMs) : null,
    promptTokens: Number.isFinite(entry.promptTokens) ? entry.promptTokens : null,
    completionTokens: Number.isFinite(entry.completionTokens) ? entry.completionTokens : null,
    promptSha256: sha256(prompt),
    outputSha256: sha256(output),
    promptText: traceStoreContent() ? prompt : null,
    outputText: traceStoreContent() ? output : null,
    metadata: entry.metadata || null,
  };

  logger.info('ai.run', {
    kind: row.kind,
    provider: row.provider,
    model: row.model,
    status: row.status,
    errorCode: row.errorCode,
    latencyMs: row.latencyMs,
    promptTokens: row.promptTokens,
    completionTokens: row.completionTokens,
  });

  metrics.incCounter('ai_runs_total', {
    kind: row.kind,
    provider: row.provider,
    status: row.status,
  });

  try {
    const models = require('../models');
    if (!models.AiRun || typeof models.AiRun.create !== 'function') return null;
    const created = await models.AiRun.create(row);
    return created ? created.id : null;
  } catch (error) {
    logger.warn('ai.run.trace_failed', { message: error.message });
    return null;
  }
}

module.exports = { recordAiRun, sha256 };
