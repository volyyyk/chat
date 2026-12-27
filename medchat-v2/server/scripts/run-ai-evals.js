#!/usr/bin/env node
'use strict';

/**
 * Run the golden evaluation set for the local tiny summarizer and report
 * quality, latency and token numbers.
 *
 * Usage: node scripts/run-ai-evals.js [--limit N] [--json]
 * Quality bar: fact recall >= AI_EVAL_MIN_RECALL (default 0.6) and
 * format adherence >= 0.7 (at least 2 of 4 headings on average).
 */

process.env.AI_TRACE_STORE_CONTENT = '0';

const fs = require('fs');
const path = require('path');
const localSummarizer = require('../src/services/localSummarizer');
const llmClient = require('../src/services/llmClient');
const prescriptionDraftService = require('../src/services/prescriptionDraftService');

const FIXTURE_DIR = path.join(__dirname, '../tests/fixtures');
const SUMMARY_FIXTURE = path.join(FIXTURE_DIR, 'ai-eval-summary.json');

function normalize(text) {
  return String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
}

function scoreCase(summary, expectedFacts) {
  const text = normalize(summary);
  const matched = [];
  const missed = [];
  for (const fact of expectedFacts) {
    const ok = fact.terms.every((term) => text.includes(normalize(term)));
    if (ok) matched.push(fact.label);
    else missed.push(fact.label);
  }
  const recall = expectedFacts.length ? matched.length / expectedFacts.length : 0;
  const headings = ['жалоб', 'хронолог', 'препарат', 'вопрос'];
  const headingsFound = headings.filter((h) => text.includes(h)).length;
  return { recall, matched, missed, headingsFound, formatOk: headingsFound >= 2 };
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
}

async function runSummaryEval(limit) {
  const fixture = JSON.parse(fs.readFileSync(SUMMARY_FIXTURE, 'utf8'));
  const cases = Number.isFinite(limit) && limit > 0 ? fixture.cases.slice(0, limit) : fixture.cases;
  const results = [];
  for (const testCase of cases) {
    const startedAt = Date.now();
    try {
      const result = await localSummarizer.summarizeChat(testCase.messages, { locale: 'ru' });
      const score = scoreCase(result.summary, testCase.expectedFacts);
      results.push({
        id: testCase.id,
        title: testCase.title,
        ok: score.recall >= 0.5,
        recall: Number(score.recall.toFixed(3)),
        formatOk: score.formatOk,
        headingsFound: score.headingsFound,
        missed: score.missed,
        latencyMs: Date.now() - startedAt,
        completionTokens: result.completionTokens,
        summary: result.summary,
      });
    } catch (error) {
      results.push({
        id: testCase.id,
        title: testCase.title,
        ok: false,
        recall: 0,
        formatOk: false,
        error: error.message,
        errorCode: error.code || 'ERROR',
        latencyMs: Date.now() - startedAt,
      });
    }
  }
  const successful = results.filter((r) => !r.error);
  const totals = {
    cases: results.length,
    completed: successful.length,
    factRecall: successful.length
      ? Number((successful.reduce((s, r) => s + r.recall, 0) / successful.length).toFixed(3))
      : 0,
    formatRate: successful.length
      ? Number((successful.filter((r) => r.formatOk).length / successful.length).toFixed(3))
      : 0,
    avgLatencyMs: successful.length
      ? Math.round(successful.reduce((s, r) => s + r.latencyMs, 0) / successful.length)
      : null,
    p95LatencyMs: percentile(successful.map((r) => r.latencyMs), 95),
    totalCompletionTokens: successful.reduce((s, r) => s + (r.completionTokens || 0), 0),
    costUsd: 0,
  };
  const minRecall = Number(process.env.AI_EVAL_MIN_RECALL || 0.6);
  const passed = totals.completed === totals.cases && totals.factRecall >= minRecall && totals.formatRate >= 0.7;
  return { model: localSummarizer.modelStatus(), totals, threshold: { minRecall, minFormatRate: 0.7 }, passed, results };
}

