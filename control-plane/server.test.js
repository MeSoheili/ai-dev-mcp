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