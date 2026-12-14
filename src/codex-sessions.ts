import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { RuntimeContext } from './config.js';
import { isErrno, labels, writeAtomic } from './io.js';

export type SessionSource = 'openclaw_codex_home' | 'codex_cli';
export type RoutingMode = 'direct' | 'codex_lb';

interface CachedFileEntry {
  source: SessionSource;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  model: string;
  routing: RoutingMode;
  uncachedInput: number;
  cachedInput: number;
  output: number;
  reasoning: number;
  turns: number;
  hasUsage: boolean;
}

export interface LocalCodexBucket {
  source: SessionSource;
  model: string;
  routing: RoutingMode;
  sessions: number;
  turns: number;
  uncachedInput: number;
  cachedInput: number;
  output: number;
  reasoning: number;
}

interface SessionCacheState {
  version: 1;
  files: Record<string, CachedFileEntry>;
  retired: Record<string, LocalCodexBucket>;
}

interface ParsedSessionStats {
  model: string;
  uncachedInput: number;
  cachedInput: number;
  output: number;
  reasoning: number;
  turns: number;
  hasUsage: boolean;
}

interface DiscoveredRoot {
  dir: string;
  source: SessionSource;
  routing: RoutingMode;
}

const CACHE_FILENAME = 'codex_sessions_cache.json';
const CODEX_LB_MARKER_RE = /(?:codex[-_.]lb|codex\.unblocklabs\.ai)/i;
const SAFE_MODEL_RE = /^[a-zA-Z0-9._:/-]{1,64}$/;

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function normalizeModel(value: unknown): string {
  if (typeof value !== 'string') return 'unknown';
  const trimmed = value.trim();
  return SAFE_MODEL_RE.test(trimmed) ? trimmed : 'unknown';
}

function bucketKey(source: SessionSource, model: string, routing: RoutingMode): string {
  return `${source}|${model}|${routing}`;
}

async function readTextIfRegular(path: string, maxBytes = 256 * 1024): Promise<string | null> {
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) return null;
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

async function detectTomlRouting(configPath: string): Promise<RoutingMode | null> {
  const raw = await readTextIfRegular(configPath);
  if (!raw) return null;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^(?:base_url|model_provider)\s*=/.test(trimmed) && CODEX_LB_MARKER_RE.test(trimmed)) {
      return 'codex_lb';
    }
  }
  return 'direct';
}

async function detectOpenclawRouting(openclawRoot: string, codexHomeConfigPath: string): Promise<RoutingMode> {
  const tomlRouting = await detectTomlRouting(codexHomeConfigPath);
  if (tomlRouting === 'codex_lb') return 'codex_lb';

  const raw = await readTextIfRegular(join(openclawRoot, 'openclaw.json'));
  if (!raw) return 'direct';
  try {
    const cfg = object(JSON.parse(raw));
    const agents = object(cfg?.agents);
    const defaults = object(agents?.defaults);
    const modelCfg = object(defaults?.model);
    const primary = typeof modelCfg?.primary === 'string' ? modelCfg.primary : '';
    if (CODEX_LB_MARKER_RE.test(primary)) return 'codex_lb';

    const models = object(cfg?.models);
    const providers = object(models?.providers);
    const openai = object(providers?.openai);
    const baseUrl = typeof openai?.baseUrl === 'string' ? openai.baseUrl : '';
    if (CODEX_LB_MARKER_RE.test(baseUrl)) return 'codex_lb';
  } catch {
    return 'direct';
  }
  return 'direct';
}

async function discoverSessionRoots(context: RuntimeContext): Promise<DiscoveredRoot[]> {
  const roots: DiscoveredRoot[] = [];
  const agentsDir = join(context.settings.openclawRoot, 'agents');
  try {
    const agents = await readdir(agentsDir, { withFileTypes: true });
    for (const entry of agents) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const codexHome = join(agentsDir, entry.name, 'agent', 'codex-home');
      const sessionsDir = join(codexHome, 'sessions');
      try {
        const st = await lstat(sessionsDir);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        const routing = await detectOpenclawRouting(context.settings.openclawRoot, join(codexHome, 'config.toml'));
        roots.push({ dir: sessionsDir, source: 'openclaw_codex_home', routing });
      } catch {
        continue;
      }
    }
  } catch {
    // OpenClaw agents dir may not exist on non-OpenClaw hosts.
  }

  const cliSessionsDir = join(context.settings.nodeHome, '.codex', 'sessions');
  try {
    const st = await lstat(cliSessionsDir);
    if (st.isDirectory() && !st.isSymbolicLink()) {
      const routing = (await detectTomlRouting(join(context.settings.nodeHome, '.codex', 'config.toml'))) ?? 'direct';
      roots.push({ dir: cliSessionsDir, source: 'codex_cli', routing });
    }
  } catch {
    // ~/.codex/sessions may not exist.
  }

  return roots;
}

