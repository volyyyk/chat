#!/usr/bin/env node
'use strict';

/**
 * Prefetch the local tiny summarization model into LOCAL_SUMMARY_CACHE_DIR
 * (default: medchat-v2/server/models). Run once; after that the server works
 * offline with LOCAL_SUMMARY_ALLOW_DOWNLOAD=0.
 *
 * Usage: node scripts/download-ai-models.js [model-key]
 *   model keys: qwen2.5-0.5b (default, ru+en), lamini-flan-t5-77m (en)
 */

if (process.argv[2]) {
  process.env.LOCAL_SUMMARY_MODEL = process.argv[2];
}
process.env.LOCAL_SUMMARY_ALLOW_DOWNLOAD = '1';

const summarizer = require('../src/services/localSummarizer');
const config = require('../src/config/ai');

(async () => {
  const cfg = config.summaryConfig();
  console.log(
    `Downloading ${cfg.model.id} (params: ${cfg.model.paramsM ?? '?'}M, dtype: ${cfg.dtype}) `
    + `into ${cfg.cacheDir} ...`
  );
  const startedAt = Date.now();
  const status = await summarizer.preload();
  console.log(`Model ready in ${Math.round((Date.now() - startedAt) / 1000)}s: ${status.id}`);
  console.log('Set LOCAL_SUMMARY_ALLOW_DOWNLOAD=0 to run fully offline.');
})().catch((error) => {
  console.error('Failed to download model:', error.message);
  if (error.cause && error.cause.message) console.error(error.cause.message);
  process.exit(1);
});
