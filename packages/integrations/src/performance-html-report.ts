import type { PerformanceAnalysisReport, RegressionComparisonReport } from '@ape/shared';

/**
 * Detailed, humanized, self-contained HTML report generated automatically after every
 * performance execution. Every statement is derived from the analysis data; nothing is invented.
 * Charts are inline SVG (work offline); flow and distribution diagrams use Mermaid (CDN, progressive).
 */

function esc(value: string | number | boolean): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function num(value: number, digits = 2): string {
  return Number.isFinite(value) ? (Math.round(value * 10 ** digits) / 10 ** digits).toString() : 'n/a';
}

function pct(part: number, whole: number): number {
  return whole > 0 ? (part / whole) * 100 : 0;
}

function widthPct(value: number, scale: number): string {
  const ratio = scale > 0 ? (value / scale) * 100 : 0;
  return `${Math.min(100, Math.max(0.5, ratio)).toFixed(1)}%`;
}

function tag(kind: 'pass' | 'fail' | 'warn' | 'info', label: string): string {
  return `<span class="tag ${kind}">${esc(label)}</span>`;
}

function severityTag(severity: string): string {
  if (severity === 'critical' || severity === 'high') return tag('fail', severity.toUpperCase());
  if (severity === 'warning') return tag('warn', severity.toUpperCase());
  return tag('info', severity.toUpperCase());
}

function sectionHead(id: string, title: string, lead: string): string {
  return `<section class="card" id="${id}"><h2>${esc(title)}</h2><p class="lead">${esc(lead)}</p>`;
}

function renderHeader(a: PerformanceAnalysisReport): string {
  const verdict = a.slaPassed ? tag('pass', 'SLA PASS') : tag('fail', 'SLA BREACH');
  return `
  <header class="hero">
    <h1>Performance Report: ${esc(a.applicationId)}</h1>
    <p>Execution <code>${esc(a.runId)}</code> analysed automatically by APE. This page explains what was measured, what it means, and what to do next, in plain language.</p>
    <div class="pills">
      <span>Report ${esc(a.reportId)}</span>
      <span>Generated ${esc(a.generatedAt)}</span>
      <span>${a.slaPassed ? 'SLA: PASS' : 'SLA: BREACH'}</span>
      <span>Saturation: ${a.capacityEstimate.saturationDetected ? 'DETECTED' : 'not detected'}</span>
    </div>
    <div class="verdict-line">${verdict}</div>
  </header>`;
}

function renderSummary(a: PerformanceAnalysisReport): string {
  const s = a.resultSummary;
  const cap = a.capacityEstimate;
  const outcome =
    s.failedRequests === 0
      ? `None of the ${s.totalRequests} requests failed.`
      : `${s.failedRequests} of ${s.totalRequests} requests failed (${num(s.errorRatePct)}%).`;
  const speed = `A typical request (median) took ${num(s.p50Ms, 0)} ms. Nine out of ten requests finished within ${num(s.p90Ms, 0)} ms, and 95 out of 100 within ${num(s.p95Ms, 0)} ms. The slowest single request took ${num(s.maxMs, 0)} ms.`;
  const throughput = `The system handled ${num(s.throughputRps)} requests per second on average over ${num(s.durationSeconds, 1)} seconds.`;
  const sla = a.slaPassed
    ? 'Every configured SLA target was met.'
    : `At least one SLA target was breached: ${a.slaBreaches.join('; ')}.`;
  const headroom =
    cap.headroomPct > 0
      ? `APE estimates the system could carry roughly ${num(cap.estimatedMaxSustainableRps)} requests per second before saturating, leaving about ${num(cap.headroomPct, 1)}% headroom above the observed rate. This is an extrapolation, not a measured ceiling.`
      : 'APE could not estimate headroom for this run.';
  const flagged =
    a.bottlenecks.length === 0
      ? 'APE flagged no bottlenecks.'
      : `APE flagged ${a.bottlenecks.length} bottleneck${a.bottlenecks.length === 1 ? '' : 's'} for follow-up (see section 6).`;

  return `${sectionHead('summary', '1. The short version', 'Read this first. Every sentence is generated from the measured data.')}
    <ul class="plain">
      <li><strong>Reliability.</strong> ${esc(outcome)}</li>
      <li><strong>Speed.</strong> ${esc(speed)}</li>
      <li><strong>Throughput.</strong> ${esc(throughput)}</li>
      <li><strong>Targets.</strong> ${esc(sla)}</li>
      <li><strong>Capacity.</strong> ${esc(headroom)}</li>
      <li><strong>Bottlenecks.</strong> ${esc(flagged)}</li>
    </ul>
  </section>`;
}

function renderKpis(a: PerformanceAnalysisReport): string {
  const s = a.resultSummary;
  const cap = a.capacityEstimate;
  return `
  <div class="kpis">
    <div class="kpi"><div class="lbl">Requests sent</div><div class="val">${s.totalRequests}</div><div class="sub">${s.failedRequests} failed (${num(s.errorRatePct)}%)</div></div>
    <div class="kpi"><div class="lbl">Median (p50)</div><div class="val">${num(s.p50Ms, 0)} ms</div><div class="sub">Half of requests were faster</div></div>
    <div class="kpi"><div class="lbl">95th percentile (p95)</div><div class="val">${num(s.p95Ms, 0)} ms</div><div class="sub">95 of 100 requests were faster</div></div>
    <div class="kpi"><div class="lbl">Throughput</div><div class="val">${num(s.throughputRps)} /s</div><div class="sub">Est. max ${num(cap.estimatedMaxSustainableRps)} /s</div></div>
  </div>`;
}