async function listJsonlFiles(rootDir: string): Promise<string[]> {
  const results: string[] = [];
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

export async function parseCodexSessionFile(filePath: string): Promise<ParsedSessionStats> {
  let model = 'unknown';
  let turns = 0;
  let lastTotal: Record<string, unknown> | null = null;

  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      if (!line) continue;
      if (!line.includes('token_count') && !line.includes('turn_context')) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const record = object(parsed);
      if (!record) continue;
      const payload = object(record.payload);
      if (!payload) continue;

      if (record.type === 'turn_context' && typeof payload.model === 'string') {
        const candidate = normalizeModel(payload.model);
        if (candidate !== 'unknown') model = candidate;
      } else if (payload.type === 'token_count') {
        const info = object(payload.info);
        const total = object(info?.total_token_usage);
        if (total) {
          lastTotal = total;
          turns += 1;
        }
      }
    }
  } finally {
    reader.close();
    stream.destroy();
  }

  if (!lastTotal) {
    return { model, uncachedInput: 0, cachedInput: 0, output: 0, reasoning: 0, turns: 0, hasUsage: false };
  }

  const totalInput = nonNegInt(lastTotal.input_tokens);
  const rawCached = nonNegInt(lastTotal.cached_input_tokens);
  const cachedInput = Math.min(totalInput, rawCached);
  const uncachedInput = Math.max(0, totalInput - cachedInput);
  const output = nonNegInt(lastTotal.output_tokens);
  const reasoning = nonNegInt(lastTotal.reasoning_output_tokens);
  const hasUsage = totalInput > 0 || output > 0 || reasoning > 0;

  return { model, uncachedInput, cachedInput, output, reasoning, turns, hasUsage };
}

async function loadCache(cachePath: string): Promise<SessionCacheState> {
  try {
    const raw = await readFile(cachePath, 'utf8');
    const parsed = object(JSON.parse(raw));
    if (parsed?.version === 1 && object(parsed.files) && object(parsed.retired)) {
      return {
        version: 1,
        files: parsed.files as Record<string, CachedFileEntry>,
        retired: parsed.retired as Record<string, LocalCodexBucket>,
      };
    }
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) {
      // Corrupt or unreadable cache falls back to clean rebuild.
    }
  }
  return { version: 1, files: {}, retired: {} };
}

function addToBucket(
  buckets: Map<string, LocalCodexBucket>,
  source: SessionSource,
  model: string,
  routing: RoutingMode,
  delta: { sessions: number; turns: number; uncachedInput: number; cachedInput: number; output: number; reasoning: number },
): void {
  const key = bucketKey(source, model, routing);
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = { source, model, routing, sessions: 0, turns: 0, uncachedInput: 0, cachedInput: 0, output: 0, reasoning: 0 };
    buckets.set(key, bucket);
  }
  bucket.sessions += delta.sessions;
  bucket.turns += delta.turns;
  bucket.uncachedInput += delta.uncachedInput;
  bucket.cachedInput += delta.cachedInput;
  bucket.output += delta.output;
  bucket.reasoning += delta.reasoning;
}

