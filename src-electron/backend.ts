import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const NIMI_READY_PREFIX = '__NIMI_EZBOOKKEEPING_READY__=';

const BACKEND_PROXY_PREFIXES = [
  '/api/',
  '/avatar/',
  '/pictures/',
  '/icons/',
  '/qrcode/',
] as const;

const BACKEND_PROXY_EXACT_PATHS = new Set<string>([
  '/server_settings.js',
  '/desktop/server_settings.js',
  '/mobile/server_settings.js',
  '/healthz.json',
]);

const FORWARDED_REQUEST_HEADERS = [
  'content-type',
  'accept',
  'accept-language',
  'authorization',
  'x-timezone-offset',
  'x-timezone-name',
  'x-client-session-id',
  'range',
] as const;

export function shouldProxyToBackend(pathname: string): boolean {
  if (BACKEND_PROXY_EXACT_PATHS.has(pathname)) {
    return true;
  }
  return BACKEND_PROXY_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export function isSandboxProtectedBackendPath(pathname: string): boolean {
  return pathname.startsWith('/api/')
    || pathname.startsWith('/avatar/')
    || pathname.startsWith('/pictures/')
    || pathname.startsWith('/icons/');
}

export function parseReadyPortLine(line: string): number | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith(NIMI_READY_PREFIX)) {
    return null;
  }
  try {
    const payload = JSON.parse(trimmed.slice(NIMI_READY_PREFIX.length)) as { ready?: unknown };
    if (typeof payload.ready === 'number' && Number.isInteger(payload.ready) && payload.ready > 0 && payload.ready <= 65535) {
      return payload.ready;
    }
  } catch {
    return null;
  }
  return null;
}

export interface BackendIniOptions {
  readonly dbPath: string;
  readonly storageDir: string;
  readonly logPath: string;
  readonly staticRootPath: string;
  readonly secretKey: string;
}

function normalizeIniPath(targetPath: string): string {
  return targetPath.replace(/\\/gu, '/');
}

export function buildBackendIni(options: BackendIniOptions): string {
  return [
    '[global]',
    'mode = production',
    '',
    '[server]',
    'protocol = http',
    'http_addr = 127.0.0.1',
    'http_port = 0',
    'domain = 127.0.0.1',
    'root_url = http://127.0.0.1:%(http_port)s/',
    `static_root_path = ${normalizeIniPath(options.staticRootPath)}`,
    'enable_gzip = false',
    'enable_gzip_static = false',
    'log_request = false',
    'request_id_header = true',
    '',
    '[mcp]',
    'enable_mcp = false',
    '',
    '[database]',
    'type = sqlite3',
    `db_path = ${normalizeIniPath(options.dbPath)}`,
    'max_idle_conn = 2',
    'max_open_conn = 4',
    'conn_max_lifetime = 14400',
    'log_query = false',
    'auto_update_database = true',
    '',
    '[mail]',
    'enable_smtp = false',
    '',
    '[log]',
    'mode = file',
    'level = info',
    `log_path = ${normalizeIniPath(options.logPath)}`,
    'log_file_rotate = false',
    '',
    '[storage]',
    'type = local_filesystem',
    `local_filesystem_path = ${normalizeIniPath(options.storageDir)}/`,
    '',
    '[ai]',
    'transaction_from_ai_text_recognition = false',
    'transaction_from_ai_image_recognition = false',
    'insights_explorer_coding_assistant = false',
    '',
    '[uuid]',
    'generator_type = internal',
    'server_id = 0',
    '',
    '[duplicate_checker]',
    'checker_type = in_memory',
    'cleanup_interval = 60',
    'duplicate_submissions_interval = 300',
    '',
    '[cron]',
    'enable_remove_expired_tokens = true',
    'enable_create_scheduled_transaction = true',
    '',
    '[security]',
    `secret_key = ${options.secretKey}`,
    'trusted_proxy_ips = 127.0.0.0/8',
    'token_expired_time = 2592000',
    'token_min_refresh_interval = 86400',
    'enable_api_token = false',
    'max_failures_per_ip_per_minute = 0',
    'max_failures_per_user_per_minute = 0',
    '',
    '[auth]',
    'enable_internal_auth = true',
    'enable_oauth2_auth = false',
    'oauth2_user_identifier = email',
    'enable_two_factor = false',
    'enable_forget_password = false',
    '',
    '[user]',
    'enable_register = false',
    'enable_email_verify = false',
    'enable_force_email_verify = false',
    'enable_custom_icon = true',
    'enable_transaction_picture = true',
    'enable_scheduled_transaction = true',
    'avatar_provider = internal',
    '',
    '[data]',
    'enable_export = true',
    'enable_import = true',
    '',
    '[map]',
    'map_provider =',
    'map_data_fetch_proxy = false',
    'proxy = none',
    'amap_security_verification_method = internal_proxy',
    '',
    '[exchange_rates]',
    'data_source = user_custom',
    'proxy = none',
    '',
  ].join('\n');
}

async function atomicWriteFile(targetPath: string, content: string, mode = 0o600): Promise<void> {
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, content, { encoding: 'utf8', mode });
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function ensurePersistentSecretKey(ledgerDir: string): Promise<string> {
  const keyPath = path.join(ledgerDir, 'secret.key');
  try {
    const existing = (await readFile(keyPath, 'utf8')).trim();
    if (/^[0-9a-f]{64}$/iu.test(existing)) {
      return existing;
    }
  } catch {
    // Generate a new per-profile secret key below.
  }
  const generated = randomBytes(32).toString('hex');
  await atomicWriteFile(keyPath, `${generated}\n`, 0o600);
  return generated;
}