function renderMethod(a: PerformanceAnalysisReport): string {
  const s = a.resultSummary;
  const thresholds = s.slaEvaluation?.thresholds;
  const thresholdRows: Array<[string, string]> = thresholds
    ? [
        ['p95 latency limit', `${thresholds.p95Ms} ms`],
        ['p99 latency limit', `${thresholds.p99Ms} ms`],
        ['Maximum error rate', `${thresholds.maxErrorRatePct}%`],
        ['Minimum throughput', `${thresholds.minThroughputRps} req/s`],
      ]
    : [];
  const rows: Array<[string, string]> = [
    ['Run identifier', a.runId],
    ['Measured duration', `${num(s.durationSeconds, 1)} seconds`],
    ['Total requests', String(s.totalRequests)],
    ['Failed requests', String(s.failedRequests)],
    ['Average response time', `${num(s.avgMs, 1)} ms`],
    ['Fastest response', `${num(s.minMs, 1)} ms`],
  ];
  const thresholdHtml =
    thresholdRows.length > 0
      ? `<h3>Targets this run was judged against</h3>
      <table><tbody>${thresholdRows.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${esc(v)}</td></tr>`).join('')}</tbody></table>`
      : '';
  return `${sectionHead('method', '2. What was tested', 'The conditions under which these numbers were produced.')}
    <table><tbody>${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${esc(v)}</td></tr>`).join('')}</tbody></table>
    ${thresholdHtml}
  </section>`;
}

