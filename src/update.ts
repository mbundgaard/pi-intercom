import { spawn } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail } from './config.js';
import { INTERCOM_VERSION } from './version.js';

export const PACKAGE_NAME = '@comput/pi-intercom';
export const UPDATE_SOURCE = `npm:${PACKAGE_NAME}`;
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REGISTRY_URL = 'https://registry.npmjs.org/@comput%2fpi-intercom/latest';
const CHECK_TIMEOUT_MS = 5000, INSTALL_TIMEOUT_MS = 180000, MAX_ANSWER_BYTES = 64 * 1024;
const PI_PACKAGE = '@earendil-works/pi-coding-agent';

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

/**
 * One registry request, no npm binary, no redirects, no retry. The time limit covers the whole
 * request including the body, and the body is capped. An ordinary timer and a race make the limit
 * hard: `AbortSignal.timeout` alone can fail to fire once the response is being read.
 */
export async function latestVersion(request: typeof fetch = fetch, timeoutMs = CHECK_TIMEOUT_MS): Promise<string> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined, reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { const error = new Error('PiIntercom: update check timed out'); controller.abort(error); reject(error); }, timeoutMs);
  });
  const answer = async (): Promise<string> => {
    const response = await request(REGISTRY_URL, { headers: { accept: 'application/json' }, redirect: 'error', signal: controller.signal });
    if (!response.ok || !response.body) fail('update check failed');
    reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    for (let size = 0; ;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ANSWER_BYTES) fail('update check answer is too large');
      chunks.push(value);
    }
    const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { name?: unknown; version?: unknown } | null;
    if (manifest?.name !== PACKAGE_NAME || !parts(manifest.version)) fail('update check returned an unexpected answer');
    return manifest.version as string;
  };
  // On every outcome, release the request and any body that is still arriving.
  try { return await Promise.race([answer(), deadline]); }
  finally { clearTimeout(timer); controller.abort(); reader?.cancel().catch(() => {}); }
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

/**
 * The running Pi's own command line: `<runtime> <script> ...args`, but only when the script this
 * process was started with is Pi's CLI. That is established from the script itself: its real path is
 * the `bin.pi` file of the nearest `@earendil-works/pi-coding-agent` package above it. A program that
 * embeds Pi through the SDK, a compiled Pi binary and anything unreadable give `undefined`: nothing
 * is run then, because `update` must never be passed to some other program.
 */
export async function piInvocation(args: string[], argv: readonly string[] = process.argv, execPath = process.execPath): Promise<{ command: string; args: string[] } | undefined> {
  if (!argv[1]) return undefined;
  try {
    const script = await realpath(argv[1]);
    for (let folder = path.dirname(script); ; folder = path.dirname(folder)) {
      let manifest: { name?: unknown; bin?: unknown } | undefined;
      try { manifest = JSON.parse(await readFile(path.join(folder, 'package.json'), 'utf8')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined; }
      if (manifest) {
        const bin = manifest.bin && typeof manifest.bin === 'object' ? (manifest.bin as Record<string, unknown>).pi : undefined;
        if (manifest.name !== PI_PACKAGE || typeof bin !== 'string') return undefined;
        return await realpath(path.resolve(folder, bin)) === script ? { command: execPath, args: [script, ...args] } : undefined;
      }
      if (path.dirname(folder) === folder) return undefined;
    }
  } catch { return undefined; }
}

/**
 * `pi update npm:@comput/pi-intercom` in the project folder: Pi's own package mechanism, no shell,
 * no terminal output. When the running Pi's CLI cannot be established, nothing is run and this rejects.
 */
export async function installUpdate(root: string, run: typeof spawn = spawn, timeoutMs = INSTALL_TIMEOUT_MS, locate = piInvocation): Promise<void> {
  const invocation = await locate(['update', UPDATE_SOURCE]);
  if (!invocation) fail("the running program is not Pi's command-line interface; update not run");
  const { command, args } = invocation;
  return new Promise((resolve, reject) => {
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
