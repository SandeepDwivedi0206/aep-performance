import { ParsedIntentSchema, ValidationError, type ParsedIntent } from '@ape/shared';
import { AgentCommandRegistry, type CommandFlags } from './command-registry.js';

interface TokenizeResult {
  readonly tokens: string[];
}

/**
 * Tokenizes shell-style slash command input while preserving single- and double-quoted arguments.
 */
export function tokenizeCommandInput(input: string): TokenizeResult {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let hasToken = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === undefined) {
      continue;
    }

    if (escaped) {
      current += ch;
      escaped = false;
      hasToken = true;
      continue;
    }

    if (ch === '\\' && quote !== "'") {
      escaped = true;
      hasToken = true;
      continue;
    }

    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (quote !== null) {
    throw new ValidationError(`Unterminated ${quote} quote in command input`);
  }

  if (hasToken) {
    tokens.push(current);
  }

  return { tokens };
}

interface ExtractedEntities {
  readonly url?: string;
  readonly vus?: string;
  readonly duration?: string;
  readonly appId?: string;
  readonly profile?: string;
  readonly engine?: 'jmeter' | 'k6';
  readonly environment?: string;
  readonly assetId?: string;
  readonly runId?: string;
  readonly scriptPath?: string;
  readonly importAppId?: string;
}

const ASSET_STOP_WORDS = new Set([
  'a',
  'an',
  'the',
  'all',
  'my',
  'saved',
  'reusable',
  'registered',
  'performance',
  'test',
  'asset',
  'assets',
  'run',
  'runs',
  'report',
  'reports',
  'version',
  'versions',
  'using',
  'with',
  'via',
  'for',
  'against',
  'in',
  'on',
  'from',
  'to',
  'of',
  'and',
  'jmeter',
  'jmx',
  'k6',
  'smoke',
  'load',
  'stress',
  'spike',
  'endurance',
  'custom',
  'profile',
  'script',
]);

function extractNaturalLanguageEntities(input: string): ExtractedEntities {
  const urlMatch = /https?:\/\/[^\s"'<>]+/i.exec(input);
  const url = urlMatch?.[0]?.replace(/[.,;!?)]+$/, '');

  const vuMatch = /\b(\d+)\s*(?:vus?|virtual\s+users?|concurrent\s+users?|users?)\b/i.exec(input);
  const vus = vuMatch?.[1];

  const durationMatch =
    /\b(?:for|duration(?:\s+of)?)\s+(\d+)\s*(ms|s|sec|secs|seconds|m|min|mins|minutes|h|hr|hrs|hours)\b/i.exec(
      input,
    );
  let duration: string | undefined;
  if (durationMatch?.[1] && durationMatch[2]) {
    const unitRaw = durationMatch[2].toLowerCase();
    const normalizedUnit = unitRaw.startsWith('ms')
      ? 'ms'
      : unitRaw.startsWith('s')
        ? 's'
        : unitRaw.startsWith('m')
          ? 'm'
          : 'h';
    duration = `${durationMatch[1]}${normalizedUnit}`;
  }

  const appMatch =
    /\b(?:app|application)\s+(?:id\s+)?(?!(?:and|for|on|to|with|in|at|from|of|this|the)\b)([a-zA-Z0-9][a-zA-Z0-9._-]{1,63})\b/i.exec(
      input,
    );
  const appId = appMatch?.[1];

  const workloadProfileMatch = /\b(smoke|load|stress|spike|endurance|custom)\s+profile\b/i.exec(
    input,
  );
  const profileMatch =
    /\b(?:profile|credential(?:\s+profile)?)\s+([a-zA-Z0-9][a-zA-Z0-9._-]{1,63})\b/i.exec(input);
  const profile = workloadProfileMatch?.[1]?.toLowerCase() ?? profileMatch?.[1];

  const engineMatch = /\b(jmeter|jmx|k6)\b/i.exec(input);
  const engineRaw = engineMatch?.[1]?.toLowerCase();
  const engine: 'jmeter' | 'k6' | undefined =
    engineRaw === 'k6'
      ? 'k6'
      : engineRaw === 'jmeter' || engineRaw === 'jmx'
        ? 'jmeter'
        : undefined;

  const envMatch =
    /\b(?:against|in|on)\s+(?:the\s+)?(?:environment\s+)?([a-zA-Z0-9][a-zA-Z0-9._-]{1,63})(?:\s+env(?:ironment)?)?\b/i.exec(
      input,
    );
  const envCandidate = envMatch?.[1];
  const environment =
    envCandidate && !ASSET_STOP_WORDS.has(envCandidate.toLowerCase()) ? envCandidate : undefined;

  const runIdMatch = /\b(run-[a-zA-Z0-9._-]+)\b/i.exec(input);
  const runId = runIdMatch?.[1];

  const scriptPathMatch =
    /(?:"([^"]+\.(?:jmx|k6\.js|js|mjs))"|'([^']+\.(?:jmx|k6\.js|js|mjs))'|([^\s"'<>]+\.(?:jmx|k6\.js|js|mjs)))/i.exec(
      input,
    );
  const scriptPath = scriptPathMatch?.[1] ?? scriptPathMatch?.[2] ?? scriptPathMatch?.[3];

  const assetAfterKeyword = /\basset\s+(?:id\s+)?([a-zA-Z0-9][a-zA-Z0-9._-]{1,63})\b/i.exec(
    input,
  )?.[1];
  const assetInRunPhrase =
    /\b(?:run|execute)\s+(?:the\s+)?([a-zA-Z0-9][a-zA-Z0-9._-]{1,63})\s+(?:using|with)\s+(?:the\s+)?(?:jmeter|k6)\b/i.exec(
      input,
    )?.[1];
  const assetInForPhrase =
    /\b(?:versions?|runs?)\s+(?:for|of)\s+(?:(?:performance\s+)?(?:test\s+)?asset\s+)?([a-zA-Z0-9][a-zA-Z0-9._-]{1,63})\b/i.exec(
      input,
    )?.[1];
  const rawAssetCandidate = assetAfterKeyword ?? assetInRunPhrase ?? assetInForPhrase;
  const assetId =
    rawAssetCandidate && !ASSET_STOP_WORDS.has(rawAssetCandidate.toLowerCase())
      ? rawAssetCandidate
      : undefined;

  const importAppCandidate =
    /\bfor\s+(?:(?:the\s+)?app(?:lication)?\s+)?([a-zA-Z0-9][a-zA-Z0-9._-]{1,63})\b/i.exec(
      input,
    )?.[1];
  const importAppId =
    importAppCandidate && !ASSET_STOP_WORDS.has(importAppCandidate.toLowerCase())
      ? importAppCandidate
      : undefined;

  return {
    url,
    vus,
    duration,
    appId,
    profile,
    engine,
    environment,
    assetId,
    runId,
    scriptPath,
    importAppId,
  };
}

