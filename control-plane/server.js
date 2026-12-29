import express from 'express';
import fs from 'fs/promises';
import { lstatSync, realpathSync } from 'fs';
import { randomBytes as jobBytes } from 'crypto';
import { spawn } from 'child_process';
import path from 'path';
import crypto from 'crypto';
import v8 from 'v8';
import http from 'http';
import net from 'net';
import os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';

const execFileAsync = promisify(execFile);

const SERVER_VERSION = '2.0.0';
const PORT = Number(process.env.PORT || 3000);
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || 'https://api.jkey.ir').replace(/\/+$/, '');
const OAUTH_CLIENT_ID = process.env.OAUTH_CLIENT_ID || 'ai-dev-sandbox';
const OAUTH_CLIENT_SECRET = process.env.OAUTH_CLIENT_SECRET || '';
const WORKSPACES_DIR = process.env.WORKSPACES_DIR || '/workspaces';
const HOST_WORKSPACES_DIR = process.env.HOST_WORKSPACES_DIR || '/srv/ai-dev/workspaces';
const DATA_DIR = process.env.DATA_DIR || '/data';
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const LOGS_DIR = process.env.LOGS_DIR || '/logs';
const API_TOKEN = process.env.API_TOKEN || '';
let SANDBOX_IMAGE = process.env.SANDBOX_IMAGE || 'ai-sandbox:latest';
const PREVIEW_ROOT_DOMAIN = (process.env.PREVIEW_ROOT_DOMAIN || 'jkey.ir').toLowerCase();
const PREVIEW_SUBDOMAIN_PREFIX = (process.env.PREVIEW_SUBDOMAIN_PREFIX || 'preview-').toLowerCase();
const PROJECTS_DB = path.join(DATA_DIR, 'projects.json');
const SECRETS_DB = path.join(DATA_DIR, 'secrets.enc.json');
const MEMORY_REL_PATH = path.join('.ai', 'context.md');
const AUDIT_MAX_BYTES = Number(process.env.AUDIT_MAX_BYTES || 5 * 1024 * 1024);
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 60 * 1000);
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX || 60);
const MAX_MEM_CACHE_PROJECTS = Number(process.env.MAX_MEM_CACHE_PROJECTS || 50);

export const app = express();
app.disable('x-powered-by');
// --- Phase 8: Long-running services, logs & monitoring ---
const SANDBOX_NETWORK = process.env.SANDBOX_NETWORK || 'aidev-net';
const SELF_CONTAINER = process.env.SELF_CONTAINER || os.hostname();
const serviceName = (id) => `aidev-${id}`;

async function docker(args, timeout = 60000) {
  const { stdout, stderr } = await execFileAsync('docker', args, { timeout, maxBuffer: 4 * 1024 * 1024 });
  return { stdout, stderr };
}

// Shared network so this server can reach sandbox containers by name.
export async function ensureNetwork() {
  await docker(['network', 'inspect', SANDBOX_NETWORK]).catch(() => docker(['network', 'create', SANDBOX_NETWORK]));
  try {
    await docker(['network', 'connect', SANDBOX_NETWORK, SELF_CONTAINER]);
  } catch (err) {
    if (!/already exists/i.test(err.stderr || '')) console.warn('network connect failed:', err.stderr || err.message);
  }
}

