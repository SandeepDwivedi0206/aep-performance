#!/usr/bin/env node
/**
 * APE Enterprise Product Handbook — Mermaid Validator/Renderer, Screenshot Helper, and PDF Builder
 *
 * Zero external npm dependencies. Uses local Google Chrome / Microsoft Edge in headless mode
 * plus Mermaid v11 (loaded in memory) to:
 *   1. Capture genuine scrolled screenshot of an actual APE HTML report (html-report-charts.png)
 *   2. Compile and validate all 12 Mermaid diagrams in docs/diagrams/*.mmd into docs/assets/diagrams/*.svg
 *   3. Assemble all 12 handbook chapters into a styled enterprise HTML document with cover page,
 *      clickable TOC, rendered vector SVGs, embedded genuine screenshots, and @page headers/footers
 *   4. Print docs/APE_ENTERPRISE_PRODUCT_HANDBOOK.pdf via headless Chrome
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');
const DOCS_ROOT = join(REPO_ROOT, 'docs');
const DIAGRAMS_DIR = join(DOCS_ROOT, 'diagrams');
const SVG_OUT_DIR = join(DOCS_ROOT, 'assets', 'diagrams');
const SCREENSHOTS_DIR = join(DOCS_ROOT, 'assets', 'screenshots');
const PDF_OUT_PATH = join(DOCS_ROOT, 'APE_ENTERPRISE_PRODUCT_HANDBOOK.pdf');

const BROWSER_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];

function findBrowser() {
  for (const p of BROWSER_CANDIDATES) {
    if (existsSync(p)) return p;
  }
  throw new Error('Neither Google Chrome nor Microsoft Edge was found for headless rendering.');
}

const CHAPTERS = [
  {
    num: '01',
    title: 'Introduction',
    files: [
      '01-introduction/INTRODUCTION.md',
      '01-introduction/WHAT_IS_APE.md',
      '01-introduction/WHY_APE.md',
      '01-introduction/PROBLEMS_APE_SOLVES.md',
      '01-introduction/KEY_CONCEPTS.md',
    ],
  },
  {
    num: '02',
    title: 'Product Overview',
    files: [
      '02-product-overview/PRODUCT_OVERVIEW.md',
      '02-product-overview/FEATURE_CATALOG.md',
      '02-product-overview/CAPABILITIES.md',
      '02-product-overview/USE_CASES.md',
      '02-product-overview/SUPPORTED_AND_UNSUPPORTED_FEATURES.md',
    ],
  },
  {
    num: '03',
    title: 'How APE Works',
    files: [
      '03-how-ape-works/HOW_APE_WORKS.md',
      '03-how-ape-works/SYSTEM_OVERVIEW.md',
      '03-how-ape-works/END_TO_END_WORKFLOW.md',
      '03-how-ape-works/AGENTIC_EXECUTION.md',
      '03-how-ape-works/EXECUTION_LIFECYCLE.md',
    ],
  },
  {
    num: '04',
    title: 'Getting Started',
    files: [
      '04-getting-started/SYSTEM_REQUIREMENTS.md',
      '04-getting-started/INSTALLATION.md',
      '04-getting-started/INITIAL_SETUP.md',
      '04-getting-started/CONFIGURATION.md',
      '04-getting-started/FIRST_APPLICATION.md',
      '04-getting-started/FIRST_PERFORMANCE_TEST.md',
    ],
  },
  {
    num: '05',
    title: 'Working with APE',
    files: [
      '05-working-with-ape/CLI_GUIDE.md',
      '05-working-with-ape/APPLICATION_REGISTRATION.md',
      '05-working-with-ape/APPLICATION_EXPLORATION.md',
      '05-working-with-ape/API_DISCOVERY.md',
      '05-working-with-ape/USER_JOURNEY_DISCOVERY.md',
      '05-working-with-ape/RECORD_AND_REPLAY.md',
      '05-working-with-ape/WORKLOAD_DESIGNER.md',
      '05-working-with-ape/SCRIPT_GENERATION.md',
      '05-working-with-ape/SCRIPT_STORAGE_AND_REUSE.md',
      '05-working-with-ape/EXISTING_SCRIPT_EXECUTION.md',
      '05-working-with-ape/TEST_EXECUTION.md',
      '05-working-with-ape/RESULTS_ANALYSIS.md',
    ],
  },
  {
    num: '06',
    title: 'Performance Testing Guide',
    files: [
      '06-performance-testing/PERFORMANCE_TESTING_BASICS.md',
      '06-performance-testing/LOAD_TESTING.md',
      '06-performance-testing/STRESS_TESTING.md',
      '06-performance-testing/SPIKE_TESTING.md',
      '06-performance-testing/SOAK_TESTING.md',
      '06-performance-testing/CAPACITY_TESTING.md',
      '06-performance-testing/JMETER_GUIDE.md',
      '06-performance-testing/K6_GUIDE.md',
      '06-performance-testing/PERFORMANCE_METRICS.md',
    ],
  },
  {
    num: '07',
    title: 'Agentic Intelligence',
    files: [
      '07-agentic-intelligence/AGENT_OVERVIEW.md',
      '07-agentic-intelligence/AGENT_CATALOG.md',
      '07-agentic-intelligence/AGENT_COLLABORATION.md',
      '07-agentic-intelligence/ORCHESTRATION.md',
      '07-agentic-intelligence/MEMORY_AND_LEARNING.md',
      '07-agentic-intelligence/POLICY_AND_GUARDRAILS.md',
      '07-agentic-intelligence/RECOVERY_AND_SELF_HEALING.md',
      '07-agentic-intelligence/AI_CAPABILITIES_AND_LIMITATIONS.md',
    ],
  },
  {
    num: '08',
    title: 'Integrations',
    files: [
      '08-integrations/INTEGRATION_OVERVIEW.md',
      '08-integrations/JIRA_INTEGRATION.md',
      '08-integrations/GITHUB_INTEGRATION.md',
      '08-integrations/CI_CD_INTEGRATION.md',
      '08-integrations/DATADOG_INTEGRATION.md',
      '08-integrations/EXTERNAL_TOOLS.md',
    ],
  },
  {
    num: '09',
    title: 'Reporting and Analysis',
    files: [
      '09-reporting-and-analysis/REPORTING_OVERVIEW.md',
      '09-reporting-and-analysis/UNDERSTANDING_REPORTS.md',
      '09-reporting-and-analysis/PERFORMANCE_ANALYSIS.md',
      '09-reporting-and-analysis/BOTTLENECK_IDENTIFICATION.md',
      '09-reporting-and-analysis/RECOMMENDATIONS.md',
    ],
  },
  {
    num: '10',
    title: 'Security and Reliability',
    files: [
      '10-security-and-reliability/SECURITY_OVERVIEW.md',
      '10-security-and-reliability/TARGET_AUTHORIZATION.md',
      '10-security-and-reliability/CREDENTIAL_MANAGEMENT.md',
      '10-security-and-reliability/ERROR_HANDLING.md',
      '10-security-and-reliability/RECOVERY_AND_RESUME.md',
      '10-security-and-reliability/OPERATIONAL_SAFETY.md',
    ],
  },
  {
    num: '11',
    title: 'Troubleshooting',
    files: [
      '11-troubleshooting/COMMON_PROBLEMS.md',
      '11-troubleshooting/CLI_ERRORS.md',
      '11-troubleshooting/EXECUTION_ERRORS.md',
      '11-troubleshooting/JMETER_TROUBLESHOOTING.md',
      '11-troubleshooting/K6_TROUBLESHOOTING.md',
      '11-troubleshooting/FAQ.md',
    ],
  },
  {
    num: '12',
    title: 'Reference',
    files: [
      '12-reference/CLI_COMMAND_REFERENCE.md',
      '12-reference/CONFIGURATION_REFERENCE.md',
      '12-reference/TERMINOLOGY_GLOSSARY.md',
      '12-reference/KNOWN_LIMITATIONS.md',
      '12-reference/RELEASE_CAPABILITY_MATRIX.md',
    ],
  },
];

const DIAGRAM_FILES = [
  'SYSTEM_OVERVIEW.mmd',
  'END_TO_END_WORKFLOW.mmd',
  'AGENT_ARCHITECTURE.mmd',
  'AGENT_LIFECYCLE.mmd',
  'APPLICATION_EXPLORATION.mmd',
  'API_DISCOVERY.mmd',
  'RECORD_AND_REPLAY.mmd',
  'SCRIPT_GENERATION.mmd',
  'SCRIPT_REUSE.mmd',
  'EXECUTION_WORKFLOW.mmd',
  'PERFORMANCE_ANALYSIS.mmd',
  'ERROR_RECOVERY.mmd',
];

function escapeHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function slugForFile(relFile) {
  return 'doc-' + relFile.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase();
}

function resolveDocLinkToSlug(currentRelFile, href, fileSlugs) {
  if (href.startsWith('http://') || href.startsWith('https://')) {
    return { href, external: true };
  }
  const [pathPart] = href.split('#');
  if (!pathPart) return { href, external: false };
  const absTarget = resolve(DOCS_ROOT, dirname(currentRelFile), pathPart);
  const relFromDocs = absTarget.startsWith(DOCS_ROOT)
    ? absTarget.slice(DOCS_ROOT.length + 1).replace(/\\/g, '/')
    : null;
  if (relFromDocs && fileSlugs.has(relFromDocs)) {
    return { href: `#${fileSlugs.get(relFromDocs)}`, external: false };
  }
  return { href: null, labelOnly: true };
}

function renderInline(text, currentRelFile, fileSlugs) {
  // Handle inline code spans first so markdown inside code is preserved verbatim
  const parts = text.split(/(`[^`\r\n]+`)/g);
  return parts
    .map((part) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
        return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      }
      let out = escapeHtml(part);
      // Images: ![alt](src)
      out = out.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt, src) => {
        const absImg = resolve(DOCS_ROOT, dirname(currentRelFile), src);
        if (existsSync(absImg)) {
          const b64 = readFileSync(absImg).toString('base64');
          const mime = absImg.endsWith('.svg')
            ? 'image/svg+xml'
            : absImg.endsWith('.jpg') || absImg.endsWith('.jpeg')
              ? 'image/jpeg'
              : 'image/png';
          return `<figure class="screenshot-fig"><img src="data:${mime};base64,${b64}" alt="${alt}" /><figcaption>${alt}</figcaption></figure>`;
        }
        return `<span class="missing-img">[Image: ${alt}]</span>`;
      });
      // Links: [label](href)
      out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label, href) => {
        const resolved = resolveDocLinkToSlug(currentRelFile, href, fileSlugs);
        if (resolved.href) {
          return `<a href="${resolved.href}">${label}</a>`;
        }
        return `<span class="ref-link">${label}</span>`;
      });
      // Bold + italic
      out = out.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
      out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      out = out.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>');
      return out;
    })
    .join('');
}

function parseTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((c) => c.trim());
}

function isTableSeparator(line) {
  const cells = parseTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function markdownToHtml(md, currentRelFile, fileSlugs, mermaidCollector) {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (line.trim() === '') {
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = line.match(/^\s*```([^\r\n]*)$/);
    if (fenceMatch) {
      const lang = (fenceMatch[1] || '').trim().split(/\s+/)[0].toLowerCase();
      const codeLines = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // skip closing fence
      const codeText = codeLines.join('\n');
      if (lang === 'mermaid') {
        const idx = mermaidCollector.length;
        mermaidCollector.push({ id: `mmd-inline-${idx}`, source: codeText, file: currentRelFile });
        html.push(`<div class="mermaid-slot" data-mermaid-id="mmd-inline-${idx}"></div>`);
      } else {
        html.push(
          `<pre class="code-block"><code class="lang-${escapeHtml(lang || 'text')}">${escapeHtml(codeText)}</code></pre>`,
        );
      }
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      html.push('<hr />');
      i++;
      continue;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const rawLevel = headingMatch[1].length;
      const level = Math.min(6, rawLevel + 1); // shift H1 -> H2 inside chapters
      const text = headingMatch[2].trim();
      const cls = rawLevel === 1 ? ' class="doc-title"' : '';
      html.push(`<h${level}${cls}>${renderInline(text, currentRelFile, fileSlugs)}</h${level}>`);
      i++;
      continue;
    }

    // Blockquote
    if (line.trim().startsWith('>')) {
      const bqLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        bqLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      const bqHtml = bqLines
        .map((l) => (l.trim() === '' ? '<br/>' : renderInline(l, currentRelFile, fileSlugs)))
        .join(' ');
      html.push(`<blockquote class="callout">${bqHtml}</blockquote>`);
      continue;
    }

    // Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = parseTableRow(line);
      i += 2; // skip header + separator
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(parseTableRow(lines[i]));
        i++;
      }
      const colCount = headers.length;
      const tableClass = colCount >= 6 ? 'data-table wide-table' : 'data-table';
      let t = `<table class="${tableClass}"><thead><tr>`;
      for (const h of headers) {
        t += `<th>${renderInline(h, currentRelFile, fileSlugs)}</th>`;
      }
      t += '</tr></thead><tbody>';
      for (const row of rows) {
        t += '<tr>';
        for (let c = 0; c < colCount; c++) {
          t += `<td>${renderInline(row[c] ?? '', currentRelFile, fileSlugs)}</td>`;
        }
        t += '</tr>';
      }
      t += '</tbody></table>';
      html.push(t);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
        i++;
      }
      html.push(
        `<ul>${items.map((it) => `<li>${renderInline(it, currentRelFile, fileSlugs)}</li>`).join('')}</ul>`,
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i++;
      }
      html.push(
        `<ol>${items.map((it) => `<li>${renderInline(it, currentRelFile, fileSlugs)}</li>`).join('')}</ol>`,
      );
      continue;
    }

    // Paragraph (always advances i by at least 1 to guarantee termination)
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^(#{1,6}\s|```|>\s?|[-*+]\s|\d+\.\s|---+$|\*\*\*+$)/.test(lines[i].trim()) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    if (paraLines.length === 0) {
      paraLines.push(lines[i].trim());
      i++;
    }
    html.push(`<p>${renderInline(paraLines.join(' '), currentRelFile, fileSlugs)}</p>`);
  }

  return html.join('\n');
}

async function runBatchMermaidCompile(browserPath, mermaidJsText, diagrams) {
  const server = createServer((req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url === '/mermaid.min.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(mermaidJsText);
      return;
    }
    if (req.url === '/render') {
      const payloadJson = JSON.stringify(diagrams).replace(/<\/script/gi, '<\\/script');
      const pageHtml = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><script src="/mermaid.min.js"></script></head>
<body>
<div id="stage" style="width:1200px;"></div>
<script id="mermaid-out" type="application/json"></script>
<script>
(async () => {
  mermaid.initialize({
    startOnLoad: false,
    theme: 'base',
    securityLevel: 'loose',
    flowchart: { useMaxWidth: true, htmlLabels: true, curve: 'basis' },
    sequence: { useMaxWidth: true },
    themeVariables: {
      primaryColor: '#eef4ff',
      primaryTextColor: '#0f172a',
      primaryBorderColor: '#2563eb',
      lineColor: '#475569',
      secondaryColor: '#f8fafc',
      tertiaryColor: '#f1f5f9',
      fontFamily: 'Segoe UI, Inter, Arial, sans-serif',
      fontSize: '13px'
    }
  });
  const items = ${payloadJson};
  const results = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    try {
      await mermaid.parse(item.source);
      const rendered = await mermaid.render('svg_' + i, item.source);
      results.push({ id: item.id, file: item.file, ok: true, svg: rendered.svg });
    } catch (err) {
      results.push({ id: item.id, file: item.file, ok: false, error: String(err && err.message ? err.message : err) });
    }
  }
  document.getElementById('mermaid-out').textContent = JSON.stringify(results);
  document.title = 'MERMAID_DONE';
})();
</script>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(pageHtml);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    const { stdout } = await execFileAsync(
      browserPath,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--virtual-time-budget=12000',
        '--dump-dom',
        `http://127.0.0.1:${port}/render`,
      ],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    const m = stdout.match(/<script id="mermaid-out" type="application\/json">([\s\S]*?)<\/script>/);
    if (!m || !m[1] || m[1].trim() === '') {
      throw new Error('Mermaid output payload was not populated in DOM.');
    }
    return JSON.parse(m[1]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

async function captureReportChartsScreenshot(browserPath) {
  const reportPath = join(REPO_ROOT, 'artifacts', 'mock-shop-jmeter', 'reports', 'perf-e63d6259.html');
  const rawHtml = readFileSync(reportPath, 'utf8');
  const modifiedHtml = rawHtml.replace(
    '</head>',
    `<style>header.hero, nav.toc, #summary, .kpis, #method { display: none !important; }</style></head>`,
  );

  const server = createServer((req, res) => {
    res.setHeader('Connection', 'close');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(modifiedHtml);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  const outPng = join(SCREENSHOTS_DIR, 'html-report-charts.png');
  try {
    await execFileAsync(browserPath, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--window-size=1400,1280',
      '--virtual-time-budget=4000',
      `--screenshot=${outPng}`,
      `http://127.0.0.1:${port}/`,
    ]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
  console.log(`Captured ${outPng} (${statSync(outPng).size} bytes)`);
}

async function printHtmlToPdf(browserPath, fullHtml, outPdfPath) {
  const server = createServer((req, res) => {
    res.setHeader('Connection', 'close');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fullHtml);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    await execFileAsync(
      browserPath,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--no-pdf-header-footer',
        '--virtual-time-budget=8000',
        `--print-to-pdf=${outPdfPath}`,
        `http://127.0.0.1:${port}/`,
      ],
      { maxBuffer: 64 * 1024 * 1024 },
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

async function main() {
  mkdirSync(SVG_OUT_DIR, { recursive: true });
  mkdirSync(SCREENSHOTS_DIR, { recursive: true });

  const browserPath = findBrowser();
  console.log(`Using headless browser: ${browserPath}`);

  // Step 1: Capture scrolled screenshot of genuine APE HTML report charts
  await captureReportChartsScreenshot(browserPath);

  // Step 2: Fetch Mermaid v11 script in memory
  console.log('Fetching Mermaid v11 compiler...');
  const resp = await fetch('https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js');
  if (!resp.ok) throw new Error(`Failed to fetch Mermaid v11: HTTP ${resp.status}`);
  const mermaidJsText = await resp.text();
  console.log(`Loaded Mermaid v11 (${mermaidJsText.length} bytes)`);

  // Step 3: Build file slug map and parse all Markdown chapters
  const fileSlugs = new Map();
  for (const ch of CHAPTERS) {
    for (const f of ch.files) {
      fileSlugs.set(f, slugForFile(f));
    }
  }

  const mermaidCollector = [];

  // Add all 12 standalone .mmd files to compile & export as SVGs
  for (const mmdFile of DIAGRAM_FILES) {
    const src = readFileSync(join(DIAGRAMS_DIR, mmdFile), 'utf8');
    mermaidCollector.push({
      id: `standalone-${basename(mmdFile, '.mmd')}`,
      file: `docs/diagrams/${mmdFile}`,
      source: src,
      standaloneName: basename(mmdFile, '.mmd'),
    });
  }

  const tocEntries = [];
  const chapterHtmlBlocks = [];

  for (const ch of CHAPTERS) {
    const chId = `chapter-${ch.num}`;
    const secEntries = [];
    const sectionHtml = [];

    for (const relFile of ch.files) {
      const fullPath = join(DOCS_ROOT, relFile);
      const md = readFileSync(fullPath, 'utf8');
      const firstH1 = md.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? basename(relFile, '.md');
      const slug = fileSlugs.get(relFile);
      secEntries.push({ title: firstH1, slug });
      const bodyHtml = markdownToHtml(md, relFile, fileSlugs, mermaidCollector);
      sectionHtml.push(`<article class="doc-section" id="${slug}">${bodyHtml}</article>`);
    }

    tocEntries.push({ num: ch.num, title: ch.title, id: chId, sections: secEntries });
    chapterHtmlBlocks.push(`
      <section class="chapter-cover" id="${chId}">
        <div class="chapter-kicker">CHAPTER ${ch.num}</div>
        <h1 class="chapter-heading">${escapeHtml(ch.title)}</h1>
        <ul class="chapter-outline">
          ${secEntries.map((s) => `<li><a href="#${s.slug}">${escapeHtml(s.title)}</a></li>`).join('')}
        </ul>
      </section>
      ${sectionHtml.join('\n')}
    `);
  }

  // Step 4: Compile EVERY standalone and inline Mermaid diagram with real Mermaid v11
  console.log(`Compiling and validating ${mermaidCollector.length} Mermaid diagrams...`);
  const compiled = await runBatchMermaidCompile(browserPath, mermaidJsText, mermaidCollector);

  const svgMap = new Map();
  let failedCount = 0;
  for (const item of compiled) {
    if (!item.ok) {
      failedCount++;
      console.error(`[MERMAID ERROR] ${item.file} (${item.id}): ${item.error}`);
    } else {
      svgMap.set(item.id, item.svg);
      if (item.id.startsWith('standalone-')) {
        const name = item.id.slice('standalone-'.length);
        writeFileSync(join(SVG_OUT_DIR, `${name}.svg`), item.svg, 'utf8');
      }
    }
  }
  console.log(
    `Mermaid compilation finished: ${compiled.length - failedCount}/${compiled.length} succeeded, ${failedCount} failed.`,
  );
  if (failedCount > 0) {
    throw new Error(`${failedCount} Mermaid diagram(s) failed to compile.`);
  }

  // Step 5: Inject rendered SVGs into handbook HTML
  let bodyContent = chapterHtmlBlocks.join('\n');
  bodyContent = bodyContent.replace(
    /<div class="mermaid-slot" data-mermaid-id="([^"]+)"><\/div>/g,
    (_m, id) => {
      const svg = svgMap.get(id);
      return svg
        ? `<div class="diagram-card">${svg}</div>`
        : `<div class="diagram-error">[Missing rendered diagram: ${id}]</div>`;
    },
  );

  // Build Appendix of all 12 Master Diagrams
  const diagramGallery = DIAGRAM_FILES.map((f) => {
    const name = basename(f, '.mmd');
    const svg = svgMap.get(`standalone-${name}`) ?? '';
    return `<div class="appendix-diagram"><h3>${escapeHtml(name.replace(/_/g, ' '))}</h3><div class="diagram-card">${svg}</div></div>`;
  }).join('\n');

  const tocHtml = tocEntries
    .map(
      (ch) => `
      <div class="toc-chapter">
        <div class="toc-chapter-title"><a href="#${ch.id}">Chapter ${ch.num} — ${escapeHtml(ch.title)}</a></div>
        <ul class="toc-sections">
          ${ch.sections.map((s) => `<li><a href="#${s.slug}">${escapeHtml(s.title)}</a></li>`).join('')}
        </ul>
      </div>`,
    )
    .join('\n');

  const fullHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>APE — Enterprise Product Handbook (v0.1.0)</title>
<style>
  @page {
    size: A4;
    margin: 20mm 16mm 20mm 16mm;
    @top-left {
      content: "APE — Agentic Performance Engineering Handbook";
      font-family: "Segoe UI", Arial, sans-serif;
      font-size: 8.5pt;
      color: #64748b;
      border-bottom: 0.5pt solid #cbd5e1;
      padding-bottom: 4pt;
    }
    @top-right {
      content: "v0.1.0 | Enterprise Product Guide";
      font-family: "Segoe UI", Arial, sans-serif;
      font-size: 8.5pt;
      color: #64748b;
      border-bottom: 0.5pt solid #cbd5e1;
      padding-bottom: 4pt;
    }
    @bottom-left {
      content: "Code-First Verified Documentation — Local-First Architecture";
      font-family: "Segoe UI", Arial, sans-serif;
      font-size: 8pt;
      color: #64748b;
      border-top: 0.5pt solid #cbd5e1;
      padding-top: 4pt;
    }
    @bottom-right {
      content: "Page " counter(page) " of " counter(pages);
      font-family: "Segoe UI", Arial, sans-serif;
      font-size: 8.5pt;
      font-weight: 600;
      color: #334155;
      border-top: 0.5pt solid #cbd5e1;
      padding-top: 4pt;
    }
  }
  @page :first {
    margin: 0;
    @top-left { content: none; border: none; }
    @top-right { content: none; border: none; }
    @bottom-left { content: none; border: none; }
    @bottom-right { content: none; border: none; }
  }

  * { box-sizing: border-box; }
  body {
    font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, Arial, sans-serif;
    font-size: 9.8pt;
    line-height: 1.52;
    color: #0f172a;
    margin: 0;
    padding: 0;
  }

  /* Cover page */
  .cover-page {
    width: 210mm;
    height: 297mm;
    background: linear-gradient(155deg, #0b132b 0%, #162447 55%, #1d3557 100%);
    color: #f8fafc;
    padding: 28mm 22mm;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    page-break-after: always;
  }
  .cover-badge {
    display: inline-block;
    background: rgba(59, 130, 246, 0.22);
    border: 1px solid rgba(147, 197, 253, 0.5);
    color: #bfdbfe;
    padding: 5px 14px;
    border-radius: 999px;
    font-size: 9pt;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .cover-title {
    font-size: 32pt;
    font-weight: 800;
    line-height: 1.12;
    margin: 18px 0 14px 0;
    color: #ffffff;
  }
  .cover-subtitle {
    font-size: 13.5pt;
    line-height: 1.5;
    color: #cbd5e1;
    max-width: 155mm;
  }
  .cover-accent {
    width: 64mm;
    height: 4px;
    background: linear-gradient(90deg, #38bdf8, #3b82f6, #6366f1);
    margin: 26px 0;
    border-radius: 2px;
  }
  .cover-audiences {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
    margin-top: 16px;
  }
  .cover-card {
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 8px;
    padding: 12px 14px;
  }
  .cover-card h4 {
    margin: 0 0 4px 0;
    font-size: 9.5pt;
    color: #93c5fd;
  }
  .cover-card p {
    margin: 0;
    font-size: 8.5pt;
    color: #e2e8f0;
    line-height: 1.4;
  }
  .cover-meta {
    border-top: 1px solid rgba(255, 255, 255, 0.18);
    padding-top: 14px;
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 10px;
    font-size: 8.5pt;
  }
  .cover-meta .label {
    color: #94a3b8;
    text-transform: uppercase;
    font-size: 7.2pt;
    letter-spacing: 0.06em;
  }
  .cover-meta .val {
    color: #ffffff;
    font-weight: 600;
    margin-top: 3px;
  }

  /* TOC */
  .toc-page {
    page-break-after: always;
  }
  .toc-title {
    font-size: 20pt;
    font-weight: 700;
    color: #0f172a;
    border-bottom: 2px solid #2563eb;
    padding-bottom: 8px;
    margin: 0 0 16px 0;
  }
  .toc-grid {
    column-count: 2;
    column-gap: 18px;
  }
  .toc-chapter {
    break-inside: avoid;
    margin-bottom: 12px;
  }
  .toc-chapter-title a {
    font-weight: 700;
    font-size: 9.6pt;
    color: #1e3a8a;
    text-decoration: none;
  }
  .toc-sections {
    margin: 4px 0 0 0;
    padding-left: 14px;
    list-style: none;
  }
  .toc-sections li {
    margin: 2px 0;
    font-size: 8.4pt;
  }
  .toc-sections a {
    color: #334155;
    text-decoration: none;
  }

  /* Chapter divider */
  .chapter-cover {
    page-break-before: always;
    background: #f8fafc;
    border-left: 5px solid #2563eb;
    border-top: 1px solid #e2e8f0;
    border-right: 1px solid #e2e8f0;
    border-bottom: 1px solid #e2e8f0;
    border-radius: 6px;
    padding: 18px 20px;
    margin-bottom: 18px;
  }
  .chapter-kicker {
    font-size: 8.5pt;
    font-weight: 700;
    color: #2563eb;
    letter-spacing: 0.1em;
  }
  .chapter-heading {
    font-size: 20pt;
    margin: 4px 0 10px 0;
    color: #0f172a;
  }
  .chapter-outline {
    margin: 0;
    padding-left: 18px;
    column-count: 2;
    font-size: 8.8pt;
  }
  .chapter-outline a { color: #334155; text-decoration: none; }

  /* Sections */
  .doc-section {
    margin-bottom: 20px;
  }
  h2.doc-title {
    font-size: 14.5pt;
    color: #0f172a;
    border-bottom: 1.5px solid #cbd5e1;
    padding-bottom: 4px;
    margin: 20px 0 10px 0;
    page-break-after: avoid;
  }
  h3 {
    font-size: 11.4pt;
    color: #1e3a8a;
    margin: 14px 0 6px 0;
    page-break-after: avoid;
  }
  h4 {
    font-size: 10.2pt;
    color: #1e293b;
    margin: 10px 0 4px 0;
    page-break-after: avoid;
  }
  p { margin: 6px 0; }
  ul, ol { margin: 6px 0; padding-left: 20px; }
  li { margin: 2.5px 0; }
  a { color: #1d4ed8; text-decoration: none; }
  .ref-link { color: #1e40af; font-weight: 500; }
  hr { border: none; border-top: 1px solid #e2e8f0; margin: 14px 0; }

  /* Code */
  code {
    font-family: "Cascadia Code", Consolas, "Courier New", monospace;
    font-size: 8.4pt;
    background: #f1f5f9;
    color: #0f172a;
    padding: 1px 4px;
    border-radius: 3px;
    word-break: break-word;
  }
  pre.code-block {
    background: #0f172a;
    color: #e2e8f0;
    padding: 10px 12px;
    border-radius: 6px;
    overflow-x: hidden;
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 8pt;
    line-height: 1.42;
    margin: 8px 0 10px 0;
    break-inside: avoid;
  }
  pre.code-block code {
    background: transparent;
    color: inherit;
    padding: 0;
    font-size: inherit;
  }

  /* Callouts */
  blockquote.callout {
    background: #eff6ff;
    border-left: 3.5px solid #2563eb;
    margin: 10px 0;
    padding: 8px 12px;
    border-radius: 0 5px 5px 0;
    color: #1e293b;
    font-size: 9pt;
    break-inside: avoid;
  }

  /* Tables */
  table.data-table {
    width: 100%;
    border-collapse: collapse;
    margin: 10px 0 12px 0;
    font-size: 8.2pt;
    table-layout: fixed;
    word-wrap: break-word;
    overflow-wrap: anywhere;
  }
  table.data-table.wide-table {
    font-size: 7.1pt;
  }
  table.data-table th {
    background: #1e293b;
    color: #ffffff;
    font-weight: 600;
    text-align: left;
    padding: 5px 6px;
    border: 1px solid #1e293b;
  }
  table.data-table td {
    padding: 4.5px 6px;
    border: 1px solid #cbd5e1;
    vertical-align: top;
  }
  table.data-table tr:nth-child(even) td {
    background: #f8fafc;
  }
  table.data-table tr {
    break-inside: avoid;
  }

  /* Diagrams & screenshots */
  .diagram-card {
    background: #ffffff;
    border: 1px solid #cbd5e1;
    border-radius: 6px;
    padding: 10px;
    margin: 10px 0 12px 0;
    text-align: center;
    break-inside: avoid;
  }
  .diagram-card svg {
    max-width: 100% !important;
    max-height: 205mm !important;
    height: auto !important;
    display: block;
    margin: 0 auto;
  }
  .appendix-diagram {
    break-inside: avoid;
    margin-bottom: 16px;
  }
  figure.screenshot-fig {
    margin: 10px 0 12px 0;
    padding: 8px;
    border: 1px solid #cbd5e1;
    border-radius: 6px;
    background: #f8fafc;
    break-inside: avoid;
    text-align: center;
  }
  figure.screenshot-fig img {
    max-width: 100%;
    max-height: 150mm;
    border-radius: 4px;
    border: 1px solid #e2e8f0;
  }
  figure.screenshot-fig figcaption {
    margin-top: 6px;
    font-size: 8.2pt;
    color: #475569;
    font-style: italic;
  }
</style>
</head>
<body>

<div class="cover-page">
  <div>
    <div class="cover-badge">Official Enterprise Product Handbook</div>
    <h1 class="cover-title">Agentic Performance<br/>Engineering (APE)</h1>
    <p class="cover-subtitle">Complete Product User Guide, Functional Handbook, Operational Manual, and Code-First Reference for Local-First Performance Testing with Apache JMeter, Grafana k6, Reusable Assets, and Governed Specialist Agents.</p>
    <div class="cover-accent"></div>
    <div class="cover-audiences">
      <div class="cover-card">
        <h4>Beginners &amp; Non-Technical Users</h4>
        <p>Plain-English explanations, analogies, glossary, and step-by-step first performance test walkthrough.</p>
      </div>
      <div class="cover-card">
        <h4>QA &amp; Performance Engineers</h4>
        <p>Exploration, 8-category API verification, Journey IR, correlations, workloads, JMeter/k6, and RCA.</p>
      </div>
      <div class="cover-card">
        <h4>Developers &amp; Technical Operators</h4>
        <p>Complete CLI, 34 slash commands, 36 MCP tools, policy guardrails, encrypted vault, and source traceability.</p>
      </div>
      <div class="cover-card">
        <h4>Engineering Managers &amp; Stakeholders</h4>
        <p>Business value, release capability matrix, honest AI boundaries, and verified known limitations.</p>
      </div>
    </div>
  </div>
  <div class="cover-meta">
    <div><div class="label">Product Version</div><div class="val">APE v0.1.0</div></div>
    <div><div class="label">Handbook Version</div><div class="val">v1.0.0 (Code-First)</div></div>
    <div><div class="label">Schema Version</div><div class="val">v1.0.0 / Vault v2.0.0</div></div>
    <div><div class="label">Generated Date</div><div class="val">December 19, 2026</div></div>
  </div>
</div>

<div class="toc-page">
  <h1 class="toc-title">Table of Contents</h1>
  <div class="toc-grid">
    ${tocHtml}
    <div class="toc-chapter">
      <div class="toc-chapter-title"><a href="#appendix-diagrams">Appendix A — Master Architecture &amp; Workflow Diagrams</a></div>
      <ul class="toc-sections">
        <li><a href="#appendix-diagrams">All 12 Verified Mermaid Diagrams</a></li>
      </ul>
    </div>
  </div>
</div>

${bodyContent}

<section class="chapter-cover" id="appendix-diagrams">
  <div class="chapter-kicker">APPENDIX A</div>
  <h1 class="chapter-heading">Master Architecture &amp; Workflow Diagrams</h1>
  <p>Complete rendered vector gallery of all 12 verified Mermaid diagrams from <code>docs/diagrams/*.mmd</code>.</p>
</section>
${diagramGallery}

</body>
</html>`;

  console.log(`Rendering PDF handbook to ${PDF_OUT_PATH}...`);
  await printHtmlToPdf(browserPath, fullHtml, PDF_OUT_PATH);
  const pdfSize = statSync(PDF_OUT_PATH).size;
  console.log(`Successfully generated ${PDF_OUT_PATH} (${(pdfSize / (1024 * 1024)).toFixed(2)} MB)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