interface IntentRule {
  readonly command: string;
  readonly pattern: RegExp;
  readonly confidence: number;
  readonly extraCapabilities?: readonly string[];
}

const NATURAL_LANGUAGE_RULES: readonly IntentRule[] = [
  {
    command: '/ape',
    pattern:
      /\b(?:complete|full|end[\s-]to[\s-]end|autonomous|comprehensive)\s+performance\s+engineering\b|\borchestrate\s+(?:full|complete|everything)\b/i,
    confidence: 0.93,
  },
  // P14 Reusable Performance Test Asset natural-language rules
  {
    command: '/ape-asset',
    pattern:
      /\b(?:cancel|stop|abort|resume)\s+(?:the\s+)?(?:performance\s+)?asset\s+run\b|\b(?:cancel|stop|abort|resume)\s+(?:run\s+)?run-[a-zA-Z0-9._-]+\b/i,
    confidence: 0.95,
  },
  {
    command: '/ape-asset-import',
    pattern:
      /\bimport\s+(?:a\s+|the\s+)?(?:jmeter|jmx|k6|performance)\s+(?:script|asset|test)\b|\bimport\s+\S+\.(?:jmx|k6\.js|js|mjs)\b/i,
    confidence: 0.95,
  },
  {
    command: '/ape-asset',
    pattern:
      /\b(?:list|show|get)\s+(?:all\s+|my\s+|the\s+)?(?:saved\s+|reusable\s+|registered\s+)?(?:performance\s+)?(?:test\s+)?assets?\b/i,
    confidence: 0.94,
  },
  {
    command: '/ape-asset',
    pattern:
      /\b(?:validate|verify|check)\s+(?:the\s+)?(?:integrity\s+of\s+)?(?:performance\s+)?(?:test\s+)?asset\b/i,
    confidence: 0.94,
  },
  {
    command: '/ape-asset-report',
    pattern:
      /\b(?:show|get|view|inspect)\s+(?:the\s+)?(?:asset\s+)?(?:run\s+)?report\s+(?:for\s+)?(?:asset\s+run\s+|run\s+)?run-[a-zA-Z0-9._-]+\b|\b(?:show|get|view)\s+(?:the\s+)?asset\s+(?:run\s+)?report\b/i,
    confidence: 0.94,
  },
  {
    command: '/ape-asset',
    pattern:
      /\b(?:show|list|get)\s+(?:all\s+|the\s+)?(?:versions?|runs?)\s+(?:for|of)\s+(?:(?:performance\s+)?(?:test\s+)?asset\s+)?[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}\b|\b(?:list|show)\s+(?:all\s+)?asset\s+runs?\b/i,
    confidence: 0.93,
  },
  {
    command: '/ape-asset-run',
    pattern:
      /\b(?:run|execute)\s+(?:(?:the\s+)?(?:saved\s+|reusable\s+)?(?:performance\s+)?(?:test\s+)?asset\s+)?(?!(?:a|an|the|load|stress|spike|endurance|smoke|k6|jmeter)\b)[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}\s+(?:using|with)\s+(?:the\s+)?(?:jmeter|k6)\b|\b(?:run|execute)\s+(?:the\s+)?(?:saved\s+|reusable\s+)?(?:performance\s+)?(?:test\s+)?asset\s+[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}\b/i,
    confidence: 0.94,
  },
  {
    command: '/cancel',
    pattern:
      /\b(?:cancel|stop|abort|halt)\s+(?:the\s+)?(?:active\s+)?(?:orchestration|run|execution|test|job)\b/i,
    confidence: 0.92,
  },
  {
    command: '/status',
    pattern:
      /\b(?:show|check|get|inspect|what\s+is)\s+(?:the\s+)?(?:current\s+|active\s+)?(?:status|progress|session|task\s+graph)\b/i,
    confidence: 0.9,
  },
  {
    command: '/help',
    pattern: /\b(?:help|list\s+commands|available\s+commands|what\s+commands)\b/i,
    confidence: 0.9,
  },
  {
    command: '/credentials',
    pattern:
      /\b(?:configure|check|rotate|delete|list|manage|verify)\s+(?:the\s+)?(?:credentials?|secrets?|vault|credential\s+profile)\b/i,
    confidence: 0.89,
  },
  {
    command: '/app',
    pattern:
      /\b(?:register|add|list|select|switch|inspect)\s+(?:an?\s+|the\s+)?(?:app|application|target\s+app)\b/i,
    confidence: 0.88,
  },
  {
    command: '/rca-agent',
    pattern:
      /\b(?:root[\s-]cause|rca|diagnose\s+(?:why|failure|slowness|degradation)|why\s+is\s+.+\s+slow)\b/i,
    confidence: 0.91,
  },
  {
    command: '/ape-record',
    pattern:
      /\brecord\b.*\b(?:workflow|journey|flow|browser|script|payment|checkout|jmeter|apis?|dynamic\s+values?)\b/i,
    confidence: 0.94,
  },
  {
    command: '/ape-replay',
    pattern:
      /\b(?:one[- ]user\s+replay|replay\s+validat(?:e|ion)|validate\s+(?:it\s+)?with\s+one\s+user)\b/i,
    confidence: 0.93,
  },
  {
    command: '/ape-compile',
    pattern: /\b(?:compile)\s+(?:a\s+|the\s+)?(?:jmeter|jmx|k6)\s+(?:script|plan)\b/i,
    confidence: 0.92,
  },
  {
    command: '/ape-data',
    pattern: /\b(?:prepare|generate|validate)\s+(?:the\s+)?(?:test[- ]data|csv\s+dataset)\b/i,
    confidence: 0.91,
  },
  {
    command: '/report',
    pattern:
      /\b(?:generate|create|build|export|show)\s+(?:a\s+|the\s+)?(?:consolidated\s+)?(?:performance\s+)?report\b/i,
    confidence: 0.92,
  },
  {
    command: '/performance-agent',
    pattern:
      /\b(?:analy[sz]e\s+(?:performance|metrics|results|latency)|sla\s+(?:check|compliance)|baseline\s+comparison|detect\s+bottlenecks?|regression\s+analysis)\b/i,
    confidence: 0.9,
  },
  {
    command: '/endurance-agent',
    pattern: /\b(?:endurance|soak)\s+test\b|\bmemory\s+leak\s+test\b|\bsustained\s+load\b/i,
    confidence: 0.92,
  },
  {
    command: '/spike-agent',
    pattern: /\bspike\s+test\b|\btraffic\s+(?:spike|burst)\s+test\b/i,
    confidence: 0.92,
  },
  {
    command: '/stress-agent',
    pattern: /\bstress\s+test\b|\bbreaking\s+point\b|\bstepped\s+(?:stress|escalation)\b/i,
    confidence: 0.93,
  },
  {
    command: '/load-agent',
    pattern:
      /\b(?:run|execute|generate|create)\s+(?:a\s+|the\s+)?(?:k6|jmeter|load|performance)\s+(?:test|script)\b|\bload\s+test\b/i,
    confidence: 0.9,
  },
  {
    command: '/workload-agent',
    pattern:
      /\bworkload\s+model(?:ing|ling)?\b|\bmodel\s+(?:the\s+)?workload\b|\bdefine\s+slas?\b/i,
    confidence: 0.9,
  },
  {
    command: '/correlation-agent',
    pattern:
      /\b(?:correlat(?:e|ion)|dynamic\s+(?:tokens?|ids?|parameters?)|csrf\s+extraction|parameteri[sz]e)\b/i,
    confidence: 0.9,
  },
  {
    command: '/journey-agent',
    pattern:
      /\b(?:user\s+journeys?|business\s+journeys?|journey\s+ir|checkout\s+flow|user\s+flows?)\b/i,
    confidence: 0.89,
  },
  {
    command: '/auth-agent',
    pattern:
      /\b(?:auth(?:entication)?|login\s+flow|oauth|jwt|token\s+(?:lifecycle|dependencies?|refresh)|session\s+auth)\b/i,
    confidence: 0.91,
  },
  {
    command: '/explore',
    pattern:
      /\b(?:explore|crawl|browse|map\s+(?:the\s+)?(?:app|application|routes|pages|surface))\b/i,
    confidence: 0.9,
  },
  {
    command: '/api-agent',
    pattern:
      /\b(?:discover|find|inventory|verify|test|list|inspect)\s+(?:all\s+|the\s+)?(?:apis?|endpoints?|rest\s+apis?|graphql)\b|\bapi\s+(?:inventory|verification|discovery)\b/i,
    confidence: 0.9,
  },
];