async function setProjectPort(projectId, port) {
  const db = await loadDb();
  const project = db.projects.find((p) => p.id === projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  if (port) project.port = port;
  else delete project.port;
  await saveDb(db);
}

const removeService = (id) => docker(['rm', '-f', serviceName(id)]).catch(() => {});

export function summarizeResponse(res, body, args = {}) {
  const mode = args.mode || 'summary';
  const max = Math.min(Math.max(Number(args.max_chars) || 300, 1), 4000);
  const out = {
    status: res.statusCode,
    type: res.headers['content-type'],
    ...(res.headers.location && { location: res.headers.location }),
    ...(args.contains && { found: body.includes(args.contains) }),
  };
  if (mode === 'summary') {
    const text = body
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    out.text = redactSecrets(text).slice(0, max);
  } else if (mode === 'raw') {
    out.body = redactSecrets(body).slice(0, max);
  } else if (mode === 'headers') {
    out.headers = res.headers;
  }
  return out;
}

// Commands run as detached jobs so no HTTP request outlives the proxy timeout (~100s).
const MAX_WAIT_MS = Math.min(Number(process.env.EXEC_WAIT_MS) || 45000, 80000);

async function waitForJob(jobId, raw) {
  let exitCode;
  try {
    exitCode = Number((await docker(['wait', jobId], MAX_WAIT_MS)).stdout.trim());
  } catch (err) {
    if (!err.killed) throw err;
  }
  const [info] = JSON.parse((await docker(['inspect', jobId])).stdout);
  const projectId = info.Config.Labels['aidev.project'];
  const logs = await docker(['logs', '--tail', '2000', jobId]);
  if (exitCode === undefined) {
    return {
      running: true,
      job_id: jobId,
      next: 'Call exec_status with this job_id until running is false. Do not rerun the command.',
      output: compressOutput(logs.stdout + logs.stderr, { headLines: 5, tailLines: 15, maxChars: 1500 }),
    };
  }
  const entry = { ts: new Date().toISOString(), project_id: projectId, cmd: info.Config.Cmd.at(-1), exitCode, stdout: logs.stdout, stderr: logs.stderr };
  await fs.appendFile(path.join(LOGS_DIR, `${projectId}.log`), JSON.stringify(entry) + '\n');
  await docker(['rm', '-f', jobId]).catch(() => {});
  return {
    running: false,
    exitCode,
    stdout: compressOutput(logs.stdout, { raw }),
    stderr: compressOutput(logs.stderr, { raw }),
    compressed: !raw,
  };
}

// --- Phase 9: databases, containers, sandbox image ---
const MIRROR = process.env.IMAGE_MIRROR ?? 'docker-mirror.liara.ir/library/';
const SANDBOX_V2 = 'aidev-sandbox:2';
const SANDBOX_DOCKERFILE = `FROM ${MIRROR}node:22-alpine
RUN apk add --no-cache git openssl libc6-compat python3 make g++ sqlite
`;
let sandboxBuild = 'not started';

// Builds in the background; the old image stays in use until this succeeds.
export async function ensureSandboxImage() {
  if (process.env.AUTO_BUILD_SANDBOX === '0') return;
  const use = () => { SANDBOX_IMAGE = SANDBOX_V2; sandboxBuild = 'ready'; };
  if (await docker(['image', 'inspect', SANDBOX_V2]).then(() => true, () => false)) return use();
  sandboxBuild = 'building';
  const child = spawn('docker', ['build', '-t', SANDBOX_V2, '-'], { env: { ...process.env, DOCKER_BUILDKIT: '0' } });
  let tail = '';
  const collect = (d) => { tail = (tail + d).slice(-1500); };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('error', (err) => { sandboxBuild = `failed: ${err.message}`; });
  child.on('close', (code) => (code === 0 ? use() : (sandboxBuild = `failed: ${tail}`)));
  child.stdin.on('error', () => {});
  child.stdin.end(SANDBOX_DOCKERFILE);
}

const ENGINES = {
  postgres: { image: 'postgres:17-alpine', dir: '/var/lib/postgresql/data', port: 5432, memory: '512m',
    env: (pw) => ['POSTGRES_USER=app', 'POSTGRES_DB=app', `POSTGRES_PASSWORD=${pw}`], url: (pw, h) => `postgresql://app:${pw}@${h}:5432/app` },
  mysql: { image: 'mysql:8.4', dir: '/var/lib/mysql', port: 3306, memory: '768m',
    env: (pw) => ['MYSQL_USER=app', 'MYSQL_DATABASE=app', `MYSQL_PASSWORD=${pw}`, `MYSQL_ROOT_PASSWORD=${pw}`], url: (pw, h) => `mysql://app:${pw}@${h}:3306/app` },
  redis: { image: 'redis:7-alpine', dir: '/data', port: 6379, memory: '256m', env: () => [], url: (pw, h) => `redis://:${pw}@${h}:6379` },
};
const dbName = (engine, id) => `aidev-db-${engine}-${id}`;

async function projectDbEnv(projectId) {
  const project = (await loadDb()).projects.find((p) => p.id === projectId);
  const urls = {};
  for (const [engine, { password }] of Object.entries(project?.databases || {})) {
    urls[engine] = ENGINES[engine].url(password, dbName(engine, projectId));
  }
  const env = {
    DATABASE_URL: urls.postgres || urls.mysql || 'file:/workspace/data.db',
    POSTGRES_URL: urls.postgres,
    MYSQL_URL: urls.mysql,
    REDIS_URL: urls.redis,
  };
  return Object.entries(env).filter(([, v]) => v).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
}

const splitArgs = (line) => (line.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((a) => a.replace(/^(["'])(.*)\1$/, '$2'));

async function runDbTool(args) {
  const { op, engine, project_id: id } = args;
  resolveSafePath(id, '.');
  const out = (r) => ({ output: compressOutput(redactSecrets(r.stdout + r.stderr), { raw: Boolean(args.raw), maxChars: 8000 }) });

  if (engine === 'sqlite') {
    if (op !== 'query') throw new Error('sqlite supports only query (it is a file in the project)');
    const { base, target } = resolveSafePath(id, args.file || 'data.db');
    const file = `/workspace/${path.relative(base, target).split(path.sep).join('/')}`;
    return out(await docker(['run', '--rm', '--network=none', '--memory=256m', '-v', `${path.join(HOST_WORKSPACES_DIR, id)}:/workspace`,
      SANDBOX_IMAGE, 'sqlite3', '-header', '-column', file, String(args.query || '.tables')]));
  }

  const spec = ENGINES[engine];
  if (!spec) throw new Error('engine must be postgres, mysql, redis or sqlite');
  const db = await loadDb();
  const project = db.projects.find((p) => p.id === id);
  if (!project) throw new Error(`Project not found: ${id}`);
  const name = dbName(engine, id);
  const saved = project.databases?.[engine];

  if (op === 'create') {
    const image = MIRROR + spec.image;
    if (!(await docker(['image', 'inspect', image]).then(() => true, () => false))) {
      docker(['pull', image], 900000).catch((err) => console.warn('pull failed:', err.stderr || err.message));
      return { created: false, pulling: image, next: 'Image is downloading. Call create again in a minute.' };
    }
    await ensureNetwork();
    const password = saved?.password || jobBytes(16).toString('hex');
    await docker(['rm', '-f', name]).catch(() => {});
    await docker(['run', '-d', '--name', name, '--label', 'aidev=1', '--network', SANDBOX_NETWORK, '--restart', 'unless-stopped',
      `--memory=${spec.memory}`, '--log-opt', 'max-size=5m', '-v', `${name}:${spec.dir}`,
      ...spec.env(password).flatMap((e) => ['-e', e]), image,
      ...(engine === 'redis' ? ['redis-server', '--requirepass', password, '--appendonly', 'yes'] : [])]);
    project.databases = { ...project.databases, [engine]: { password } };
    await saveDb(db);
    return { created: true, host: name, port: spec.port, env: 'DATABASE_URL / POSTGRES_URL / MYSQL_URL / REDIS_URL are injected into new exec and service containers (restart running services)' };
  }
  if (!saved) throw new Error(`No ${engine} database for this project. Use op create.`);
  if (op === 'logs') return out(await docker(['logs', '--tail', '80', name]));
  if (op === 'remove') {
    if (!args.delete_data) throw new Error('remove deletes all data; pass delete_data:true to confirm');
    await docker(['rm', '-f', name]).catch(() => {});
    await docker(['volume', 'rm', name]);
    delete project.databases[engine];
    await saveDb(db);
    return { removed: true };
  }
  if (op !== 'query' && op !== 'status') throw new Error(`Unknown op: ${op}`);
  const query = op === 'status' ? (engine === 'redis' ? 'PING' : 'SELECT 1') : String(args.query || '').trim();
  if (!query) throw new Error('query is required');
  const command = {
    postgres: ['psql', '-h', '127.0.0.1', '-U', 'app', '-d', 'app', '-v', 'ON_ERROR_STOP=1', '-c', query],
    mysql: ['mysql', '-h', '127.0.0.1', '-uapp', 'app', '-e', query],
    redis: ['redis-cli', '--no-auth-warning', ...splitArgs(query)],
  }[engine];
  const auth = { postgres: `PGPASSWORD=${saved.password}`, mysql: `MYSQL_PWD=${saved.password}`, redis: `REDISCLI_AUTH=${saved.password}` }[engine];
  return out(await docker(['exec', '-e', auth, name, ...command]));
}

async function removeProjectDbs(id) {
  for (const engine of Object.keys(ENGINES)) {
    await docker(['rm', '-f', dbName(engine, id)]).catch(() => {});
    await docker(['volume', 'rm', dbName(engine, id)]).catch(() => {});
  }
}

// Only containers created by this server (label aidev=1) can be touched.
async function runContainerTool({ op, container }) {
  const list = async () => (await docker(['ps', '-a', '--filter', 'label=aidev=1', '--format', '{{.Names}} | {{.State}} | {{.Status}}'])).stdout.trim();
  if (op === 'list') return { containers: await list() };
  if (op === 'prune') {
    const done = (await list()).split('\n').filter((l) => /^aidev-job-\S+ \| exited/.test(l)).map((l) => l.split(' ')[0]);
    if (done.length) await docker(['rm', ...done]);
    return { removed: done };
  }
  const commands = { stop: ['stop'], start: ['start'], restart: ['restart'], remove: ['rm', '-f'] };
  if (!commands[op]) throw new Error(`Unknown op: ${op}`);
  const name = assertSafeGitRef(container, 'container');
  const label = (await docker(['inspect', '--format', '{{index .Config.Labels "aidev"}}', name])).stdout.trim();
  if (label !== '1') throw new Error('Only aidev containers can be managed');
  await docker([...commands[op], name]);
  return { done: op, container: name };
}

async function runServiceTool(name, args) {
  if (name === 'server_monitor') {
    const view = String(args.view || 'overview');
    if (view === 'overview') {
      const disk = await fs.statfs(WORKSPACES_DIR);
      return {
        sandbox_image: SANDBOX_IMAGE,
        sandbox_build: compressOutput(sandboxBuild, { maxChars: 800 }),
        load_avg: os.loadavg(),
        cpus: os.cpus().length,
        mem_total_mb: Math.round(os.totalmem() / 1048576),
        mem_free_mb: Math.round(os.freemem() / 1048576),
        disk_free_gb: Math.round((disk.bavail * disk.bsize) / 1e9),
      };
    }
    if (view === 'containers') return { containers: (await docker(['ps', '-a', '--format', '{{.Names}} | {{.State}} | {{.Status}}'])).stdout.trim() };
    if (view === 'stats') return { stats: (await docker(['stats', '--no-stream', '--format', '{{.Name}} | cpu {{.CPUPerc}} | mem {{.MemUsage}}'])).stdout.trim() };
    if (view === 'docker_disk') return { output: (await docker(['system', 'df'])).stdout };
    if (view === 'container_logs') {
      const container = assertSafeGitRef(args.container, 'container');
      const tail = Math.min(Math.max(Number(args.tail || 100), 1), 1000);
      const r = await docker(['logs', '--timestamps', '--tail', String(tail), container]);
      return { container, logs: compressOutput(r.stdout + r.stderr, { headLines: 20, tailLines: 200 }) };
    }
    if (view === 'audit') {
      const raw = await fs.readFile(path.join(LOGS_DIR, 'audit.jsonl'), 'utf8').catch(() => '');
      return { entries: redactSecrets(raw.trim().split('\n').slice(-50).join('\n')) };
    }
    throw new Error(`Unknown view: ${view}`);
  }

  const id = args.project_id;
  resolveSafePath(id, '.');
  const cname = serviceName(id);

  if (name === 'service_start') {
    const cmd = String(args.command || '').trim();
    if (!cmd) throw new Error('command is required');
    const port = args.port ? Number(args.port) : null;
    if (port && !(Number.isInteger(port) && port > 0 && port < 65536)) throw new Error('Invalid port');
    await setProjectPort(id, port);
    await ensureNetwork();
    await removeService(id);
    await docker([
      'run', '-d', '--name', cname, '--label', 'aidev=1', '--network', SANDBOX_NETWORK,
      '--restart', port ? 'unless-stopped' : 'no',
      '--memory=1g', '--cpus=1.5', '--pids-limit=256', '--security-opt', 'no-new-privileges',
      '--log-opt', 'max-size=5m', '--log-opt', 'max-file=2',
      ...(await projectDbEnv(id)), '-e', 'HOST=0.0.0.0', ...(port ? ['-e', `PORT=${port}`] : []),
      '-v', `${path.join(HOST_WORKSPACES_DIR, id)}:/workspace`, '-w', '/workspace',
      SANDBOX_IMAGE, 'sh', '-lc', cmd,
    ]);
    return { started: true, container: cname, port };
  }
  if (name === 'service_status') {
    try {
      const [info] = JSON.parse((await docker(['inspect', cname])).stdout);
      return { exists: true, state: info.State, restarts: info.RestartCount, command: info.Config.Cmd?.at(-1) };
    } catch {
      return { exists: false };
    }
  }
  if (name === 'service_logs') {
    const tail = Math.min(Math.max(Number(args.tail || 100), 1), 1000);
    const r = await docker(['logs', '--timestamps', '--tail', String(tail), cname]);
    return { logs: compressOutput(r.stdout + r.stderr, { raw: Boolean(args.raw), headLines: 20, tailLines: 200 }) };
  }
  if (name === 'service_stop') {
    await removeService(id);
    await setProjectPort(id, null);
    return { stopped: true };
  }
  // http_check
  const db = await loadDb();
  const port = db.projects.find((p) => p.id === id)?.port;
  if (!port) throw new Error('No service port. Start with service_start and a port.');
  const urlPath = `/${String(args.path || '').replace(/^\/+/, '')}`;
  return new Promise((resolve, reject) => {
    const req = http.get({ host: cname, port, path: urlPath, headers: { host: 'localhost' }, timeout: 10000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 200_000) body += c; });
      res.on('end', () => resolve(summarizeResponse(res, body, args)));
    });
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
  });
}

async function findServiceProject(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0].toLowerCase();
  const suffix = `.${PREVIEW_ROOT_DOMAIN}`;
  if (!host.endsWith(suffix) || !host.startsWith(PREVIEW_SUBDOMAIN_PREFIX)) return null;
  const sub = host.slice(PREVIEW_SUBDOMAIN_PREFIX.length, -suffix.length);
  const db = await loadDb();
  return db.projects.find((p) => p.subdomain === sub && p.port) || null;
}

// Reverse proxy preview domains to running services (must stay before body parsers).
app.use('/internal/preview', async (req, res, next) => {
  const project = await findServiceProject(req).catch(() => null);
  if (!project) return next();
  const upstream = http.request(
    { host: serviceName(project.id), port: project.port, method: req.method, path: req.url, headers: { ...req.headers, host: 'localhost' } },
    (r) => { res.writeHead(r.statusCode || 502, r.headers); r.pipe(res); }
  );
  upstream.on('error', () => (res.headersSent ? res.destroy() : res.status(502).send('Service not reachable')));
  req.pipe(upstream);
});

// WebSocket upgrade (Vite HMR, sockets)
async function proxyUpgrade(req, socket, head) {
  socket.on('error', () => socket.destroy());
  const project = await findServiceProject(req).catch(() => null);
  if (!project) return socket.destroy();
  const upstream = net.connect(project.port, serviceName(project.id), () => {
    const url = req.url.replace(/^\/internal\/preview/, '') || '/';
    const headers = Object.entries({ ...req.headers, host: 'localhost' }).map(([k, v]) => `${k}: ${v}`).join('\r\n');
    upstream.write(`${req.method} ${url} HTTP/1.1\r\n${headers}\r\n\r\n`);
    upstream.write(head);
    upstream.pipe(socket).pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
}

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: false }));

// CORS middleware for browser-based MCP clients (Canvas, etc.)
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// --- Phase 1: Output Compression & Secret Redaction ---
const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

export function redactSecrets(text) {
  if (text === null || text === undefined) return '';
  let out = String(text);
  const apiToken = process.env.API_TOKEN || API_TOKEN;
  if (apiToken && apiToken.length >= 8) {
    out = out.split(apiToken).join('[REDACTED_API_TOKEN]');
  }
  out = out
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9]{20,})\b/g, '[REDACTED_OPENAI_KEY]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/(API_KEY|API_TOKEN|SECRET_KEY|PASSWORD|DB_PASS)\s*[:=]\s*['"]?[^\s'"]+['"]?/gi, '$1=[REDACTED]');
  return out;
}