function latencyColumnsSvg(a: PerformanceAnalysisReport): string {
  const s = a.resultSummary;
  const items: Array<[string, number, string]> = [
    ['Fastest', s.minMs, '#94a3b8'],
    ['Average', s.avgMs, '#64748b'],
    ['p50', s.p50Ms, '#3b82f6'],
    ['p90', s.p90Ms, '#14b8a6'],
    ['p95', s.p95Ms, '#f59e0b'],
    ['p99', s.p99Ms, '#ef4444'],
    ['Slowest', s.maxMs, '#7c3aed'],
  ];
  const scale = Math.max(1, ...items.map((i) => i[1])) * 1.1;
  const W = 680;
  const H = 260;
  const base = 215;
  const top = 25;
  const slot = (W - 60) / items.length;
  const barW = slot * 0.6;
  const bars = items
    .map(([label, value, color], idx) => {
      const h = (value / scale) * (base - top);
      const x = 50 + idx * slot + (slot - barW) / 2;
      const y = base - h;
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="4" fill="${color}"/>
        <text x="${(x + barW / 2).toFixed(1)}" y="${(y - 6).toFixed(1)}" font-size="11" text-anchor="middle" fill="#0f172a">${num(value, 0)}</text>
        <text x="${(x + barW / 2).toFixed(1)}" y="${base + 18}" font-size="12" text-anchor="middle" fill="#334155">${esc(label)}</text>`;
    })
    .join('\n');
  return `<figure class="figure">
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Column chart of response times in milliseconds: fastest, average, p50, p90, p95, p99, and slowest.">
        <line x1="46" y1="${base}" x2="${W - 10}" y2="${base}" stroke="#94a3b8"/>
        <line x1="46" y1="${top}" x2="46" y2="${base}" stroke="#94a3b8"/>
        <text x="40" y="${base + 4}" font-size="10" text-anchor="end" fill="#526074">0</text>
        <text x="40" y="${top + 4}" font-size="10" text-anchor="end" fill="#526074">${num(scale / 1.1, 0)}</text>
        <text x="${W / 2}" y="${H - 4}" font-size="11" text-anchor="middle" fill="#526074">Response time (ms)</text>
        ${bars}
      </svg>
      <figcaption>Each column is one latency statistic from this run. Lower is better.</figcaption>
    </figure>`;
}

function renderLatency(a: PerformanceAnalysisReport): string {
  const s = a.resultSummary;
  const spread = s.p50Ms > 0 ? s.p95Ms / s.p50Ms : 1;
  const spreadNote =
    spread < 2
      ? 'The slow end of the distribution stays close to the typical experience, which suggests consistent behaviour.'
      : spread < 3
        ? 'The slow end is noticeably slower than the typical experience. Some shoppers wait roughly twice as long as the median.'
        : 'The slow end is much slower than the typical experience, which indicates uneven response times.';
  return `${sectionHead('latency', '3. How fast it felt', 'Percentiles describe the experience of real shoppers. Averages hide slow outliers, so percentiles are used here.')}
    ${latencyColumnsSvg(a)}
    <p><strong>Reading the distribution.</strong> The median is ${num(s.p50Ms, 0)} ms and the 95th percentile is ${num(s.p95Ms, 0)} ms, a ratio of ${num(spread)}x. ${esc(spreadNote)}</p>
    <div class="mermaid-box"><div class="mermaid">
xychart-beta
    title "Latency percentiles (ms)"
    x-axis ["p50", "p90", "p95", "p99", "Max"]
    y-axis "ms" 0 --> ${Math.ceil(Math.max(s.maxMs, 1) * 1.1)}
    bar [${num(s.p50Ms, 0)}, ${num(s.p90Ms, 0)}, ${num(s.p95Ms, 0)}, ${num(s.p99Ms, 0)}, ${num(s.maxMs, 0)}]
    </div></div>
  </section>`;
}

function renderEndpoints(a: PerformanceAnalysisReport): string {
  const eps = a.resultSummary.perEndpoint;
  if (eps.length === 0) {
    return `${sectionHead('endpoints', '4. Endpoint breakdown', 'How each individual request performed.')}
    <p>No per-endpoint breakdown was recorded for this run. Only aggregate figures are available.</p>
  </section>`;
  }
  const maxP95 = Math.max(...eps.map((e) => e.p95Ms), 1);
  const rows = eps
    .map(
      (e) => `<div class="bar-row"><div class="lbl"><strong>${esc(e.label)}</strong><br/><span class="muted">${e.requests} requests, ${e.failures} failed</span></div>
        <div class="bar-track"><div class="bar-fill" style="width:${widthPct(e.p95Ms, maxP95)};background:#f59e0b"></div></div>
        <div class="bar-val">p95 ${num(e.p95Ms, 0)} ms</div></div>`,
    )
    .join('\n');
  const slowest = eps.reduce((best, e) => (e.p95Ms > best.p95Ms ? e : best), eps[0]!);
  return `${sectionHead('endpoints', '4. Endpoint breakdown', 'Which request is slowest? Bars show each endpoint\'s 95th percentile.')}
    ${rows}
    <p>The slowest endpoint at the 95th percentile is <strong>${esc(slowest.label)}</strong> (${num(slowest.p95Ms, 0)} ms). ${slowest.failures === 0 ? 'It recorded no failures.' : `It recorded ${slowest.failures} failures.`}</p>
  </section>`;
}

function renderOutcomesPie(a: PerformanceAnalysisReport): string {
  const s = a.resultSummary;
  const ok = s.totalRequests - s.failedRequests;
  return `<h3>Request outcomes</h3>
    <div class="mermaid-box"><div class="mermaid">
pie showData title Request outcomes
    "Succeeded" : ${ok}
    "Failed" : ${s.failedRequests}
    </div></div>`;
}

function renderCapacity(a: PerformanceAnalysisReport): string {
  const c = a.capacityEstimate;
  const scale = Math.max(c.estimatedMaxSustainableRps, c.observedThroughputRps, 1);
  const row = (label: string, value: number, color: string): string =>
    `<div class="bar-row"><div class="lbl">${esc(label)}</div><div class="bar-track"><div class="bar-fill" style="width:${widthPct(value, scale)};background:${color}"></div></div><div class="bar-val">${num(value)} /s</div></div>`;
  return `${sectionHead('capacity', '5. Throughput and capacity', 'How much traffic the system is handling and how much more it could take.')}
    ${row('Observed', c.observedThroughputRps, '#2563eb')}
    ${row('Knee of curve', c.kneeOfCurveRps, '#f59e0b')}
    ${row('Estimated maximum', c.estimatedMaxSustainableRps, '#16a34a')}
    <table><tbody>
      <tr><td>Headroom above observed load</td><td class="num">${num(c.headroomPct, 1)}%</td></tr>
      <tr><td>Limiting factor (per APE)</td><td class="num">${esc(c.limitingFactor)}</td></tr>
      <tr><td>Estimate confidence</td><td class="num">${num(c.confidence)}</td></tr>
      <tr><td>Saturation detected</td><td class="num">${c.saturationDetected ? 'Yes' : 'No'}</td></tr>
    </tbody></table>
    <div class="callout warn"><strong>How to read this.</strong> The estimated maximum is an extrapolation from the observed rate and latency, not a measured breaking point. The knee of the curve is the load level where response times begin to climb faster than throughput. ${c.saturationDetected ? 'Saturation was detected, so treat the estimate as a practical ceiling.' : 'No saturation was detected, so the true limit lies above the tested load.'}</div>
    ${renderOutcomesPie(a)}
  </section>`;
}

function renderForecast(a: PerformanceAnalysisReport): string {
  const f = a.forecast;
  const breach =
    f.projectedSlaBreachRunOffset !== undefined
      ? `APE projects an SLA breach around run +${f.projectedSlaBreachRunOffset} if the trend continues.`
      : 'APE does not project an SLA breach within the forecast horizon.';
  return `${sectionHead('forecast', '6. Forecast', `What to expect if the same workload runs ${f.horizonRuns} more times.`)}
    <table><tbody>
      <tr><td>Projected p95 latency</td><td class="num">${num(f.projectedP95Ms, 0)} ms</td></tr>
      <tr><td>Projected error rate</td><td class="num">${num(f.projectedErrorRatePct)}%</td></tr>
      <tr><td>Projected throughput</td><td class="num">${num(f.projectedThroughputRps)} /s</td></tr>
      <tr><td>Forecast confidence</td><td class="num">${num(f.confidence)}</td></tr>
    </tbody></table>
    <p>${esc(breach)}</p>
    <p class="muted">Basis: ${esc(f.basis)}</p>
  </section>`;
}

function renderBottlenecks(a: PerformanceAnalysisReport): string {
  const lead = 'Components APE believes may be limiting performance, with the measurements behind each finding.';
  if (a.bottlenecks.length === 0) {
    return `${sectionHead('bottlenecks', '7. Bottlenecks', lead)}
    <div class="callout good"><strong>No bottlenecks flagged.</strong> None of the bottleneck checks (CPU, memory, database, endpoint tail latency, error spikes, throughput ceiling) raised a finding for this run.</div>
  </section>`;
  }
  const cards = a.bottlenecks
    .map((b) => {
      const metrics = Object.entries(b.measuredMetrics)
        .map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${num(v)}</td></tr>`)
        .join('');
      return `<div class="mini">
        <h4>${severityTag(b.severity)} ${esc(b.type.replace(/_/g, ' '))} <span class="muted">on ${esc(b.component)}</span></h4>
        <p>${esc(b.summary)}</p>
        <table><tbody>${metrics}</tbody></table>
      </div>`;
    })
    .join('\n');
  return `${sectionHead('bottlenecks', '7. Bottlenecks', lead)}
    <div class="grid-2">${cards}</div>
  </section>`;
}

