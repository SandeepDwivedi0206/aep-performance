import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import {
  type PolicyEngine,
  detectUnredactedSecrets,
  isCloudMetadataHost,
  isLinkLocalAddress,
  validateTargetUrlSafety,
} from '@ape/policy';
import {
  AssetImportMetadataSchema,
  CURRENT_SCHEMA_VERSION,
  PolicyViolationError,
  ScriptInspectionReportSchema,
  ValidationError,
  detectRawSecretsInText,
  ensureSafeSubpath,
  type AssetEngineType,
  type AssetEnvironmentTarget,
  type AssetRiskLevel,
  type DiscoveredScriptDependency,
  type ScriptInspectionIssue,
  type ScriptInspectionReport,
} from '@ape/shared';
import type {
  LoadedPerformanceAsset,
  PerformanceAssetRegistry,
} from './performance-asset-registry.js';

const DEFAULT_MAX_SCRIPT_SIZE_BYTES = 10 * 1024 * 1024; // 10 MiB

const RISK_SEVERITY_ORDER: Readonly<Record<AssetRiskLevel, number>> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

function maxRiskLevel(a: AssetRiskLevel, b: AssetRiskLevel): AssetRiskLevel {
  return RISK_SEVERITY_ORDER[a] >= RISK_SEVERITY_ORDER[b] ? a : b;
}

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Detects performance test engine from a script file path extension.
 * Supports `.jmx` (JMeter) and `.k6.js` / `.js` / `.mjs` (k6).
 */
export function detectPerformanceScriptEngine(filePath: string): AssetEngineType {
  if (!filePath || filePath.includes('\0')) {
    throw new ValidationError('Script file path is empty or contains NUL bytes.');
  }
  const lower = path.basename(filePath).toLowerCase();
  if (lower.endsWith('.jmx')) {
    return 'jmeter';
  }
  if (lower.endsWith('.k6.js') || lower.endsWith('.js') || lower.endsWith('.mjs')) {
    return 'k6';
  }
  throw new ValidationError(
    `Unsupported performance script extension for "${path.basename(filePath)}". Supported extensions: .jmx, .k6.js, .js, .mjs.`,
  );
}

export interface XmlSyntaxCheckResult {
  readonly valid: boolean;
  readonly errors: string[];
  readonly hasJmeterTestPlan: boolean;
  readonly hasTestPlan: boolean;
  readonly hasHashTree: boolean;
}

/**
 * Pure static XML tag-stack well-formedness & JMeter structure validator.
 * Zero code execution; handles XML declarations, comments, CDATA, DOCTYPE,
 * self-closing tags, quoted attributes, and mismatched/unclosed tags.
 */
