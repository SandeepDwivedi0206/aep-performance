import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { detectUnredactedSecrets, validateTargetUrlSafety, type PolicyEngine } from '@ape/policy';
import {
  ApeError,
  CURRENT_SCHEMA_VERSION,
  OneUserReplayReportSchema,
  ValidationError,
  atomicWriteJson,
  type CorrelationPlan,
  type CorrelationRule,
  type JourneyIR,
  type JourneyStep,
  type OneUserReplayReport,
  type ReplayStepResult,
  type TestDataPlan,
} from '@ape/shared';
import type { ApplicationRegistry } from './application-registry.js';
import { validateP13JourneyIR } from './p13-record-play-intelligence.js';

function quoteWinArg(token: string): string {
  if (!token) return '""';
  if (/[\s()&|<>^;,]/.test(token)) return `"${token}"`;
  return token;
}

export function runJMeterProcess(
  jmeterCmd: string,
  args: readonly string[],
  timeoutMs = 90_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const isWin = process.platform === 'win32';
    const child = isWin
      ? spawn(
          process.env['ComSpec'] ?? 'cmd.exe',
          ['/d', '/s', '/c', `"${[jmeterCmd, ...args].map(quoteWinArg).join(' ')}"`],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsVerbatimArguments: true,
            windowsHide: true,
          },
        )
      : spawn(jmeterCmd, [...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c: Buffer) => {
      stdout += c.toString('utf8');
    });
    child.stderr?.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });

    const timer = setTimeout(() => {
      child.kill();
      rejectPromise(
        new ApeError({
          code: 'EXECUTION_TIMEOUT',
          message: `JMeter process timed out after ${timeoutMs}ms`,
        }),
      );
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function escapeXml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function escapeXmlComment(str: string): string {
  return str.replace(/-{2,}/g, '-').replace(/-+$/g, '');
}

export interface P13WorkloadSchedule {
  virtualUsers: number;
  rampUpSeconds: number;
  loops: number;
  durationSeconds?: number;
  thinkTimeMs?: number;
}

export interface P13CompileResult {
  engine: 'jmeter' | 'k6';
  journeyId: string;
  applicationId: string;
  scriptContent: string;
  scriptPath?: string;
  scriptSha256: string;
  manifestPath?: string;
  diagnostics: string[];
  traceabilityCount: number;
}

function assertCompilableInputs(
  journey: JourneyIR,
  correlationPlan: CorrelationPlan,
  testDataPlan?: TestDataPlan,
): string[] {
  const diagnostics: string[] = [];
  const validation = validateP13JourneyIR(journey);
  if (!validation.valid) {
    throw new ValidationError(
      `Refusing to compile invalid Canonical Journey IR "${journey.id}": ${validation.errors.map((e) => `[${e.code}] ${e.message}`).join('; ')}`,
      { journeyId: journey.id, errors: validation.errors },
    );
  }

  if (
    correlationPlan.blockedByUnapprovedCorrelations ||
    correlationPlan.unresolvedMandatoryValues.length > 0 ||
    correlationPlan.pendingApprovalRuleIds.length > 0
  ) {
    throw new ValidationError(
      `Refusing to compile Journey IR "${journey.id}" with unresolved or unapproved correlations: unresolved=[${correlationPlan.unresolvedMandatoryValues.join(', ')}], pendingApproval=[${correlationPlan.pendingApprovalRuleIds.join(', ')}]`,
      {
        journeyId: journey.id,
        unresolved: correlationPlan.unresolvedMandatoryValues,
        pendingApproval: correlationPlan.pendingApprovalRuleIds,
      },
    );
  }

  if (testDataPlan) {
    if (!testDataPlan.secretsClean) {
      throw new ValidationError(
        `Refusing to compile Journey IR "${journey.id}": TestDataPlan failed secret hygiene check.`,
      );
    }
    if (testDataPlan.collisionRiskDetected || !testDataPlan.availabilityPassed) {
      throw new ValidationError(
        `Refusing to compile Journey IR "${journey.id}": TestDataPlan failed availability/collision check (${testDataPlan.validationErrors.join('; ')}).`,
      );
    }
  }

  for (const w of validation.warnings) {
    diagnostics.push(`WARNING [${w.code}]: ${w.message}`);
  }
  return diagnostics;
}

export function validateP13CompiledJmx(jmx: string): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!jmx.startsWith('<?xml version="1.0" encoding="UTF-8"?>')) {
    errors.push('Missing XML declaration header.');
  }
  if (!jmx.includes('<jmeterTestPlan') || !jmx.includes('</jmeterTestPlan>')) {
    errors.push('Missing root <jmeterTestPlan> element.');
  }
  if (!jmx.includes('<TestPlan ') || !jmx.includes('<ThreadGroup ')) {
    errors.push('Missing <TestPlan> or <ThreadGroup> element.');
  }
  if (!jmx.includes('<HTTPSamplerProxy ')) {
    errors.push('Missing <HTTPSamplerProxy> sampler elements.');
  }
  if (!jmx.includes('<CookieManager ')) {
    errors.push('Missing <CookieManager> for per-VU session isolation.');
  }
  const openHashTrees = (jmx.match(/<hashTree>/g) ?? []).length;
  const closeHashTrees = (jmx.match(/<\/hashTree>/g) ?? []).length;
  if (openHashTrees !== closeHashTrees) {
    errors.push(`Unbalanced <hashTree> tags (open=${openHashTrees}, close=${closeHashTrees}).`);
  }
  const commentBlocks = jmx.match(/<!--[\s\S]*?-->/g) ?? [];
  for (const comment of commentBlocks) {
    const inner = comment.slice(4, -3);
    if (inner.includes('--') || inner.endsWith('-')) {
      errors.push('Invalid XML 1.0 comment containing "--" or trailing "-".');
      break;
    }
  }
  const secretHits = detectUnredactedSecrets(jmx);
  if (secretHits.length > 0) {
    errors.push(`Detected potential secret leakage in generated JMX: ${secretHits.join(', ')}`);
  }
  return { valid: errors.length === 0, errors };
}

function buildSamplerPath(step: JourneyStep): string {
  const qpEntries = Object.entries(step.queryParams);
  if (qpEntries.length === 0) return step.path;
  const qs = qpEntries
    .map(([k, v]) => `${encodeURIComponent(k)}=${v.includes('${') ? v : encodeURIComponent(v)}`)
    .join('&');
  return `${step.path}${step.path.includes('?') ? '&' : '?'}${qs}`;
}