export class EzBookkeepingBackend {
  private child?: ChildProcessWithoutNullStreams;
  private readonly lifetime = new AbortController();
  private readonly hostKey = randomBytes(32).toString('hex');
  private readonly ready: Promise<number>;

  constructor(
    private readonly appRoot: string,
    private readonly userDataDir: string,
    private readonly packaged: boolean,
  ) {
    this.ready = this.start();
    this.ready.catch(() => this.stop());
  }

  private resolveBinaryPath(): string {
    const exeName = process.platform === 'win32' ? 'ezbookkeeping.exe' : 'ezbookkeeping';
    if (this.packaged) {
      return path.join(process.resourcesPath, 'ezbookkeeping-backend', exeName);
    }
    return path.join(this.appRoot, '.nimi', 'local', 'backend', exeName);
  }

  private async start(): Promise<number> {
    const ledgerDir = path.join(this.userDataDir, 'ledger');
    const dataDir = path.join(ledgerDir, 'data');
    const storageDir = path.join(ledgerDir, 'storage');
    const logDir = path.join(ledgerDir, 'log');
    const staticRootPath = path.join(ledgerDir, 'public');

    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await mkdir(storageDir, { recursive: true, mode: 0o700 });
    await mkdir(logDir, { recursive: true, mode: 0o700 });
    await mkdir(staticRootPath, { recursive: true, mode: 0o700 });
    this.lifetime.signal.throwIfAborted();

    const secretKey = await ensurePersistentSecretKey(ledgerDir);
    const iniPath = path.join(ledgerDir, 'ezbookkeeping.ini');
    const iniContent = buildBackendIni({
      dbPath: path.join(dataDir, 'ezbookkeeping.db'),
      storageDir,
      logPath: path.join(logDir, 'ezbookkeeping.log'),
      staticRootPath,
      secretKey,
    });
    await atomicWriteFile(iniPath, iniContent, 0o600);
    this.lifetime.signal.throwIfAborted();

    const binaryPath = this.resolveBinaryPath();
    if (!existsSync(binaryPath)) {
      throw new Error(`ezBookkeeping Go companion binary not found at ${binaryPath}. Run pnpm run build:backend first.`);
    }

    const child = spawn(
      binaryPath,
      ['--conf-path', iniPath, '--no-boot-log', 'server', 'run'],
      {
        cwd: ledgerDir,
        stdio: 'pipe',
        windowsHide: true,
        env: {
          HOME: process.env.HOME,
          USERPROFILE: process.env.USERPROFILE,
          SYSTEMROOT: process.env.SYSTEMROOT,
          TEMP: process.env.TEMP,
          TMPDIR: process.env.TMPDIR,
          PATH: process.env.PATH,
          EBK_WORK_DIR: ledgerDir,
          EZBOOKKEEPING_NIMI_HOST_KEY: this.hostKey,
          EZBOOKKEEPING_NIMI_READY_STDOUT: '1',
        },
      },
    );
    this.child = child;
    child.stderr.pipe(process.stderr, { end: false });

    return new Promise<number>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
        this.stop();
      };

      const timeout = setTimeout(() => {
        fail(new Error('ezBookkeeping companion backend startup timed out after 30s.'));
      }, 30_000);

      child.once('error', fail);
      child.once('exit', (code, signal) => {
        fail(new Error(`ezBookkeeping companion backend exited unexpectedly (${signal || `code ${String(code)}`}).`));
      });

      let buffered = '';
      child.stdout.on('data', (chunk: Buffer) => {
        if (settled) return;
        buffered += chunk.toString('utf8');
        let newlineIdx: number;
        while ((newlineIdx = buffered.indexOf('\n')) !== -1) {
          const line = buffered.slice(0, newlineIdx);
          buffered = buffered.slice(newlineIdx + 1);
          const port = parseReadyPortLine(line);
          if (port !== null) {
            settled = true;
            clearTimeout(timeout);
            resolve(port);
            return;
          }
        }
      });
    });
  }

  async waitForPort(): Promise<number> {
    return this.ready;
  }

  async proxyRequest(pathname: string, search: string, request: Request): Promise<Response> {
    const port = await this.ready;
    const signal = AbortSignal.any([request.signal, this.lifetime.signal]);
    signal.throwIfAborted();

    const targetUrl = new URL(`http://127.0.0.1:${port}`);
    targetUrl.pathname = pathname;
    targetUrl.search = search;

    const headers = new Headers();
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value) {
        headers.set(name, value);
      }
    }
    headers.set('x-nimi-host-key', this.hostKey);

    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const upstream = await fetch(targetUrl, {
      method: request.method,
      headers,
      ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
      signal,
      redirect: 'manual',
    } as RequestInit);

    const responseHeaders = new Headers(upstream.headers);
    responseHeaders.delete('set-cookie');
    responseHeaders.delete('content-encoding');
    responseHeaders.delete('content-length');
    responseHeaders.delete('transfer-encoding');
    responseHeaders.set('x-content-type-options', 'nosniff');
    if (isSandboxProtectedBackendPath(pathname)) {
      responseHeaders.set('content-security-policy', "sandbox; default-src 'none'");
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  }

  stop(): void {
    if (this.lifetime.signal.aborted) {
      return;
    }
    this.lifetime.abort();
    if (this.child && !this.child.killed) {
      this.child.kill();
    }
  }
}