function renderAnomaliesAndTrends(a: PerformanceAnalysisReport): string {
  const anomalies =
    a.anomalies.length === 0
      ? '<p>No anomalies were detected against the baseline history.</p>'
      : `<table><thead><tr><th>Metric</th><th>Endpoint</th><th class="num">Observed</th><th class="num">Baseline mean</th><th class="num">z-score</th><th>Severity</th></tr></thead><tbody>${a.anomalies
          .map(
            (an) =>
              `<tr><td>${esc(an.metric)}</td><td>${esc(an.endpoint ?? 'overall')}</td><td class="num">${num(an.observedValue)}</td><td class="num">${num(an.baselineMean)}</td><td class="num">${num(an.zScore)}</td><td>${severityTag(an.severity)}</td></tr>`,
          )
          .join('')}</tbody></table>`;
  const trends =
    a.trends.length === 0
      ? '<p>No trend analysis is available yet. Trends need several comparable runs.</p>'
      : `<table><thead><tr><th>Metric</th><th>Direction</th><th class="num">Slope per run</th><th class="num">Runs</th></tr></thead><tbody>${a.trends
          .map(
            (t) =>
              `<tr><td>${esc(t.metric)}</td><td>${esc(t.direction)}</td><td class="num">${num(t.slopePerRun)}</td><td class="num">${t.sampleCount}</td></tr>`,
          )
          .join('')}</tbody></table>`;
  return `${sectionHead('anomalies', '8. Anomalies and trends', 'Unusual readings compared with history, and how metrics move across runs.')}
    <h3>Anomalies</h3>${anomalies}
    <h3>Trends</h3>${trends}
  </section>`;
}

function renderRca(a: PerformanceAnalysisReport): string {
  const r = a.rca;
  const facts = r.measuredFacts
    .map((f) => `<li><strong>${esc(f.metric)}:</strong> ${esc(f.statement)} <span class="muted">(${num(f.value)} ${esc(f.unit)}, evidence <code>${esc(f.evidenceRef)}</code>)</span></li>`)
    .join('');
  const inferences = r.statisticalInferences
    .map((i) => `<li>${esc(i.statement)} <span class="muted">(method: ${esc(i.method)}, confidence ${num(i.confidence)})</span></li>`)
    .join('');
  const hypotheses =
    r.hypotheses.length === 0
      ? '<li>No bottleneck hypotheses were raised for this run.</li>'
      : r.hypotheses
          .map(
            (h) => `<li>${tag('warn', `${h.status.replace(/_/g, ' ')} · confidence ${num(h.confidence)}`)}<br/>${esc(h.hypothesis)}<br/><span class="muted">To verify: ${esc(h.verificationStepsRequired.join('; '))}</span></li>`,
          )
          .join('');
  const recs = r.recommendations
    .map(
      (rec) =>
        `<li>${tag('info', rec.priority.toUpperCase())} <strong>${esc(rec.title)}.</strong> ${esc(rec.action)} <span class="muted">Expected impact: ${esc(rec.expectedImpact)}. ${rec.requiresHumanApproval ? 'Needs human approval before action.' : 'No approval needed.'}</span></li>`,
    )
    .join('');
  return `${sectionHead('rca', '9. Findings, hypotheses and recommendations', 'APE keeps three kinds of statement apart. Measured facts come from data. Inferences are calculations. Hypotheses are explanations that still need proof.')}
    <div class="callout">${esc(r.epistemicGuardNote)}</div>
    <h3>Measured facts</h3><ul class="plain">${facts || '<li>None recorded.</li>'}</ul>
    <h3>Statistical inferences</h3><ul class="plain">${inferences || '<li>None recorded.</li>'}</ul>
    <h3>Hypotheses (unverified)</h3><ul class="plain">${hypotheses}</ul>
    <h3>Recommendations</h3><ul class="plain">${recs || '<li>None recorded.</li>'}</ul>
  </section>`;
}

function renderComparison(c: RegressionComparisonReport): string {
  const verdictKind = c.verdict === 'regression_detected' ? 'fail' : 'pass';
  const regressions =
    c.regressions.length === 0
      ? '<p>No regressions were detected against this baseline.</p>'
      : `<ul class="plain">${c.regressions
          .map((r) => `<li>${severityTag(r.severity)} ${esc(r.summary)}</li>`)
          .join('')}</ul>`;
  return `${sectionHead('comparison', `10. Baseline comparison (${c.baselineId})`, 'How this run compares with the saved reference run.')}
    <p><strong>Verdict:</strong> ${tag(verdictKind, c.verdict.replace(/_/g, ' ').toUpperCase())}</p>
    <table><tbody>
      <tr><td>p95 latency change</td><td class="num">${num(c.p95DeltaPct, 1)}%</td></tr>
      <tr><td>p99 latency change</td><td class="num">${num(c.p99DeltaPct, 1)}%</td></tr>
      <tr><td>Error rate change</td><td class="num">${num(c.errorRateDeltaPct, 2)} percentage points</td></tr>
      <tr><td>Throughput change</td><td class="num">${num(c.throughputDeltaPct, 1)}%</td></tr>
    </tbody></table>
    ${regressions}
  </section>`;
}