function emitSamplerXml(
  step: JourneyStep,
  producedRules: CorrelationRule[],
  defaultThinkTimeMs: number,
): string {
  const samplerPath = buildSamplerPath(step);
  const hasBody =
    step.requestBodyTemplate !== undefined &&
    step.requestBodyTemplate.length > 0 &&
    step.method !== 'GET' &&
    step.method !== 'HEAD';

  const traceComment = `<!-- ${escapeXmlComment(`APE-TRACE stepId=${step.id} order=${step.order} reqIds=${(step.sourceTraceability?.requestIds ?? step.evidenceIds).join(',')}`)} -->`;

  const bodyBlock = hasBody
    ? `            <boolProp name="HTTPSampler.postBodyRaw">true</boolProp>
            <elementProp name="HTTPsampler.Arguments" elementType="Arguments">
              <collectionProp name="Arguments.arguments">
                <elementProp name="" elementType="HTTPArgument">
                  <boolProp name="HTTPArgument.always_encode">false</boolProp>
                  <stringProp name="Argument.value">${escapeXml(step.requestBodyTemplate ?? '')}</stringProp>
                  <stringProp name="Argument.metadata">=</stringProp>
                </elementProp>
              </collectionProp>
            </elementProp>`
    : `            <elementProp name="HTTPsampler.Arguments" elementType="Arguments" guiclass="HTTPArgumentsPanel" testclass="Arguments" testname="User Defined Variables" enabled="true">
              <collectionProp name="Arguments.arguments"/>
            </elementProp>`;

  const childElements: string[] = [];

  // HTTP Header Manager
  const headerEntries = Object.entries(step.headers);
  if (hasBody && !headerEntries.some(([k]) => k.toLowerCase() === 'content-type')) {
    headerEntries.push(['content-type', step.contentType ?? 'application/json']);
  }
  if (headerEntries.length > 0) {
    const headerRows = headerEntries
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([k, v]) => `                <elementProp name="${escapeXml(k)}" elementType="Header">
                  <stringProp name="Header.name">${escapeXml(k)}</stringProp>
                  <stringProp name="Header.value">${escapeXml(v)}</stringProp>
                </elementProp>`,
      )
      .join('\n');
    childElements.push(`            <HeaderManager guiclass="HeaderPanel" testclass="HeaderManager" testname="Headers: ${escapeXml(step.id)}" enabled="true">
              <collectionProp name="HeaderManager.headers">
${headerRows}
              </collectionProp>
            </HeaderManager>
            <hashTree/>`);
  }

  // Correlation Extractors (JSONPostProcessor & RegexExtractor)
  for (const rule of producedRules) {
    if (rule.extractorType === 'cookie') {
      // Handled per-VU by CookieManager; emit header RegexExtractor as fallback diagnostic variable
      childElements.push(`            <RegexExtractor guiclass="RegexExtractorGui" testclass="RegexExtractor" testname="Extract Cookie ${escapeXml(rule.variableName)}" enabled="true">
              <stringProp name="RegexExtractor.useHeaders">true</stringProp>
              <stringProp name="RegexExtractor.refname">${escapeXml(rule.variableName)}</stringProp>
              <stringProp name="RegexExtractor.regex">Set-Cookie:\\s*${escapeXml(rule.expression)}=([^;\\r\\n]+)</stringProp>
              <stringProp name="RegexExtractor.template">$1$</stringProp>
              <stringProp name="RegexExtractor.default">APE_COOKIE_MANAGED</stringProp>
              <stringProp name="RegexExtractor.match_number">1</stringProp>
            </RegexExtractor>
            <hashTree/>`);
    } else if (rule.extractorType === 'jsonpath') {
      childElements.push(`            <JSONPostProcessor guiclass="JSONPostProcessorGui" testclass="JSONPostProcessor" testname="Extract ${escapeXml(rule.variableName)}" enabled="true">
              <stringProp name="JSONPostProcessor.referenceNames">${escapeXml(rule.variableName)}</stringProp>
              <stringProp name="JSONPostProcessor.jsonPathExprs">${escapeXml(rule.expression)}</stringProp>
              <stringProp name="JSONPostProcessor.match_numbers">1</stringProp>
              <stringProp name="JSONPostProcessor.defaultValues">APE_CORR_MISSING</stringProp>
            </JSONPostProcessor>
            <hashTree/>`);
    } else if (rule.extractorType === 'header') {
      childElements.push(`            <RegexExtractor guiclass="RegexExtractorGui" testclass="RegexExtractor" testname="Extract Header ${escapeXml(rule.variableName)}" enabled="true">
              <stringProp name="RegexExtractor.useHeaders">true</stringProp>
              <stringProp name="RegexExtractor.refname">${escapeXml(rule.variableName)}</stringProp>
              <stringProp name="RegexExtractor.regex">(?i)^${escapeXml(rule.expression)}:\\s*([^\\r\\n]+)</stringProp>
              <stringProp name="RegexExtractor.template">$1$</stringProp>
              <stringProp name="RegexExtractor.default">APE_CORR_MISSING</stringProp>
              <stringProp name="RegexExtractor.match_number">1</stringProp>
            </RegexExtractor>
            <hashTree/>`);
    } else {
      childElements.push(`            <RegexExtractor guiclass="RegexExtractorGui" testclass="RegexExtractor" testname="Extract Regex ${escapeXml(rule.variableName)}" enabled="true">
              <stringProp name="RegexExtractor.useHeaders">false</stringProp>
              <stringProp name="RegexExtractor.refname">${escapeXml(rule.variableName)}</stringProp>
              <stringProp name="RegexExtractor.regex">${escapeXml(rule.expression)}</stringProp>
              <stringProp name="RegexExtractor.template">$${rule.matchGroup || 1}$</stringProp>
              <stringProp name="RegexExtractor.default">APE_CORR_MISSING</stringProp>
              <stringProp name="RegexExtractor.match_number">1</stringProp>
            </RegexExtractor>
            <hashTree/>`);
    }
  }

  // Assertions (ResponseAssertion + JSONPathAssertion)
  const expectedCodes = step.expectedStatuses.length > 0 ? step.expectedStatuses : [200];
  const statusRegex = expectedCodes.join('|');
  childElements.push(`            <ResponseAssertion guiclass="AssertionGui" testclass="ResponseAssertion" testname="Assert Status ${escapeXml(statusRegex)}" enabled="true">
              <collectionProp name="Asserion.test_strings">
                <stringProp name="status_code">^(${escapeXml(statusRegex)})$</stringProp>
              </collectionProp>
              <stringProp name="Assertion.custom_message">Expected HTTP status in [${escapeXml(expectedCodes.join(','))}] for ${escapeXml(step.id)}</stringProp>
              <stringProp name="Assertion.test_field">Assertion.response_code</stringProp>
              <boolProp name="Assertion.assume_success">false</boolProp>
              <intProp name="Assertion.test_type">1</intProp>
            </ResponseAssertion>
            <hashTree/>`);

  for (const assertion of step.assertions) {
    if (
      (assertion.kind === 'business_state_equals' || assertion.kind === 'json_path_equals') &&
      assertion.path
    ) {
      childElements.push(`            <JSONPathAssertion guiclass="JSONPathAssertionGui" testclass="JSONPathAssertion" testname="Assert ${escapeXml(assertion.path)} == ${escapeXml(String(assertion.expected))}" enabled="true">
              <stringProp name="JSON_PATH">${escapeXml(assertion.path)}</stringProp>
              <stringProp name="EXPECTED_VALUE">${escapeXml(String(assertion.expected))}</stringProp>
              <boolProp name="JSONVALIDATION">true</boolProp>
              <boolProp name="EXPECT_NULL">false</boolProp>
              <boolProp name="INVERT">false</boolProp>
              <boolProp name="ISREGEX">false</boolProp>
            </JSONPathAssertion>
            <hashTree/>`);
    } else if (assertion.kind === 'json_field_exists' && assertion.path) {
      childElements.push(`            <JSONPathAssertion guiclass="JSONPathAssertionGui" testclass="JSONPathAssertion" testname="Assert JSON Path Exists ${escapeXml(assertion.path)}" enabled="true">
              <stringProp name="JSON_PATH">${escapeXml(assertion.path)}</stringProp>
              <stringProp name="EXPECTED_VALUE"></stringProp>
              <boolProp name="JSONVALIDATION">false</boolProp>
              <boolProp name="EXPECT_NULL">false</boolProp>
              <boolProp name="INVERT">false</boolProp>
              <boolProp name="ISREGEX">false</boolProp>
            </JSONPathAssertion>
            <hashTree/>`);
    } else if (assertion.kind === 'body_contains') {
      childElements.push(`            <ResponseAssertion guiclass="AssertionGui" testclass="ResponseAssertion" testname="Assert Body Contains" enabled="true">
              <collectionProp name="Asserion.test_strings">
                <stringProp name="body_match">${escapeXml(String(assertion.expected))}</stringProp>
              </collectionProp>
              <stringProp name="Assertion.test_field">Assertion.response_data</stringProp>
              <boolProp name="Assertion.assume_success">false</boolProp>
              <intProp name="Assertion.test_type">2</intProp>
            </ResponseAssertion>
            <hashTree/>`);
    }
  }

  // Think-time Timer
  const thinkMs = step.thinkTimeMs ?? defaultThinkTimeMs;
  if (thinkMs > 0) {
    childElements.push(`            <UniformRandomTimer guiclass="UniformRandomTimerGui" testclass="UniformRandomTimer" testname="Think Time (${thinkMs}ms)" enabled="true">
              <stringProp name="ConstantTimer.delay">\${__P(ape.thinkTimeMs,${thinkMs})}</stringProp>
              <stringProp name="RandomTimer.range">\${__P(ape.thinkTimeJitterMs,${Math.min(200, Math.round(thinkMs * 0.2))})}</stringProp>
            </UniformRandomTimer>
            <hashTree/>`);
  }

  return `          ${traceComment}
          <HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="${escapeXml(step.id)}" enabled="true">
${bodyBlock}
            <stringProp name="HTTPSampler.domain">\${ape_base_host}</stringProp>
            <stringProp name="HTTPSampler.port">\${ape_base_port}</stringProp>
            <stringProp name="HTTPSampler.protocol">\${ape_base_protocol}</stringProp>
            <stringProp name="HTTPSampler.contentEncoding">UTF-8</stringProp>
            <stringProp name="HTTPSampler.path">${escapeXml(samplerPath)}</stringProp>
            <stringProp name="HTTPSampler.method">${escapeXml(step.method)}</stringProp>
            <boolProp name="HTTPSampler.follow_redirects">true</boolProp>
            <boolProp name="HTTPSampler.auto_redirects">false</boolProp>
            <boolProp name="HTTPSampler.use_keepalive">true</boolProp>
            <boolProp name="HTTPSampler.DO_MULTIPART_POST">false</boolProp>
          </HTTPSamplerProxy>
          <hashTree>
${childElements.join('\n')}
          </hashTree>`;
}