/**
 * Deterministic parser for explicit slash commands and natural-language operator instructions.
 * Zero vendor LLM lock-in; validates every result against `ParsedIntentSchema`.
 */
export class NaturalLanguageIntentParser {
  private readonly registry: AgentCommandRegistry;

  public constructor(registry: AgentCommandRegistry = new AgentCommandRegistry()) {
    this.registry = registry;
  }

  public parse(rawInput: string): ParsedIntent {
    const trimmed = rawInput.trim();
    if (trimmed.length === 0) {
      throw new ValidationError('Command input must not be empty');
    }

    if (trimmed.startsWith('/')) {
      return this.parseSlashCommand(trimmed);
    }
    return this.parseNaturalLanguage(trimmed);
  }

  private parseSlashCommand(trimmed: string): ParsedIntent {
    const { tokens } = tokenizeCommandInput(trimmed);
    const commandToken = tokens[0];
    if (!commandToken) {
      throw new ValidationError('Slash command token is missing');
    }

    const args: string[] = [];
    const flags: CommandFlags = {};

    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i];
      if (token === undefined) {
        continue;
      }

      if (token.startsWith('--') && token.length > 2) {
        const body = token.slice(2);
        const eqIdx = body.indexOf('=');
        if (eqIdx !== -1) {
          const key = body.slice(0, eqIdx).trim().toLowerCase();
          const val = body.slice(eqIdx + 1);
          if (key.length > 0) {
            flags[key] = val;
          }
        } else {
          const key = body.trim().toLowerCase();
          const next = tokens[i + 1];
          if (next !== undefined && !next.startsWith('-')) {
            flags[key] = next;
            i += 1;
          } else {
            flags[key] = true;
          }
        }
      } else if (token.startsWith('-') && token.length === 2) {
        const key = token.slice(1).toLowerCase();
        const next = tokens[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      } else {
        args.push(token);
      }
    }

