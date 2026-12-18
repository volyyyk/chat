'use strict';

/**
 * Minimal Prometheus metrics registry without external dependencies.
 * Counters, gauges and latency summaries rendered in Prometheus text format
 * at GET /metrics, plus process metrics for dashboards and alerts.
 */

const counters = new Map();
const gauges = new Map();
const summaries = new Map();

function labelsKey(labels = {}) {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return '';
  return keys.map((k) => `${k}="${String(labels[k]).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ')}"`).join(',');
}

function formatMetric(name, help, type, samples) {
  const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`];
  for (const s of samples) {
    lines.push(`${name}${s.labels ? `{${s.labels}}` : ''} ${s.value}`);
  }
  return lines.join('\n');
}

function incCounter(name, labels = {}, value = 1) {
  const key = `${name}|${labelsKey(labels)}|${JSON.stringify(labels)}`;
  const current = counters.get(key) || { name, labels, value: 0 };
  current.value += value;
  counters.set(key, current);
}

function incGauge(name, labels = {}, value = 1) {
  const key = `${name}|${labelsKey(labels)}|${JSON.stringify(labels)}`;
  const current = gauges.get(key) || { name, labels, value: 0 };
  current.value += value;
  gauges.set(key, current);
}

function setGauge(name, labels = {}, value = 0) {
  const key = `${name}|${labelsKey(labels)}|${JSON.stringify(labels)}`;
  gauges.set(key, { name, labels, value });
}

function observeSummary(name, labels = {}, value = 0) {
  const key = `${name}|${labelsKey(labels)}|${JSON.stringify(labels)}`;
  const current = summaries.get(key) || { name, labels, count: 0, sum: 0, buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10], bucketCounts: {} };
  current.count += 1;
  current.sum += value;
  for (const b of current.buckets) {
    if (value <= b) current.bucketCounts[b] = (current.bucketCounts[b] || 0) + 1;
  }
  summaries.set(key, current);
}

function recordHttpRequest({ method, route, status, durationMs }) {
  const statusClass = `${Math.floor(Number(status) / 100)}xx`;
  const labels = { method: String(method || 'GET').toUpperCase(), route: route || 'unmatched', status: statusClass };
  incCounter('http_requests_total', labels, 1);
  observeSummary('http_request_duration_seconds', { method: labels.method, route: labels.route }, Number(durationMs || 0) / 1000);
}

function metricsMiddleware(req, res, next) {
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
    const route = req.route && req.route.path
      ? `${req.baseUrl || ''}${req.route.path}`
      : (req.baseUrl || req.path || 'unmatched');
    recordHttpRequest({
      method: req.method,
      route: route.slice(0, 120),
      status: res.statusCode,
      durationMs,
    });
  });
  next();
}

function renderMetrics() {
  const groups = new Map();
  const add = (sample) => {
    if (!groups.has(sample.name)) groups.set(sample.name, []);
    groups.get(sample.name).push(sample);
  };
  for (const c of counters.values()) add({ ...c, type: 'counter' });
  for (const g of gauges.values()) add({ ...g, type: 'gauge' });

  const blocks = [];
  const helps = {
    http_requests_total: 'Total HTTP requests by method, route and status class',
    ai_runs_total: 'Total AI runs by kind, provider and status',
    call_signals_total: 'Total call signaling messages',
  };
  for (const [name, samples] of groups) {
    blocks.push(formatMetric(name, helps[name] || `${name} metric`, samples[0].type, samples.map((s) => ({
      labels: labelsKey(s.labels),
      value: s.value,
    }))));
  }

  const summaryGroups = new Map();
  for (const s of summaries.values()) {
    if (!summaryGroups.has(s.name)) summaryGroups.set(s.name, []);
    summaryGroups.get(s.name).push(s);
  }
  for (const [name, samples] of summaryGroups) {
    const lines = [
      `# HELP ${name} ${name} duration summary`,
      `# TYPE ${name} summary`,
    ];
    for (const s of samples) {
      const lk = labelsKey(s.labels);
      const prefix = lk ? `{${lk}}` : '';
      for (const b of s.buckets) {
        const count = s.bucketCounts[b] || 0;
        lines.push(`${name}_bucket${lk ? `{${lk},le="${b}"}` : `{le="${b}"}`} ${count}`);
      }
      lines.push(`${name}_bucket${lk ? `{${lk},le="+Inf"}` : '{le="+Inf"}'} ${s.count}`);
      lines.push(`${name}_sum${prefix} ${s.sum.toFixed(6)}`);
      lines.push(`${name}_count${prefix} ${s.count}`);
    }
    blocks.push(lines.join('\n'));
  }

  const mem = process.memoryUsage();
  blocks.push(formatMetric('process_resident_memory_bytes', 'Resident memory size in bytes', 'gauge', [
    { labels: '', value: mem.rss },
  ]));
  blocks.push(formatMetric('process_heap_used_bytes', 'V8 heap used in bytes', 'gauge', [
    { labels: '', value: mem.heapUsed },
  ]));
  blocks.push(formatMetric('process_uptime_seconds', 'Process uptime in seconds', 'gauge', [
    { labels: '', value: process.uptime().toFixed(3) },
  ]));

  return blocks.join('\n\n') + '\n';
}

function _reset() {
  counters.clear();
  gauges.clear();
  summaries.clear();
}

module.exports = {
  incCounter,
  incGauge,
  setGauge,
  observeSummary,
  recordHttpRequest,
  metricsMiddleware,
  renderMetrics,
  _reset,
};
