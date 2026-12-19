#!/usr/bin/env node
/**
 * APE Documentation Validation Script (Non-Invasive)
 *
 * Validates:
 *  1. Structural completeness of all required handbook chapters and Mermaid diagrams
 *  2. Internal Markdown link integrity (relative docs links & repo source file links)
 *  3. Mermaid diagram syntax checks (.mmd files + inline ```mermaid blocks)
 *  4. Secret hygiene scan (blocks accidental raw tokens/keys/passwords)
 *  5. Code-to-documentation drift checks (packages, slash commands, MCP tools)
 *
 * Does NOT modify runtime behavior, application code, configuration, or .ape/ state.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');
const DOCS_ROOT = join(REPO_ROOT, 'docs');

interface ValidationFinding {
  severity: 'error' | 'warning';
  category: string;
  file: string;
  message: string;
}

const REQUIRED_FILES: readonly string[] = [
  'docs/README.md',
  'docs/DOCUMENTATION_INDEX.md',
  'docs/DOCUMENTATION_VERSION.md',
  // 01-introduction
  'docs/01-introduction/INTRODUCTION.md',
  'docs/01-introduction/WHAT_IS_APE.md',
  'docs/01-introduction/WHY_APE.md',
  'docs/01-introduction/PROBLEMS_APE_SOLVES.md',
  'docs/01-introduction/KEY_CONCEPTS.md',
  // 02-product-overview
  'docs/02-product-overview/PRODUCT_OVERVIEW.md',
  'docs/02-product-overview/FEATURE_CATALOG.md',
  'docs/02-product-overview/CAPABILITIES.md',
  'docs/02-product-overview/USE_CASES.md',
  'docs/02-product-overview/SUPPORTED_AND_UNSUPPORTED_FEATURES.md',
  // 03-how-ape-works
  'docs/03-how-ape-works/HOW_APE_WORKS.md',
  'docs/03-how-ape-works/SYSTEM_OVERVIEW.md',
  'docs/03-how-ape-works/END_TO_END_WORKFLOW.md',
  'docs/03-how-ape-works/AGENTIC_EXECUTION.md',
  'docs/03-how-ape-works/EXECUTION_LIFECYCLE.md',
  // 04-getting-started
  'docs/04-getting-started/SYSTEM_REQUIREMENTS.md',
  'docs/04-getting-started/INSTALLATION.md',
  'docs/04-getting-started/INITIAL_SETUP.md',
  'docs/04-getting-started/CONFIGURATION.md',
  'docs/04-getting-started/FIRST_APPLICATION.md',
  'docs/04-getting-started/FIRST_PERFORMANCE_TEST.md',
  // 05-working-with-ape
  'docs/05-working-with-ape/CLI_GUIDE.md',
  'docs/05-working-with-ape/APPLICATION_REGISTRATION.md',
  'docs/05-working-with-ape/APPLICATION_EXPLORATION.md',
  'docs/05-working-with-ape/API_DISCOVERY.md',
  'docs/05-working-with-ape/USER_JOURNEY_DISCOVERY.md',
  'docs/05-working-with-ape/RECORD_AND_REPLAY.md',
  'docs/05-working-with-ape/WORKLOAD_DESIGNER.md',
  'docs/05-working-with-ape/SCRIPT_GENERATION.md',
  'docs/05-working-with-ape/SCRIPT_STORAGE_AND_REUSE.md',
  'docs/05-working-with-ape/EXISTING_SCRIPT_EXECUTION.md',
  'docs/05-working-with-ape/TEST_EXECUTION.md',
  'docs/05-working-with-ape/RESULTS_ANALYSIS.md',
  // 06-performance-testing
  'docs/06-performance-testing/PERFORMANCE_TESTING_BASICS.md',
  'docs/06-performance-testing/LOAD_TESTING.md',
  'docs/06-performance-testing/STRESS_TESTING.md',
  'docs/06-performance-testing/SPIKE_TESTING.md',
  'docs/06-performance-testing/SOAK_TESTING.md',
  'docs/06-performance-testing/CAPACITY_TESTING.md',
  'docs/06-performance-testing/JMETER_GUIDE.md',
  'docs/06-performance-testing/K6_GUIDE.md',
  'docs/06-performance-testing/PERFORMANCE_METRICS.md',
  // 07-agentic-intelligence
  'docs/07-agentic-intelligence/AGENT_OVERVIEW.md',
  'docs/07-agentic-intelligence/AGENT_CATALOG.md',
  'docs/07-agentic-intelligence/AGENT_COLLABORATION.md',
  'docs/07-agentic-intelligence/ORCHESTRATION.md',
  'docs/07-agentic-intelligence/MEMORY_AND_LEARNING.md',
  'docs/07-agentic-intelligence/POLICY_AND_GUARDRAILS.md',
  'docs/07-agentic-intelligence/RECOVERY_AND_SELF_HEALING.md',
  'docs/07-agentic-intelligence/AI_CAPABILITIES_AND_LIMITATIONS.md',
  // 08-integrations
  'docs/08-integrations/INTEGRATION_OVERVIEW.md',
  'docs/08-integrations/JIRA_INTEGRATION.md',
  'docs/08-integrations/GITHUB_INTEGRATION.md',
  'docs/08-integrations/CI_CD_INTEGRATION.md',
  'docs/08-integrations/DATADOG_INTEGRATION.md',
  'docs/08-integrations/EXTERNAL_TOOLS.md',
  // 09-reporting-and-analysis
  'docs/09-reporting-and-analysis/REPORTING_OVERVIEW.md',
  'docs/09-reporting-and-analysis/UNDERSTANDING_REPORTS.md',
  'docs/09-reporting-and-analysis/PERFORMANCE_ANALYSIS.md',
  'docs/09-reporting-and-analysis/BOTTLENECK_IDENTIFICATION.md',
  'docs/09-reporting-and-analysis/RECOMMENDATIONS.md',
  // 10-security-and-reliability
  'docs/10-security-and-reliability/SECURITY_OVERVIEW.md',
  'docs/10-security-and-reliability/TARGET_AUTHORIZATION.md',
  'docs/10-security-and-reliability/CREDENTIAL_MANAGEMENT.md',
  'docs/10-security-and-reliability/ERROR_HANDLING.md',
  'docs/10-security-and-reliability/RECOVERY_AND_RESUME.md',
  'docs/10-security-and-reliability/OPERATIONAL_SAFETY.md',
  // 11-troubleshooting
  'docs/11-troubleshooting/COMMON_PROBLEMS.md',
  'docs/11-troubleshooting/CLI_ERRORS.md',
  'docs/11-troubleshooting/EXECUTION_ERRORS.md',
  'docs/11-troubleshooting/JMETER_TROUBLESHOOTING.md',
  'docs/11-troubleshooting/K6_TROUBLESHOOTING.md',
  'docs/11-troubleshooting/FAQ.md',
  // 12-reference
  'docs/12-reference/CLI_COMMAND_REFERENCE.md',
  'docs/12-reference/CONFIGURATION_REFERENCE.md',
  'docs/12-reference/TERMINOLOGY_GLOSSARY.md',
  'docs/12-reference/KNOWN_LIMITATIONS.md',
  'docs/12-reference/RELEASE_CAPABILITY_MATRIX.md',
  // diagrams
  'docs/diagrams/SYSTEM_OVERVIEW.mmd',
  'docs/diagrams/END_TO_END_WORKFLOW.mmd',
  'docs/diagrams/AGENT_ARCHITECTURE.mmd',
  'docs/diagrams/AGENT_LIFECYCLE.mmd',
  'docs/diagrams/APPLICATION_EXPLORATION.mmd',
  'docs/diagrams/API_DISCOVERY.mmd',
  'docs/diagrams/RECORD_AND_REPLAY.mmd',
  'docs/diagrams/SCRIPT_GENERATION.mmd',
  'docs/diagrams/SCRIPT_REUSE.mmd',
  'docs/diagrams/EXECUTION_WORKFLOW.mmd',
  'docs/diagrams/PERFORMANCE_ANALYSIS.mmd',
  'docs/diagrams/ERROR_RECOVERY.mmd',
];

const MERMAID_HEADER_RE =
  /^(flowchart\s+(TB|TD|BT|RL|LR)|graph\s+(TB|TD|BT|RL|LR)|sequenceDiagram|stateDiagram(-v2)?|classDiagram|erDiagram|gantt|pie|mindmap|timeline|xychart-beta)\b/;

const RAW_SECRET_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: 'jwt_token', regex: /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/ },
  { name: 'aws_access_key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'pem_private_key', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  {
    name: 'bearer_secret',
    regex: /Authorization:\s*Bearer\s+(?!<|\[REDACTED\]|\$\{|__ENV|your-|example|sample)[A-Za-z0-9._-]{24,}/i,
  },
];

function stripFencedCodeBlocks(md: string): string {
  return md.replace(/```[\s\S]*?```/g, '').replace(/`[^`\r\n]+`/g, '');
}

function validateMermaidSource(
  source: string,
  fileLabel: string,
  findings: ValidationFinding[],
): void {
  const lines = source
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('%%'));

  if (lines.length === 0) {
    findings.push({
      severity: 'error',
      category: 'mermaid',
      file: fileLabel,
      message: 'Mermaid diagram is empty.',
    });
    return;
  }

  const header = lines[0] ?? '';
  if (!MERMAID_HEADER_RE.test(header)) {
    findings.push({
      severity: 'error',
      category: 'mermaid',
      file: fileLabel,
      message: `Invalid or unsupported Mermaid diagram header: "${header}"`,
    });
    return;
  }

  if (header.startsWith('flowchart') || header.startsWith('graph')) {
    let depth = 0;
    for (const line of lines) {
      if (/^subgraph\b/.test(line)) depth++;
      if (line === 'end') depth--;
      if (depth < 0) {
        findings.push({
          severity: 'error',
          category: 'mermaid',
          file: fileLabel,
          message: 'Unmatched "end" without corresponding "subgraph".',
        });
        return;
      }
    }
    if (depth !== 0) {
      findings.push({
        severity: 'error',
        category: 'mermaid',
        file: fileLabel,
        message: `Unclosed subgraph block(s): remaining depth=${depth}.`,
      });
    }
  } else if (header === 'sequenceDiagram') {
    let depth = 0;
    for (const line of lines) {
      if (/^(loop|alt|opt|par|critical|break|rect)\b/.test(line)) depth++;
      if (line === 'end') depth--;
      if (depth < 0) {
        findings.push({
          severity: 'error',
          category: 'mermaid',
          file: fileLabel,
          message: 'Unmatched "end" in sequenceDiagram.',
        });
        return;
      }
    }
    if (depth !== 0) {
      findings.push({
        severity: 'error',
        category: 'mermaid',
        file: fileLabel,
        message: `Unclosed sequenceDiagram block(s): remaining depth=${depth}.`,
      });
    }
  }
}

function validateMarkdownLinks(
  filePath: string,
  relPath: string,
  content: string,
  findings: ValidationFinding[],
): number {
  const stripped = stripFencedCodeBlocks(content);
  const linkRe = /!?\[([^\]]*)\]\(([^)]+)\)/g;
  let checked = 0;
  let match: RegExpExecArray | null;

  while ((match = linkRe.exec(stripped)) !== null) {
    const rawTarget = (match[2] ?? '').trim();
    if (
      rawTarget.length === 0 ||
      rawTarget.startsWith('http://') ||
      rawTarget.startsWith('https://') ||
      rawTarget.startsWith('mailto:') ||
      rawTarget.startsWith('#') ||
      rawTarget.startsWith('ape://')
    ) {
      continue;
    }

    const [pathPart] = rawTarget.split('#');
    if (!pathPart) continue;

    checked++;
    const resolved = resolve(dirname(filePath), pathPart);
    if (!existsSync(resolved)) {
      findings.push({
        severity: 'error',
        category: 'broken-link',
        file: relPath,
        message: `Broken relative link target: "${rawTarget}" (resolved to ${resolved})`,
      });
    }
  }

  return checked;
}

function checkCodeDrift(findings: ValidationFinding[]): void {
  const versionDocPath = join(DOCS_ROOT, 'DOCUMENTATION_VERSION.md');
  if (!existsSync(versionDocPath)) return;
  const versionDoc = readFileSync(versionDocPath, 'utf8');

  // 1. Check workspace package count
  const pkgCount =
    readdirSync(join(REPO_ROOT, 'packages')).filter((d) =>
      existsSync(join(REPO_ROOT, 'packages', d, 'package.json')),
    ).length +
    readdirSync(join(REPO_ROOT, 'apps')).filter((d) =>
      existsSync(join(REPO_ROOT, 'apps', d, 'package.json')),
    ).length;

  if (!versionDoc.includes(`${pkgCount} workspace packages`)) {
    findings.push({
      severity: 'warning',
      category: 'stale-docs',
      file: 'docs/DOCUMENTATION_VERSION.md',
      message: `Workspace has ${pkgCount} packages, which does not match DOCUMENTATION_VERSION.md.`,
    });
  }

  // 2. Check registered slash commands in command-registry.ts
  const cmdRegistryPath = join(REPO_ROOT, 'packages', 'runtime', 'src', 'command-registry.ts');
  if (existsSync(cmdRegistryPath)) {
    const src = readFileSync(cmdRegistryPath, 'utf8');
    const slashCount = (src.match(/name:\s*'\/[a-z0-9-]+'/g) ?? []).length;
    if (slashCount > 0 && !versionDoc.includes(`${slashCount} registered slash commands`)) {
      findings.push({
        severity: 'warning',
        category: 'stale-docs',
        file: 'docs/DOCUMENTATION_VERSION.md',
        message: `command-registry.ts defines ${slashCount} slash commands, which differs from DOCUMENTATION_VERSION.md.`,
      });
    }
  }

  // 3. Check MCP tools count in packages/mcp/src/index.ts
  const mcpPath = join(REPO_ROOT, 'packages', 'mcp', 'src', 'index.ts');
  if (existsSync(mcpPath)) {
    const src = readFileSync(mcpPath, 'utf8');
    const toolCount = (src.match(/name:\s*'ape_[a-z0-9_]+'/g) ?? []).length;
    if (toolCount > 0 && !versionDoc.includes(`${toolCount} tools`)) {
      findings.push({
        severity: 'warning',
        category: 'stale-docs',
        file: 'docs/DOCUMENTATION_VERSION.md',
        message: `packages/mcp/src/index.ts defines ${toolCount} MCP tools, which differs from DOCUMENTATION_VERSION.md.`,
      });
    }
  }
}

function main(): void {
  const findings: ValidationFinding[] = [];
  let filesChecked = 0;
  let linksChecked = 0;
  let mermaidBlocksChecked = 0;

  for (const relPath of REQUIRED_FILES) {
    const fullPath = join(REPO_ROOT, relPath);
    if (!existsSync(fullPath)) {
      findings.push({
        severity: 'error',
        category: 'missing-file',
        file: relPath,
        message: 'Required handbook file is missing.',
      });
      continue;
    }

    const stat = statSync(fullPath);
    if (stat.size === 0) {
      findings.push({
        severity: 'error',
        category: 'empty-file',
        file: relPath,
        message: 'Handbook file is empty.',
      });
      continue;
    }

    filesChecked++;
    const content = readFileSync(fullPath, 'utf8');

    // Secret scan
    for (const pattern of RAW_SECRET_PATTERNS) {
      if (pattern.regex.test(content)) {
        findings.push({
          severity: 'error',
          category: 'secret-hygiene',
          file: relPath,
          message: `Potential raw secret detected (${pattern.name}).`,
        });
      }
    }

    const ext = extname(fullPath).toLowerCase();
    if (ext === '.mmd') {
      mermaidBlocksChecked++;
      validateMermaidSource(content, relPath, findings);
    } else if (ext === '.md') {
      linksChecked += validateMarkdownLinks(fullPath, relPath, content, findings);

      // Validate inline ```mermaid blocks
      const mermaidRe = /```mermaid\s*\r?\n([\s\S]*?)```/g;
      let mMatch: RegExpExecArray | null;
      let blockIndex = 0;
      while ((mMatch = mermaidRe.exec(content)) !== null) {
        blockIndex++;
        mermaidBlocksChecked++;
        validateMermaidSource(mMatch[1] ?? '', `${relPath}#mermaid-${blockIndex}`, findings);
      }
    }
  }

  checkCodeDrift(findings);

  const errors = findings.filter((f) => f.severity === 'error');
  const warnings = findings.filter((f) => f.severity === 'warning');

  console.log('APE Documentation Validation Report');
  console.log('===================================');
  console.log(`Required files verified : ${filesChecked}/${REQUIRED_FILES.length}`);
  console.log(`Relative links checked  : ${linksChecked}`);
  console.log(`Mermaid blocks checked  : ${mermaidBlocksChecked}`);
  console.log(`Errors                  : ${errors.length}`);
  console.log(`Warnings                : ${warnings.length}`);

  if (findings.length > 0) {
    console.log('');
    for (const f of findings) {
      console.log(`[${f.severity.toUpperCase()}] (${f.category}) ${f.file}: ${f.message}`);
    }
  }

  process.exit(errors.length > 0 ? 1 : 0);
}

main();
