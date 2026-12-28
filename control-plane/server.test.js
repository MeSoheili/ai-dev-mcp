import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

// Configure isolated temp directories BEFORE importing server.js
const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-mcp-test-'));
process.env.WORKSPACES_DIR = path.join(tmpRoot, 'workspaces');
process.env.DATA_DIR = path.join(tmpRoot, 'data');
process.env.LOGS_DIR = path.join(tmpRoot, 'logs');
process.env.API_TOKEN = 'test_super_secret_token_12345';

const {
  redactSecrets,
  compressOutput,
  extractOutline,
  extractImports,
  resolveSafePath,
  clearGraphCache,
  rateLimitMiddleware,
  resetRateLimiter,
  ensureDirs,
  runTool,
} = await import('./server.js');

await ensureDirs();

test('redactSecrets masks API_TOKEN, Bearer, OpenAI and GitHub tokens', () => {
  const input = 'Authorization: Bearer myjwt.token.here API_KEY=abc123 test_super_secret_token_12345';
  const out = redactSecrets(input);
  assert.ok(!out.includes('test_super_secret_token_12345'));
  assert.ok(!out.includes('myjwt.token.here'));
  assert.ok(out.includes('[REDACTED_API_TOKEN]'));
  assert.ok(out.includes('Bearer [REDACTED]'));
});

test('compressOutput removes ANSI codes, dedupes lines, and truncates long output', () => {
  const repeated = '\x1B[32mOK\x1B[0m\n'.repeat(5);
  const res1 = compressOutput(repeated);
  assert.ok(!res1.includes('\x1B[32m'));
  assert.ok(res1.includes('repeated 5x'));

  const longText = Array.from({ length: 150 }, (_, i) => `line-${i + 1}`).join('\n');
  const res2 = compressOutput(longText);
  assert.ok(res2.includes('lines omitted for token optimization'));
});

test('resolveSafePath blocks path traversal and invalid project_id', () => {
  assert.throws(() => resolveSafePath('../evil', 'index.js'), /Invalid project_id/);
  assert.throws(() => resolveSafePath('proj_12345', '../../etc/passwd'), /Path traversal blocked/);
});

test('extractOutline parses JS, PHP, and Python symbols', () => {
  const code = [
    'export function hello() {}',
    'class UserService {',
    '  public function find($id) {}',
    'def compute(x):',
  ].join('\n');
  const outline = extractOutline(code);
  assert.equal(outline.length, 4);
  assert.equal(outline[0].line, 1);
  assert.equal(outline[3].line, 4);
});

test('extractImports parses JS, PHP, and Python imports', () => {
  assert.deepEqual(extractImports("import fs from 'fs/promises';", '.js'), ['fs/promises']);
  assert.deepEqual(extractImports("require_once 'vendor/autoload.php';", '.php'), ['vendor/autoload.php']);
  assert.deepEqual(extractImports('from os import path', '.py'), ['os']);
});

test('End-to-end project lifecycle, Phase 4 memory, and inspect_tool', async () => {
  const proj = await runTool('create_project', { name: 'unit-test', stack: 'node' });
  assert.ok(proj.id.startsWith('proj_'));

  await runTool('write_file', { project_id: proj.id, path: 'src/app.js', content: 'export const x = 1;\nexport const y = 2;\n' });
  const readRes = await runTool('read_file', { project_id: proj.id, path: 'src/app.js', start_line: 2, end_line: 2 });
  assert.equal(readRes.content, '2: export const y = 2;');

  const memEmpty = await runTool('memory_read', { project_id: proj.id });
  assert.equal(memEmpty.exists, false);

  await runTool('memory_update', { project_id: proj.id, content: 'Arch: Node\nAPI_KEY=secret123', mode: 'replace' });
  const memAfter = await runTool('memory_read', { project_id: proj.id });
  assert.equal(memAfter.exists, true);
  assert.ok(memAfter.content.includes('API_KEY=[REDACTED]'));

  const toolInfo = await runTool('inspect_tool', { tool_name: 'generate_release_notes' });
  assert.equal(toolInfo.name, 'generate_release_notes');

  const del = await runTool('delete_project', { project_id: proj.id });
  assert.equal(del.deleted, proj.id);
});

test('Phase 5: L1 memory + L2 v8 disk cache for get_dependency_graph', async () => {
  const proj = await runTool('create_project', { name: 'cache-test', stack: 'node' });
  await runTool('write_file', {
    project_id: proj.id,
    path: 'src/a.js',
    content: "import { b } from './b.js';\nexport const a = 1;\n",
  });
  await runTool('write_file', {
    project_id: proj.id,
    path: 'src/b.js',
    content: 'export const b = 2;\n',
  });

  // First call builds cache from scratch
  const first = await runTool('get_dependency_graph', { project_id: proj.id });
  assert.equal(first.cache_source, 'none');
  assert.equal(first.cache_hits, 0);
  assert.ok(first.files_scanned >= 2);

  // Second call hits L1 in-memory Map cache
  const second = await runTool('get_dependency_graph', { project_id: proj.id });
  assert.equal(second.cache_source, 'memory');
  assert.equal(second.cache_hits, first.files_scanned);

  // Clear L1 cache -> third call loads from L2 v8 disk cache
  clearGraphCache(proj.id);
  const third = await runTool('get_dependency_graph', { project_id: proj.id });
  assert.equal(third.cache_source, 'disk');
  assert.equal(third.cache_hits, first.files_scanned);

  await runTool('delete_project', { project_id: proj.id });
});