export function compressOutput(text, { raw = false, headLines = 40, tailLines = 60, maxChars = 6000 } = {}) {
  const safe = redactSecrets(text || '');
  if (raw) return safe;

  const cleaned = safe.replace(ANSI_REGEX, '').replace(/\r\n/g, '\n');
  const lines = cleaned.split('\n');

  // Collapse consecutive duplicate lines
  const deduped = [];
  let prev = null;
  let count = 0;
  for (const line of lines) {
    if (line === prev && line.trim() !== '') {
      count++;
    } else {
      if (count > 1) deduped.push(`  ... (previous line repeated ${count}x)`);
      deduped.push(line);
      prev = line;
      count = 1;
    }
  }
  if (count > 1) deduped.push(`  ... (previous line repeated ${count}x)`);

  // Cap characters too, so a single huge line cannot get through
  const capChars = (out) => {
    if (out.length <= maxChars) return out;
    const head = Math.floor(maxChars * 0.3);
    const tail = maxChars - head;
    return `${out.slice(0, head)}\n... [${out.length - maxChars} chars omitted, pass raw:true] ...\n${out.slice(-tail)}`;
  };

  // Truncate middle if too long
  const maxLines = headLines + tailLines + 5;
  if (deduped.length <= maxLines) return capChars(deduped.join('\n'));

  const omitted = deduped.length - headLines - tailLines;
  return capChars([
    ...deduped.slice(0, headLines),
    `\n... [${omitted} lines omitted for token optimization — pass raw:true to see full output] ...\n`,
    ...deduped.slice(-tailLines),
  ].join('\n'));
}

// --- Phase 2: Project Map, Search & File Outline (Language-Agnostic) ---
const IGNORE_DIRS = new Set([
  'node_modules', '.git', 'vendor', '__pycache__', '.venv', 'venv',
  'dist', 'build', '.next', '.nuxt', '.cache', 'coverage', '.idea', '.vscode',
]);

export async function buildProjectTree(
  dir,
  baseDir,
  { maxDepth = 4, maxEntries = 200, depth = 0, state = { count: 0, truncated: false } } = {}
) {
  if (depth > maxDepth || state.count >= maxEntries) {
    state.truncated = true;
    return [];
  }
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));

  const lines = [];
  const indent = '  '.repeat(depth);
  for (const entry of entries) {
    if (state.count >= maxEntries) {
      state.truncated = true;
      break;
    }
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      state.count++;
      lines.push(`${indent}${entry.name}/`);
      const sub = await buildProjectTree(path.join(dir, entry.name), baseDir, {
        maxDepth,
        maxEntries,
        depth: depth + 1,
        state,
      });
      lines.push(...sub);
    } else {
      state.count++;
      lines.push(`${indent}${entry.name}`);
    }
  }
  return lines;
}

export async function searchInProject(
  dir,
  baseDir,
  query,
  { maxResults = 50, results = [], caseSensitive = false } = {}
) {
  if (results.length >= maxResults) return results;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }

  const needle = caseSensitive ? query : query.toLowerCase();
  for (const entry of entries) {
    if (results.length >= maxResults) break;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      await searchInProject(full, baseDir, query, { maxResults, results, caseSensitive });
    } else {
      let stat;
      try {
        stat = await fs.stat(full);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > 512 * 1024) continue;
      let content;
      try {
        content = await fs.readFile(full, 'utf8');
      } catch {
        continue;
      }
      if (content.includes('\0')) continue;
      const rel = path.relative(baseDir, full);
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const hay = caseSensitive ? line : line.toLowerCase();
        if (hay.includes(needle)) {
          results.push({
            file: rel,
            line: i + 1,
            text: redactSecrets(line.trim()).slice(0, 180),
          });
          if (results.length >= maxResults) break;
        }
      }
    }
  }
  return results;
}

export function extractOutline(content) {
  const lines = String(content || '').split(/\r?\n/);
  const patterns = [
    // JS/TS
    /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)/,
    /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/,
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>/,
    // PHP
    /^\s*(?:abstract\s+|final\s+)?(?:class|interface|trait|enum)\s+([A-Za-z0-9_]+)/,
    /^\s*(?:public|protected|private|static|\s)*function\s+([A-Za-z0-9_]+)\s*\(/,
    // Python
    /^\s*(?:async\s+)?def\s+([A-Za-z0-9_]+)\s*\(/,
    /^\s*class\s+([A-Za-z0-9_]+)\s*[:(]/,
    // Go / Rust
    /^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z0-9_]+)\s*\(/,
    /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)/,
    /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z0-9_]+)/,
  ];
  const outline = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const re of patterns) {
      if (re.test(line)) {
        outline.push({ line: i + 1, signature: line.trim().slice(0, 140) });
        break;
      }
    }
  }
  return outline;
}

// --- Phase 3 & Phase 5: Dependency Graph with L1 (Map LRU) + L2 (v8 Disk) Cache ---
const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.php', '.py', '.go', '.rs']);

// L1 in-memory cache: projectId -> { [relPath]: { mtimeMs, size, imports } }
const graphMemCache = new Map();

function getMemGraphCache(projectId) {
  if (!graphMemCache.has(projectId)) return null;
  const data = graphMemCache.get(projectId);
  // Refresh insertion order (LRU behavior)
  graphMemCache.delete(projectId);
  graphMemCache.set(projectId, data);
  return data;
}

function setMemGraphCache(projectId, data) {
  if (graphMemCache.has(projectId)) graphMemCache.delete(projectId);
  graphMemCache.set(projectId, data);
  if (graphMemCache.size > MAX_MEM_CACHE_PROJECTS) {
    const oldestKey = graphMemCache.keys().next().value;
    graphMemCache.delete(oldestKey);
  }
}

export function clearGraphCache(projectId) {
  if (projectId) graphMemCache.delete(projectId);
  else graphMemCache.clear();
}

export function extractImports(content, ext) {
  const deps = new Set();
  const patterns = [];

  if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].includes(ext)) {
    patterns.push(
      /\bimport\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
      /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
      /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
    );
  } else if (ext === '.php') {
    patterns.push(
      /\b(?:require|require_once|include|include_once)\s*\(?\s*['"]([^'"]+)['"]\s*\)?/g,
      /^\s*use\s+([A-Za-z0-9_\\]+)\s*;/gm
    );
  } else if (ext === '.py') {
    patterns.push(
      /^\s*from\s+([A-Za-z0-9_.]+)\s+import\b/gm,
      /^\s*import\s+([A-Za-z0-9_.]+)/gm
    );
  } else {
    patterns.push(/\bimport\s+['"]([^'"]+)['"]/g);
  }

  for (const re of patterns) {
    let m;
    while ((m = re.exec(content)) !== null) {
      if (m[1]) deps.add(m[1].trim());
    }
  }
  return [...deps];
}

export async function buildDependencyGraph(baseDir, { maxFiles = 200, projectId = null } = {}) {
  const cacheFile = projectId ? path.join(CACHE_DIR, `${projectId}.graph.v8`) : null;
  let cachedFiles = projectId ? getMemGraphCache(projectId) : null;
  let cacheSource = cachedFiles ? 'memory' : 'none';

  if (!cachedFiles && cacheFile) {
    try {
      const buf = await fs.readFile(cacheFile);
      const parsed = v8.deserialize(buf);
      if (parsed && typeof parsed === 'object') {
        cachedFiles = parsed;
        cacheSource = 'disk';
        setMemGraphCache(projectId, parsed);
      }
    } catch {
      cachedFiles = {};
    }
  }
  if (!cachedFiles) cachedFiles = {};

  const nextCache = {};
  const graph = {};
  const reverse = {};
  let fileCount = 0;
  let cacheHits = 0;

  async function walk(dir) {
    if (fileCount >= maxFiles) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (fileCount >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORE_DIRS.has(entry.name)) continue;
        await walk(full);
      } else {
        const ext = path.extname(entry.name).toLowerCase();
        if (!CODE_EXTS.has(ext)) continue;
        let stat;
        try {
          stat = await fs.stat(full);
          if (!stat.isFile() || stat.size > 512 * 1024) continue;
        } catch {
          continue;
        }

        const rel = path.relative(baseDir, full);
        const prev = cachedFiles[rel];
        let imports;

        if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
          imports = prev.imports;
          cacheHits++;
        } else {
          let content;
          try {
            content = await fs.readFile(full, 'utf8');
          } catch {
            continue;
          }
          if (content.includes('\0')) continue;
          imports = extractImports(content, ext);
        }

        fileCount++;
        nextCache[rel] = { mtimeMs: stat.mtimeMs, size: stat.size, imports };
        graph[rel] = imports;
        for (const dep of imports) {
          if (!reverse[dep]) reverse[dep] = [];
          reverse[dep].push(rel);
        }
      }
    }
  }

  await walk(baseDir);

  if (projectId) {
    setMemGraphCache(projectId, nextCache);
  }

  if (cacheFile) {
    try {
      await fs.mkdir(CACHE_DIR, { recursive: true });
      const tmp = `${cacheFile}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(tmp, v8.serialize(nextCache));
      await fs.rename(tmp, cacheFile);
    } catch {
      // Cache write failure should not block tool execution
    }
  }

  return { fileCount, cacheHits, cacheSource, truncated: fileCount >= maxFiles, graph, reverse };
}

// --- Phase 4: Persistent Memory & Release Notes Helpers ---
function parseGitStatusPorcelain(statusOut) {
  const files = new Set();
  for (const line of String(statusOut || '').split(/\r?\n/)) {
    if (line.length < 4) continue;
    let filePart = line.slice(3).trim();
    if (filePart.includes(' -> ')) {
      filePart = filePart.split(' -> ').pop().trim();
    }
    if (filePart) files.add(filePart);
  }
  return [...files];
}

// --- Phase 5: Rate Limiter & Audit Log Rotation (Zero-Dependency) ---
const rateBuckets = new Map();

export function rateLimitMiddleware(req, res, next) {
  const key = req.headers.authorization || req.ip || 'anonymous';
  const now = Date.now();
  let bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.start >= RATE_LIMIT_WINDOW_MS) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(key, bucket);
  }
  bucket.count++;
  res.setHeader('X-RateLimit-Limit', String(RATE_LIMIT_MAX));
  res.setHeader('X-RateLimit-Remaining', String(Math.max(0, RATE_LIMIT_MAX - bucket.count)));
  if (bucket.count > RATE_LIMIT_MAX) {
    return res.status(429).json({ error: 'Too many requests' });
  }
  next();
}

export function resetRateLimiter() {
  rateBuckets.clear();
}

async function rotateLogIfNeeded(logPath) {
  try {
    const stat = await fs.stat(logPath);
    if (stat.size >= AUDIT_MAX_BYTES) {
      await fs.rename(logPath, `${logPath}.1`);
    }
  } catch {
    // Log file does not exist yet
  }
}

// --- Phase 6: Scoped Git/GitHub Ops & Cache/Log Management ---
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/\-]{1,120}$/;

function assertSafeGitRef(ref, label = 'ref') {
  const val = String(ref || '').trim();
  if (!val || !SAFE_GIT_REF_RE.test(val) || val.includes('..') || val.startsWith('-')) {
    throw new Error(`Invalid git ${label}: ${val}`);
  }
  return val;
}

// Git runs inside a throwaway sandbox: hooks, filters and .git/config are project-controlled
// and must never execute in the control plane (which holds the Docker socket).
async function sandboxGit(projectId, gitArgs, { token = '', network = false } = {}) {
  resolveSafePath(projectId, '.');
  const env = { ...process.env };
  const envArgs = ['-e', 'HOME=/tmp', '-e', 'GIT_TERMINAL_PROMPT=0'];
  if (token) {
    // Passed by name only, so the token never shows up in the process list.
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraHeader';
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
    envArgs.push('-e', 'GIT_CONFIG_COUNT', '-e', 'GIT_CONFIG_KEY_0', '-e', 'GIT_CONFIG_VALUE_0');
  }
  if (network) await ensureNetwork();
  return execFileAsync('docker', [
    'run', '--rm', `--network=${network ? SANDBOX_NETWORK : 'none'}`,
    '--memory=512m', '--cpus=1', '--pids-limit=128', '--security-opt', 'no-new-privileges',
    ...envArgs,
    '-v', `${path.join(HOST_WORKSPACES_DIR, projectId)}:/workspace`, '-w', '/workspace',
    SANDBOX_IMAGE, 'git',
    '-c', 'safe.directory=/workspace',
    ...(token ? ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'credential.helper=',
      '-c', 'http.sslVerify=true', '-c', 'http.proxy='] : []),
    ...gitArgs,
  ], { env, timeout: 60000, maxBuffer: 2 * 1024 * 1024 });
}

// --- Phase 6.1: Dynamic Encrypted Credential Vault (AES-256-GCM) ---
function getVaultKey() {
  const master = process.env.VAULT_KEY || process.env.API_TOKEN || API_TOKEN;
  if (!master) throw new Error('API_TOKEN or VAULT_KEY is required for secret vault');
  return crypto.createHash('sha256').update(String(master)).digest();
}

function encryptSecret(plainText) {
  const key = getVaultKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

function decryptSecret(payload) {
  const [ivB64, tagB64, dataB64] = String(payload || '').split(':');
  if (!ivB64 || !tagB64 || !dataB64) throw new Error('Malformed encrypted secret');
  const key = getVaultKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]);
  return decrypted.toString('utf8');
}

async function loadSecretsDb() {
  try {
    const raw = await fs.readFile(SECRETS_DB, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : { global: {}, projects: {} };
  } catch {
    return { global: {}, projects: {} };
  }
}

async function saveSecretsDb(db) {
  const tmp = `${SECRETS_DB}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(db, null, 2), 'utf8');
  await fs.rename(tmp, SECRETS_DB);
}