/**
 * P13.6 Intelligent Deterministic JMeter JMX Compiler.
 * Compiles validated Canonical Journey IR + CorrelationPlan + TestDataPlan
 * into byte-identical Apache JMeter 5.6.3 JMX XML.
 */
export async function compileP13JMeterJmx(params: {
  journey: JourneyIR;
  correlationPlan: CorrelationPlan;
  testDataPlan?: TestDataPlan;
  workload: P13WorkloadSchedule;
  outputDir?: string;
  fileName?: string;
}): Promise<P13CompileResult> {
  const { journey, correlationPlan, testDataPlan, workload } = params;
  const diagnostics = assertCompilableInputs(journey, correlationPlan, testDataPlan);

  const parsedUrl = new URL(journey.baseUrl);
  const protocol = parsedUrl.protocol.replace(':', '');
  const host = parsedUrl.hostname;
  const port = parsedUrl.port || (protocol === 'https' ? '443' : '80');

  const clearCookies = journey.sessionRequirements?.clearCookiesPerIteration ?? true;
  const csvBinding = testDataPlan?.bindings.find(
    (b) => b.classification === 'business_test_data' && b.csvFilePath,
  );

  // Group steps by TransactionController while preserving strict step order
  const orderedTransactions: Array<{ id: string; name: string; steps: JourneyStep[] }> = [];
  const txLookup = new Map(journey.transactions.map((t) => [t.id, t]));
  for (const step of [...journey.steps].sort((a, b) => a.order - b.order)) {
    const txId = step.transactionId ?? 'tx-default';
    const txName = txLookup.get(txId)?.name ?? txId;
    const last = orderedTransactions[orderedTransactions.length - 1];
    if (last && last.id === txId) {
      last.steps.push(step);
    } else {
      orderedTransactions.push({ id: txId, name: txName, steps: [step] });
    }
  }

  const transactionBlocks = orderedTransactions
    .map((tx) => {
      const samplers = tx.steps
        .map((step) => {
          const producedRules = correlationPlan.rules.filter((r) => r.producerStepId === step.id);
          return emitSamplerXml(step, producedRules, workload.thinkTimeMs ?? 250);
        })
        .join('\n');

      return `        <!-- ${escapeXmlComment(`APE-TRANSACTION txId=${tx.id} steps=${tx.steps.map((s) => s.id).join(',')}`)} -->
        <TransactionController guiclass="TransactionControllerGui" testclass="TransactionController" testname="${escapeXml(tx.name)}" enabled="true">
          <boolProp name="TransactionController.includeTimers">false</boolProp>
          <boolProp name="TransactionController.parent">false</boolProp>
        </TransactionController>
        <hashTree>
${samplers}
        </hashTree>`;
    })
    .join('\n');

  const csvDataSetBlock = csvBinding?.csvFilePath
    ? `        <CSVDataSet guiclass="TestBeanGUI" testclass="CSVDataSet" testname="CSV Data Set: ${escapeXml(csvBinding.name)}" enabled="true">
          <stringProp name="delimiter">,</stringProp>
          <stringProp name="fileEncoding">UTF-8</stringProp>
          <stringProp name="filename">\${__P(ape.csv.file,${escapeXml(csvBinding.csvFilePath)})}</stringProp>
          <boolProp name="ignoreFirstLine">true</boolProp>
          <boolProp name="quotedData">true</boolProp>
          <boolProp name="recycle">${csvBinding.cleanupPolicy === 'stop_thread' ? 'false' : 'true'}</boolProp>
          <stringProp name="shareMode">shareMode.all</stringProp>
          <boolProp name="stopThread">${csvBinding.cleanupPolicy === 'stop_thread' ? 'true' : 'false'}</boolProp>
          <stringProp name="variableNames">${escapeXml(csvBinding.columnNames.join(','))}</stringProp>
        </CSVDataSet>
        <hashTree/>`
    : '';

  const jmx = `<?xml version="1.0" encoding="UTF-8"?>
<!-- ${escapeXmlComment(`APE-P13-JMETER-COMPILER journeyId=${journey.id} irVersion=${journey.irVersion} recordingId=${journey.recordingId ?? 'none'} correlationPlan=${correlationPlan.id}`)} -->
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3">
  <hashTree>
    <TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="APE P13 Plan: ${escapeXml(journey.name)}" enabled="true">
      <stringProp name="TestPlan.comments">Compiled deterministically from Canonical Journey IR ${escapeXml(journey.id)} (v${escapeXml(journey.irVersion)}). Zero plaintext credentials.</stringProp>
      <boolProp name="TestPlan.functional_mode">false</boolProp>
      <boolProp name="TestPlan.tearDown_on_shutdown">true</boolProp>
      <boolProp name="TestPlan.serialize_threadgroups">false</boolProp>
      <elementProp name="TestPlan.user_defined_variables" elementType="Arguments" guiclass="ArgumentsPanel" testclass="Arguments" testname="User Defined Variables" enabled="true">
        <collectionProp name="Arguments.arguments">
          <elementProp name="ape_base_protocol" elementType="Argument">
            <stringProp name="Argument.name">ape_base_protocol</stringProp>
            <stringProp name="Argument.value">\${__P(ape.base.protocol,${escapeXml(protocol)})}</stringProp>
            <stringProp name="Argument.metadata">=</stringProp>
          </elementProp>
          <elementProp name="ape_base_host" elementType="Argument">
            <stringProp name="Argument.name">ape_base_host</stringProp>
            <stringProp name="Argument.value">\${__P(ape.base.host,${escapeXml(host)})}</stringProp>
            <stringProp name="Argument.metadata">=</stringProp>
          </elementProp>
          <elementProp name="ape_base_port" elementType="Argument">
            <stringProp name="Argument.name">ape_base_port</stringProp>
            <stringProp name="Argument.value">\${__P(ape.base.port,${escapeXml(port)})}</stringProp>
            <stringProp name="Argument.metadata">=</stringProp>
          </elementProp>
          <elementProp name="ape_journey_id" elementType="Argument">
            <stringProp name="Argument.name">ape_journey_id</stringProp>
            <stringProp name="Argument.value">${escapeXml(journey.id)}</stringProp>
            <stringProp name="Argument.metadata">=</stringProp>
          </elementProp>
          <elementProp name="ape_auth_username" elementType="Argument">
            <stringProp name="Argument.name">ape_auth_username</stringProp>
            <stringProp name="Argument.value">\${__P(ape.auth.username,)}</stringProp>
            <stringProp name="Argument.metadata">=</stringProp>
          </elementProp>
          <elementProp name="ape_auth_password" elementType="Argument">
            <stringProp name="Argument.name">ape_auth_password</stringProp>
            <stringProp name="Argument.value">\${__P(ape.auth.password,)}</stringProp>
            <stringProp name="Argument.metadata">=</stringProp>
          </elementProp>
        </collectionProp>
      </elementProp>
    </TestPlan>
    <hashTree>
      <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="VU Thread Group: ${escapeXml(journey.name)}" enabled="true">
        <stringProp name="ThreadGroup.on_sample_error">continue</stringProp>
        <elementProp name="ThreadGroup.main_controller" elementType="LoopController" guiclass="LoopControlPanel" testclass="LoopController" testname="Loop Controller" enabled="true">
          <boolProp name="LoopController.continue_forever">false</boolProp>
          <stringProp name="LoopController.loops">\${__P(ape.loops,${workload.loops})}</stringProp>
        </elementProp>
        <stringProp name="ThreadGroup.num_threads">\${__P(ape.vu,${workload.virtualUsers})}</stringProp>
        <stringProp name="ThreadGroup.ramp_time">\${__P(ape.rampUpSeconds,${workload.rampUpSeconds})}</stringProp>
        <stringProp name="ThreadGroup.scheduler">\${__P(ape.scheduler,${workload.durationSeconds && workload.durationSeconds > 0 ? 'true' : 'false'})}</stringProp>
        <stringProp name="ThreadGroup.duration">\${__P(ape.durationSeconds,${workload.durationSeconds ?? 0})}</stringProp>
        <stringProp name="ThreadGroup.delay">0</stringProp>
        <boolProp name="ThreadGroup.same_user_on_next_iteration">false</boolProp>
      </ThreadGroup>
      <hashTree>
        <CookieManager guiclass="CookiePanel" testclass="CookieManager" testname="Per-VU HTTP Cookie Manager" enabled="true">
          <collectionProp name="CookieManager.cookies"/>
          <boolProp name="CookieManager.clearEachIteration">${clearCookies ? 'true' : 'false'}</boolProp>
          <boolProp name="CookieManager.controlledByThreadGroup">false</boolProp>
        </CookieManager>
        <hashTree/>
${csvDataSetBlock ? `${csvDataSetBlock}\n` : ''}${transactionBlocks}
        <ResultCollector guiclass="SimpleDataWriter" testclass="ResultCollector" testname="CLI Result Configuration" enabled="false">
          <boolProp name="ResultCollector.error_logging">false</boolProp>
          <objProp>
            <name>saveConfig</name>
            <value class="SampleSaveConfiguration">
              <time>true</time>
              <latency>true</latency>
              <timestamp>true</timestamp>
              <success>true</success>
              <label>true</label>
              <code>true</code>
              <message>true</message>
              <threadName>true</threadName>
              <dataType>true</dataType>
              <url>true</url>
              <assertions>true</assertions>
              <bytes>true</bytes>
              <sentBytes>true</sentBytes>
              <connectTime>true</connectTime>
            </value>
          </objProp>
          <stringProp name="filename"></stringProp>
        </ResultCollector>
        <hashTree/>
      </hashTree>
    </hashTree>
  </hashTree>
</jmeterTestPlan>
`;

  const jmxCheck = validateP13CompiledJmx(jmx);
  if (!jmxCheck.valid) {
    throw new ValidationError(
      `Compiled JMX failed deterministic post-compile validation: ${jmxCheck.errors.join('; ')}`,
      { errors: jmxCheck.errors },
    );
  }

  const scriptSha256 = sha256(jmx);
  let scriptPath: string | undefined;
  let manifestPath: string | undefined;

  if (params.outputDir) {
    await mkdir(params.outputDir, { recursive: true });
    const fname = params.fileName ?? `${journey.id}.jmx`;
    scriptPath = path.join(params.outputDir, fname);
    await writeFile(scriptPath, jmx, 'utf8');
    manifestPath = path.join(params.outputDir, `${journey.id}.compiler-manifest.json`);
    await atomicWriteJson(manifestPath, {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      engine: 'jmeter',
      journeyId: journey.id,
      irVersion: journey.irVersion,
      recordingId: journey.recordingId,
      correlationPlanId: correlationPlan.id,
      testDataPlanId: testDataPlan?.id,
      scriptPath,
      scriptSha256,
      stepCount: journey.steps.length,
      correlationRuleCount: correlationPlan.rules.length,
      diagnostics,
      compiledAt: new Date().toISOString(),
    });
  }

  return {
    engine: 'jmeter',
    journeyId: journey.id,
    applicationId: journey.applicationId,
    scriptContent: jmx,
    ...(scriptPath ? { scriptPath } : {}),
    scriptSha256,
    ...(manifestPath ? { manifestPath } : {}),
    diagnostics,
    traceabilityCount: journey.steps.length,
  };
}

