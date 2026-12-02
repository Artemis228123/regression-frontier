import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeDiagnostic } from '../src/model.mjs';

// Capture in a disposable repository. The project repository is never a Git target.
const directory = mkdtempSync(tmpdir() + '/frontier-bisect-');
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
Object.assign(env, {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_AUTHOR_NAME: 'Benchmark', GIT_AUTHOR_EMAIL: 'bench@example.invalid',
  GIT_COMMITTER_NAME: 'Benchmark', GIT_COMMITTER_EMAIL: 'bench@example.invalid',
  GIT_AUTHOR_DATE: '2024-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2024-01-01T00:00:00Z',
  LC_ALL: 'C', LANG: 'C',
});
async function git(args, { input, accepted = [0] } = {}) {
  const paths = ['input', 'output', 'error'].map(name => join(directory, name));
  writeFileSync(paths[0], input ?? '');
  const stdio = paths.map((path, index) => openSync(path, index ? 'w' : 'r'));
  let status;
  try {
    const child = spawn('git', ['-C', directory, ...args], { env, stdio, windowsHide: true });
    [status] = await once(child, 'close');
  } finally {
    stdio.forEach(closeSync);
  }
  const stdout = readFileSync(paths[1], 'utf8');
  const stderr = readFileSync(paths[2], 'utf8');
  if (!accepted.includes(status)) {
    throw new Error(sanitizeDiagnostic(stderr || stdout || 'Git failed'));
  }
  return { status, output: stdout.trim().replaceAll('\r\n', '\n') };
}

async function capture(id, parents, introductions, unavailable) {
  const tree = (await git(['mktree'], { input: '' })).output;
  const shas = [];
  const outcomes = {};
  for (const [index, links] of parents.entries()) {
    const sha = (await git(['commit-tree', tree, ...links.flatMap(parent => ['-p', shas[parent]])], { input: id + '/' + index + '\n' })).output;
    outcomes[sha] = introductions.includes(index) || links.some(parent => outcomes[shas[parent]] === 'fail') ? 'fail' : 'pass';
    shas.push(sha);
  }
  const tip = shas.at(-1);
  await git(['update-ref', '--no-deref', 'HEAD', tip]);
  const log = (await git(['log', '--topo-order', '--format=%H %P', tip])).output;
  const skips = unavailable.map(index => shas[index]);
  const initial = [{ sha: shas[0], outcome: 'pass' }, { sha: tip, outcome: 'fail' }];
  let bad = tip;
  const good = [shas[0]];
  const skipped = new Set();
  const steps = [];
  let result = await git(['bisect', 'start', '--no-checkout', bad, ...good], { accepted: [0, 2] });
  while (!/is the first bad commit|could be any of/.test(result.output)) {
    if (steps.length >= shas.length) throw new Error('Git bisect did not terminate.');
    const sha = (await git(['rev-parse', 'BISECT_HEAD'])).output;
    const eligible = (await git(['rev-list', bad, '--not', ...good])).output.split('\n')
      .filter(candidate => candidate !== bad && !skipped.has(candidate)).sort();
    const outcome = skips.includes(sha) ? 'skip' : outcomes[sha];
    steps.push({ sha, eligible, outcome, output: result.output });
    if (outcome === 'fail') bad = sha;
    if (outcome === 'pass') good.push(sha);
    if (outcome === 'skip') skipped.add(sha);
    result = await git(['bisect', { fail: 'bad', pass: 'good', skip: 'skip' }[outcome]], { accepted: [0, 2] });
  }
  const stop = { reason: result.status === 2 ? 'ambiguous-after-skips' : 'first-bad', ...result };
  const transcript = (await git(['bisect', 'log'])).output;
  await git(['bisect', 'reset']);
  return { id, log, initial, outcomes, skips, steps, stop, transcript };
}

try {
  await git(['init', '--bare', '--object-format=sha1', '--initial-branch=main']);
  const chain = [[], [0], [1], [2], [3], [4], [5]];
  const merge = [[], [0], [0], [1], [2], [3, 4], [5]];
  const bundle = {
    schemaVersion: 1,
    gitVersion: (await git(['--version'])).output,
    cases: [
      await capture('linear', chain, [3], []),
      await capture('parallel-introductions', merge, [1, 4], []),
      await capture('unavailable-boundary', chain, [3], [2, 3]),
    ],
  };
  writeFileSync(new URL('./git-bisect.v1.json', import.meta.url), JSON.stringify(bundle, null, 2) + '\n');
} catch (error) {
  process.stderr.write(sanitizeDiagnostic(error.message) + '\n');
  process.exitCode = 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