test('Phase 5: rateLimitMiddleware enforces request quota', () => {
  resetRateLimiter();
  const makeReq = () => ({ headers: { authorization: 'Bearer client-1' }, ip: '127.0.0.1' });
  const makeRes = () => ({
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  });

  let passed = 0;
  for (let i = 0; i < 60; i++) {
    rateLimitMiddleware(makeReq(), makeRes(), () => { passed++; });
  }
  assert.equal(passed, 60);

  const blockedRes = makeRes();
  let blockedNext = false;
  rateLimitMiddleware(makeReq(), blockedRes, () => { blockedNext = true; });
  assert.equal(blockedNext, false);
  assert.equal(blockedRes.statusCode, 429);
});

test('Phase 6: cache/log management and get_system_stats', async () => {
  const proj = await runTool('create_project', { name: 'stats-test', stack: 'node' });
  await runTool('write_file', { project_id: proj.id, path: 'index.js', content: 'export const ok = true;\n' });
  await runTool('get_dependency_graph', { project_id: proj.id });

  const stats = await runTool('get_system_stats', {});
  assert.equal(stats.version, '1.7.0');
  assert.ok(stats.l1_cache_projects >= 1);

  const cleared = await runTool('clear_cache', { project_id: proj.id });
  assert.equal(cleared.cleared, 'project');

  const clearedLogs = await runTool('clear_logs', { project_id: proj.id });
  assert.equal(clearedLogs.cleared_logs, proj.id);

  await runTool('delete_project', { project_id: proj.id });
});

test('Phase 6: git_op supports local workflow and blocks force push', async () => {
  const proj = await runTool('create_project', { name: 'git-test', stack: 'node' });
  await runTool('write_file', { project_id: proj.id, path: 'README.md', content: '# Test\n' });

  await runTool('git_op', { project_id: proj.id, op: 'add', files: ['README.md'] });
  const commit = await runTool('git_op', { project_id: proj.id, op: 'commit', message: 'feat: add readme' });
  assert.equal(commit.op, 'commit');

  const log = await runTool('git_op', { project_id: proj.id, op: 'log', limit: 5 });
  assert.ok(log.stdout.includes('feat: add readme'));

  await assert.rejects(
    () => runTool('git_op', { project_id: proj.id, op: 'push', branch: 'main', force: true }),
    /Force push is blocked/
  );

  await runTool('delete_project', { project_id: proj.id });
});

test('Phase 6.1: dynamic encrypted secret vault (set, list, delete)', async () => {
  const proj = await runTool('create_project', { name: 'vault-test', stack: 'node' });

  const setRes = await runTool('secret_set', {
    key: 'GITHUB_TOKEN',
    value: 'ghp_dynamic_test_token_1234567890',
    project_id: proj.id,
  });
  assert.equal(setRes.stored, true);
  assert.equal(setRes.scope, `project:${proj.id}`);

  const listRes = await runTool('secret_list', { project_id: proj.id });
  assert.ok(listRes.project_keys.includes('GITHUB_TOKEN'));

  // Ensure raw secret is NOT stored in plaintext on disk
  const rawVault = await fs.readFile(path.join(process.env.DATA_DIR, 'secrets.enc.json'), 'utf8');
  assert.ok(!rawVault.includes('ghp_dynamic_test_token_1234567890'));

  const delRes = await runTool('secret_delete', { key: 'GITHUB_TOKEN', project_id: proj.id });
  assert.equal(delRes.deleted, true);

  await runTool('delete_project', { project_id: proj.id });
});

test('Phase 7: domain_manage assigns, lists, retrieves, and removes preview-<name>.jkey.ir', async () => {
  const proj = await runTool('create_project', { name: 'vite-preview', stack: 'node' });

  const assigned = await runTool('domain_manage', {
    op: 'assign',
    project_id: proj.id,
    subdomain: 'my-vite-app',
    publish_dir: 'dist',
  });
  assert.equal(assigned.assigned, true);
  assert.equal(assigned.subdomain, 'my-vite-app');
  assert.equal(assigned.url, 'https://preview-my-vite-app.jkey.ir');

  const listRes = await runTool('domain_manage', { op: 'list' });
  assert.ok(listRes.domains.some((d) => d.project_id === proj.id && d.fqdn === 'preview-my-vite-app.jkey.ir'));

  const info = await runTool('domain_manage', { op: 'get_url', project_id: proj.id });
  assert.equal(info.assigned, true);

  await assert.rejects(
    () => runTool('domain_manage', { op: 'assign', project_id: proj.id, subdomain: 'INVALID_SUB!' }),
    /Invalid subdomain/
  );

  const removed = await runTool('domain_manage', { op: 'remove', project_id: proj.id });
  assert.equal(removed.removed, true);
  assert.equal(removed.previous_subdomain, 'my-vite-app');

  await runTool('delete_project', { project_id: proj.id });
});