function renderEvidence(a: PerformanceAnalysisReport): string {
  const items = a.evidence
    .map(
      (e) => `<tr><td><code>${esc(e.id)}</code></td><td>${esc(e.type.replace(/_/g, ' '))}</td><td>${esc(e.source)}</td><td>${esc(e.summary)}</td></tr>`,
    )
    .join('');
  return `${sectionHead('evidence', '11. Evidence trail', 'Every claim above points back to one of these records.')}
    ${items ? `<table><thead><tr><th>Evidence ID</th><th>Type</th><th>Source</th><th>Summary</th></tr></thead><tbody>${items}</tbody></table>` : '<p>No evidence records were attached to this analysis.</p>'}
  </section>`;
}

function renderWorkflow(a: PerformanceAnalysisReport): string {
  const s = a.resultSummary;
  const verdict = a.slaPassed ? 'PASS' : 'BREACH';
  const next = a.slaPassed
    ? 'Promote as baseline'
    : 'Investigate breaches';
  return `${sectionHead('workflow', '12. How this run was produced', 'The APE workflow that generated this report, with this run\'s real values.')}
    <div class="mermaid-box"><div class="mermaid">
flowchart LR
    A["Workload model<br/>${esc(a.applicationId)}"] --> B["Load execution<br/>${esc(a.runId)}"]
    B --> C["Results parsed<br/>${s.totalRequests} requests · ${s.failedRequests} failed"]
    C --> D["Analysis<br/>p95 ${num(s.p95Ms, 0)} ms · ${num(s.throughputRps)} rps"]
    D --> E["SLA ${verdict}<br/>${a.bottlenecks.length} bottleneck(s)"]
    E --> F["Next: ${esc(next)}"]
    </div></div>
  </section>`;
}