async function getSecretValue(keyName, projectId = null) {
  const db = await loadSecretsDb();
  const enc =
    (projectId && db.projects?.[projectId]?.[keyName]) ||
    db.global?.[keyName] ||
    null;
  if (!enc) return null;
  return decryptSecret(enc);
}

// --- Phase 7: Single-Level Wildcard Preview Domain Helpers (preview-<name>.jkey.ir) ---
const SAFE_SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,50}[a-z0-9])?$/;
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export function normalizeSubdomain(input) {
  let sub = String(input || '').trim().toLowerCase();
  if (sub.startsWith(PREVIEW_SUBDOMAIN_PREFIX)) {
    sub = sub.slice(PREVIEW_SUBDOMAIN_PREFIX.length);
  }
  if (!SAFE_SUBDOMAIN_RE.test(sub)) {
    throw new Error('Invalid subdomain name (use lowercase letters, numbers, and hyphens)');
  }
  return sub;
}

export function buildPreviewFqdn(name) {
  return `${PREVIEW_SUBDOMAIN_PREFIX}${name}.${PREVIEW_ROOT_DOMAIN}`;
}

// --- Auth & Safe Helpers ---
const oauthCodes = new Map(); // code -> { redirectUri, clientId, expiresAt }
const oauthTokens = new Map(); // token -> { clientId, expiresAt }

const TOKENS_DB = path.join(DATA_DIR, 'oauth-tokens.json');
async function loadTokens() {
  try {
    for (const [k, v] of JSON.parse(await fs.readFile(TOKENS_DB, 'utf8'))) oauthTokens.set(k, v);
  } catch {
    // none saved yet
  }
}
const saveTokens = () => fs.writeFile(TOKENS_DB, JSON.stringify([...oauthTokens]), { mode: 0o600 }).catch(() => {});