function jmeterVarsToK6Template(raw: string): string {
  return raw
    .replaceAll('${ape_auth_username}', '${authUsername}')
    .replaceAll('${ape_auth_password}', '${authPassword}')
    .replace(/\$\{([a-zA-Z0-9_]+)\}/g, '${vars.$1}');
}

function jsonPathToJsExpr(jsonPath: string): string {
  const cleaned = jsonPath.replace(/^\$\.?/, '');
  if (!cleaned) return 'body';
  const parts = cleaned
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter(Boolean);
  return parts.reduce(
    (acc, p) => (/^\d+$/.test(p) ? `${acc}?.[${p}]` : `${acc}?.[${JSON.stringify(p)}]`),
    'body',
  );
}

/**
 * P13.8 k6 Compiler Parity.
 * Consumes the EXACT SAME validated Canonical Journey IR, CorrelationPlan, and TestDataPlan.
 */
export async function compileP13K6Script(params: {
  journey: JourneyIR;
  correlationPlan: CorrelationPlan;
  testDataPlan?: TestDataPlan;
  workload: P13WorkloadSchedule;
  outputDir?: string;
  fileName?: string;
}): Promise<P13CompileResult> {
  const { journey, correlationPlan, testDataPlan, workload } = params;
  const diagnostics = assertCompilableInputs(journey, correlationPlan, testDataPlan);

  const defaultVus = workload.virtualUsers;
  const defaultIterations = workload.virtualUsers * workload.loops;
  const defaultDuration =
    workload.durationSeconds && workload.durationSeconds > 0 ? `${workload.durationSeconds}s` : '';
  const defaultThinkTimeMs = workload.thinkTimeMs ?? 250;

  const lines: string[] = [
    `// APE-P13-K6-COMPILER journeyId=${journey.id} irVersion=${journey.irVersion} recordingId=${journey.recordingId ?? 'none'} correlationPlan=${correlationPlan.id}`,
    `// Deterministically compiled from Canonical Journey IR. Zero plaintext credentials.`,
    `import http from 'k6/http';`,
    `import { check, group, sleep } from 'k6';`,
    ``,
    `function buildRuntimeOptions() {`,
    `  if (__ENV.APE_STAGES) {`,
    `    try {`,
    `      const parsedStages = JSON.parse(__ENV.APE_STAGES);`,
    `      if (Array.isArray(parsedStages) && parsedStages.length > 0) {`,
    `        return { stages: parsedStages };`,
    `      }`,
    `    } catch {`,
    `      // fall back to VU/duration/iterations options`,
    `    }`,
    `  }`,
    `  const vus = Number(__ENV.APE_VUS || ${defaultVus});`,
    `  const duration = __ENV.APE_DURATION || ${JSON.stringify(defaultDuration)};`,
    `  const rampUp = __ENV.APE_RAMP_UP || '';`,
    `  if (duration) {`,
    `    if (rampUp) {`,
    `      return { stages: [{ duration: rampUp, target: vus }, { duration, target: vus }] };`,
    `    }`,
    `    return { vus, duration };`,
    `  }`,
    `  const iterations = Number(__ENV.APE_ITERATIONS || ${defaultIterations});`,
    `  return { vus, iterations };`,
    `}`,
    ``,
    `export const options = buildRuntimeOptions();`,
    ``,
    `const BASE_URL = __ENV.APE_BASE_URL || ${JSON.stringify(journey.baseUrl)};`,
    `const DEFAULT_THINK_TIME_MS = Number(__ENV.APE_THINK_TIME_MS !== undefined ? __ENV.APE_THINK_TIME_MS : ${defaultThinkTimeMs});`,
    ``,
    `export default function () {`,
    `  const authUsername = __ENV.APE_AUTH_USERNAME || '';`,
    `  const authPassword = __ENV.APE_AUTH_PASSWORD || '';`,
    `  const vars = {};`,
    ``,
  ];

  const txLookup = new Map(journey.transactions.map((t) => [t.id, t]));
  const orderedTx: Array<{ id: string; name: string; steps: JourneyStep[] }> = [];
  for (const step of [...journey.steps].sort((a, b) => a.order - b.order)) {
    const txId = step.transactionId ?? 'tx-default';
    const txName = txLookup.get(txId)?.name ?? txId;
    const last = orderedTx[orderedTx.length - 1];
    if (last && last.id === txId) last.steps.push(step);
    else orderedTx.push({ id: txId, name: txName, steps: [step] });
  }

  for (const tx of orderedTx) {
    lines.push(`  // APE-TRANSACTION txId=${tx.id}`);
    lines.push(`  group(${JSON.stringify(tx.name)}, () => {`);
    for (const step of tx.steps) {
      const fullPath = jmeterVarsToK6Template(buildSamplerPath(step));
      const headersEntries = Object.entries(step.headers).sort(([a], [b]) => a.localeCompare(b));
      lines.push(
        `    // APE-TRACE stepId=${step.id} reqIds=${(step.sourceTraceability?.requestIds ?? step.evidenceIds).join(',')}`,
      );
      lines.push(`    {`);
      lines.push(`      const url = \`\${BASE_URL}${fullPath}\`;`);
      if (headersEntries.length > 0) {
        lines.push(`      const headers = {`);
        for (const [k, v] of headersEntries) {
          lines.push(`        ${JSON.stringify(k)}: \`${jmeterVarsToK6Template(v)}\`,`);
        }
        lines.push(`      };`);
      } else {
        lines.push(`      const headers = {};`);
      }

      const methodLower = step.method.toLowerCase();
      if (step.requestBodyTemplate && step.method !== 'GET' && step.method !== 'HEAD') {
        const bodyTpl = jmeterVarsToK6Template(step.requestBodyTemplate).replaceAll('`', '\\`');
        lines.push(`      const payload = \`${bodyTpl}\`;`);
        lines.push(`      const res = http.${methodLower}(url, payload, { headers });`);
      } else {
        lines.push(`      const res = http.${methodLower}(url, { headers });`);
      }

      lines.push(
        `      check(res, { '${step.id} status': (r) => ${JSON.stringify(step.expectedStatuses)}.includes(r.status) });`,
      );

      for (const a of step.assertions) {
        if ((a.kind === 'business_state_equals' || a.kind === 'json_path_equals') && a.path) {
          lines.push(
            `      check(res, { '${step.id} ${a.path}': (r) => { try { const body = r.json(); return String(${jsonPathToJsExpr(a.path)}) === ${JSON.stringify(String(a.expected))}; } catch { return false; } } });`,
          );
        }
      }

      const produced = correlationPlan.rules.filter((r) => r.producerStepId === step.id);
      for (const rule of produced) {
        if (rule.extractorType === 'jsonpath') {
          lines.push(
            `      try { const body = res.json(); vars.${rule.variableName} = String(${jsonPathToJsExpr(rule.expression)} ?? ''); } catch { vars.${rule.variableName} = ''; }`,
          );
        } else if (rule.extractorType === 'header') {
          lines.push(
            `      vars.${rule.variableName} = res.headers[${JSON.stringify(rule.expression)}] || res.headers[${JSON.stringify(rule.expression.toLowerCase())}] || '';`,
          );
        } else if (rule.extractorType === 'cookie') {
          lines.push(
            `      vars.${rule.variableName} = res.cookies[${JSON.stringify(rule.expression)}]?.[0]?.value || '';`,
          );
        } else {
          lines.push(
            `      const m_${rule.variableName} = new RegExp(${JSON.stringify(rule.expression)}).exec(res.body || '');`,
          );
          lines.push(
            `      vars.${rule.variableName} = m_${rule.variableName} ? m_${rule.variableName}[${rule.matchGroup || 1}] : '';`,
          );
        }
      }

      const stepThinkMs = step.thinkTimeMs || workload.thinkTimeMs || 0;
      if (stepThinkMs > 0) {
        lines.push(
          `      const thinkMs = __ENV.APE_THINK_TIME_MS !== undefined ? DEFAULT_THINK_TIME_MS : ${stepThinkMs};`,
        );
        lines.push(`      if (thinkMs > 0) { sleep(thinkMs / 1000); }`);
      }
      lines.push(`    }`);
    }
    lines.push(`  });`);
    lines.push(``);
  }

  lines.push(`}`);
  lines.push(``);

  const scriptContent = lines.join('\n');
  const secretHits = detectUnredactedSecrets(scriptContent);
  if (secretHits.length > 0) {
    throw new ValidationError(
      `Compiled k6 script failed secret hygiene validation: ${secretHits.join(', ')}`,
    );
  }

  const scriptSha256 = sha256(scriptContent);
  let scriptPath: string | undefined;
  let manifestPath: string | undefined;

  if (params.outputDir) {
    await mkdir(params.outputDir, { recursive: true });
    const fname = params.fileName ?? `${journey.id}.k6.js`;
    scriptPath = path.join(params.outputDir, fname);
    await writeFile(scriptPath, scriptContent, 'utf8');
    manifestPath = path.join(params.outputDir, `${journey.id}.k6.compiler-manifest.json`);
    await atomicWriteJson(manifestPath, {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      engine: 'k6',
      journeyId: journey.id,
      irVersion: journey.irVersion,
      recordingId: journey.recordingId,
      correlationPlanId: correlationPlan.id,
      testDataPlanId: testDataPlan?.id,
      scriptPath,
      scriptSha256,
      stepCount: journey.steps.length,
      correlationRuleCount: correlationPlan.rules.length,
      diagnostics,
      compiledAt: new Date().toISOString(),
    });
  }

  return {
    engine: 'k6',
    journeyId: journey.id,
    applicationId: journey.applicationId,
    scriptContent,
    ...(scriptPath ? { scriptPath } : {}),
    scriptSha256,
    ...(manifestPath ? { manifestPath } : {}),
    diagnostics,
    traceabilityCount: journey.steps.length,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// P13.7 One-User Replay & Validation + Hard Load Gate
// ─────────────────────────────────────────────────────────────────────────────

function parseCsvRow(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charAt(i);
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      result.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

export interface OneUserReplayParams {
  rootDir: string;
  journey: JourneyIR;
  scriptPath: string;
  policyEngine: PolicyEngine;
  applicationRegistry?: ApplicationRegistry;
  allowedDomains?: string[];
  /** Runtime JMeter properties (e.g., auth credentials passed in-memory via -J, never persisted!) */
  runtimeProperties?: Record<string, string>;
  jmeterCommand?: string;
  approvedBy?: string;
}

/**
 * P13.7 Deterministic One-User (1 VU, 1 iteration) Apache JMeter Replay Validator.
 * Executes real Apache JMeter 5.6.3 against the authorized target, validates auth,
 * correlations, step ordering, and business assertions, and produces signed JSON + MD reports.
 */
export async function executeOneUserJMeterReplay(
  params: OneUserReplayParams,
): Promise<OneUserReplayReport> {
  const startedMs = Date.now();
  const executedAt = new Date().toISOString();
  const replayId = `replay-${params.journey.id}-${Date.now()}-${randomUUID().slice(0, 6)}`;
  const jmeterCmd =
    params.jmeterCommand ?? (process.platform === 'win32' ? 'jmeter.bat' : 'jmeter');

  // 1. Load JMX and compute SHA-256
  const jmxContent = await readFile(params.scriptPath, 'utf8');
  const scriptSha256 = sha256(jmxContent);
  const jmxCheck = validateP13CompiledJmx(jmxContent);
  if (!jmxCheck.valid) {
    throw new ValidationError(
      `Cannot replay invalid JMX "${params.scriptPath}": ${jmxCheck.errors.join('; ')}`,
    );
  }

  // 2. Validate endpoint authorization against PolicyEngine & ApplicationRegistry
  let regDomains: string[] = [];
  if (params.applicationRegistry) {
    const app = await params.applicationRegistry.getApplication(params.journey.applicationId);
    if (!app) {
      throw new ApeError({
        code: 'UNAUTHORIZED_TARGET',
        message: `Application "${params.journey.applicationId}" is not registered for replay.`,
      });
    }
    if (app.environment === 'production') {
      throw new ApeError({
        code: 'POLICY_VIOLATION',
        message: `Replay against production application "${params.journey.applicationId}" is prohibited.`,
      });
    }
    regDomains = app.allowedDomains;
  }

  const baseUrlObj = new URL(params.journey.baseUrl);
  const effectiveAllowedDomains = Array.from(
    new Set([...(params.allowedDomains ?? []), ...regDomains, baseUrlObj.hostname]),
  );

  for (const step of params.journey.steps) {
    const stepUrl = `${params.journey.baseUrl}${step.path.replace(/\$\{[^}]+\}/g, 'placeholder')}`;
    const safety = validateTargetUrlSafety(stepUrl, effectiveAllowedDomains);
    if (!safety.allowed) {
      throw new ApeError({
        code: 'POLICY_VIOLATION',
        message: `Replay endpoint blocked by policy: ${safety.reason ?? stepUrl}`,
      });
    }
    params.policyEngine.assertNetworkRequestAllowed({
      url: stepUrl,
      method: step.method,
      ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
      extraAllowedDomains: effectiveAllowedDomains,
    });
  }

  // 3. Prepare replay artifact directory & verify JMeter binary is installed (fail closed — never fabricate!)
  const replayDir = path.join(
    params.rootDir,
    'artifacts',
    'replays',
    params.journey.applicationId,
    replayId,
  );
  await mkdir(replayDir, { recursive: true });

  let engineVersion = 'unknown';
  try {
    const verRes = await runJMeterProcess(
      jmeterCmd,
      ['--version', '-j', path.join(replayDir, 'jmeter-version.log')],
      15_000,
    );
    if (verRes.exitCode !== 0) {
      throw new Error(verRes.stderr || `exit code ${verRes.exitCode}`);
    }
    const combined = `${verRes.stdout}\n${verRes.stderr}`;
    const m = combined.match(/(\d+\.\d+\.\d+)/);
    engineVersion = m?.[1] ? `Apache JMeter ${m[1]}` : 'Apache JMeter';
  } catch (err) {
    throw new ApeError({
      code: 'INTEGRATION_UNAVAILABLE',
      message: `Apache JMeter binary "${jmeterCmd}" is unavailable on this host; one-user replay failed closed.`,
      cause: err,
    });
  }

  // 4. Execute real 1-VU, 1-iteration JMeter replay
  const jtlPath = path.join(replayDir, 'replay.jtl');
  const jmeterLogPath = path.join(replayDir, 'jmeter.log');

  const args: string[] = [
    '-n',
    '-t',
    params.scriptPath,
    '-l',
    jtlPath,
    '-j',
    jmeterLogPath,
    '-Jape.vu=1',
    '-Jape.loops=1',
    '-Jape.rampUpSeconds=1',
    '-Jape.thinkTimeMs=10',
    '-Jape.thinkTimeJitterMs=5',
  ];

  // Runtime properties (e.g. ape.auth.username / ape.auth.password) passed only to child process argv
  for (const [k, v] of Object.entries(params.runtimeProperties ?? {})) {
    args.push(`-J${k}=${v}`);
  }

  const diagnostics: string[] = [];
  let lastExecOutput = '';
  try {
    const execRes = await runJMeterProcess(jmeterCmd, args, 90_000);
    lastExecOutput = `${execRes.stdout}\n${execRes.stderr}`.trim().slice(-1500);
    if (execRes.exitCode !== 0) {
      diagnostics.push(`JMeter exited with non-zero code ${execRes.exitCode}: ${lastExecOutput}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    diagnostics.push(`JMeter exited with error: ${msg}`);
  }

  // 5. Parse JTL and validate auth, correlations, ordering, assertions
  const jtlRaw = await readFile(jtlPath, 'utf8').catch(() => '');
  const jtlSha256 = jtlRaw ? sha256(jtlRaw) : undefined;
  const lines = jtlRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const stepResults: ReplayStepResult[] = [];
  const allUnresolvedPlaceholders = new Set<string>();
  const stepById = new Map(params.journey.steps.map((s) => [s.id, s]));
  const transactionNames = new Set(params.journey.transactions.map((t) => t.name));

  if (lines.length >= 2) {
    const header = parseCsvRow(lines[0] ?? '');
    const idxElapsed = header.indexOf('elapsed');
    const idxLabel = header.indexOf('label');
    const idxCode = header.indexOf('responseCode');
    const idxSuccess = header.indexOf('success');
    const idxFailureMsg = header.indexOf('failureMessage');
    const idxUrl = header.indexOf('URL');

    for (const rowLine of lines.slice(1)) {
      const cols = parseCsvRow(rowLine);
      const label = cols[idxLabel] ?? 'unknown';
      const step = stepById.get(label);
      const statusCode = Number(cols[idxCode] ?? 0) || 0;
      const latencyMs = Number(cols[idxElapsed] ?? 0) || 0;
      const success = (cols[idxSuccess] ?? '').toLowerCase() === 'true';
      const failureMessage = cols[idxFailureMsg] ?? '';
      const sampleUrl = cols[idxUrl] ?? '';

      // JMeter TransactionController emits aggregate rollup rows (URL='null' or empty) alongside child samplers
      if (!step && transactionNames.has(label) && (!sampleUrl || sampleUrl === 'null')) {
        if (!success) {
          diagnostics.push(
            `Transaction controller "${label}" reported failure: ${failureMessage || 'child sampler failed'}`,
          );
        }
        continue;
      }

      const unresolved: string[] = [];
      const placeholderMatches = `${sampleUrl} ${failureMessage}`.match(
        /(\$\{ape_corr_[a-zA-Z0-9_]+\}|APE_CORR_MISSING)/g,
      );
      if (placeholderMatches) {
        for (const m of placeholderMatches) {
          unresolved.push(m);
          allUnresolvedPlaceholders.add(m);
        }
      }

      const correlationValid =
        unresolved.length === 0 &&
        !(statusCode === 401 || statusCode === 403 || statusCode === 404);

      stepResults.push({
        ...(step ? { stepId: step.id, method: step.method } : {}),
        label,
        ...(sampleUrl ? { url: sampleUrl } : {}),
        statusCode,
        latencyMs,
        success,
        assertionPassed: success,
        correlationValid,
        unresolvedPlaceholders: unresolved,
        ...(!success && failureMessage ? { failureReason: failureMessage } : {}),
      });
    }
  } else {
    diagnostics.push(
      `JMeter JTL output was empty or contained no sample rows.${lastExecOutput ? ` Output: ${lastExecOutput}` : ''}`,
    );
  }

  // Evaluate all validation dimensions
  const expectedOrder = [...params.journey.steps]
    .sort((a, b) => a.order - b.order)
    .map((s) => s.id);
  const actualOrder = stepResults.map((r) => r.label);
  const stepOrderingValid =
    expectedOrder.length > 0 &&
    expectedOrder.length === actualOrder.length &&
    expectedOrder.every((id, i) => actualOrder[i] === id);

  if (!stepOrderingValid) {
    diagnostics.push(
      `Step ordering/count mismatch: expected [${expectedOrder.join(', ')}], got [${actualOrder.join(', ')}]`,
    );
  }

  const authStepIds = new Set(
    [
      params.journey.authRequirements?.csrfStepId,
      params.journey.authRequirements?.loginStepId,
    ].filter((id): id is string => Boolean(id)),
  );
  const authResults = stepResults.filter((r) => r.stepId && authStepIds.has(r.stepId));
  const authenticationPassed =
    authStepIds.size === 0 ||
    (authResults.length === authStepIds.size && authResults.every((r) => r.success));

  const correlationValidationPassed =
    allUnresolvedPlaceholders.size === 0 &&
    stepResults.length > 0 &&
    stepResults.every((r) => r.correlationValid);

  const assertionsPassed = stepResults.length > 0 && stepResults.every((r) => r.assertionPassed);
  const failedRequests = stepResults.filter((r) => !r.success || !r.correlationValid);
  const passed =
    authenticationPassed &&
    correlationValidationPassed &&
    stepOrderingValid &&
    assertionsPassed &&
    failedRequests.length === 0;

  const durationMs = Math.max(1, Date.now() - startedMs);
  const reportJsonPath = path.join(replayDir, 'replay-report.json');
  const reportMarkdownPath = path.join(replayDir, 'replay-report.md');

  const draftReport: OneUserReplayReport = OneUserReplayReportSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    replayId,
    applicationId: params.journey.applicationId,
    journeyId: params.journey.id,
    scriptPath: params.scriptPath,
    scriptSha256,
    engine: 'jmeter',
    engineVersion,
    passed,
    authorizationVerified: true,
    authenticationPassed,
    correlationValidationPassed,
    stepOrderingValid,
    assertionsPassed,
    totalSteps: stepResults.length,
    passedSteps: stepResults.filter((r) => r.success).length,
    failedSteps: failedRequests.length,
    failedRequests,
    stepResults,
    unresolvedPlaceholders: Array.from(allUnresolvedPlaceholders),
    jtlPath,
    ...(jtlSha256 ? { jtlSha256 } : {}),
    reportJsonPath,
    reportMarkdownPath,
    diagnostics,
    executedAt,
    durationMs,
  });

  const mdLines = [
    `# One-User Replay Validation Report`,
    ``,
    `- **Replay ID:** \`${draftReport.replayId}\``,
    `- **Application:** \`${draftReport.applicationId}\``,
    `- **Journey:** \`${draftReport.journeyId}\``,
    `- **Engine:** ${draftReport.engineVersion ?? draftReport.engine}`,
    `- **Result:** **${draftReport.passed ? 'PASSED' : 'FAILED'}**`,
    `- **Script SHA-256:** \`${draftReport.scriptSha256}\``,
    `- **Authorization Verified:** ${draftReport.authorizationVerified}`,
    `- **Authentication Passed:** ${draftReport.authenticationPassed}`,
    `- **Correlation Validation Passed:** ${draftReport.correlationValidationPassed}`,
    `- **Step Ordering Valid:** ${draftReport.stepOrderingValid}`,
    `- **Assertions Passed:** ${draftReport.assertionsPassed}`,
    ``,
    `## Step Results (${draftReport.passedSteps}/${draftReport.totalSteps} passed)`,
    ``,
    `| Step | HTTP Status | Latency (ms) | Assertion | Correlation |`,
    `|---|---:|---:|---|---|`,
    ...draftReport.stepResults.map(
      (s) =>
        `| \`${s.label}\` | ${s.statusCode} | ${s.latencyMs} | ${s.assertionPassed ? 'PASS' : 'FAIL'} | ${s.correlationValid ? 'PASS' : 'FAIL'} |`,
    ),
    ``,
  ];
  if (draftReport.diagnostics.length > 0) {
    mdLines.push(`## Diagnostics`, ``, ...draftReport.diagnostics.map((d) => `- ${d}`), ``);
  }
  await writeFile(reportMarkdownPath, mdLines.join('\n'), 'utf8');

  const reportSha256 = sha256(JSON.stringify(draftReport));
  const finalReport = OneUserReplayReportSchema.parse({
    ...draftReport,
    reportSha256,
  });
  await atomicWriteJson(reportJsonPath, finalReport);
  return finalReport;
}

/**
 * P13.7 Hard Load Execution Gate.
 * Load execution MUST remain blocked until:
 *   1. The journey has passed one-user replay validation for the exact script SHA-256.
 *   2. The operator has explicitly approved the load workload.
 */
export function assertLoadExecutionGateSatisfied(params: {
  replayReport?: OneUserReplayReport;
  scriptSha256: string;
  explicitLoadApproval: boolean;
  approvedBy?: string;
}): void {
  if (!params.replayReport) {
    throw new ApeError({
      code: 'REPLAY_VALIDATION_REQUIRED',
      message:
        'Load execution is blocked: a passing one-user replay validation report is required before load testing.',
    });
  }
  if (!params.replayReport.passed) {
    throw new ApeError({
      code: 'REPLAY_VALIDATION_FAILED',
      message: `Load execution is blocked: one-user replay "${params.replayReport.replayId}" did not pass (${params.replayReport.failedSteps} failed step(s)).`,
      details: { replayId: params.replayReport.replayId },
    });
  }
  if (params.replayReport.scriptSha256 !== params.scriptSha256) {
    throw new ApeError({
      code: 'REPLAY_SCRIPT_MISMATCH',
      message:
        'Load execution is blocked: compiled script SHA-256 does not match the validated one-user replay script.',
      details: {
        expectedSha256: params.replayReport.scriptSha256,
        actualSha256: params.scriptSha256,
      },
    });
  }
  if (!params.explicitLoadApproval || !params.approvedBy) {
    throw new ApeError({
      code: 'APPROVAL_REQUIRED',
      message:
        'Load execution is blocked: explicit operator approval (approvedBy) is required to run load workloads after one-user replay passes.',
    });
  }
}
