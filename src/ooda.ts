import { lstatSync } from 'node:fs';
import { get } from 'node:http';
import { join } from 'node:path';
import { object } from './config.js';

type Home = { nodeHome: string };
export const oodaRoot = (settings: Home): string => join(settings.nodeHome, '.ooda');
export const oodaSocketPath = (settings: Home): string => join(oodaRoot(settings), 'ooda.sock');
export const oodaDbPath = (settings: Home): string => join(oodaRoot(settings), 'state/ooda.db');
export const oodaConfigPath = (settings: Home): string => join(oodaRoot(settings), 'ooda.json');

export function isSocket(path: string): boolean {
  try { return lstatSync(path).isSocket(); } catch { return false; }
}

export function isFile(path: string): boolean {
  try { return lstatSync(path).isFile(); } catch { return false; }
}

export function isFileOrLink(path: string): boolean {
  try { const st = lstatSync(path); return st.isFile() || st.isSymbolicLink(); } catch { return false; }
}

/** Stable installed runtime from macOS LaunchAgent plists when unambiguously one runtime. */
export function detectInstalledRuntime(settings: Home): 'ooda' | 'openclaw' | null {
  const agentsDir = join(settings.nodeHome, 'Library/LaunchAgents');
  const hasOoda = isFileOrLink(join(agentsDir, 'ai.unblocklabs.ooda-harness.plist'));
  const hasOpenclaw = isFileOrLink(join(agentsDir, 'ai.openclaw.gateway.plist'));
  if (hasOoda && !hasOpenclaw) return 'ooda';
  if (hasOpenclaw && !hasOoda) return 'openclaw';
  return null;
}

type OodaStatus = Record<string, unknown> & { ok: true; pid: number };

export async function probeOodaStatus(socketPath: string, timeoutMs = 5000): Promise<OodaStatus | null> {
  if (!isSocket(socketPath)) return null;
  try {
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      get({ socketPath, path: '/status', agent: false, signal: AbortSignal.timeout(timeoutMs) }, resolve)
        .on('error', reject);
    });
    if (response.statusCode !== 200) { response.destroy(); return null; }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > 256 * 1024) return null;
      chunks.push(chunk);
    }
    const status = object(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
    const pid = status.pid;
    if (status.ok !== true || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null;
    return { ...status, ok: true, pid };
  } catch { return null; }
}

const units = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
export function parseOodaDurationMs(expr: string): number | undefined {
  const match = /^(\d+)(ms|s|m|h|d)?$/.exec(expr);
  if (!match) return undefined;
  const ms = Number(match[1]) * units[(match[2] ?? 'ms') as keyof typeof units];
  return Number.isSafeInteger(ms) ? ms : undefined;
}