function pruneOAuthMaps() {
  const now = Date.now();
  for (const [k, v] of oauthCodes.entries()) {
    if (v.expiresAt <= now) oauthCodes.delete(k);
  }
  for (const [k, v] of oauthTokens.entries()) {
    if (v.expiresAt <= now) oauthTokens.delete(k);
  }
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function auth(req, res, next) {
  const expected = process.env.API_TOKEN || API_TOKEN;
  if (!expected) return res.status(500).json({ error: 'API_TOKEN not configured' });
  const hdr = req.headers.authorization || '';
  const token = hdr.startsWith('Bearer ') ? hdr.slice(7).trim() : '';
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  // 1) Support static API_TOKEN
  if (timingSafeEqualStr(token, expected)) {
    return next();
  }
  // 2) Support issued OAuth 2.0 Bearer tokens
  pruneOAuthMaps();
  const oauthEntry = oauthTokens.get(token);
  if (oauthEntry && oauthEntry.expiresAt > Date.now()) {
    return next();
  }
  return res.status(401).json({ error: 'Unauthorized' });
}

export async function ensureDirs() {
  await fs.mkdir(WORKSPACES_DIR, { recursive: true });
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(CACHE_DIR, { recursive: true });
  await fs.mkdir(LOGS_DIR, { recursive: true });
  try {
    await fs.access(PROJECTS_DB);
  } catch {
    await fs.writeFile(PROJECTS_DB, JSON.stringify({ projects: [] }, null, 2));
  }
}

async function loadDb() {
  try {
    const raw = await fs.readFile(PROJECTS_DB, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.projects) ? parsed : { projects: [] };
  } catch {
    return { projects: [] };
  }
}

async function saveDb(db) {
  const tmp = `${PROJECTS_DB}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(db, null, 2), 'utf8');
  await fs.rename(tmp, PROJECTS_DB);
}

// Follow symlinks: the deepest existing part of the path must stay inside the project.
// A dangling link makes realpathSync throw, which also blocks writes through it.
function assertNoSymlinkEscape(base, target) {
  let current = target;
  while (current !== base) {
    try {
      lstatSync(current);
      break;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      current = path.dirname(current);
    }
  }
  if (current === base) return;
  const realBase = realpathSync(base);
  let real;
  try {
    real = realpathSync(current);
  } catch {
    throw new Error('Path traversal blocked (broken symlink)');
  }
  if (real !== realBase && !real.startsWith(realBase + path.sep)) {
    throw new Error('Path traversal blocked (symlink)');
  }
}

export function resolveSafePath(projectId, relPath = '.') {
  if (!projectId || !/^[a-zA-Z0-9_-]{4,64}$/.test(String(projectId))) {
    throw new Error('Invalid project_id');
  }
  const safeRel = typeof relPath === 'string' && relPath.trim() ? relPath : '.';
  const base = path.resolve(WORKSPACES_DIR, String(projectId));
  const target = path.resolve(base, safeRel);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new Error('Path traversal blocked');
  }
  assertNoSymlinkEscape(base, target);
  return { base, target };
}

async function appendAudit(entry) {
  try {
    const logPath = path.join(LOGS_DIR, 'audit.jsonl');
    await rotateLogIfNeeded(logPath);
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
    await fs.appendFile(logPath, line, 'utf8');
  } catch {
    // Audit logging must not crash the request path
  }
}

// --- Tool Execution ---
export async function runTool(name, args = {}) {
  switch (name) {
    case 'create_project': {
      const id = `proj_${crypto.randomBytes(6).toString('hex')}`;
      const stack = ['node', 'php', 'fullstack'].includes(args.stack) ? args.stack : 'node';
      const { base } = resolveSafePath(id, '.');
      await fs.mkdir(base, { recursive: true });
      await execFileAsync('git', ['init'], { cwd: base });

      if (stack === 'node' || stack === 'fullstack') {
        await fs.writeFile(
          path.join(base, 'package.json'),
          JSON.stringify(
            { name: args.name || id, private: true, scripts: { test: 'node -e "console.log(\'ok\')"' } },
            null,
            2
          )
        );
      }
      if (stack === 'php' || stack === 'fullstack') {
        await fs.writeFile(path.join(base, 'index.php'), '<?php echo "ok\\n";\n');
      }

      const db = await loadDb();
      const project = { id, name: args.name || id, stack, createdAt: new Date().toISOString() };
      db.projects.push(project);
      await saveDb(db);
      return project;
    }

    case 'list_projects': {
      const db = await loadDb();
      return { projects: db.projects };
    }

    case 'delete_project': {
      const { base } = resolveSafePath(args.project_id, '.');
      await removeService(args.project_id);
      await removeProjectDbs(args.project_id);
      await fs.rm(base, { recursive: true, force: true });
      clearGraphCache(args.project_id);
      const db = await loadDb();
      db.projects = db.projects.filter((p) => p.id !== args.project_id);
      await saveDb(db);
      return { deleted: args.project_id };
    }

    case 'list_files': {
      const { target } = resolveSafePath(args.project_id, args.path || '.');
      const entries = await fs.readdir(target, { withFileTypes: true });
      return {
        entries: entries.map((e) => ({ name: e.name, type: e.isDirectory() ? 'dir' : 'file' })),
      };
    }

    case 'get_project_map': {
      const { base } = resolveSafePath(args.project_id, '.');
      const maxDepth = Math.min(Math.max(Number(args.max_depth || 4), 1), 8);
      const maxEntries = Math.min(Math.max(Number(args.max_entries || 200), 10), 500);
      const state = { count: 0, truncated: false };
      const lines = await buildProjectTree(base, base, { maxDepth, maxEntries, state });
      return {
        project_id: args.project_id,
        entries_count: state.count,
        truncated: state.truncated,
        tree: lines.join('\n'),
      };
    }

    case 'search_code': {
      const { base } = resolveSafePath(args.project_id, '.');
      const query = String(args.query || '').trim();
      if (!query) throw new Error('query is required');
      const maxResults = Math.min(Math.max(Number(args.max_results || 50), 1), 100);
      const caseSensitive = Boolean(args.case_sensitive);
      const results = await searchInProject(base, base, query, { maxResults, caseSensitive });
      return {
        query,
        count: results.length,
        truncated: results.length >= maxResults,
        results,
      };
    }

    case 'get_file_outline': {
      if (!args.path) throw new Error('path is required');
      const { target } = resolveSafePath(args.project_id, args.path);
      const content = await fs.readFile(target, 'utf8');
      const lines = content.split(/\r?\n/);
      const outline = extractOutline(content);
      return {
        path: args.path,
        total_lines: lines.length,
        symbols_count: outline.length,
        outline,
      };
    }

    case 'get_dependency_graph': {
      const { base } = resolveSafePath(args.project_id, '.');
      const maxFiles = Math.min(Math.max(Number(args.max_files || 200), 10), 500);
      const { fileCount, cacheHits, cacheSource, truncated, graph } = await buildDependencyGraph(base, {
        maxFiles,
        projectId: args.project_id,
      });
      return {
        project_id: args.project_id,
        files_scanned: fileCount,
        cache_hits: cacheHits,
        cache_source: cacheSource,
        truncated,
        dependencies: Object.fromEntries(
          Object.entries(graph)
            .filter(([file]) => !args.path || file.startsWith(args.path))
            .map(([file, deps]) => [file, args.local_only ? deps.filter((d) => /^(\.|@\/)/.test(d)) : deps])
            .filter(([, deps]) => deps.length)
        ),
      };
    }

    case 'get_diff_impact': {
      const { base } = resolveSafePath(args.project_id, '.');
      let changedFiles = [];
      try {
        const { stdout: statusOut } = await sandboxGit(args.project_id, ['status', '--porcelain']);
        changedFiles = parseGitStatusPorcelain(statusOut);
      } catch {
        changedFiles = [];
      }

      if (!changedFiles.length) {
        return {
          project_id: args.project_id,
          changed_files: [],
          impacted_files: [],
          message: 'No uncommitted changes detected.',
        };
      }

      const { reverse } = await buildDependencyGraph(base, { maxFiles: 200, projectId: args.project_id });
      const impacted = new Set();

      for (const file of changedFiles) {
        const baseNameNoExt = path.basename(file, path.extname(file));
        for (const [depKey, dependents] of Object.entries(reverse)) {
          if (depKey.includes(baseNameNoExt) || depKey.includes(file)) {
            for (const d of dependents) {
              if (!changedFiles.includes(d)) impacted.add(d);
            }
          }
        }
      }

      return {
        project_id: args.project_id,
        changed_files: changedFiles,
        impacted_files: [...impacted],
      };
    }

    case 'inspect_tool': {
      const toolName = String(args.tool_name || '').trim();
      if (!toolName) {
        return {
          tools: TOOL_DEFS.map((t) => ({ name: t.name, description: t.description })),
        };
      }
      const found = TOOL_DEFS.find((t) => t.name === toolName);
      if (!found) throw new Error(`Tool not found: ${toolName}`);
      return found;
    }

    // --- Phase 4: Memory & Release Notes ---
    case 'memory_read': {
      const { target } = resolveSafePath(args.project_id, MEMORY_REL_PATH);
      try {
        const content = await fs.readFile(target, 'utf8');
        return {
          project_id: args.project_id,
          path: MEMORY_REL_PATH,
          exists: true,
          content: redactSecrets(content),
        };
      } catch {
        return {
          project_id: args.project_id,
          path: MEMORY_REL_PATH,
          exists: false,
          content: '',
        };
      }
    }

    case 'memory_update': {
      const { target } = resolveSafePath(args.project_id, MEMORY_REL_PATH);
      const mode = args.mode === 'append' ? 'append' : 'replace';
      const safeContent = redactSecrets(String(args.content ?? ''));
      await fs.mkdir(path.dirname(target), { recursive: true });

      let finalContent = safeContent;
      if (mode === 'append') {
        let existing = '';
        try {
          existing = await fs.readFile(target, 'utf8');
        } catch {
          existing = '';
        }
        finalContent = existing ? `${existing.replace(/\s+$/, '')}\n\n${safeContent}\n` : `${safeContent}\n`;
      }

      await fs.writeFile(target, finalContent, 'utf8');
      return {
        project_id: args.project_id,
        path: MEMORY_REL_PATH,
        mode,
        updated: true,
        length: finalContent.length,
      };
    }

    case 'generate_release_notes': {
      const { base } = resolveSafePath(args.project_id, '.');
      const maxCommits = Math.min(Math.max(Number(args.max_commits || 30), 1), 200);
      const sinceTag = String(args.since_tag || '').trim();
      const rangeArgs = sinceTag ? [`${sinceTag}..HEAD`] : ['-n', String(maxCommits)];

      let commitsRaw = '';
      try {
        if (sinceTag) assertSafeGitRef(sinceTag, 'tag');
        const { stdout } = await sandboxGit(args.project_id, ['log', ...rangeArgs, '--pretty=format:%h|%s']);
        commitsRaw = stdout.trim();
      } catch (err) {
        return {
          project_id: args.project_id,
          commits_count: 0,
          markdown: '',
          message: err.stderr || err.message || 'No git commits found.',
        };
      }

      if (!commitsRaw) {
        return {
          project_id: args.project_id,
          commits_count: 0,
          markdown: 'No commits in range.',
        };
      }

      const lines = commitsRaw.split(/\r?\n/).filter(Boolean);
      const groups = { feat: [], fix: [], other: [] };
      for (const line of lines) {
        const [hash, ...rest] = line.split('|');
        const msg = redactSecrets(rest.join('|').trim());
        if (/^feat(\(.+\))?:/i.test(msg)) groups.feat.push(`- ${msg} (\`${hash}\`)`);
        else if (/^fix(\(.+\))?:/i.test(msg)) groups.fix.push(`- ${msg} (\`${hash}\`)`);
        else groups.other.push(`- ${msg} (\`${hash}\`)`);
      }

      const sections = ['## Release Notes'];
      if (groups.feat.length) sections.push('\n### Features\n' + groups.feat.join('\n'));
      if (groups.fix.length) sections.push('\n### Fixes\n' + groups.fix.join('\n'));
      if (groups.other.length) sections.push('\n### Other Changes\n' + groups.other.join('\n'));

      return {
        project_id: args.project_id,
        commits_count: lines.length,
        since_tag: sinceTag || null,
        markdown: sections.join('\n'),
      };
    }

    case 'read_file': {
      if (!args.path) throw new Error('path is required');
      const { target } = resolveSafePath(args.project_id, args.path);
      const rawContent = await fs.readFile(target, 'utf8');
      const lines = rawContent.split(/\r?\n/);
      const totalLines = lines.length;

      const startLine = args.start_line ? Math.max(1, Number(args.start_line)) : 1;
      const endLine = Math.min(totalLines, args.end_line ? Number(args.end_line) : startLine + 299);
      const slice = lines.slice(startLine - 1, endLine);
      const numbered = slice.map((l, idx) => `${startLine + idx}: ${l}`).join('\n');

      return {
        path: args.path,
        total_lines: totalLines,
        start_line: startLine,
        end_line: endLine,
        content: redactSecrets(numbered),
        ...(endLine < totalLines && { truncated: true }),
      };
    }

    case 'read_files': {
      const paths = Array.isArray(args.paths) ? args.paths.slice(0, 10) : [];
      if (!paths.length) throw new Error('paths is required');
      const files = [];
      for (const p of paths) {
        try {
          files.push(await runTool('read_file', { project_id: args.project_id, path: p }));
        } catch (err) {
          files.push({ path: p, error: err.code || err.message });
        }
      }
      return { files };
    }

    case 'write_files': {
      const files = Array.isArray(args.files) ? args.files : [];
      if (!files.length) throw new Error('files is required');
      // Validate every path before writing anything
      for (const f of files) {
        if (!f?.path || typeof f.content !== 'string') throw new Error('Each file needs path and content');
        resolveSafePath(args.project_id, f.path);
      }
      for (const f of files) await runTool('write_file', { project_id: args.project_id, ...f });
      return { written: files.length };
    }

    case 'write_file': {
      if (!args.path) throw new Error('path is required');
      const { target } = resolveSafePath(args.project_id, args.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, String(args.content ?? ''), 'utf8');
      return { path: args.path, written: true };
    }

    case 'patch_file': {
      if (!args.path) throw new Error('path is required');
      const { target } = resolveSafePath(args.project_id, args.path);
      const current = await fs.readFile(target, 'utf8');
      if (typeof args.search !== 'string' || !current.includes(args.search)) {
        throw new Error('Search block not found in file');
      }
      const matches = args.search ? current.split(args.search).length - 1 : 0;
      if (matches !== 1 && !args.replace_all) {
        throw new Error(`Search block matches ${matches} times; make it unique or pass replace_all`);
      }
      const value = String(args.replace ?? '');
      // Function replacer keeps $&, $$ etc. literal
      const updated = args.replace_all
        ? current.replaceAll(args.search, () => value)
        : current.replace(args.search, () => value);
      await fs.writeFile(target, updated, 'utf8');
      return { path: args.path, patched: true };
    }

    case 'exec_ephemeral': {
      resolveSafePath(args.project_id, '.');
      const cmd = String(args.command || '').trim();
      if (!cmd) throw new Error('command is required');
      const seconds = Math.ceil(Math.min(Math.max(Number(args.timeout_ms || 600000), 1000), 1800000) / 1000);
      if (args.network !== false) await ensureNetwork();
      // One job per project: parallel installs corrupt node_modules.
      const busy = (await docker(['ps', '--filter', `label=aidev.project=${args.project_id}`, '--format', '{{.Names}}'])).stdout
        .split('\n').find((n) => n.startsWith('aidev-job-'));
      if (busy) {
        return {
          started: false,
          running: true,
          job_id: busy,
          message: 'Another job is still running for this project, so this command was NOT started. Wait with exec_status.',
        };
      }
      const jobId = `aidev-job-${jobBytes(6).toString('hex')}`;
      await docker([
        'run', '-d', '--init', '--name', jobId, '--label', 'aidev=1', '--label', `aidev.project=${args.project_id}`,
        `--network=${args.network === false ? 'none' : SANDBOX_NETWORK}`,
        '--memory=1g', '--cpus=1.5', '--pids-limit=256', '--security-opt', 'no-new-privileges',
        '--log-opt', 'max-size=2m', '--log-opt', 'max-file=1',
        ...(await projectDbEnv(args.project_id)),
        '-v', `${path.join(HOST_WORKSPACES_DIR, args.project_id)}:/workspace`, '-w', '/workspace',
        SANDBOX_IMAGE, 'timeout', String(seconds), 'sh', '-lc', cmd,
      ]);
      return waitForJob(jobId, Boolean(args.raw));
    }

    case 'db_manage':
      return runDbTool(args);

    case 'container_manage':
      return runContainerTool(args);

    case 'exec_status': {
      const jobId = String(args.job_id || '');
      if (!/^aidev-job-[a-f0-9]{12}$/.test(jobId)) throw new Error('Invalid job_id');
      if (args.stop) {
        await docker(['rm', '-f', jobId]);
        return { stopped: true };
      }
      return waitForJob(jobId, Boolean(args.raw));
    }

    case 'get_logs': {
      const { project_id } = args;
      resolveSafePath(project_id, '.');
      const lines = Math.min(Math.max(Number(args.lines || 5), 1), 20);
      const logPath = path.join(LOGS_DIR, `${project_id}.log`);
      try {
        const raw = await fs.readFile(logPath, 'utf8');
        const arr = raw.trim().split('\n').filter(Boolean).slice(-lines);
        const opts = { headLines: 10, tailLines: 30, maxChars: 1500 };
        return {
          entries: arr.map((l) => {
            const e = JSON.parse(l);
            return {
              ts: e.ts,
              cmd: compressOutput(e.cmd, { maxChars: 300 }),
              exitCode: e.exitCode,
              stdout: compressOutput(e.stdout, opts),
              stderr: compressOutput(e.stderr, opts),
            };
          }),
        };
      } catch {
        return { entries: [] };
      }
    }

    // --- Phase 6: Cache, Log & System Management ---
    case 'clear_cache': {
      const projectId = args.project_id ? String(args.project_id).trim() : null;
      if (projectId) {
        resolveSafePath(projectId, '.');
        clearGraphCache(projectId);
        const cacheFile = path.join(CACHE_DIR, `${projectId}.graph.v8`);
        await fs.rm(cacheFile, { force: true });
        return { cleared: 'project', project_id: projectId };
      }
      clearGraphCache();
      await fs.rm(CACHE_DIR, { recursive: true, force: true });
      await fs.mkdir(CACHE_DIR, { recursive: true });
      return { cleared: 'all' };
    }

    case 'clear_logs': {
      const { project_id } = args;
      resolveSafePath(project_id, '.');
      const logPath = path.join(LOGS_DIR, `${project_id}.log`);
      await fs.rm(logPath, { force: true });
      return { cleared_logs: project_id };
    }

    case 'get_system_stats': {
      const mem = process.memoryUsage();
      const db = await loadDb();
      let diskCacheFiles = 0;
      try {
        const entries = await fs.readdir(CACHE_DIR);
        diskCacheFiles = entries.filter((f) => f.endsWith('.graph.v8')).length;
      } catch {
        diskCacheFiles = 0;
      }
      return {
        version: SERVER_VERSION,
        uptime_seconds: Math.round(process.uptime()),
        projects_count: db.projects.length,
        l1_cache_projects: graphMemCache.size,
        l1_cache_max: MAX_MEM_CACHE_PROJECTS,
        l2_disk_cache_files: diskCacheFiles,
        memory_mb: {
          rss: Math.round(mem.rss / 1024 / 1024),
          heap_used: Math.round(mem.heapUsed / 1024 / 1024),
          heap_total: Math.round(mem.heapTotal / 1024 / 1024),
        },
        rate_limit_buckets: rateBuckets.size,
      };
    }

    // --- Phase 6: Safe Git & GitHub Repository Management ---
    case 'git_op': {
      const { base } = resolveSafePath(args.project_id, '.');
      const op = String(args.op || '').trim();
      const remote = assertSafeGitRef(args.remote || 'origin', 'remote');
      const resolvedToken =
        args.github_token ||
        (await getSecretValue('GITHUB_TOKEN', args.project_id)) ||
        process.env.GITHUB_TOKEN ||
        '';
      const runGit = async (gitArgs, useAuth = false) => {
        const { stdout, stderr } = await sandboxGit(args.project_id, gitArgs, {
          token: useAuth ? String(resolvedToken).trim() : '',
          network: useAuth,
        });
        return {
          stdout: compressOutput(stdout, { raw: Boolean(args.raw) }),
          stderr: compressOutput(stderr, { raw: Boolean(args.raw) }),
        };
      };

      switch (op) {
        case 'status': {
          const res = await runGit(['status', '--short', '--branch']);
          return { op, ...res };
        }
        case 'diff': {
          const diffArgs = ['diff'];
          if (args.stat_only) diffArgs.push('--stat');
          if (args.staged) diffArgs.push('--staged');
          if (args.path) {
            resolveSafePath(args.project_id, args.path);
            diffArgs.push('--', args.path);
          }
          const res = await runGit(diffArgs);
          return { op, ...res };
        }
        case 'log': {
          const limit = Math.min(Math.max(Number(args.limit || 20), 1), 100);
          const res = await runGit(['log', `-n`, String(limit), '--oneline', '--decorate']);
          return { op, ...res };
        }
        case 'branch_list': {
          const res = await runGit(['branch', '-a']);
          return { op, ...res };
        }
        case 'checkout': {
          const branch = assertSafeGitRef(args.branch, 'branch');
          const checkoutArgs = args.create ? ['checkout', '-b', branch] : ['checkout', branch];
          const res = await runGit(checkoutArgs);
          return { op, branch, ...res };
        }
        case 'add': {
          const targets = Array.isArray(args.files) && args.files.length ? args.files : ['.'];
          for (const f of targets) {
            if (f !== '.') resolveSafePath(args.project_id, f);
          }
          const res = await runGit(['add', '--', ...targets]);
          return { op, files: targets, ...res };
        }
        case 'commit': {
          const message = String(args.message || '').trim();
          if (!message) throw new Error('commit message is required');
          const authorName = String(args.author_name || 'AI Dev MCP').trim().slice(0, 80);
          const authorEmail = String(args.author_email || 'mcp@local.dev').trim().slice(0, 120);
          const res = await runGit([
            '-c', `user.name=${authorName}`,
            '-c', `user.email=${authorEmail}`,
            'commit', '-m', message,
          ]);
          return { op, message, ...res };
        }
        case 'tag': {
          const tag = assertSafeGitRef(args.tag, 'tag');
          const message = String(args.message || tag).trim();
          const res = await runGit(['tag', '-a', tag, '-m', message]);
          return { op, tag, ...res };
        }
        case 'remote_set': {
          const url = String(args.url || '').trim();
          if (!/^https:\/\/[A-Za-z0-9._\-\/:]+$/.test(url)) {
            throw new Error('Only clean https:// remote URLs without embedded credentials are allowed');
          }
          try {
            await runGit(['remote', 'set-url', remote, url]);
          } catch {
            await runGit(['remote', 'add', remote, url]);
          }
          return { op, remote, url };
        }
        case 'pull': {
          const branch = args.branch ? assertSafeGitRef(args.branch, 'branch') : null;
          const pullArgs = branch ? ['pull', remote, branch] : ['pull', remote];
          const res = await runGit(pullArgs, true);
          return { op, remote, branch, ...res };
        }
        case 'push': {
          if (args.force) {
            throw new Error('Force push is blocked for safety');
          }
          const branch = assertSafeGitRef(args.branch, 'branch');
          const pushArgs = ['push', remote, branch];
          if (args.set_upstream) pushArgs.splice(1, 0, '-u');
          if (args.tags) pushArgs.push('--tags');
          const res = await runGit(pushArgs, true);
          return { op, remote, branch, ...res };
        }
        default:
          throw new Error(`Unsupported git op: ${op}`);
      }
    }

    // --- Phase 6.1: Dynamic Secret Vault Tools ---
    case 'secret_set': {
      const keyName = String(args.key || '').trim();
      if (!/^[A-Z0-9_]{2,64}$/.test(keyName)) {
        throw new Error('Invalid secret key (use UPPER_SNAKE_CASE, 2-64 chars)');
      }
      const value = String(args.value ?? '');
      if (!value) throw new Error('secret value is required');
      const projectId = args.project_id ? String(args.project_id).trim() : null;
      if (projectId) resolveSafePath(projectId, '.');

      const db = await loadSecretsDb();
      if (!db.global) db.global = {};
      if (!db.projects) db.projects = {};
      const encrypted = encryptSecret(value);

      if (projectId) {
        if (!db.projects[projectId]) db.projects[projectId] = {};
        db.projects[projectId][keyName] = encrypted;
      } else {
        db.global[keyName] = encrypted;
      }
      await saveSecretsDb(db);
      return { stored: true, key: keyName, scope: projectId ? `project:${projectId}` : 'global' };
    }

    case 'secret_list': {
      const projectId = args.project_id ? String(args.project_id).trim() : null;
      if (projectId) resolveSafePath(projectId, '.');
      const db = await loadSecretsDb();
      return {
        global_keys: Object.keys(db.global || {}),
        project_keys: projectId ? Object.keys(db.projects?.[projectId] || {}) : [],
      };
    }

    case 'secret_delete': {
      const keyName = String(args.key || '').trim();
      const projectId = args.project_id ? String(args.project_id).trim() : null;
      if (projectId) resolveSafePath(projectId, '.');
      const db = await loadSecretsDb();
      if (projectId && db.projects?.[projectId]) {
        delete db.projects[projectId][keyName];
      } else if (db.global) {
        delete db.global[keyName];
      }
      await saveSecretsDb(db);
      return { deleted: true, key: keyName, scope: projectId ? `project:${projectId}` : 'global' };
    }

    // --- Phase 7: Single-Level Wildcard Preview Management (preview-<name>.jkey.ir) ---
    case 'domain_manage': {
      const op = String(args.op || '').trim();
      const db = await loadDb();

      switch (op) {
        case 'list': {
          return {
            pattern: `${PREVIEW_SUBDOMAIN_PREFIX}<name>.${PREVIEW_ROOT_DOMAIN}`,
            domains: db.projects
              .filter((p) => p.subdomain)
              .map((p) => {
                const fqdn = buildPreviewFqdn(p.subdomain);
                return {
                  project_id: p.id,
                  name: p.name,
                  subdomain: p.subdomain,
                  fqdn,
                  url: `https://${fqdn}`,
                  publish_dir: p.publish_dir || 'dist',
                };
              }),
          };
        }

        case 'assign': {
          const { project_id } = args;
          resolveSafePath(project_id, '.');
          const project = db.projects.find((p) => p.id === project_id);
          if (!project) throw new Error(`Project not found: ${project_id}`);

          const subdomain = normalizeSubdomain(args.subdomain || project_id.replace(/_/g, '-'));
          const conflict = db.projects.find((p) => p.subdomain === subdomain && p.id !== project_id);
          if (conflict) throw new Error(`Subdomain already assigned to project ${conflict.id}`);

          const publishDir = String(args.publish_dir || 'dist').replace(/^\/+|\/+$/g, '') || 'dist';
          resolveSafePath(project_id, publishDir);

          project.subdomain = subdomain;
          project.publish_dir = publishDir;
          await saveDb(db);

          const fqdn = buildPreviewFqdn(subdomain);
          return {
            assigned: true,
            project_id,
            subdomain,
            fqdn,
            url: `https://${fqdn}`,
            publish_dir: publishDir,
          };
        }

        case 'get_url': {
          const { project_id } = args;
          resolveSafePath(project_id, '.');
          const project = db.projects.find((p) => p.id === project_id);
          if (!project) throw new Error(`Project not found: ${project_id}`);
          if (!project.subdomain) {
            return { project_id, assigned: false, url: null };
          }
          const fqdn = buildPreviewFqdn(project.subdomain);
          return {
            project_id,
            assigned: true,
            subdomain: project.subdomain,
            fqdn,
            url: `https://${fqdn}`,
            publish_dir: project.publish_dir || 'dist',
          };
        }

        case 'remove': {
          const { project_id } = args;
          resolveSafePath(project_id, '.');
          const project = db.projects.find((p) => p.id === project_id);
          if (!project) throw new Error(`Project not found: ${project_id}`);
          const old = project.subdomain || null;
          delete project.subdomain;
          delete project.publish_dir;
          await saveDb(db);
          return { removed: true, project_id, previous_subdomain: old };
        }

        default:
          throw new Error(`Unsupported domain_manage op: ${op}`);
      }
    }

    case 'service_start':
    case 'service_status':
    case 'service_logs':
    case 'service_stop':
    case 'http_check':
    case 'server_monitor':
      return runServiceTool(name, args);

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// --- MCP Tool Definitions ---
export const TOOL_DEFS = [
  {
    name: 'create_project',
    description: 'Create isolated dev workspace',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        stack: { type: 'string', enum: ['node', 'php', 'fullstack'] },
      },
    },
  },
  {
    name: 'list_projects',
    description: 'List projects',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'delete_project',
    description: 'Delete project workspace',
    inputSchema: {
      type: 'object',
      properties: { project_id: { type: 'string' } },
      required: ['project_id'],
    },
  },
  {
    name: 'list_files',
    description: 'List files in project',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        path: { type: 'string' },
      },
      required: ['project_id'],
    },
  },
  {
    name: 'get_project_map',
    description: 'Get compact project directory tree (ignores heavy dirs like node_modules, .git, vendor)',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        max_depth: { type: 'number', description: 'Max directory depth (default 4)' },
        max_entries: { type: 'number', description: 'Max entries to return (default 200)' },
      },
      required: ['project_id'],
    },
  },
  {
    name: 'search_code',
    description: 'Fast text search across project files (max 50 results, secret-redacted)',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        query: { type: 'string' },
        max_results: { type: 'number', description: 'Max results (default 50, max 100)' },
        case_sensitive: { type: 'boolean' },
      },
      required: ['project_id', 'query'],
    },
  },
  {
    name: 'get_file_outline',
    description: 'Extract line-numbered outline (functions, classes, methods) without reading whole file',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        path: { type: 'string' },
      },
      required: ['project_id', 'path'],
    },
  },
  {
    name: 'get_dependency_graph',
    description: 'Extract import/require/use dependency graph with L1 RAM + L2 v8 disk cache',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        max_files: { type: 'number', description: 'Max files to scan (default 200, max 500)' },
        path: { type: 'string', description: 'Only files under this prefix' },
        local_only: { type: 'boolean', description: 'Only local imports' },
      },
      required: ['project_id'],
    },
  },
  {
    name: 'get_diff_impact',
    description: 'Analyze uncommitted git changes and find impacted dependent files (blast radius)',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
      },
      required: ['project_id'],
    },
  },
  {
    name: 'inspect_tool',
    description: 'Inspect full inputSchema of a specific MCP tool (or list compact tool summaries)',
    inputSchema: {
      type: 'object',
      properties: {
        tool_name: { type: 'string', description: 'Optional tool name to inspect' },
      },
    },
  },
  {
    name: 'memory_read',
    description: 'Read persistent project context from .ai/context.md',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
      },
      required: ['project_id'],
    },
  },
  {
    name: 'memory_update',
    description: 'Update or append persistent project context in .ai/context.md (secret-redacted)',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        content: { type: 'string' },
        mode: { type: 'string', enum: ['replace', 'append'] },
      },
      required: ['project_id', 'content'],
    },
  },
  {
    name: 'generate_release_notes',
    description: 'Generate compact markdown release notes from git commit history',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        since_tag: { type: 'string', description: 'Optional git tag to compare from' },
        max_commits: { type: 'number', description: 'Max commits (default 30, max 200)' },
      },
      required: ['project_id'],
    },
  },
  {
    name: 'read_file',
    description: 'Read file content (300 lines per call unless end_line is set)',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        path: { type: 'string' },
        start_line: { type: 'number', description: '1-based start line' },
        end_line: { type: 'number', description: '1-based end line' },
      },
      required: ['project_id', 'path'],
    },
  },
  {
    name: 'read_files',
    description: 'Read up to 10 files in one call',
    inputSchema: {
      type: 'object',
      properties: { project_id: { type: 'string' }, paths: { type: 'array', items: { type: 'string' } } },
      required: ['project_id', 'paths'],
    },
  },
  {
    name: 'write_files',
    description: 'Write several files in one call',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        files: {
          type: 'array',
          items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
        },
      },
      required: ['project_id', 'files'],
    },
  },
  {
    name: 'write_file',
    description: 'Write file content',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['project_id', 'path', 'content'],
    },
  },
  {
    name: 'patch_file',
    description: 'Replace text block in file',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        path: { type: 'string' },
        search: { type: 'string' },
        replace: { type: 'string' },
        replace_all: { type: 'boolean' },
      },
      required: ['project_id', 'path', 'search', 'replace'],
    },
  },
  {
    name: 'exec_ephemeral',
    description: 'Run a one-off command in the Docker sandbox (internet on by default; use for npm install, build, test). Long commands return running:true and a job_id; poll exec_status. Use service_start for servers',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        command: { type: 'string' },
        timeout_ms: { type: 'number' },
        raw: { type: 'boolean', description: 'Return uncompressed output' },
        network: { type: 'boolean', description: 'Internet access (default true)' },
      },
      required: ['project_id', 'command'],
    },
  },
  {
    name: 'exec_status',
    description: 'Wait for or stop a long exec_ephemeral job',
    inputSchema: {
      type: 'object',
      properties: { job_id: { type: 'string' }, stop: { type: 'boolean' }, raw: { type: 'boolean' } },
      required: ['job_id'],
    },
  },
  {
    name: 'db_manage',
    description: 'Per-project PostgreSQL, MySQL, Redis (containers) and SQLite (file). create, status, query (SQL or redis command), logs, remove',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        op: { type: 'string', enum: ['create', 'status', 'query', 'logs', 'remove'] },
        engine: { type: 'string', enum: ['postgres', 'mysql', 'redis', 'sqlite'] },
        query: { type: 'string' },
        file: { type: 'string', description: 'SQLite file (default data.db)' },
        delete_data: { type: 'boolean' },
        raw: { type: 'boolean' },
      },
      required: ['project_id', 'op', 'engine'],
    },
  },
  {
    name: 'container_manage',
    description: 'Manage containers created by this server. prune removes finished jobs',
    inputSchema: {
      type: 'object',
      properties: { op: { type: 'string', enum: ['list', 'stop', 'start', 'restart', 'remove', 'prune'] }, container: { type: 'string' } },
      required: ['op'],
    },
  },
  {
    name: 'get_logs',
    description: 'Read execution error/output logs',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        lines: { type: 'number', description: 'Entries (default 5, max 20)' },
      },
      required: ['project_id'],
    },
  },
  {
    name: 'clear_cache',
    description: 'Clear L1 RAM and L2 v8 disk graph cache (for one project or all)',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Optional project_id; omit to clear all' },
      },
    },
  },
  {
    name: 'clear_logs',
    description: 'Clear execution log file for a project',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
      },
      required: ['project_id'],
    },
  },
  {
    name: 'get_system_stats',
    description: 'Get MCP server memory, uptime, cache, and project statistics',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'git_op',
    description: 'Safe local & GitHub git operations (status, diff, log, branch_list, checkout, add, commit, tag, remote_set, pull, push; force push blocked, token never saved)',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        op: {
          type: 'string',
          enum: ['status', 'diff', 'log', 'branch_list', 'checkout', 'add', 'commit', 'tag', 'remote_set', 'pull', 'push'],
        },
        branch: { type: 'string' },
        create: { type: 'boolean' },
        files: { type: 'array', items: { type: 'string' } },
        path: { type: 'string' },
        staged: { type: 'boolean' },
        stat_only: { type: 'boolean', description: 'diff: changed files summary only' },
        message: { type: 'string' },
        tag: { type: 'string' },
        remote: { type: 'string' },
        url: { type: 'string' },
        set_upstream: { type: 'boolean' },
        tags: { type: 'boolean' },
        limit: { type: 'number' },
        github_token: { type: 'string', description: 'Optional ephemeral token for pull/push (never persisted)' },
        raw: { type: 'boolean' },
      },
      required: ['project_id', 'op'],
    },
  },
  {
    name: 'secret_set',
    description: 'Store an encrypted credential (AES-256-GCM) dynamically for global or project CI/CD use (e.g. GITHUB_TOKEN)',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'UPPER_SNAKE_CASE key name (e.g. GITHUB_TOKEN)' },
        value: { type: 'string', description: 'Secret value (encrypted at rest, never logged)' },
        project_id: { type: 'string', description: 'Optional project_id to scope the secret' },
      },
      required: ['key', 'value'],
    },
  },
  {
    name: 'secret_list',
    description: 'List stored credential key names (values are never returned)',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Optional project_id' },
      },
    },
  },
  {
    name: 'secret_delete',
    description: 'Delete a stored credential from the encrypted vault',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        project_id: { type: 'string', description: 'Optional project_id' },
      },
      required: ['key'],
    },
  },
  {
    name: 'domain_manage',
    description: 'Manage single-level preview subdomains for projects (preview-<name>.jkey.ir) without reloading Caddy',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['assign', 'list', 'get_url', 'remove'] },
        project_id: { type: 'string' },
        subdomain: { type: 'string', description: 'Project slug (e.g. my-app -> preview-my-app.jkey.ir)' },
        publish_dir: { type: 'string', description: 'Output directory to serve (default: dist)' },
      },
      required: ['op'],
    },
  },
  ...[
    ['service_start', 'Start a long-running container (dev server, API, or background job). Server must listen on 0.0.0.0:port, e.g. "npx vite --host 0.0.0.0 --port 5173". Then domain_manage assign gives a public URL',
      { command: { type: 'string' }, port: { type: 'number', description: 'Omit for background jobs' } }, ['command']],
    ['service_status', 'State, exit code and restart count of the project service', {}, []],
    ['service_logs', 'Console output of the project service', { tail: { type: 'number' }, raw: { type: 'boolean' } }, []],
    ['service_stop', 'Stop and remove the project service', {}, []],
    ['http_check', 'HTTP GET against the running service. Returns status and short page text by default',
      { path: { type: 'string' }, mode: { type: 'string', enum: ['summary', 'status', 'headers', 'raw'] }, contains: { type: 'string' }, max_chars: { type: 'number' } }, []],
  ].map(([name, description, props, required]) => ({
    name,
    description,
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, ...props }, required: ['project_id', ...required] },
  })),
  {
    name: 'server_monitor',
    description: 'Read-only server monitoring: host load/memory/disk, containers, stats, docker disk, container logs, audit log',
    inputSchema: {
      type: 'object',
      properties: {
        view: { type: 'string', enum: ['overview', 'containers', 'stats', 'docker_disk', 'container_logs', 'audit'] },
        container: { type: 'string', description: 'For container_logs' },
        tail: { type: 'number' },
      },
    },
  },
];