function renderAgentArchitecture(a: PerformanceAnalysisReport): string {
  const agents: Array<[string, string, string]> = [
    ['Discovery Agent', 'live-discovery-agent', 'Discovers endpoints from OpenAPI/HAR/source and explores the live UI via ego-lite or Playwright under read-only policy.'],
    ['Journey & Correlation Agents', 'live-journey-modeling-agent, live-correlation-analysis-agent', 'Reconstructs canonical Journey IRs and detects dynamic values (IDs, tokens, CSRF) so steps stay correlated.'],
    ['Workload & Script Agents', 'live-workload-modeling-agent, live-script-generation-agent', 'Models concurrency or arrival-rate workloads and compiles deterministic, SHA-256-verified k6 or Apache JMeter scripts.'],
    ['Execution Agent', 'live-load-execution-agent', 'Enforces PolicyEngine approval (--approved-by), runs k6 or JMeter locally, and saves immutable run artifacts.'],
    ['Performance Intelligence Agent', 'live-performance-analysis-agent', 'Computes percentiles, SLA verdicts, bottlenecks, capacity/knee estimates, anomalies, and evidence-backed RCA.'],
    ['Report Generation Agent', 'live-report-generation-agent', 'Produces this self-explanatory HTML report alongside Markdown and JSON artifacts under artifacts/<appId>/reports/.'],
  ];
  const rows = agents
    .map(([role, id, what]) => `<tr><td><strong>${esc(role)}</strong></td><td><code>${esc(id)}</code></td><td>${esc(what)}</td></tr>`)
    .join('');
  return `${sectionHead('agents', '13. How APE agents worked', 'Visual overview of how APE coordinates specialist agents through @ape/runtime, PolicyEngine, and local-first storage (.ape/memory/).')}
    <figure class="figure">
      <svg viewBox="0 0 820 340" role="img" aria-label="Graphical diagram of APE multi-agent architecture: Operator to Runtime, MasterSupervisor, PolicyEngine, Specialist Agents pipeline, and Local Storage.">
        <defs>
          <marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b"/>
          </marker>
        </defs>

        <!-- Layer 1: Operator & Shared Runtime -->
        <rect x="20" y="14" width="240" height="44" rx="8" fill="#e0e7ff" stroke="#4f46e5" stroke-width="1.5"/>
        <text x="140" y="33" font-size="12" font-weight="700" fill="#1e1b4b" text-anchor="middle">Operator Surface</text>
        <text x="140" y="49" font-size="10.5" fill="#3730a3" text-anchor="middle">CLI · Cursor · MCP</text>

        <line x1="260" y1="36" x2="305" y2="36" stroke="#64748b" stroke-width="1.8" marker-end="url(#arr)"/>

        <rect x="308" y="14" width="230" height="44" rx="8" fill="#dbeafe" stroke="#2563eb" stroke-width="1.5"/>
        <text x="423" y="33" font-size="12" font-weight="700" fill="#1e3a8a" text-anchor="middle">@ape/runtime</text>
        <text x="423" y="49" font-size="10.5" fill="#1d4ed8" text-anchor="middle">MasterOrchestratorFacade</text>

        <line x1="538" y1="36" x2="583" y2="36" stroke="#64748b" stroke-width="1.8" marker-end="url(#arr)"/>

        <rect x="586" y="14" width="214" height="44" rx="8" fill="#fef3c7" stroke="#d97706" stroke-width="1.5"/>
        <text x="693" y="33" font-size="12" font-weight="700" fill="#78350f" text-anchor="middle">PolicyEngine Gate</text>
        <text x="693" y="49" font-size="10.5" fill="#92400e" text-anchor="middle">Allowlist · Read-Only · Approval</text>

        <!-- Down arrow to MasterSupervisor -->
        <line x1="423" y1="58" x2="423" y2="86" stroke="#64748b" stroke-width="1.8" marker-end="url(#arr)"/>

        <!-- Layer 2: MasterSupervisor -->
        <rect x="140" y="90" width="540" height="42" rx="8" fill="#0f172a"/>
        <text x="410" y="109" font-size="12.5" font-weight="700" fill="#f8fafc" text-anchor="middle">MasterSupervisor (@ape/orchestrator)</text>
        <text x="410" y="124" font-size="10.5" fill="#cbd5e1" text-anchor="middle">Dynamic TaskGraph (DAG) · AgentRegistry Lookup · Checkpoints · Adaptive Replanning</text>

        <!-- Down arrows to Specialist Agents -->
        <line x1="410" y1="132" x2="410" y2="158" stroke="#64748b" stroke-width="1.8" marker-end="url(#arr)"/>

        <!-- Layer 3: Specialist Agents Pipeline (6 boxes) -->
        <rect x="16" y="162" width="118" height="72" rx="8" fill="#f0fdf4" stroke="#16a34a" stroke-width="1.5"/>
        <text x="75" y="182" font-size="11" font-weight="700" fill="#14532d" text-anchor="middle">1. Discovery</text>
        <text x="75" y="198" font-size="9.5" fill="#166534" text-anchor="middle">OpenAPI +</text>
        <text x="75" y="211" font-size="9.5" fill="#166534" text-anchor="middle">ego-lite trace</text>
        <text x="75" y="226" font-size="9" fill="#475569" text-anchor="middle">live-discovery</text>

        <line x1="134" y1="198" x2="148" y2="198" stroke="#64748b" stroke-width="1.5" marker-end="url(#arr)"/>

        <rect x="150" y="162" width="118" height="72" rx="8" fill="#f0fdf4" stroke="#16a34a" stroke-width="1.5"/>
        <text x="209" y="182" font-size="11" font-weight="700" fill="#14532d" text-anchor="middle">2. Journey IR</text>
        <text x="209" y="198" font-size="9.5" fill="#166534" text-anchor="middle">Steps, DAG &amp;</text>
        <text x="209" y="211" font-size="9.5" fill="#166534" text-anchor="middle">correlation</text>
        <text x="209" y="226" font-size="9" fill="#475569" text-anchor="middle">live-journey</text>

        <line x1="268" y1="198" x2="282" y2="198" stroke="#64748b" stroke-width="1.5" marker-end="url(#arr)"/>

        <rect x="284" y="162" width="118" height="72" rx="8" fill="#eff6ff" stroke="#2563eb" stroke-width="1.5"/>
        <text x="343" y="182" font-size="11" font-weight="700" fill="#1e3a8a" text-anchor="middle">3. Script Gen</text>
        <text x="343" y="198" font-size="9.5" fill="#1d4ed8" text-anchor="middle">k6 / JMeter +</text>
        <text x="343" y="211" font-size="9.5" fill="#1d4ed8" text-anchor="middle">SHA-256 check</text>
        <text x="343" y="226" font-size="9" fill="#475569" text-anchor="middle">live-script-gen</text>

        <line x1="402" y1="198" x2="416" y2="198" stroke="#64748b" stroke-width="1.5" marker-end="url(#arr)"/>

        <rect x="418" y="162" width="118" height="72" rx="8" fill="#fffbeb" stroke="#d97706" stroke-width="1.5"/>
        <text x="477" y="182" font-size="11" font-weight="700" fill="#78350f" text-anchor="middle">4. Execution</text>
        <text x="477" y="198" font-size="9.5" fill="#92400e" text-anchor="middle">${esc(a.runId)}</text>
        <text x="477" y="211" font-size="9.5" fill="#92400e" text-anchor="middle">${a.resultSummary.totalRequests} reqs · ${a.resultSummary.failedRequests} err</text>
        <text x="477" y="226" font-size="9" fill="#475569" text-anchor="middle">live-load-exec</text>

        <line x1="536" y1="198" x2="550" y2="198" stroke="#64748b" stroke-width="1.5" marker-end="url(#arr)"/>

        <rect x="552" y="162" width="118" height="72" rx="8" fill="#fdf2f8" stroke="#db2777" stroke-width="1.5"/>
        <text x="611" y="182" font-size="11" font-weight="700" fill="#831843" text-anchor="middle">5. Analysis</text>
        <text x="611" y="198" font-size="9.5" fill="#9d174d" text-anchor="middle">p95 ${num(a.resultSummary.p95Ms, 0)} ms</text>
        <text x="611" y="211" font-size="9.5" fill="#9d174d" text-anchor="middle">${a.bottlenecks.length} bottleneck(s)</text>
        <text x="611" y="226" font-size="9" fill="#475569" text-anchor="middle">live-perf-intel</text>

        <line x1="670" y1="198" x2="684" y2="198" stroke="#64748b" stroke-width="1.5" marker-end="url(#arr)"/>

        <rect x="686" y="162" width="118" height="72" rx="8" fill="#f5f3ff" stroke="#7c3aed" stroke-width="1.5"/>
        <text x="745" y="182" font-size="11" font-weight="700" fill="#4c1d95" text-anchor="middle">6. Report</text>
        <text x="745" y="198" font-size="9.5" fill="#5b21b6" text-anchor="middle">${esc(a.reportId)}</text>
        <text x="745" y="211" font-size="9.5" fill="#5b21b6" text-anchor="middle">HTML · MD · JSON</text>
        <text x="745" y="226" font-size="9" fill="#475569" text-anchor="middle">live-report-gen</text>

        <!-- Layer 4: Local-First Storage -->
        <line x1="410" y1="234" x2="410" y2="268" stroke="#64748b" stroke-width="1.8" marker-end="url(#arr)"/>
        <rect x="110" y="272" width="600" height="48" rx="8" fill="#f1f5f9" stroke="#64748b" stroke-width="1.5" stroke-dasharray="5 3"/>
        <text x="410" y="293" font-size="12" font-weight="700" fill="#0f172a" text-anchor="middle">Local-First Durable State &amp; Immutable Artifacts</text>
        <text x="410" y="310" font-size="10.5" fill="#475569" text-anchor="middle">.ape/memory/ · .ape/state/checkpoints/ · artifacts/${esc(a.applicationId)}/</text>
      </svg>
      <figcaption>Inline SVG agent architecture diagram (works offline) showing how APE specialist agents collaborated to produce this report.</figcaption>
    </figure>
    <div class="mermaid-box"><div class="mermaid">
flowchart TD
    U["Operator (CLI / Cursor / MCP)"] --> RT["@ape/runtime<br/>MasterOrchestratorFacade"]
    RT --> SUP["MasterSupervisor<br/>Dynamic TaskGraph &amp; Replanning"]
    SUP --> POL{"PolicyEngine Gate<br/>Allowlist · Read-Only · Approval"}
    POL -->|Approved| A1["Discovery &amp; Journey Agents"]
    A1 --> A2["Workload &amp; Script Agents<br/>k6 / JMeter + SHA-256"]
    A2 --> A3["Execution Agent<br/>Run ${esc(a.runId)}"]
    A3 --> A4["Analysis &amp; Report Agents<br/>Report ${esc(a.reportId)}"]
    A4 --> MEM[("Local Memory &amp; Artifacts<br/>.ape/memory/ &amp; artifacts/")]
    </div></div>
    <table>
      <thead><tr><th>Stage</th><th>Registered Agent(s)</th><th>Responsibility</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="muted">Agents never write directly to arbitrary paths; all durable state passes through PolicyEngine and local-first stores under <code>.ape/</code> and <code>artifacts/${esc(a.applicationId)}/</code>.</p>
  </section>`;
}

