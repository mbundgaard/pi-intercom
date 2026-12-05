import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail } from './config.js';
import { INTERCOM_VERSION } from './version.js';

export const PACKAGE_NAME = '@comput/pi-intercom';
export const UPDATE_SOURCE = `npm:${PACKAGE_NAME}`;
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REGISTRY_URL = 'https://registry.npmjs.org/@comput%2fpi-intercom/latest';
const CHECK_TIMEOUT_MS = 5000, INSTALL_TIMEOUT_MS = 180000;

/** What the runtime needs for the daily check. Tests inject all of it; nothing here is a setting. */
export interface UpdateOperations {
  /** Version of the code this session is running. */
  current: string;
  /** False for local paths and source checkouts: nothing is checked or installed. */
  managed(root: string): Promise<boolean>;
  /** Latest published version. Any failure rejects. */
  latest(): Promise<string>;
  /** Version of the package files on disk now, which can be newer than the running code. */
  installed(): Promise<string>;
  /** One attempt, no retry. Rejects when the command fails or times out. */
  install(root: string): Promise<void>;
  now?(): number;
}

function parts(version: unknown): [number, number, number] | undefined {
  const match = typeof version === 'string' && version.length <= 64 ? /^(\d+)\.(\d+)\.(\d+)$/.exec(version) : null;
  const numbers = match?.slice(1).map(Number);
  return numbers?.every(Number.isSafeInteger) ? numbers as [number, number, number] : undefined;
}
/** Stable x.y.z only: prereleases and anything unparseable never count as newer. */
export function newer(candidate: unknown, current: unknown): boolean {
  const a = parts(candidate), b = parts(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}
/** A missing, unreadable or future timestamp is due; the attempt, not its success, is what gets recorded. */
export function checkDue(last: string | undefined, now: number): boolean {
  const elapsed = now - Date.parse(last ?? '');
  return !(elapsed >= 0 && elapsed < CHECK_INTERVAL_MS);
}

/** One registry request, no npm binary, no redirects, no retry. */
export async function latestVersion(request: typeof fetch = fetch, timeoutMs = CHECK_TIMEOUT_MS): Promise<string> {
  const response = await request(REGISTRY_URL, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) fail('update check failed');
  const manifest = await response.json() as { name?: unknown; version?: unknown } | null;
  if (manifest?.name !== PACKAGE_NAME || !parts(manifest.version)) fail('update check returned an unexpected answer');
  return manifest.version as string;
}

/**
 * True only when this code runs from the folder Pi's package manager installs an npm package into:
 * `<agent dir>/npm/node_modules/<name>` (personal) or `<project>/.pi/npm/node_modules/<name>` (project).
 * Those are the folders `pi update npm:<name>` replaces. Everything else (a path in settings, `-e`,
 * a source checkout, a git package, a temporary `-e npm:` copy) is not managed. Only the base folder
 * is resolved, so a checkout linked into the managed location is not managed either. Errors mean not managed.
 */
export async function managedInstall(packageRoot: string, agentDir: string, projectRoot: string, configDirName = '.pi'): Promise<boolean> {
  try {
    const actual = await realpath(packageRoot);
    for (const base of [agentDir, path.join(projectRoot, configDirName)]) {
      try { if (path.join(await realpath(base), 'npm', 'node_modules', ...PACKAGE_NAME.split('/')) === actual) return true; }
      catch { /* That scope does not exist. */ }
    }
  } catch { /* Unresolvable own location is never a managed install. */ }
  return false;
}

/** The running Pi's own command line, as Pi's subagent example extension locates it. */
export function piInvocation(args: string[], argv: readonly string[] = process.argv, execPath = process.execPath, exists: (file: string) => boolean = existsSync): { command: string; args: string[] } {
  const script = argv[1];
  // A Bun-compiled Pi reports a virtual script path; the executable itself is Pi.
  const virtual = script !== undefined && (script.startsWith('/$bunfs/root/') || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script));
  if (script && !virtual && exists(script)) return { command: execPath, args: [script, ...args] };
  if (!/^(node|bun)(\.exe)?$/i.test(path.basename(execPath))) return { command: execPath, args };
  return { command: 'pi', args };
}

/** `pi update npm:@comput/pi-intercom` in the project folder: Pi's own package mechanism, no shell, no terminal output. */
export function installUpdate(root: string, run: typeof spawn = spawn, timeoutMs = INSTALL_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const { command, args } = piInvocation(['update', UPDATE_SOURCE]);
    const child = run(command, args, { cwd: root, stdio: 'ignore', windowsHide: true });
    const timer = setTimeout(() => { child.kill(); reject(new Error('PiIntercom: update command timed out')); }, timeoutMs);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); if (code === 0) resolve(); else reject(new Error('PiIntercom: update command failed')); });
  });
}

/** Production wiring: the package this code was loaded from, and the Pi that is running it. */
export function updateOperations(agentDir: string, configDirName: string): UpdateOperations {
  const packageRoot = fileURLToPath(new URL('..', import.meta.url));
  return {
    current: INTERCOM_VERSION,
    managed: root => managedInstall(packageRoot, agentDir, root, configDirName),
    latest: () => latestVersion(),
    installed: async () => (JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')) as { version: string }).version,
    install: root => installUpdate(root),
  };
}