// TOOL_PROFILE=core advertises only everyday tools (all tools stay callable).
const CORE_TOOLS = new Set([
  'create_project', 'list_projects', 'read_file', 'read_files', 'write_file', 'write_files', 'patch_file',
  'list_files', 'search_code', 'exec_ephemeral', 'exec_status', 'db_manage', 'container_manage', 'service_start', 'service_logs', 'http_check',
  'domain_manage', 'git_op', 'inspect_tool',
]);
export function listedTools(profile = process.env.TOOL_PROFILE) {
  return profile === 'core' ? TOOL_DEFS.filter((t) => CORE_TOOLS.has(t.name)) : TOOL_DEFS;
}

// --- HTTP Routes ---
app.get('/health', (_req, res) => res.json({ ok: true, version: SERVER_VERSION }));

// --- OAuth 2.0 Endpoints (ChatGPT MCP Connector Compatible) ---
app.get('/.well-known/oauth-authorization-server', (_req, res) => {
  res.json({
    issuer: PUBLIC_BASE_URL,
    authorization_endpoint: `${PUBLIC_BASE_URL}/oauth/authorize`,
    token_endpoint: `${PUBLIC_BASE_URL}/oauth/token`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: ['mcp'],
  });
});

app.get('/oauth/authorize', (req, res) => {
  const clientId = String(req.query.client_id || '');
  const redirectUri = String(req.query.redirect_uri || '');
  const state = String(req.query.state || '');
  const responseType = String(req.query.response_type || 'code');

  if (!redirectUri || responseType !== 'code') {
    return res.status(400).send('Invalid OAuth authorize request');
  }

  const esc = (s) =>
    String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(`<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>اتصال OAuth به AI Dev MCP</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #020617; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { background: #0f172a; border: 1px solid #1e293b; border-radius: 16px; padding: 28px; width: 100%; max-width: 400px; box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
    h1 { font-size: 18px; margin: 0 0 8px; color: #10b981; }
    p { font-size: 13px; color: #94a3b8; margin: 0 0 18px; line-height: 1.6; }
    label { display: block; font-size: 12px; color: #cbd5e1; margin-bottom: 6px; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 10px; border: 1px solid #334155; background: #020617; color: #fff; font-family: monospace; margin-bottom: 16px; }
    button { width: 100%; padding: 11px; border-radius: 10px; border: none; background: #10b981; color: #022c22; font-weight: 700; cursor: pointer; font-size: 14px; }
    button:hover { background: #34d399; }
  </style>
</head>
<body>
  <div class="card">
    <h1>تأیید اتصال OAuth به MCP</h1>
    <p>کلاینت <strong>${esc(clientId || 'ChatGPT')}</strong> درخواست دسترسی به ابزارهای <strong>ai-dev-sandbox</strong> را دارد.</p>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${esc(clientId)}" />
      <input type="hidden" name="redirect_uri" value="${esc(redirectUri)}" />
      <input type="hidden" name="state" value="${esc(state)}" />
      <label for="api_token">توکن سرور (API_TOKEN):</label>
      <input id="api_token" name="api_token" type="password" dir="ltr" required placeholder="Enter API_TOKEN" />
      <button type="submit">تأیید و اتصال</button>
    </form>
  </div>
</body>
</html>`);
});