function renderGlossary(): string {
  const terms: Array<[string, string]> = [
    ['Virtual user (VU)', 'One simulated shopper repeating the test journey.'],
    ['Request', 'One call from a virtual user to the system under test.'],
    ['p50 (median)', 'Half of requests were faster than this time.'],
    ['p90 / p95 / p99', 'That share of requests (90, 95, 99 out of 100) were faster than this time.'],
    ['Max (slowest)', 'The single slowest request. One outlier can set it.'],
    ['Throughput (req/s)', 'Requests completed per second on average.'],
    ['Error rate', 'Share of requests that failed their checks.'],
    ['SLA / threshold', 'A pass-or-fail target, such as p95 under a set number of milliseconds.'],
    ['Knee of the curve', 'Load level where response times start rising faster than throughput.'],
    ['Headroom', 'How much extra load could be carried before the estimated maximum, as a percentage.'],
    ['Confidence', 'How strongly APE believes an estimate or hypothesis, from 0 to 1.'],
    ['Hypothesis', 'A possible explanation that still needs verification with traces or logs.'],
    ['Anomaly (z-score)', 'How many standard deviations a reading sits from its historical mean.'],
  ];
  return `${sectionHead('glossary', '14. Glossary', 'Plain-English definitions of every term used in this report.')}
    <dl class="glossary">${terms.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
  </section>`;
}