async function runPrescriptionEval() {
  const fixturePath = path.join(FIXTURE_DIR, 'ai-eval-prescription.json');
  if (!fs.existsSync(fixturePath)) return { skipped: true, reason: 'fixture missing' };
  const providers = llmClient.providerSummary();
  if (providers.length === 0) {
    return {
      skipped: true,
      reason: 'LLM не настроен: задайте LLM_API_KEY или ANTHROPIC_API_KEY либо OLLAMA_URL',
      fixture: path.relative(process.cwd(), fixturePath),
    };
  }
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const results = [];
  for (const testCase of fixture.cases) {
    const startedAt = Date.now();
    try {
      const result = await prescriptionDraftService.generateDraft(testCase);
      const medNames = normalize(result.draft.medications.map((m) => m.name).join(' '));
      const expectedMeds = testCase.expectedMedNames || [];
      const medRecall = expectedMeds.length
        ? expectedMeds.filter((m) => medNames.includes(normalize(m))).length / expectedMeds.length
        : 1;
      const icdValid = result.draft.suggestedDiagnoses.every((d) => /^[A-Z][0-9]{2}(\.[0-9A-Z]{1,4})?$/.test(d.icd10));
      results.push({
        id: testCase.id,
        ok: medRecall >= 0.5 && icdValid,
        medRecall: Number(medRecall.toFixed(3)),
        icdValid,
        provider: result.provider,
        model: result.model,
        latencyMs: Date.now() - startedAt,
      });
    } catch (error) {
      results.push({ id: testCase.id, ok: false, error: error.message, errorCode: error.code });
    }
  }
  const completed = results.filter((r) => !r.error);
  const totals = {
    cases: results.length,
    completed: completed.length,
    medRecall: completed.length
      ? Number((completed.reduce((s, r) => s + r.medRecall, 0) / completed.length).toFixed(3))
      : 0,
    schemaValidRate: results.length ? Number((completed.length / results.length).toFixed(3)) : 0,
    avgLatencyMs: completed.length
      ? Math.round(completed.reduce((s, r) => s + r.latencyMs, 0) / completed.length)
      : null,
  };
  return { skipped: false, totals, passed: totals.completed === totals.cases && totals.medRecall >= 0.6, results };
}

async function main() {
  const args = process.argv.slice(2);
  const jsonOnly = args.includes('--json');
  const limitIndex = args.indexOf('--limit');
  const limit = limitIndex >= 0 ? Number(args[limitIndex + 1]) : null;

  const summary = await runSummaryEval(limit);
  const prescription = await runPrescriptionEval();
  const report = {
    generatedAt: new Date().toISOString(),
    summary,
    prescription,
  };

  if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('=== Loomed AI eval: local chat summary ===');
    console.log(`model: ${summary.model.id} (${summary.model.paramsM}M, ${summary.model.dtype})`);
    for (const r of summary.results) {
      const tail = r.error
        ? `ERROR ${r.errorCode}: ${r.error}`
        : `recall ${r.recall}, format ${r.formatOk ? 'ok' : 'bad'}, ${r.latencyMs} ms`
        + (r.missed && r.missed.length ? `, missed: ${r.missed.join('; ')}` : '');
      console.log(`- [${r.id}] ${tail}`);
    }
    console.log(JSON.stringify(summary.totals));
    console.log(`summary eval: ${summary.passed ? 'PASSED' : 'FAILED'}`);
    console.log('');
    console.log('=== Loomed AI eval: prescription draft ===');
    if (prescription.skipped) {
      console.log(`SKIPPED: ${prescription.reason}`);
    } else {
      for (const r of prescription.results) {
        console.log(`- [${r.id}] ${r.error ? `ERROR ${r.errorCode}: ${r.error}` : `medRecall ${r.medRecall}, icd ${r.icdValid ? 'ok' : 'bad'}, ${r.latencyMs} ms`}`);
      }
      console.log(JSON.stringify(prescription.totals));
      console.log(`prescription eval: ${prescription.passed ? 'PASSED' : 'FAILED'}`);
    }
  }

  if (!summary.passed) process.exitCode = 1;
  if (!prescription.skipped && !prescription.passed) process.exitCode = 1;
}

main().catch((error) => {
  console.error('Eval crashed:', error);
  process.exit(1);
});