app.post('/oauth/authorize', (req, res) => {
  const clientId = String(req.body.client_id || '');
  const redirectUri = String(req.body.redirect_uri || '');
  const state = String(req.body.state || '');
  const submittedToken = String(req.body.api_token || '').trim();
  const expected = process.env.API_TOKEN || API_TOKEN;

  if (!redirectUri) return res.status(400).send('Missing redirect_uri');
  if (!expected || !submittedToken || !timingSafeEqualStr(submittedToken, expected)) {
    return res.status(401).send('Invalid API_TOKEN. Please go back and try again.');
  }

  pruneOAuthMaps();
  const code = `mcp_code_${crypto.randomBytes(24).toString('base64url')}`;
  oauthCodes.set(code, {
    clientId,
    redirectUri,
    expiresAt: Date.now() + 5 * 60 * 1000, // 5 minutes
  });

  const targetUrl = new URL(redirectUri);
  targetUrl.searchParams.set('code', code);
  if (state) targetUrl.searchParams.set('state', state);
  return res.redirect(targetUrl.toString());
});

app.post('/oauth/token', (req, res) => {
  pruneOAuthMaps();
  const grantType = String(req.body.grant_type || '');
  if (grantType !== 'authorization_code') {
    return res.status(400).json({ error: 'unsupported_grant_type' });
  }

  const code = String(req.body.code || '').trim();
  const redirectUri = String(req.body.redirect_uri || '').trim();
  const record = oauthCodes.get(code);
  if (!record || record.expiresAt <= Date.now()) {
    return res.status(400).json({ error: 'invalid_grant' });
  }
  if (redirectUri && record.redirectUri && redirectUri !== record.redirectUri) {
    return res.status(400).json({ error: 'invalid_grant' });
  }

  // Optional secret verification if configured via env
  const expectedSecret = process.env.OAUTH_CLIENT_SECRET || OAUTH_CLIENT_SECRET;
  if (expectedSecret) {
    let providedSecret = String(req.body.client_secret || '');
    const authHdr = req.headers.authorization || '';
    if (!providedSecret && authHdr.startsWith('Basic ')) {
      const decoded = Buffer.from(authHdr.slice(6), 'base64').toString('utf8');
      const sep = decoded.indexOf(':');
      if (sep !== -1) providedSecret = decoded.slice(sep + 1);
    }
    if (!providedSecret || !timingSafeEqualStr(providedSecret, expectedSecret)) {
      return res.status(401).json({ error: 'invalid_client' });
    }
  }

  oauthCodes.delete(code);
  const accessToken = `mcp_tok_${crypto.randomBytes(32).toString('base64url')}`;
  const expiresIn = 30 * 24 * 60 * 60; // 30 days
  oauthTokens.set(accessToken, {
    clientId: record.clientId || OAUTH_CLIENT_ID,
    expiresAt: Date.now() + expiresIn * 1000,
  });
  saveTokens();

  return res.json({
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: expiresIn,
    scope: 'mcp',
  });
});