const PAGE_STYLE = `
    :root { --bg:#f5f7fb; --card:#fff; --text:#0f172a; --muted:#526074; --border:#dfe5ee; --accent:#2563eb; }
    * { box-sizing:border-box; }
    html { scroll-behavior:smooth; }
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif; background:var(--bg); color:var(--text); line-height:1.62; }
    .wrap { max-width:1080px; margin:0 auto; padding:28px 20px 72px; }
    header.hero { background:#0f172a; color:#f8fafc; border-radius:16px; padding:32px; margin-bottom:22px; }
    header.hero h1 { margin:0 0 8px; font-size:1.8rem; letter-spacing:-0.02em; }
    header.hero p { margin:0; color:#cbd5e1; max-width:820px; }
    .pills { display:flex; flex-wrap:wrap; gap:10px; margin-top:16px; font-size:.84rem; }
    .pills span { background:rgba(255,255,255,.12); padding:4px 12px; border-radius:999px; color:#e2e8f0; }
    .verdict-line { margin-top:14px; }
    .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:14px; margin-bottom:22px; }
    .kpi { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:18px; }
    .kpi .lbl { font-size:.78rem; text-transform:uppercase; color:var(--muted); letter-spacing:.04em; }
    .kpi .val { font-size:1.6rem; font-weight:700; margin:4px 0; }
    .kpi .sub { font-size:.84rem; color:var(--muted); }
    section.card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:24px 26px; margin-bottom:20px; }
    section.card h2 { margin:0 0 6px; font-size:1.3rem; letter-spacing:-0.01em; }
    section.card h3 { margin:22px 0 8px; font-size:1.02rem; }
    .lead { margin:0 0 14px; color:var(--muted); }
    .muted { color:var(--muted); font-size:.9rem; }
    p { margin:0 0 12px; }
    ul.plain { margin:6px 0 12px; padding-left:22px; }
    ul.plain li { margin-bottom:8px; }
    table { width:100%; border-collapse:collapse; font-size:.92rem; margin:8px 0 12px; }
    th, td { text-align:left; padding:9px 10px; border-bottom:1px solid var(--border); vertical-align:top; }
    th { color:var(--muted); font-size:.78rem; text-transform:uppercase; letter-spacing:.03em; }
    td.num, th.num { text-align:right; font-variant-numeric:tabular-nums; white-space:nowrap; }
    .tag { display:inline-block; padding:2px 9px; border-radius:999px; font-size:.74rem; font-weight:600; margin-right:4px; }
    .tag.pass { background:#dcfce7; color:#166534; }
    .tag.fail { background:#fee2e2; color:#991b1b; }
    .tag.warn { background:#fef3c7; color:#92400e; }
    .tag.info { background:#e0e7ff; color:#3730a3; }
    .callout { border-left:4px solid var(--accent); background:#eff6ff; border-radius:8px; padding:12px 16px; margin:12px 0; font-size:.93rem; }
    .callout.warn { border-left-color:#d97706; background:#fffbeb; }
    .callout.good { border-left-color:#16a34a; background:#f0fdf4; }
    .bar-row { display:grid; grid-template-columns:200px 1fr 120px; align-items:center; gap:12px; margin-bottom:12px; font-size:.9rem; }
    .bar-track { height:14px; background:#e6ebf2; border-radius:7px; overflow:hidden; }
    .bar-fill { height:100%; border-radius:7px; }
    .bar-val { text-align:right; font-weight:600; font-variant-numeric:tabular-nums; }
    .figure { margin:12px 0; }
    .figure svg { width:100%; height:auto; display:block; background:#fbfcfe; border:1px solid var(--border); border-radius:10px; }
    .figure figcaption { font-size:.84rem; color:var(--muted); margin-top:6px; }
    .mermaid-box { background:#fbfcfe; border:1px solid var(--border); border-radius:10px; padding:16px; margin:12px 0; overflow-x:auto; }
    .mermaid { text-align:center; }
    .grid-2 { display:grid; grid-template-columns:repeat(auto-fit,minmax(300px,1fr)); gap:16px; }
    .mini { border:1px solid var(--border); border-radius:10px; padding:14px 16px; background:#fbfcfe; }
    .mini h4 { margin:0 0 6px; font-size:.98rem; }
    .mini p { font-size:.92rem; color:#334155; }
    .glossary dt { font-weight:600; margin-top:10px; }
    .glossary dd { margin:2px 0 0 0; color:#334155; }
    code { background:#eef2f7; padding:1px 6px; border-radius:4px; font-size:.86em; }
    nav.toc { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:16px 22px; margin-bottom:20px; font-size:.92rem; }
    nav.toc a { color:var(--accent); text-decoration:none; margin-right:14px; white-space:nowrap; }
    footer { text-align:center; color:var(--muted); font-size:.84rem; margin-top:28px; }
    @media (max-width:640px) { .bar-row { grid-template-columns:120px 1fr 90px; } section.card { padding:18px; } }
`;

export function renderPerformanceHtmlReport(
  analysis: PerformanceAnalysisReport,
  comparison?: RegressionComparisonReport,
): string {
  const toc = [
    ['summary', 'Summary'],
    ['method', 'Method'],
    ['latency', 'Latency'],
    ['endpoints', 'Endpoints'],
    ['capacity', 'Capacity'],
    ['forecast', 'Forecast'],
    ['bottlenecks', 'Bottlenecks'],
    ['anomalies', 'Anomalies'],
    ['rca', 'Findings'],
    ...(comparison ? [['comparison', 'Baseline'] as const] : []),
    ['evidence', 'Evidence'],
    ['workflow', 'Workflow'],
    ['agents', 'Agents'],
    ['glossary', 'Glossary'],
  ];
  const nav = `<nav class="toc" aria-label="Report sections">${toc.map(([id, label]) => `<a href="#${id}">${esc(label)}</a>`).join('')}</nav>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>APE Performance Report: ${esc(analysis.applicationId)} (${esc(analysis.runId)})</title>
  <style>${PAGE_STYLE}</style>
</head>
<body>
<div class="wrap">
  ${renderHeader(analysis)}
  ${nav}
  ${renderSummary(analysis)}
  ${renderKpis(analysis)}
  ${renderMethod(analysis)}
  ${renderLatency(analysis)}
  ${renderEndpoints(analysis)}
  ${renderCapacity(analysis)}
  ${renderForecast(analysis)}
  ${renderBottlenecks(analysis)}
  ${renderAnomaliesAndTrends(analysis)}
  ${renderRca(analysis)}
  ${comparison ? renderComparison(comparison) : ''}
  ${renderEvidence(analysis)}
  ${renderWorkflow(analysis)}
  ${renderAgentArchitecture(analysis)}
  ${renderGlossary()}
  <footer>Generated automatically by APE after execution &bull; Local-first, evidence-backed</footer>
</div>
<script type="module">
  import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';
  mermaid.initialize({ startOnLoad: true, theme: 'neutral', securityLevel: 'loose' });
</script>
</body>
</html>
`;
}