export function validateJmxXmlSyntax(rawContent: string): XmlSyntaxCheckResult {
  const errors: string[] = [];
  const content = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent;
  const len = content.length;

  let i = 0;
  const stack: string[] = [];
  let rootElementName: string | undefined;
  let rootElementCount = 0;
  let hasJmeterTestPlan = false;
  let hasTestPlan = false;
  let hasHashTree = false;

  const isNameStart = (ch: string): boolean => /[A-Za-z_:]/.test(ch);
  const isNameChar = (ch: string): boolean => /[A-Za-z0-9._:-]/.test(ch);

  while (i < len) {
    const ch = content[i];
    if (ch !== '<') {
      i += 1;
      continue;
    }

    // Comment: <!-- ... -->
    if (content.startsWith('<!--', i)) {
      const endIdx = content.indexOf('-->', i + 4);
      if (endIdx === -1) {
        errors.push('Unclosed XML comment (missing "-->").');
        break;
      }
      i = endIdx + 3;
      continue;
    }

    // CDATA: <![CDATA[ ... ]]>
    if (content.startsWith('<![CDATA[', i)) {
      const endIdx = content.indexOf(']]>', i + 9);
      if (endIdx === -1) {
        errors.push('Unclosed CDATA section (missing "]]>").');
        break;
      }
      i = endIdx + 3;
      continue;
    }

    // Processing instruction / XML declaration: <? ... ?>
    if (content.startsWith('<?', i)) {
      const endIdx = content.indexOf('?>', i + 2);
      if (endIdx === -1) {
        errors.push('Unclosed XML processing instruction / declaration (missing "?>").');
        break;
      }
      i = endIdx + 2;
      continue;
    }

    // DOCTYPE / declaration: <! ... >
    if (content.startsWith('<!', i)) {
      let depth = 0;
      let j = i + 2;
      let inQuote: string | null = null;
      let closed = false;
      while (j < len) {
        const c = content[j];
        if (inQuote) {
          if (c === inQuote) inQuote = null;
        } else if (c === '"' || c === "'") {
          inQuote = c;
        } else if (c === '[') {
          depth += 1;
        } else if (c === ']') {
          depth = Math.max(0, depth - 1);
        } else if (c === '>' && depth === 0) {
          closed = true;
          i = j + 1;
          break;
        }
        j += 1;
      }
      if (!closed) {
        errors.push('Unclosed XML declaration (missing ">").');
        break;
      }
      continue;
    }

    // Closing tag: </tagName>
    if (content.startsWith('</', i)) {
      let j = i + 2;
      while (j < len && /\s/.test(content[j] ?? '')) j += 1;
      const nameStart = j;
      if (j < len && isNameStart(content[j] ?? '')) {
        j += 1;
        while (j < len && isNameChar(content[j] ?? '')) j += 1;
      }
      const tagName = content.slice(nameStart, j);
      if (!tagName) {
        errors.push(`Malformed closing XML tag at offset ${i}.`);
        break;
      }
      while (j < len && /\s/.test(content[j] ?? '')) j += 1;
      if (content[j] !== '>') {
        errors.push(`Expected ">" to close </${tagName}> at offset ${j}.`);
        break;
      }

      const expected = stack.pop();
      if (expected === undefined) {
        errors.push(`Unexpected closing tag </${tagName}> with no matching opening tag.`);
      } else if (expected !== tagName) {
        errors.push(`Mismatched closing tag </${tagName}>: expected </${expected}>.`);
      }
      i = j + 1;
      continue;
    }

    // Opening or self-closing tag: <tagName ...> or <tagName .../>
    let j = i + 1;
    if (j >= len || !isNameStart(content[j] ?? '')) {
      errors.push(`Unescaped "<" or invalid tag name at offset ${i}.`);
      i += 1;
      continue;
    }
    const nameStart = j;
    j += 1;
    while (j < len && isNameChar(content[j] ?? '')) j += 1;
    const tagName = content.slice(nameStart, j);

    // Parse attributes until '>' or '/>'
    let selfClosing = false;
    let tagClosed = false;
    while (j < len) {
      while (j < len && /\s/.test(content[j] ?? '')) j += 1;
      if (j >= len) break;

      if (content.startsWith('/>', j)) {
        selfClosing = true;
        tagClosed = true;
        j += 2;
        break;
      }
      if (content[j] === '>') {
        tagClosed = true;
        j += 1;
        break;
      }
      if (content[j] === '<') {
        errors.push(`Unexpected "<" inside opening tag <${tagName}> at offset ${j}.`);
        break;
      }

      // Attribute name
      const attrStart = j;
      if (!isNameStart(content[j] ?? '')) {
        errors.push(
          `Invalid attribute name character "${content[j]}" in <${tagName}> at offset ${j}.`,
        );
        break;
      }
      j += 1;
      while (j < len && isNameChar(content[j] ?? '')) j += 1;
      const attrName = content.slice(attrStart, j);

      while (j < len && /\s/.test(content[j] ?? '')) j += 1;
      if (content[j] !== '=') {
        errors.push(`Attribute "${attrName}" in <${tagName}> is missing "=" at offset ${j}.`);
        break;
      }
      j += 1;
      while (j < len && /\s/.test(content[j] ?? '')) j += 1;

      const quote = content[j];
      if (quote !== '"' && quote !== "'") {
        errors.push(
          `Attribute "${attrName}" in <${tagName}> must have a quoted value at offset ${j}.`,
        );
        break;
      }
      j += 1;
      let quoteClosed = false;
      while (j < len) {
        if (content[j] === '<') {
          errors.push(
            `Unescaped "<" inside attribute "${attrName}" of <${tagName}> at offset ${j}.`,
          );
        }
        if (content[j] === quote) {
          quoteClosed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (!quoteClosed) {
        errors.push(`Unclosed attribute quote for "${attrName}" in <${tagName}>.`);
        break;
      }
    }

    if (!tagClosed) {
      errors.push(`Unclosed opening tag <${tagName}>.`);
      break;
    }

    if (stack.length === 0) {
      rootElementCount += 1;
      if (!rootElementName) {
        rootElementName = tagName;
      }
    }

    if (tagName === 'jmeterTestPlan') hasJmeterTestPlan = true;
    if (tagName === 'TestPlan') hasTestPlan = true;
    if (tagName === 'hashTree') hasHashTree = true;

    if (!selfClosing) {
      stack.push(tagName);
    }

    i = j;
  }

  if (stack.length > 0) {
    errors.push(`Unclosed XML element(s): ${stack.map((t) => `<${t}>`).join(', ')}.`);
  }
  if (rootElementCount === 0) {
    errors.push('XML document contains no root element.');
  } else if (rootElementCount > 1) {
    errors.push('XML document contains multiple root elements.');
  }
  if (rootElementName !== 'jmeterTestPlan') {
    errors.push(
      `Expected root element <jmeterTestPlan>, found ${rootElementName ? `<${rootElementName}>` : 'none'}.`,
    );
  }
  if (!hasTestPlan) {
    errors.push('JMeter script is missing required <TestPlan> element.');
  }
  if (!hasHashTree) {
    errors.push('JMeter script is missing required <hashTree> element.');
  }

  return {
    valid: errors.length === 0,
    errors,
    hasJmeterTestPlan,
    hasTestPlan,
    hasHashTree,
  };
}

export interface K6SyntaxCheckResult {
  readonly valid: boolean;
  readonly errors: string[];
  readonly hasDefaultExport: boolean;
  readonly hasK6Import: boolean;
}

/**
 * Transforms top-level ESM import/export syntax into classic JS declarations
 * purely for static syntax compilation via `new vm.Script(...)` (NEVER executed).
 */
function transformEsmForStaticSyntaxCheck(source: string): string {
  let code = source.startsWith('\uFEFF') ? source.slice(1) : source;
  let defaultExportCounter = 0;

  // Replace side-effect imports: import 'mod';
  code = code.replace(/(^|[\r\n])\s*import\s+['"][^'"]+['"]\s*;?/g, '$1;');

  // Replace namespace imports: import * as ns from 'mod';
  code = code.replace(
    /(^|[\r\n])\s*import\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+['"][^'"]+['"]\s*;?/g,
    '$1const $2 = void 0;',
  );

  // Replace default + named imports: import def, { a, b as c } from 'mod';
  code = code.replace(
    /(^|[\r\n])\s*import\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*\{([\s\S]*?)\}\s*from\s+['"][^'"]+['"]\s*;?/g,
    (_m, lead: string, defName: string, named: string) => {
      const normalizedNamed = named.replace(/\bas\b/g, ':');
      return `${lead}const ${defName} = void 0; const {${normalizedNamed}} = {};`;
    },
  );

  // Replace named imports: import { a, b as c } from 'mod';
  code = code.replace(
    /(^|[\r\n])\s*import\s+\{([\s\S]*?)\}\s*from\s+['"][^'"]+['"]\s*;?/g,
    (_m, lead: string, named: string) => {
      const normalizedNamed = named.replace(/\bas\b/g, ':');
      return `${lead}const {${normalizedNamed}} = {};`;
    },
  );

  // Replace default imports: import http from 'k6/http';
  code = code.replace(
    /(^|[\r\n])\s*import\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+['"][^'"]+['"]\s*;?/g,
    '$1const $2 = void 0;',
  );

  // Replace `export default async function (` or `export default function (`
  code = code.replace(
    /(^|[\r\n])\s*export\s+default\s+(async\s+)?function\s*\(/g,
    (_m, lead: string, asyncKw?: string) => {
      defaultExportCounter += 1;
      return `${lead}${asyncKw ?? ''}function __ape_default_${defaultExportCounter}__(`;
    },
  );

  // Replace `export default async function name(` or `export default function name(`
  code = code.replace(
    /(^|[\r\n])\s*export\s+default\s+(async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g,
    '$1$2function $3(',
  );

  // Replace `export default <expr>`
  code = code.replace(/(^|[\r\n])\s*export\s+default\s+/g, (_m, lead: string) => {
    defaultExportCounter += 1;
    return `${lead}const __ape_default_${defaultExportCounter}__ = `;
  });

  // Replace `export { ... }` / `export { ... } from '...'`
  code = code.replace(
    /(^|[\r\n])\s*export\s+\{[\s\S]*?\}(?:\s*from\s+['"][^'"]+['"])?\s*;?/g,
    '$1;',
  );

  // Replace `export const/let/var/function/async function/class`
  code = code.replace(
    /(^|[\r\n])\s*export\s+(?=(?:const|let|var|async\s+function|function|class)\b)/g,
    '$1',
  );

  return code;
}

/**
 * Validates k6 JavaScript syntax WITHOUT executing any user code.
 * Compiles transformed ESM code with `new vm.Script(...)` (parse-only) and verifies
 * `export default` and k6 imports.
 */
export function validateK6ScriptSyntax(content: string): K6SyntaxCheckResult {
  const errors: string[] = [];
  const trimmed = content.trim();
  if (!trimmed) {
    return {
      valid: false,
      errors: ['k6 script is empty.'],
      hasDefaultExport: false,
      hasK6Import: false,
    };
  }

  const hasDefaultExport = /(?:^|[\r\n;])\s*export\s+default\b/.test(content);
  const hasK6Import =
    /import\s+[\s\S]*?from\s+['"]k6(?:\/[^'"]+)?['"]/.test(content) ||
    /import\s+['"]k6(?:\/[^'"]+)?['"]/.test(content);

  const transformed = transformEsmForStaticSyntaxCheck(content);
  try {
    // Parse/compile only — NEVER call runInContext/runInThisContext/runInNewContext!
    new vm.Script(transformed, { filename: 'k6-static-syntax-check.js' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(`JavaScript syntax error: ${msg}`);
  }

  if (!hasDefaultExport) {
    errors.push('k6 script is missing required "export default" VU entry function.');
  }

  return {
    valid: errors.length === 0,
    errors,
    hasDefaultExport,
    hasK6Import,
  };
}

function isSafePlaceholderValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed === '[REDACTED]') return true;
  if (/^\$\{[^}]+\}$/.test(trimmed)) return true;
  if (/^\{\{[^}]+\}\}$/.test(trimmed)) return true;
  if (/^__ENV\.[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) return true;
  if (/^process\.env(?:\.[A-Za-z_][A-Za-z0-9_]*|\[['"][^'"]+['"]\])$/.test(trimmed)) return true;
  return false;
}

function detectEngineSpecificSecrets(engine: AssetEngineType, content: string): string[] {
  const findings: string[] = [];

  if (engine === 'jmeter') {
    // Hardcoded JMX password properties (HTTPSampler.password, Authorization.password, AuthManager.password)
    const jmxPasswordRegex =
      /<stringProp\s+name="(?:HTTPSampler\.password|Authorization\.password|AuthManager\.password|password)"[^>]*>([^<]+)<\/stringProp>/gi;
    let m: RegExpExecArray | null;
    while ((m = jmxPasswordRegex.exec(content)) !== null) {
      const val = (m[1] ?? '').trim();
      if (val && !isSafePlaceholderValue(val)) {
        findings.push('jmx_hardcoded_password_property');
        break;
      }
    }

    // Hardcoded Authorization header value inside HeaderManager elements
    const jmxAuthHeaderRegex =
      /<stringProp\s+name="Header\.name"[^>]*>\s*Authorization\s*<\/stringProp>[\s\S]{0,400}?<stringProp\s+name="Header\.value"[^>]*>([^<]+)<\/stringProp>/gi;
    while ((m = jmxAuthHeaderRegex.exec(content)) !== null) {
      const val = (m[1] ?? '').trim();
      if (val && !isSafePlaceholderValue(val) && !/\$\{[^}]+\}/.test(val)) {
        findings.push('jmx_hardcoded_authorization_header');
        break;
      }
    }
  } else {
    // Hardcoded Authorization header literal in k6 JS
    const k6AuthHeaderRegex =
      /['"]?Authorization['"]?\s*:\s*['"](?:Bearer|Basic|Token)\s+([^'"${]+)['"]/gi;
    let m: RegExpExecArray | null;
    while ((m = k6AuthHeaderRegex.exec(content)) !== null) {
      const val = (m[1] ?? '').trim();
      if (val && !isSafePlaceholderValue(val)) {
        findings.push('k6_hardcoded_authorization_header');
        break;
      }
    }
  }

  return Array.from(new Set(findings));
}

function isWithinAllowedWorkspaceDir(effectivePath: string, workspaceRoot: string): boolean {
  // Reject any explicit '..' traversal segments before resolving
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(effectivePath)) {
    return false;
  }
  const resolvedTarget = path.resolve(effectivePath);
  const allowedDirs = [
    path.resolve(workspaceRoot, 'artifacts'),
    path.resolve(workspaceRoot, 'performance-tests'),
  ];
  for (const allowedDir of allowedDirs) {
    const rel = path.relative(allowedDir, resolvedTarget);
    if (
      rel &&
      rel !== '..' &&
      !rel.startsWith(`..${path.sep}`) &&
      !rel.startsWith('../') &&
      !path.isAbsolute(rel)
    ) {
      return true;
    }
  }
  return false;
}

function classifyDependencyPathSafety(
  rawPath: string,
  options?: { readonly isImported?: boolean; readonly workspaceRoot?: string },
): { safe: boolean; reason?: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { safe: true };
  }

  // Unwrap JMeter property default: ${__P(prop.name,default/path.csv)}
  let effectivePath = trimmed;
  let isApeCsvPropertyDefault = false;
  const jmeterPropMatch = /^\$\{__P\(([^,]+),\s*([^}]+)\)\}$/.exec(trimmed);
  if (jmeterPropMatch) {
    const propName = (jmeterPropMatch[1] ?? '').trim();
    effectivePath = (jmeterPropMatch[2] ?? '').trim();
    isApeCsvPropertyDefault = propName === 'ape.csv.file';
  } else if (/^\$\{[^}]+\}$/.test(trimmed)) {
    // Pure variable placeholder without concrete path
    return { safe: true };
  }

  if ([...effectivePath].some((ch) => ch.charCodeAt(0) <= 0x1f)) {
    return { safe: false, reason: 'Dependency path contains NUL or control characters.' };
  }

  // Reject file:// URI and UNC paths unconditionally
  if (/^file:\/\//i.test(effectivePath)) {
    return { safe: false, reason: 'file:// URI path is not permitted.' };
  }
  if (/^\\\\/.test(effectivePath)) {
    return { safe: false, reason: 'Absolute Windows/UNC filesystem path is not permitted.' };
  }

  const isWinAbs = /^[A-Za-z]:[\\/]/.test(effectivePath);
  const isPosixAbs = effectivePath.startsWith('/');
  if (isWinAbs || isPosixAbs) {
    if (
      !options?.isImported &&
      isApeCsvPropertyDefault &&
      options?.workspaceRoot &&
      isWithinAllowedWorkspaceDir(effectivePath, options.workspaceRoot)
    ) {
      return { safe: true };
    }
    return {
      safe: false,
      reason: isWinAbs
        ? 'Absolute Windows/UNC filesystem path is not permitted.'
        : 'Absolute POSIX filesystem path is not permitted.',
    };
  }

  // Normalize slashes and check for upward traversal escaping asset root
  const normalized = path.posix.normalize(effectivePath.replaceAll('\\', '/'));
  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    return { safe: false, reason: 'Relative path traverses outside asset root ("..").' };
  }

  return { safe: true };
}

