// @ts-check
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const root = fileURLToPath(new URL('../', import.meta.url));
const project = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const windows = process.platform === 'win32';
const [npm, ...prefix] = process.env.npm_execpath
  ? [process.execPath, process.env.npm_execpath]
  : windows ? ['cmd.exe', '/d', '/c', 'npm.cmd'] : ['npm'];

function runNpm(cwd, ...args) {
  // npm 12 injects this setting into lifecycle scripts, then rejects it on a nested local install.
  const env = { ...process.env };
  delete env.npm_config_allow_scripts;
  execFileSync(npm, [...prefix, ...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd, env, windowsHide: true, timeout: 60000 });
}

function checkDependencies(manifest) {
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.deepEqual(Object.keys(manifest[field] ?? {}), [], `Runtime dependencies must stay empty (${field})`);
  }
}

function listTarGzEntries(tgzPath) {
  const buf = gunzipSync(readFileSync(tgzPath));
  const entries = [];
  let offset = 0;
  let longName = null;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every(b => b === 0)) break;
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const sizeOctal = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = sizeOctal ? parseInt(sizeOctal, 8) : 0;
    const typeFlag = String.fromCharCode(header[156]);
    const dataStart = offset + 512;
    if (typeFlag === 'L') {
      longName = buf.subarray(dataStart, dataStart + size).toString('utf8').replace(/\0.*$/, '');
    } else if (typeFlag !== 'x' && typeFlag !== 'g') {
      const fullName = longName ?? (prefix ? `${prefix}/${rawName}` : rawName);
      longName = null;
      if (fullName) entries.push(fullName.replace(/^\.\//, ''));
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

checkDependencies(project);

// Exercise the actual npm shim and packaged files in isolation from the checkout.
const cwd = mkdtempSync(path.join(tmpdir(), 'video qa pack-'));
try {
  runNpm(root, 'pack', '--silent', '--pack-destination', cwd);
  const archives = readdirSync(cwd).filter(name => name.endsWith('.tgz'));
  assert.equal(archives.length, 1);
  const tarEntries = new Set(listTarGzEntries(path.join(cwd, archives[0])));
  assert.ok(tarEntries.has('package/README.md'), 'tarball must include root package/README.md');
  assert.ok(!tarEntries.has('package/README.zh-CN.md'), 'tarball must NOT include root package/README.zh-CN.md');
  assert.ok(tarEntries.has('package/agents/video-blind-reviewer.md'), 'tarball must include video-blind-reviewer.md');
  assert.ok(tarEntries.has('package/agents/video-feed-scroller.md'), 'tarball must include video-feed-scroller.md');
  assert.ok(tarEntries.has('package/docs/README.zh-CN.md'), 'tarball must include package/docs/README.zh-CN.md');
  writeFileSync(path.join(cwd, 'package.json'), '{"private":true}');
  runNpm(cwd, 'install', './' + archives[0]);
  const manifest = path.join(cwd, 'node_modules', project.name, 'package.json');
  checkDependencies(JSON.parse(readFileSync(manifest, 'utf8')));

  function run(args, input = '') {
    const bin = path.join('node_modules', '.bin', 'video-qa-mcp');
    return execFileSync(windows ? 'cmd.exe' : bin,
      windows ? ['/d', '/c', bin + '.cmd', ...args] : args,
      { cwd, encoding: 'utf8', input, timeout: 15000, windowsHide: true });
  }
  assert.equal(run(['--version']).trim(), project.version);
  assert.match(run(['skill']), /name: video-qa/);
  writeFileSync(path.join(cwd, 'FACTS.md'), 'Retention 70%');
  writeFileSync(path.join(cwd, 'Video.tsx'), 'export function Video() { return <div>99%</div> }');
  const requests = [
    { id: 1, method: 'initialize' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'qa_facts', arguments: {
      facts_path: 'FACTS.md', target_paths: ['Video.tsx'], strict: true,
    } } },
  ].map(req => JSON.stringify({ jsonrpc: '2.0', ...req }));
  for (const args of [[], ['--mcp']]) {
    const replies = run(args, requests.join('\n') + '\n').trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.equal(replies.length, requests.length);
    const response = id => replies.find(reply => reply.id === id).result;
    assert.equal(response(1).serverInfo.version, project.version);
    assert.ok(response(2).tools.some(tool => tool.name === 'qa_facts'));
    assert.ok(!response(3).isError, response(3).content[0].text);
    const facts = JSON.parse(response(3).content[0].text);
    assert.equal(facts.unverified_count, 1);
    assert.equal(facts.ok, false);
  }
  console.log(`PASS ${archives[0]} (offline install, CLI, skill, default MCP and --mcp)`);
} finally {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
}