    const definition = this.registry.get(commandToken);
    const resolvedCommand = definition?.name ?? commandToken.toLowerCase();
    const inferredCapabilities = definition ? [...definition.capabilityMapping] : [];
    const objective = args.length > 0 ? args.join(' ') : `${resolvedCommand} ${trimmed}`.trim();

    return ParsedIntentSchema.parse({
      kind: 'slash_command',
      rawInput: trimmed,
      resolvedCommand,
      args,
      flags,
      objective,
      confidence: definition ? 1 : 0.5,
      inferredCapabilities,
    });
  }

  private parseNaturalLanguage(trimmed: string): ParsedIntent {
    const entities = extractNaturalLanguageEntities(trimmed);
    const args: string[] = [];
    const flags: CommandFlags = {};

    let resolvedCommand = '/ape';
    let confidence = 0.65;
    const capabilitySet = new Set<string>();

    for (const rule of NATURAL_LANGUAGE_RULES) {
      if (rule.pattern.test(trimmed)) {
        resolvedCommand = rule.command;
        confidence = rule.confidence;
        if (rule.extraCapabilities) {
          for (const cap of rule.extraCapabilities) {
            capabilitySet.add(cap);
          }
        }
        break;
      }
    }

    const definition = this.registry.get(resolvedCommand);
    if (definition) {
      for (const cap of definition.capabilityMapping) {
        capabilitySet.add(cap);
      }
    }

    // If operator combined exploration with API discovery, include api-intelligence capability
    if (resolvedCommand === '/explore' && /\b(?:apis?|endpoints?)\b/i.test(trimmed)) {
      capabilitySet.add('api-intelligence');
    }

    if (entities.url) {
      flags['url'] = entities.url;
      if (resolvedCommand === '/explore') {
        args.push(entities.url);
      }
    }
    if (entities.vus) {
      if (resolvedCommand === '/stress-agent') {
        flags['max-vus'] = entities.vus;
      } else {
        flags['vus'] = entities.vus;
      }
    }
    if (entities.duration) {
      flags['duration'] = entities.duration;
    }
    if (entities.appId) {
      flags['app'] = entities.appId;
    }
    if (entities.profile) {
      flags['profile'] = entities.profile;
    }
    if (
      entities.engine &&
      (resolvedCommand === '/ape-asset-run' ||
        resolvedCommand === '/ape-asset-import' ||
        resolvedCommand === '/ape-asset')
    ) {
      flags['engine'] = entities.engine;
    }
    if (
      entities.environment &&
      (resolvedCommand === '/ape-asset-run' ||
        resolvedCommand === '/ape-asset-import' ||
        resolvedCommand === '/ape-asset')
    ) {
      flags['environment'] = entities.environment;
    }

    if (resolvedCommand === '/ape-asset-run') {
      if (entities.assetId) {
        args.push(entities.assetId);
      }
    } else if (resolvedCommand === '/ape-asset-import') {
      if (entities.scriptPath) {
        args.push(entities.scriptPath);
      }
      if (!flags['app'] && entities.importAppId) {
        flags['app'] = entities.importAppId;
      }
    } else if (resolvedCommand === '/ape-asset-report') {
      if (entities.runId) {
        args.push(entities.runId);
      }
    } else if (resolvedCommand === '/ape-asset') {
      if (/\b(?:cancel|stop|abort)\b/i.test(trimmed)) {
        args.push('cancel');
        if (entities.runId) {
          args.push(entities.runId);
        }
      } else if (/\bresume\b/i.test(trimmed)) {
        args.push('resume');
        if (entities.runId) {
          args.push(entities.runId);
        }
      } else if (/\b(?:validate|verify|check)\b/i.test(trimmed)) {
        args.push('validate');
        if (entities.assetId) {
          args.push(entities.assetId);
        }
      } else if (/\bversions?\b/i.test(trimmed)) {
        args.push('versions');
        if (entities.assetId) {
          args.push(entities.assetId);
        }
      } else if (/\bruns?\b/i.test(trimmed)) {
        args.push('runs');
        if (entities.assetId) {
          args.push(entities.assetId);
        }
      } else {
        args.push('list');
      }
    } else if (resolvedCommand === '/app') {
      if (/\blist\b/i.test(trimmed)) {
        args.push('list');
      } else if (/\b(?:register|add)\b/i.test(trimmed)) {
        args.push('add');
        if (entities.appId) {
          args.push(entities.appId);
        }
      } else if (/\b(?:select|switch)\b/i.test(trimmed)) {
        args.push('select');
        if (entities.appId) {
          args.push(entities.appId);
        }
      } else if (/\binspect\b/i.test(trimmed)) {
        args.push('inspect');
        if (entities.appId) {
          args.push(entities.appId);
        }
      }
    } else if (resolvedCommand === '/credentials') {
      if (/\blist\b/i.test(trimmed)) {
        args.push('list');
      } else if (/\brotate\b/i.test(trimmed)) {
        args.push('rotate');
      } else if (/\b(?:check|verify)\b/i.test(trimmed)) {
        args.push('check');
      } else if (/\bdelete\b/i.test(trimmed)) {
        args.push('delete');
      } else {
        args.push('configure');
      }
      if (entities.profile && args[0] !== 'list') {
        args.push(entities.profile);
      }
    } else if (resolvedCommand === '/ape') {
      args.push(trimmed);
    }

    return ParsedIntentSchema.parse({
      kind: 'natural_language',
      rawInput: trimmed,
      resolvedCommand,
      args,
      flags,
      objective: trimmed,
      confidence,
      inferredCapabilities: [...capabilitySet],
    });
  }
}