function discoverScriptDependencies(
  engine: AssetEngineType,
  content: string,
  options?: { readonly isImported?: boolean; readonly workspaceRoot?: string },
): DiscoveredScriptDependency[] {
  const discovered: DiscoveredScriptDependency[] = [];
  const seen = new Set<string>();

  const pushDep = (rawPath: string, kind: DiscoveredScriptDependency['kind']): void => {
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    const key = `${kind}:${trimmed}`;
    if (seen.has(key)) return;
    seen.add(key);
    const safety = classifyDependencyPathSafety(trimmed, options);
    discovered.push({
      path: trimmed,
      kind,
      safe: safety.safe,
      ...(safety.reason ? { reason: safety.reason } : {}),
    });
  };

  if (engine === 'jmeter') {
    // <CSVDataSet> filename
    const csvBlockRegex = /<CSVDataSet\b[\s\S]*?<\/CSVDataSet>/gi;
    let block: RegExpExecArray | null;
    while ((block = csvBlockRegex.exec(content)) !== null) {
      const fnMatch = /<stringProp\s+name="filename"[^>]*>([^<]+)<\/stringProp>/i.exec(block[0]);
      if (fnMatch?.[1]) {
        pushDep(fnMatch[1], 'csv');
      }
    }

    // <IncludeController> includepath
    const includeRegex =
      /<stringProp\s+name="IncludeController\.includepath"[^>]*>([^<]+)<\/stringProp>/gi;
    let inc: RegExpExecArray | null;
    while ((inc = includeRegex.exec(content)) !== null) {
      if (inc[1]) {
        pushDep(inc[1], 'include');
      }
    }

    // <FileToSend> / HTTPFileArg File.path
    const fileArgRegex = /<stringProp\s+name="File\.path"[^>]*>([^<]+)<\/stringProp>/gi;
    let fa: RegExpExecArray | null;
    while ((fa = fileArgRegex.exec(content)) !== null) {
      if (fa[1]) {
        pushDep(fa[1], 'other');
      }
    }
  } else {
    // k6 open('...') calls
    const openRegex = /\bopen\s*\(\s*['"`]([^'"`]+)['"`]/g;
    let m: RegExpExecArray | null;
    while ((m = openRegex.exec(content)) !== null) {
      if (m[1]) {
        pushDep(m[1], 'open');
      }
    }

    // k6 relative ESM imports: import ... from './...' or '../...' or import './...'
    const relImportRegex =
      /\bimport\s+(?:[\s\S]*?\s+from\s+)?['"](\.\.?\/[^'"]+|\/[^'"]+|[A-Za-z]:\\[^'"]+)['"]/g;
    while ((m = relImportRegex.exec(content)) !== null) {
      if (m[1]) {
        pushDep(m[1], 'import');
      }
    }
  }

  return discovered;
}

function detectExternalPlugins(engine: AssetEngineType, content: string): string[] {
  const plugins = new Set<string>();
  if (engine === 'jmeter') {
    const jmxPluginPatterns: Array<{ name: string; regex: RegExp }> = [
      { name: 'kg.apc.jmeter', regex: /\bkg\.apc\.jmeter\.[A-Za-z0-9_.]+/g },
      { name: 'com.blazemeter', regex: /\bcom\.blazemeter\.[A-Za-z0-9_.]+/g },
      { name: 'bzm-plugin', regex: /\bbzm-[A-Za-z0-9_-]+/gi },
      { name: 'jp@gc', regex: /jp@gc/gi },
      { name: 'com.ubikingenierie', regex: /\bcom\.ubikingenierie\.[A-Za-z0-9_.]+/g },
    ];
    for (const pat of jmxPluginPatterns) {
      let m: RegExpExecArray | null;
      pat.regex.lastIndex = 0;
      while ((m = pat.regex.exec(content)) !== null) {
        if (m[0]) plugins.add(m[0]);
      }
    }
  } else {
    const xk6Regex = /['"](k6\/x\/[A-Za-z0-9_/-]+)['"]/g;
    let m: RegExpExecArray | null;
    while ((m = xk6Regex.exec(content)) !== null) {
      if (m[1]) plugins.add(m[1]);
    }
  }
  return Array.from(plugins).sort();
}

const IGNORED_XML_NAMESPACE_HOSTS = new Set([
  'www.w3.org',
  'w3.org',
  'jakarta.apache.org',
  'jmeter.apache.org',
  'xml.org',
  'schemas.xmlsoap.org',
]);

function unwrapJmeterPropDefault(val: string): string {
  const trimmed = val.trim();
  const propMatch = /^\$\{__P\([^,]+,\s*([^}]+)\)\}$/.exec(trimmed);
  if (propMatch?.[1]) {
    return propMatch[1].trim();
  }
  return trimmed;
}

function extractTargetUrls(engine: AssetEngineType, content: string): string[] {
  const urls = new Set<string>();

  const tryAddUrl = (candidate: string): void => {
    const cleaned = candidate.trim().replace(/[),;'"`]+$/, '');
    if (!cleaned || cleaned.includes('${') || cleaned.includes('{{')) return;
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      if (IGNORED_XML_NAMESPACE_HOSTS.has(parsed.hostname.toLowerCase())) return;
      urls.add(parsed.toString());
    } catch {
      // ignore malformed URL fragments
    }
  };

  if (engine === 'jmeter') {
    // Extract from HTTPSamplerProxy and ConfigTestElement blocks
    const samplerRegex =
      /<(?:HTTPSamplerProxy|ConfigTestElement)\b[\s\S]*?<\/(?:HTTPSamplerProxy|ConfigTestElement)>/gi;
    let block: RegExpExecArray | null;
    while ((block = samplerRegex.exec(content)) !== null) {
      const text = block[0];
      const protoRaw =
        /<stringProp\s+name="HTTPSampler\.protocol"[^>]*>([^<]*)<\/stringProp>/i.exec(text)?.[1] ??
        '';
      const domainRaw =
        /<stringProp\s+name="HTTPSampler\.domain"[^>]*>([^<]*)<\/stringProp>/i.exec(text)?.[1] ??
        '';
      const portRaw =
        /<stringProp\s+name="HTTPSampler\.port"[^>]*>([^<]*)<\/stringProp>/i.exec(text)?.[1] ?? '';
      const pathRaw =
        /<stringProp\s+name="HTTPSampler\.path"[^>]*>([^<]*)<\/stringProp>/i.exec(text)?.[1] ?? '';

      const domain = unwrapJmeterPropDefault(domainRaw);
      if (domain && !domain.includes('${')) {
        const proto = unwrapJmeterPropDefault(protoRaw) || 'http';
        const port = unwrapJmeterPropDefault(portRaw);
        const urlPath = unwrapJmeterPropDefault(pathRaw);
        if (!proto.includes('${') && !port.includes('${')) {
          const safePath = urlPath.includes('${')
            ? ''
            : urlPath.startsWith('/') || urlPath === ''
              ? urlPath
              : `/${urlPath}`;
          const portSegment = port && /^\d+$/.test(port) ? `:${port}` : '';
          tryAddUrl(`${proto}://${domain}${portSegment}${safePath}`);
        }
      }
    }

    // Literal http(s):// URLs inside stringProp values
    const literalUrlRegex = /https?:\/\/[^\s"'<>`${}]+/gi;
    let m: RegExpExecArray | null;
    while ((m = literalUrlRegex.exec(content)) !== null) {
      if (m[0]) tryAddUrl(m[0]);
    }
  } else {
    // k6: ignore remote module import lines when extracting target URLs
    const withoutRemoteImports = content.replace(
      /import\s+[^;]*from\s+['"]https?:\/\/[^'"]+['"]\s*;?/g,
      '',
    );
    const literalUrlRegex = /https?:\/\/[^\s"'<>`${}]+/gi;
    let m: RegExpExecArray | null;
    while ((m = literalUrlRegex.exec(withoutRemoteImports)) !== null) {
      if (m[0]) tryAddUrl(m[0]);
    }
  }

  return Array.from(urls).sort();
}

export interface ScriptInspectionOptions {
  /** Whether the script originates from external user import (default false). */
  readonly isImported?: boolean;
  /** Optional PolicyEngine to evaluate discovered target URLs against allowlist & SSRF rules. */
  readonly policyEngine?: PolicyEngine;
  /** Extra allowed domains for policy target URL inspection. */
  readonly extraAllowedDomains?: readonly string[];
  /**
   * Optional workspace root used to validate workspace-contained APE-generated
   * `${__P(ape.csv.file,...)}` defaults under `<workspaceRoot>/artifacts/` or
   * `<workspaceRoot>/performance-tests/`. Ignored for user-imported scripts.
   */
  readonly workspaceRoot?: string;
}

/**
 * Deep static security, syntax, dependency, plugin, target-URL, and secret-hygiene
 * inspection for JMeter JMX and k6 JS performance scripts.
 *
 * ZERO execution of user code. Single source of truth used by both
 * `PerformanceAssetImporter` and `PerformanceAssetRegistry`.
 */
export function inspectPerformanceScript(
  engine: AssetEngineType,
  content: string,
  options: ScriptInspectionOptions = {},
): ScriptInspectionReport {
  const issues: ScriptInspectionIssue[] = [];
  const riskReasons: string[] = [];
  let riskLevel: AssetRiskLevel = options.isImported ? 'medium' : 'low';

  if (options.isImported) {
    riskReasons.push(
      'User-imported script requires explicit operator import approval before execution.',
    );
  }

  // 1. Embedded secret detection
  const rawSecrets = Array.from(
    new Set([
      ...detectRawSecretsInText(content),
      ...detectUnredactedSecrets(content),
      ...detectEngineSpecificSecrets(engine, content),
    ]),
  );
  if (rawSecrets.length > 0) {
    issues.push({
      code: 'RAW_SECRET_DETECTED',
      severity: 'error',
      message: `Embedded secret material detected in ${engine} script: ${rawSecrets.join(', ')}`,
    });
    riskLevel = maxRiskLevel(riskLevel, 'critical');
    riskReasons.push(`Embedded raw secrets detected (${rawSecrets.join(', ')}).`);
  }

  // 2. Deep syntax validation (ZERO execution)
  let syntaxValid = true;
  const syntaxErrors: string[] = [];

  if (engine === 'jmeter') {
    const xmlResult = validateJmxXmlSyntax(content);
    if (!xmlResult.valid) {
      syntaxValid = false;
      syntaxErrors.push(...xmlResult.errors);
      issues.push({
        code: xmlResult.hasJmeterTestPlan ? 'JMX_SYNTAX_ERROR' : 'INVALID_JMX_STRUCTURE',
        severity: 'error',
        message: `JMeter XML validation failed: ${xmlResult.errors.join(' ')}`,
      });
      riskLevel = maxRiskLevel(riskLevel, 'critical');
      riskReasons.push('JMeter JMX XML syntax or structure validation failed.');
    }

    // XXE / XML entity injection
    if (/<!ENTITY\b/i.test(content)) {
      issues.push({
        code: 'JMX_XML_ENTITY_INJECTION',
        severity: 'error',
        message: 'XML <!ENTITY> declarations (potential XXE) are prohibited in JMX assets.',
      });
      riskLevel = maxRiskLevel(riskLevel, 'critical');
      riskReasons.push('XML ENTITY declaration detected (XXE risk).');
    }

    // Dangerous JMX constructs
    const criticalJmxPatterns: Array<{ code: string; regex: RegExp; message: string }> = [
      {
        code: 'JMX_OS_PROCESS_SAMPLER',
        regex: /<SystemSampler\b|OSProcessSampler/i,
        message: 'OS Process Sampler (SystemSampler) is prohibited in reusable JMX assets.',
      },
      {
        code: 'JMX_SHELL_EXEC',
        regex: /Runtime\.getRuntime\(\)\.exec|ProcessBuilder\b/i,
        message:
          'Arbitrary shell execution (Runtime.exec / ProcessBuilder) is prohibited in JMX assets.',
      },
    ];
    for (const pat of criticalJmxPatterns) {
      if (pat.regex.test(content)) {
        issues.push({ code: pat.code, severity: 'error', message: pat.message });
        riskLevel = maxRiskLevel(riskLevel, 'critical');
        riskReasons.push(pat.message);
      }
    }

    // BeanShell (blocked error, high risk)
    if (/BeanShellSampler|BeanShellPreProcessor|BeanShellPostProcessor/i.test(content)) {
      const msg = 'BeanShell scripting elements are blocked by security inspection.';
      issues.push({ code: 'JMX_BEANSHELL_EXEC', severity: 'error', message: msg });
      riskLevel = maxRiskLevel(riskLevel, 'high');
      riskReasons.push(msg);
    }

    // JSR223 scripting (high-risk warning requiring operator review)
    if (/JSR223Sampler|JSR223PreProcessor|JSR223PostProcessor/i.test(content)) {
      const msg =
        'JSR223 scripting element detected; requires careful operator security review before approval.';
      issues.push({ code: 'JMX_JSR223_SCRIPTING', severity: 'warning', message: msg });
      riskLevel = maxRiskLevel(riskLevel, 'high');
      riskReasons.push('JSR223 dynamic scripting element present.');
    }
  } else {
    const k6Result = validateK6ScriptSyntax(content);
    if (!k6Result.valid) {
      syntaxValid = false;
      syntaxErrors.push(...k6Result.errors);
      issues.push({
        code: k6Result.hasDefaultExport ? 'K6_SYNTAX_ERROR' : 'K6_MISSING_DEFAULT_EXPORT',
        severity: 'error',
        message: `k6 JavaScript validation failed: ${k6Result.errors.join(' ')}`,
      });
      riskLevel = maxRiskLevel(riskLevel, 'critical');
      riskReasons.push('k6 JavaScript syntax or export structure validation failed.');
    }
    if (!k6Result.hasK6Import) {
      issues.push({
        code: 'K6_MISSING_K6_IMPORT',
        severity: 'warning',
        message: 'k6 script does not contain a recognized "k6" or "k6/http" import.',
      });
    }

    const criticalK6Patterns: Array<{ code: string; regex: RegExp; message: string }> = [
      {
        code: 'K6_DYNAMIC_EVAL',
        regex: /\beval\s*\(|\bnew\s+Function\s*\(|\bFunction\s*\(/,
        message: 'Dynamic code evaluation (eval / Function) is prohibited in k6 assets.',
      },
      {
        code: 'K6_UNTRUSTED_REMOTE_IMPORT',
        regex: /import\s+[^;]*from\s+['"]https?:\/\//,
        message: 'Untrusted remote HTTP(S) module imports are prohibited in reusable k6 assets.',
      },
      {
        code: 'K6_SENSITIVE_FILE_ACCESS',
        regex: /\bopen\s*\(\s*['"`](?:\/etc\/|\/proc\/|C:\\Windows|\.\.\/)/i,
        message:
          'Sensitive or path-traversing filesystem access via open() is prohibited in k6 assets.',
      },
      {
        code: 'K6_CHILD_PROCESS',
        regex: /child_process|k6\/x\/exec|exec\.command\s*\(/i,
        message: 'Arbitrary shell/process execution extensions are prohibited in k6 assets.',
      },
    ];
    for (const pat of criticalK6Patterns) {
      if (pat.regex.test(content)) {
        issues.push({ code: pat.code, severity: 'error', message: pat.message });
        riskLevel = maxRiskLevel(riskLevel, 'critical');
        riskReasons.push(pat.message);
      }
    }
  }

  // 3. Dependency discovery & path containment
  const discoveredDependencies = discoverScriptDependencies(engine, content, {
    ...(options.isImported !== undefined ? { isImported: options.isImported } : {}),
    ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
  });
  const unsafePathReferences = discoveredDependencies.filter((d) => !d.safe).map((d) => d.path);

  if (unsafePathReferences.length > 0) {
    issues.push({
      code: 'UNSAFE_DEPENDENCY_PATH',
      severity: 'error',
      message: `Unsafe or path-traversing file references detected: ${unsafePathReferences.join(', ')}`,
    });
    riskLevel = maxRiskLevel(riskLevel, 'critical');
    riskReasons.push(
      `Unsafe/traversing file dependency references detected (${unsafePathReferences.join(', ')}).`,
    );
  } else if (options.isImported && discoveredDependencies.length > 0) {
    issues.push({
      code: 'EXTERNAL_DEPENDENCIES_DETECTED',
      severity: 'warning',
      message: `Imported script references ${discoveredDependencies.length} external file dependency(ies) requiring review: ${discoveredDependencies.map((d) => d.path).join(', ')}`,
    });
    riskLevel = maxRiskLevel(riskLevel, 'high');
    riskReasons.push('External file dependencies require review before execution.');
  }

  // 4. External plugin / xk6 extension detection
  const detectedPlugins = detectExternalPlugins(engine, content);
  const nonExecPlugins = detectedPlugins.filter((p) => p !== 'k6/x/exec');
  if (nonExecPlugins.length > 0) {
    issues.push({
      code: engine === 'jmeter' ? 'JMX_EXTERNAL_PLUGIN_DETECTED' : 'K6_XK6_EXTENSION_DETECTED',
      severity: 'warning',
      message: `External ${engine} plugin(s)/extension(s) detected: ${nonExecPlugins.join(', ')}`,
    });
    riskLevel = maxRiskLevel(riskLevel, 'high');
    riskReasons.push(`External plugins/extensions detected (${nonExecPlugins.join(', ')}).`);
  }

  // 5. Target URL extraction & optional PolicyEngine inspection
  const discoveredTargetUrls = extractTargetUrls(engine, content);
  for (const url of discoveredTargetUrls) {
    try {
      const parsed = new URL(url);
      if (parsed.username || parsed.password) {
        issues.push({
          code: 'SSRF_TARGET_URL_BLOCKED',
          severity: 'error',
          message: `Embedded credentials in target URL are prohibited.`,
        });
        riskLevel = maxRiskLevel(riskLevel, 'critical');
        riskReasons.push('Target URL contains embedded credentials.');
        continue;
      }
      if (isCloudMetadataHost(parsed.hostname) || isLinkLocalAddress(parsed.hostname)) {
        issues.push({
          code: 'SSRF_TARGET_URL_BLOCKED',
          severity: 'error',
          message: `SSRF protection blocked cloud metadata or link-local target URL "${url}".`,
        });
        riskLevel = maxRiskLevel(riskLevel, 'critical');
        riskReasons.push(`SSRF-unsafe metadata/link-local target URL "${url}".`);
        continue;
      }
    } catch {
      // already filtered
    }

    if (options.policyEngine) {
      const cfg = options.policyEngine.getConfig();
      const candidates = [...cfg.allowedDomains, ...(options.extraAllowedDomains ?? [])];
      const safety = validateTargetUrlSafety(url, candidates, cfg.allowedPorts);
      if (!safety.allowed) {
        if (safety.blockedBySsrf) {
          issues.push({
            code: 'SSRF_TARGET_URL_BLOCKED',
            severity: 'error',
            message: safety.reason ?? `SSRF protection blocked target URL "${url}".`,
          });
          riskLevel = maxRiskLevel(riskLevel, 'critical');
          riskReasons.push(safety.reason ?? `SSRF-unsafe target URL "${url}".`);
        } else {
          issues.push({
            code: 'UNALLOWLISTED_TARGET_DOMAIN',
            severity: 'warning',
            message:
              safety.reason ??
              `Discovered target URL "${url}" is not in the authorized domain allowlist.`,
          });
          riskLevel = maxRiskLevel(riskLevel, 'high');
          riskReasons.push(`Unallowlisted target domain in "${url}".`);
        }
      }
    }
  }

  const passed = !issues.some((i) => i.severity === 'error');
  const requiresImportApproval = Boolean(options.isImported);

  return ScriptInspectionReportSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    engine,
    passed,
    inspectedAt: new Date().toISOString(),
    sha256: sha256(content),
    issues,
    syntaxValid,
    syntaxErrors,
    discoveredDependencies,
    detectedPlugins,
    discoveredTargetUrls,
    unsafePathReferences,
    riskLevel,
    riskReasons: Array.from(new Set(riskReasons)),
    requiresImportApproval,
  });
}

export interface InspectScriptFileOptions {
  readonly engine?: AssetEngineType;
  readonly allowedBaseDir?: string;
  readonly maxFileSizeBytes?: number;
  readonly policyEngine?: PolicyEngine;
  readonly extraAllowedDomains?: readonly string[];
  readonly isImported?: boolean;
}

export interface InspectScriptFileResult {
  readonly filePath: string;
  readonly fileName: string;
  readonly engine: AssetEngineType;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly content: string;
  readonly inspection: ScriptInspectionReport;
}

export interface ImportScriptFileRequest {
  readonly filePath: string;
  readonly assetId: string;
  readonly applicationId: string;
  readonly name: string;
  readonly description?: string;
  readonly version: string;
  readonly tags?: string[];
  readonly createdBy?: string;
  readonly engine?: AssetEngineType;
  readonly defaultEnvironment?: string;
  readonly environments: Readonly<Record<string, AssetEnvironmentTarget>>;
  readonly allowedBaseDir?: string;
  readonly maxFileSizeBytes?: number;
  readonly extraAllowedDomains?: readonly string[];
  /**
   * When true, non-secret critical violations register the asset in `BLOCKED` status
   * instead of throwing. Raw secrets are ALWAYS rejected and never persisted.
   */
  readonly registerBlockedOnFailure?: boolean;
}

export interface ImportScriptFileResult {
  readonly asset: LoadedPerformanceAsset;
  readonly inspection: ScriptInspectionReport;
  readonly blocked: boolean;
}

export interface ApproveAssetImportOptions {
  readonly approvedBy: string;
  readonly reason?: string;
  /** Transition directly to ACTIVE after validation if true (default false -> VALIDATED). */
  readonly activate?: boolean;
  readonly extraAllowedDomains?: readonly string[];
}

export interface PerformanceAssetImporterOptions {
  readonly workspaceRoot: string;
  readonly registry: PerformanceAssetRegistry;
  readonly policyEngine?: PolicyEngine;
  readonly maxFileSizeBytes?: number;
}

/**
 * Security-first Performance Script Importer & Inspector.
 *
 * Inspects user-created JMeter (`.jmx`) and k6 (`.k6.js` / `.js` / `.mjs`) scripts
 * without ever executing them, enforces secret hygiene, path containment, plugin/construct
 * detection, and registers imported assets in `IMPORTED` status requiring explicit operator
 * approval prior to first execution.
 */
export class PerformanceAssetImporter {
  private readonly workspaceRoot: string;
  private readonly registry: PerformanceAssetRegistry;
  private readonly policyEngine?: PolicyEngine;
  private readonly maxFileSizeBytes: number;

  public constructor(options: PerformanceAssetImporterOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.registry = options.registry;
    if (options.policyEngine) {
      this.policyEngine = options.policyEngine;
    }
    this.maxFileSizeBytes = options.maxFileSizeBytes ?? DEFAULT_MAX_SCRIPT_SIZE_BYTES;
  }

  private resolveSafeScriptPath(filePath: string, allowedBaseDir?: string): string {
    if (!filePath || filePath.includes('\0')) {
      throw new ValidationError('Script file path is empty or contains NUL bytes.');
    }
    if (allowedBaseDir) {
      const baseResolved = path.resolve(allowedBaseDir);
      const rel = path.isAbsolute(filePath)
        ? path.relative(baseResolved, path.resolve(filePath))
        : filePath;
      return ensureSafeSubpath(baseResolved, rel);
    }
    return path.isAbsolute(filePath)
      ? path.resolve(filePath)
      : path.resolve(this.workspaceRoot, filePath);
  }

  public async inspectScriptFile(
    filePath: string,
    options: InspectScriptFileOptions = {},
  ): Promise<InspectScriptFileResult> {
    const resolvedPath = this.resolveSafeScriptPath(filePath, options.allowedBaseDir);
    const engine = options.engine ?? detectPerformanceScriptEngine(resolvedPath);
    const fileName = path.basename(resolvedPath);

    let fileStats;
    try {
      fileStats = await stat(resolvedPath);
    } catch (err) {
      throw new ValidationError(
        `Performance script file not found: "${resolvedPath}"`,
        {
          filePath: resolvedPath,
        },
        err,
      );
    }

    if (!fileStats.isFile()) {
      throw new ValidationError(`Path "${resolvedPath}" is not a regular file.`, {
        filePath: resolvedPath,
      });
    }

    const maxBytes = options.maxFileSizeBytes ?? this.maxFileSizeBytes;
    if (fileStats.size > maxBytes) {
      throw new ValidationError(
        `Performance script "${fileName}" (${fileStats.size} bytes) exceeds maximum allowed size (${maxBytes} bytes).`,
        { filePath: resolvedPath, sizeBytes: fileStats.size, maxBytes },
      );
    }

    const buffer = await readFile(resolvedPath);
    if (buffer.includes(0)) {
      throw new ValidationError(
        `Refused to inspect binary file "${fileName}" (contains NUL bytes).`,
        { filePath: resolvedPath },
      );
    }

    const content = buffer.toString('utf8');
    const digest = sha256(content);
    const effectivePolicy = options.policyEngine ?? this.policyEngine;

    const inspection = inspectPerformanceScript(engine, content, {
      isImported: options.isImported ?? true,
      ...(effectivePolicy ? { policyEngine: effectivePolicy } : {}),
      ...(options.extraAllowedDomains ? { extraAllowedDomains: options.extraAllowedDomains } : {}),
    });

    return {
      filePath: resolvedPath,
      fileName,
      engine,
      sizeBytes: fileStats.size,
      sha256: digest,
      content,
      inspection,
    };
  }

  public async importScriptFile(request: ImportScriptFileRequest): Promise<ImportScriptFileResult> {
    const inspected = await this.inspectScriptFile(request.filePath, {
      ...(request.engine ? { engine: request.engine } : {}),
      ...(request.allowedBaseDir ? { allowedBaseDir: request.allowedBaseDir } : {}),
      ...(request.maxFileSizeBytes ? { maxFileSizeBytes: request.maxFileSizeBytes } : {}),
      ...(request.extraAllowedDomains ? { extraAllowedDomains: request.extraAllowedDomains } : {}),
      isImported: true,
    });

    const { inspection, fileName, engine, content } = inspected;
    const hasRawSecrets = inspection.issues.some((i) => i.code === 'RAW_SECRET_DETECTED');
    if (hasRawSecrets) {
      const secretMsg = inspection.issues
        .filter((i) => i.code === 'RAW_SECRET_DETECTED')
        .map((i) => i.message)
        .join('; ');
      throw new ValidationError(
        `UNREDACTED_SECRET_PERSISTENCE_BLOCKED: Refused to import script "${fileName}" containing embedded secrets: ${secretMsg}`,
        { fileName, engine, riskLevel: inspection.riskLevel },
      );
    }

    const hasBlockingErrors = !inspection.passed || inspection.riskLevel === 'critical';
    if (hasBlockingErrors && !request.registerBlockedOnFailure) {
      const errorMessages = inspection.issues
        .filter((i) => i.severity === 'error')
        .map((i) => `[${i.code}] ${i.message}`)
        .join('; ');

      const isSecurityPolicyBlock = inspection.issues.some(
        (i) =>
          i.code === 'JMX_OS_PROCESS_SAMPLER' ||
          i.code === 'JMX_SHELL_EXEC' ||
          i.code === 'JMX_BEANSHELL_EXEC' ||
          i.code === 'JMX_XML_ENTITY_INJECTION' ||
          i.code === 'K6_CHILD_PROCESS' ||
          i.code === 'K6_DYNAMIC_EVAL' ||
          i.code === 'K6_UNTRUSTED_REMOTE_IMPORT' ||
          i.code === 'K6_SENSITIVE_FILE_ACCESS' ||
          i.code === 'SSRF_TARGET_URL_BLOCKED',
      );

      if (isSecurityPolicyBlock) {
        throw new PolicyViolationError({
          rule: 'script_import_security_blocked',
          message: `Refused to import script "${fileName}": ${errorMessages}`,
          details: {
            fileName,
            engine,
            riskLevel: inspection.riskLevel,
            issues: inspection.issues,
          },
        });
      }

      throw new ValidationError(
        `Refused to import script "${fileName}" due to validation errors: ${errorMessages}`,
        {
          fileName,
          engine,
          riskLevel: inspection.riskLevel,
          syntaxErrors: inspection.syntaxErrors,
          unsafePathReferences: inspection.unsafePathReferences,
        },
      );
    }

    const now = new Date().toISOString();
    const importMetadata = AssetImportMetadataSchema.parse({
      importedFromFileName: fileName,
      importedAt: now,
      importApproved: false,
      riskLevel: inspection.riskLevel,
      detectedPlugins: inspection.detectedPlugins,
      discoveredTargetUrls: inspection.discoveredTargetUrls,
      discoveredDependencies: inspection.discoveredDependencies,
    });

    const asset = await this.registry.registerAsset({
      assetId: request.assetId,
      applicationId: request.applicationId,
      name: request.name,
      description:
        request.description ??
        `Imported ${engine} performance test script from "${fileName}" (requires operator import approval)`,
      version: request.version,
      status: hasBlockingErrors ? 'BLOCKED' : 'IMPORTED',
      tags: Array.from(new Set([...(request.tags ?? []), 'user-imported', engine])),
      ...(request.createdBy ? { createdBy: request.createdBy } : {}),
      source: 'imported',
      origin: 'user-imported',
      trusted: false,
      explicitInspectionApproved: false,
      requiresApproval: true,
      riskLevel: inspection.riskLevel,
      importMetadata,
      scripts: [{ engine, fileName, content }],
      ...(request.defaultEnvironment ? { defaultEnvironment: request.defaultEnvironment } : {}),
      environments: request.environments,
      ...(this.policyEngine ? { policyEngine: this.policyEngine } : {}),
      ...(request.extraAllowedDomains ? { extraAllowedDomains: request.extraAllowedDomains } : {}),
    });

    return {
      asset,
      inspection,
      blocked: hasBlockingErrors,
    };
  }

  public async approveImport(
    assetId: string,
    version: string,
    options: ApproveAssetImportOptions,
  ): Promise<LoadedPerformanceAsset> {
    return this.registry.approveAssetImport(assetId, version, {
      ...options,
      ...(this.policyEngine ? { policyEngine: this.policyEngine } : {}),
    });
  }
}