// Single-level preview static server (called by Caddy for preview-<name>.jkey.ir)
app.get('/internal/preview/*', async (req, res) => {
  try {
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0].toLowerCase();
    const suffix = `.${PREVIEW_ROOT_DOMAIN}`;
    if (!rawHost.endsWith(suffix)) {
      return res.status(404).send('Preview domain not matched');
    }
    const label = rawHost.slice(0, -suffix.length);
    if (!label.startsWith(PREVIEW_SUBDOMAIN_PREFIX)) {
      return res.status(404).send('Preview prefix not matched');
    }
    const subdomain = label.slice(PREVIEW_SUBDOMAIN_PREFIX.length);
    const db = await loadDb();
    const project = db.projects.find((p) => p.subdomain === subdomain);
    if (!project) {
      return res.status(404).send(`No project assigned to ${rawHost}`);
    }

    const publishDir = project.publish_dir || 'dist';
    const reqPath = decodeURIComponent(req.params[0] || '').replace(/^\/+/, '');
    const { base: distBase, target } = resolveSafePath(project.id, path.join(publishDir, reqPath || 'index.html'));

    let fileToServe = target;
    try {
      const stat = await fs.stat(fileToServe);
      if (stat.isDirectory()) {
        fileToServe = resolveSafePath(project.id, path.join(publishDir, reqPath, 'index.html')).target;
      }
    } catch {
      const resolvedFallback = resolveSafePath(project.id, path.join(publishDir, 'index.html'));
      fileToServe = resolvedFallback.target;
    }

    const ext = path.extname(fileToServe).toLowerCase();
    const content = await fs.readFile(fileToServe);
    res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
    return res.send(content);
  } catch {
    return res.status(404).send('Preview asset not found');
  }
});

app.post('/api/tools/:name', auth, rateLimitMiddleware, async (req, res) => {
  try {
    const result = await runTool(req.params.name, req.body || {});
    await appendAudit({ tool: req.params.name, ok: true });
    res.json({ ok: true, result });
  } catch (err) {
    await appendAudit({ tool: req.params.name, ok: false, error: err.message });
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get('/mcp', (_req, res) => res.set('Allow', 'POST').sendStatus(405));

app.post('/mcp', auth, rateLimitMiddleware, async (req, res) => {
  const { id, method, params } = req.body || {};
  const reply = (result) => res.json({ jsonrpc: '2.0', id, result });
  if (method && id === undefined) return res.sendStatus(202); // notifications
  if (method === 'ping') return reply({});
  if (method === 'initialize') {
    return reply({
      protocolVersion: '2024-11-05',
      serverInfo: { name: 'ai-dev-sandbox', version: SERVER_VERSION },
      capabilities: { tools: {} },
    });
  }
  if (method === 'tools/list') return reply({ tools: listedTools() });
  if (method === 'tools/call') {
    try {
      const data = await runTool(params?.name, params?.arguments || {});
      await appendAudit({ mcp_tool: params?.name, ok: true });
      return reply({ content: [{ type: 'text', text: JSON.stringify(data) }] });
    } catch (err) {
      const message = redactSecrets(err.stderr || err.message);
      await appendAudit({ mcp_tool: params?.name, ok: false, error: message });
      return reply({ content: [{ type: 'text', text: message }], isError: true });
    }
  }
  return res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
});

// --- Graceful Startup & Shutdown (Only when executed directly) ---
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await ensureDirs();
  await loadTokens();
  ensureSandboxImage().catch((err) => console.warn('sandbox build failed:', err.message));
  await ensureNetwork().catch((err) => console.warn('network setup failed:', err.message));
  const server = app.listen(PORT, () => console.log(`control-plane v${SERVER_VERSION} listening on :${PORT}`));
  server.on('upgrade', proxyUpgrade);
  const shutdown = (signal) => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}