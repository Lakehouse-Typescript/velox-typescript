import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'velox-consumer-'));
const installed = join(dir, 'node_modules', 'velox-typescript');
const run = (command, args, cwd = dir) =>
  execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const npm = (args, cwd) => run(process.execPath, [process.env.npm_execpath, ...args], cwd);
const node = (...args) => run(process.execPath, args);
const compile = (...files) =>
  run(join(root, 'node_modules', '.bin', 'tsc'), [
    '--strict',
    '--noEmit',
    '--target',
    'es2023',
    '--module',
    'nodenext',
    '--typeRoots',
    join(root, 'node_modules', '@types'),
    '--types',
    'node',
    ...files,
  ]);

try {
  const [pkg] = JSON.parse(npm(['pack', '--json', '--ignore-scripts', '--pack-destination', dir], root));
  const files = new Set(pkg.files.map((file) => file.path));
  for (const name of [
    'package.json',
    'LICENSE',
    'README.md',
    'FEATURES.md',
    'examples/orders.ts',
    'examples/stream.ts',
    'examples/files.ts',
    'docs/PLANS.md',
    'docs/ARROW.md',
    'docs/SUBSTRAIT.md',
    'docs/PARQUET.md',
  ])
    assert.ok(files.has(name), 'Missing ' + name);
  for (const name of files) assert.doesNotMatch(name, /^(src|node_modules|scripts|test)\//);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', private: true }));
  const install = ['install', '--offline', '--no-fund', '--no-audit', '--ignore-scripts'];
  npm([...install, './' + pkg.filename]);
  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  for (const [name, entry] of Object.entries(manifest.exports)) {
    for (const file of typeof entry === 'string' ? [entry] : Object.values(entry)) {
      assert.ok(existsSync(join(installed, file)), name + ' must resolve to ' + file);
    }
  }
  assert.deepEqual(
    readdirSync(join(dir, 'node_modules')).filter((name) => !name.startsWith('.')),
    ['velox-typescript'],
  );
  for (const sample of ['orders.ts', 'stream.ts', 'files.ts'])
    copyFileSync(join(installed, 'examples', sample), join(dir, sample));
  copyFileSync(join(root, 'test', 'types.ts'), join(dir, 'types.ts'));
  compile('orders.ts', 'stream.ts', 'types.ts');
  assert.match(node('orders.ts'), /Oslo.*44.*2.*1/);
  assert.match(node('stream.ts'), /5, 12, 19, 26/);
  assert.equal(
    node(
      '-e',
      `const {fromColumns}=require('velox-typescript'); fromColumns({id:[7]}).toRows().then(rows=>console.log(rows[0].id));`,
    ).trim(),
    '7',
  );
  node('--input-type=module', '-e', "import 'velox-typescript/substrait'");
  const readme = readFileSync(join(installed, 'README.md'), 'utf8');
  const quickstart = readme.match(/\x60{3}js\n([\s\S]*?)\x60{3}/);
  assert.ok(quickstart);
  assert.match(node('--input-type=module', '-e', quickstart[1]), /east.*20.*west.*9/s);
  const peers = Object.keys(manifest.peerDependencies);
  npm([...install, ...peers.map((name) => join(root, 'node_modules', name))]);
  const snippets = [];
  for (const file of readdirSync(join(installed, 'docs'))) {
    const guide = readFileSync(join(installed, 'docs', file), 'utf8');
    for (const [, code] of guide.matchAll(/\x60{3}ts\n([\s\S]*?)\x60{3}/g)) {
      const filename = file + '.' + snippets.length + '.ts';
      writeFileSync(join(dir, filename), code);
      snippets.push(filename);
    }
  }
  compile('files.ts', ...snippets);
  assert.match(node('files.ts'), /apple.*9n.*pear.*8n/s);
  for (const file of snippets) node(file);
  console.log(
    pkg.filename,
    pkg.size,
    'bytes. Clean install, declarations, ESM, CommonJS, optional peers, examples and',
    snippets.length,
    'guide snippets passed.',
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