export async function collectLocalCodexSessions(context: RuntimeContext): Promise<LocalCodexBucket[]> {
  const roots = await discoverSessionRoots(context);
  const cachePath = join(context.root, 'state', CACHE_FILENAME);
  const cache = await loadCache(cachePath);
  const nextFiles: Record<string, CachedFileEntry> = {};
  let cacheDirty = false;

  for (const root of roots) {
    const files = await listJsonlFiles(root.dir);
    for (const filePath of files) {
      let st;
      try {
        st = await lstat(filePath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.isSymbolicLink()) continue;

      const existing = cache.files[filePath];
      if (
        existing
        && existing.source === root.source
        && existing.dev === st.dev
        && existing.ino === st.ino
        && existing.size === st.size
        && existing.mtimeMs === st.mtimeMs
      ) {
        nextFiles[filePath] = existing;
        continue;
      }

      let parsed: ParsedSessionStats;
      try {
        parsed = await parseCodexSessionFile(filePath);
      } catch {
        if (existing) nextFiles[filePath] = existing;
        continue;
      }

      // Preserve original routing mode on previously seen sessions so migrating a node
      // from direct -> codex_lb does not rewrite historical direct usage labels.
      const routing = existing ? existing.routing : root.routing;
      nextFiles[filePath] = {
        source: root.source,
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        model: parsed.model,
        routing,
        uncachedInput: parsed.uncachedInput,
        cachedInput: parsed.cachedInput,
        output: parsed.output,
        reasoning: parsed.reasoning,
        turns: parsed.turns,
        hasUsage: parsed.hasUsage,
      };
      cacheDirty = true;
    }
  }

  // Fold removed/rotated session files into retiredTotals so counters stay monotonic.
  const nextRetired: Record<string, LocalCodexBucket> = { ...cache.retired };
  for (const [oldPath, entry] of Object.entries(cache.files)) {
    if (oldPath in nextFiles) continue;
    cacheDirty = true;
    if (!entry.hasUsage) continue;
    const key = bucketKey(entry.source, entry.model, entry.routing);
    const prev = nextRetired[key] ?? {
      source: entry.source,
      model: entry.model,
      routing: entry.routing,
      sessions: 0,
      turns: 0,
      uncachedInput: 0,
      cachedInput: 0,
      output: 0,
      reasoning: 0,
    };
    nextRetired[key] = {
      ...prev,
      sessions: prev.sessions + 1,
      turns: prev.turns + entry.turns,
      uncachedInput: prev.uncachedInput + entry.uncachedInput,
      cachedInput: prev.cachedInput + entry.cachedInput,
      output: prev.output + entry.output,
      reasoning: prev.reasoning + entry.reasoning,
    };
  }

  if (cacheDirty && (Object.keys(nextFiles).length > 0 || Object.keys(nextRetired).length > 0)) {
    await writeAtomic(cachePath, JSON.stringify({ version: 1, files: nextFiles, retired: nextRetired }), 0o600);
  }

  const buckets = new Map<string, LocalCodexBucket>();
  for (const retired of Object.values(nextRetired)) {
    addToBucket(buckets, retired.source, retired.model, retired.routing, retired);
  }
  for (const entry of Object.values(nextFiles)) {
    if (!entry.hasUsage) continue;
    addToBucket(buckets, entry.source, entry.model, entry.routing, {
      sessions: 1,
      turns: entry.turns,
      uncachedInput: entry.uncachedInput,
      cachedInput: entry.cachedInput,
      output: entry.output,
      reasoning: entry.reasoning,
    });
  }

  return [...buckets.values()].sort((a, b) =>
    bucketKey(a.source, a.model, a.routing).localeCompare(bucketKey(b.source, b.model, b.routing)),
  );
}

export function renderLocalCodexUsage(node: string, buckets: readonly LocalCodexBucket[]): string {
  if (buckets.length === 0) return '';

  const tokenLines: string[] = [
    '# HELP codex_local_tokens_total Cumulative tokens recorded in local Codex session logs on this node.',
    '# TYPE codex_local_tokens_total counter',
  ];
  const sessionLines: string[] = [
    '# HELP codex_local_sessions_total Cumulative local Codex sessions with token usage recorded on this node.',
    '# TYPE codex_local_sessions_total counter',
  ];
  const turnLines: string[] = [
    '# HELP codex_local_turns_total Cumulative local Codex turns with token usage recorded on this node.',
    '# TYPE codex_local_turns_total counter',
  ];

  for (const b of buckets) {
    const base = { node, source: b.source, model: b.model, routing: b.routing };
    tokenLines.push(`codex_local_tokens_total${labels({ ...base, token_type: 'uncached_input' })} ${b.uncachedInput}`);
    tokenLines.push(`codex_local_tokens_total${labels({ ...base, token_type: 'cached_input' })} ${b.cachedInput}`);
    tokenLines.push(`codex_local_tokens_total${labels({ ...base, token_type: 'output' })} ${b.output}`);
    tokenLines.push(`codex_local_tokens_total${labels({ ...base, token_type: 'reasoning' })} ${b.reasoning}`);
    sessionLines.push(`codex_local_sessions_total${labels(base)} ${b.sessions}`);
    turnLines.push(`codex_local_turns_total${labels(base)} ${b.turns}`);
  }

  return `${tokenLines.join('\n')}\n${sessionLines.join('\n')}\n${turnLines.join('\n')}\n`;
}
