import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { runCli } from '../../bin/cli.mjs';
import { EvidenceError, testKey } from '../../src/model.mjs';
import { createAnalysisService, loadSeed, startServer } from '../../src/service.mjs';

const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const identity = testKey('Suite', 'case');
const xml = '<testsuite><testcase classname="Suite" name="case"/></testsuite>';
const snapshot = { log: a, reports: [{ sha: a, source: 'upload.xml', xml }] };

function dependencies(overrides = {}) {
  return {
    analyze({ reviews }) {
      return { status: 'consistent', allPassFeasible: !reviews.some(review => review.outcome === 'fail'),
        candidates: [], contradiction: null };
    },
    rankProbes(input, analysis) {
      assert.ok(input.history);
      return { status: analysis.status === 'inconsistent' ? 'inconsistent' : 'settled', probes: [] };
    },
    expandCertificate({ history }, sha) {
      if (!history.commits.some(commit => commit.sha === sha)) {
        throw new EvidenceError('INVALID_CERTIFICATE', 'Unknown certificate.');
      }
      return { sha, pass: [], fail: [sha] };
    },
    ...overrides,
  };
}

async function listen(t, options = {}) {
  const server = await startServer({
    service: createAnalysisService(dependencies()), open: false, seed: await loadSeed(), ...options,
  });
  t.after(server.close);
  return server.url;
}

function post(url, snapshot, { path = '/api/analyze', headers } = {}) {
  return fetch(url + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(snapshot),
  });
}

test('serves the seed and allowlisted assets, calls launcher and rejects missing assets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'frontier-assets-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'index.html'), '<title>Example workbench</title>');
  await writeFile(join(dir, 'extra.html'), '<title>Unlisted</title>');
  const launched = [];
  const url = await listen(t, { assetRoot: pathToFileURL(dir + '/'), open: true, launch: value => launched.push(value) });
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual(launched, [url]);
  const seedResponse = await fetch(url + '/api/seed');
  const seed = await seedResponse.json();
  assert.deepEqual(seed, await loadSeed());
  assert.equal(seed.reports.length, 4);
  assert.equal((await post(url, seed)).status, 200);

  const index = await fetch(url + '/');
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /^text\/html/);
  assert.equal(await index.text(), '<title>Example workbench</title>');
  for (const path of ['/app.mjs', '/extra.html', '/%2e%2e%2fsamples/incident.json']) {
    const missing = await fetch(url + path);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, 'NOT_FOUND');
  }
});

test('bounds UTF-8 request bytes for fixed-length and chunked bodies', async t => {
  const body = JSON.stringify({ ...snapshot, reports: [{ ...snapshot.reports[0], source: 'é.xml' }] });
  const bodyLimit = Buffer.byteLength(body);
  const url = await listen(t, { bodyLimit });
  assert.equal((await fetch(url + '/api/analyze', { method: 'POST', body })).status, 200);
  const oversized = await fetch(url + '/api/analyze', { method: 'POST', body: body + ' ' });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).error.code, 'INPUT_TOO_LARGE');
  const chunked = await new Promise((resolve, reject) => {
    const req = request(url + '/api/analyze', { method: 'POST' }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve([res.statusCode, JSON.parse(Buffer.concat(chunks))]));
    });
    req.on('error', reject);
    req.write(body);
    req.write(' ');
    // The server must reject as soon as the limit is crossed.
    req.setTimeout(3000, () => req.destroy(new Error('No early rejection')));
  });
  assert.equal(chunked[0], 413);
  assert.equal(chunked[1].error.code, 'INPUT_TOO_LARGE');
  const malformed = await fetch(url + '/api/analyze', { method: 'POST', body: '{' });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, 'INVALID_JSON');
});

test('rejects cross-origin requests before analyzing and accepts the exact loopback origin', async t => {
  let calls = 0;
  const service = createAnalysisService(dependencies({ analyze() { calls++; return { status: 'consistent' }; } }));
  const url = await listen(t, { service });
  for (const origin of ['http://example.invalid', 'null', url + '/']) {
    const denied = await post(url, snapshot, { headers: { Origin: origin } });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, 'FORBIDDEN_ORIGIN');
    assert.equal(denied.headers.has('access-control-allow-origin'), false);
  }
  const forgedHost = await new Promise((resolve, reject) => {
    const req = request(url + '/api/seed', { headers: { Host: 'example.invalid' } }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(forgedHost, 403);
  assert.equal(calls, 0);
  assert.equal((await post(url, snapshot, { headers: { Origin: url } })).status, 200);
  assert.equal(calls, 1);
});

test('validates reviews and accepts only content for uploaded history and reports', async t => {
  const url = await listen(t);
  const review = { sha: a, testKey: identity, outcome: 'fail' };
  for (const reviews of [null, [null], [{ ...review, outcome: 'retry' }], [{ ...review, testKey: 'case' }],
    [{ ...review, sha: b }], [review, { ...review, sha: a.toUpperCase() }]]) {
    const response = await post(url, { ...snapshot, reviews });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'INVALID_REVIEW');
  }
  assert.equal((await post(url, { repo: '.', reports: [] })).status, 400);
  assert.equal((await post(url, { log: a, reports: [{ sha: a, file: 'samples/base.xml' }] })).status, 400);
  const updated = await (await post(url, { ...snapshot, reviews: [review] })).json();
  assert.equal(updated.analysis.allPassFeasible, false);
  assert.equal(updated.observations[0].outcome, 'pass');
  assert.equal(updated.observations[0].attempts[0].source, 'upload.xml');

  const expanded = await post(url, { ...snapshot, certificateKey: a }, { path: '/api/certificate' });
  assert.deepEqual(await expanded.json(), { sha: a, pass: [], fail: [a] });
  assert.equal((await post(url, { ...snapshot, certificateKey: b }, { path: '/api/certificate' })).status, 400);
});

test('keeps concurrent snapshots independent through import, review and ranking', async t => {
  let release;
  let entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const service = createAnalysisService(dependencies({
    async analyze(input) {
      if (input.history.commits[0].sha === a) {
        entered();
        await blocked;
        assert.deepEqual(input.reviews, []);
      }
      return { status: 'consistent', reviewed: input.reviews.length };
    },
    rankProbes({ testKey, history }, analysis) {
      return { testKey, sha: history.commits[0].sha, reviewed: analysis.reviewed };
    },
  }));
  const url = await listen(t, { service });
  const first = post(url, snapshot);
  await started;
  const otherKey = testKey('', 'other');
  try {
    const second = await post(url, { log: b, reports: [], reviews: [{ sha: b, testKey: otherKey, outcome: 'unknown' }] });
    assert.equal(second.status, 200);
    const data = await second.json();
    assert.deepEqual(data.testKeys, [otherKey]);
    assert.deepEqual(data.ranking, { testKey: otherKey, sha: b, reviewed: 1 });
  } finally {
    release();
  }
  const data = await (await first).json();
  assert.deepEqual(data.testKeys, [identity]);
  assert.deepEqual(data.ranking, { testKey: identity, sha: a, reviewed: 0 });
});

function capture(service, input = a) {
  let stdout = '';
  let stderr = '';
  const signals = new EventEmitter();
  const written = new EventEmitter();
  return {
    args: {
      stdin: Readable.from([Buffer.from(input)]), service, signals,
      stdout: { write(value) { stdout += value; written.emit('write', value); } },
      stderr: { write(value) { stderr += value; } },
    },
    signals, written,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
  };
}

test('CLI emits deterministic JSON, supports multiple bindings and expands a certificate', async () => {
  const service = createAnalysisService(dependencies());
  const seed = await loadSeed();
  const args = ['analyze', '--git-log', '-', '--test', 'Checkout', 'authorizes', '--json',
    '--certificate', seed.reports[0].sha];
  const bindings = seed.reports.map(({ sha, source }) => ['--report', sha, 'samples/' + source]);
  const first = capture(service, seed.log);
  const second = capture(service, seed.log);
  assert.equal(await runCli([...args, ...bindings.flat()], first.args), 0);
  assert.equal(await runCli([...args, ...bindings.toReversed().flat()], second.args), 0);
  assert.equal(first.stdout, second.stdout);
  assert.equal(first.stderr, '');
  assert.equal(JSON.parse(first.stdout).observations.length, 4);
  assert.equal(JSON.parse(first.stdout).certificate.sha, seed.reports[0].sha);
  const probe = capture(service);
  assert.equal(await runCli(['probe', '--log', '-'], probe.args), 0);
  assert.deepEqual(JSON.parse(probe.stdout), { status: 'settled', probes: [] });
});

test('CLI returns usage, input and inconsistency exit codes with sanitized diagnostics', async () => {
  const service = createAnalysisService(dependencies({
    analyze: () => ({ status: 'inconsistent', contradiction: { path: [a] } }),
  }));
  const usage = capture();
  assert.equal(await runCli(['analyze', '--bad\u001b'], usage.args), 2);
  assert.match(usage.stderr, /Exit codes/);
  assert.doesNotMatch(usage.stderr, /\u001b/);
  const bad = capture(service, 'invalid');
  assert.equal(await runCli(['analyze', '--git-log', '-'], bad.args), 1);
  assert.match(bad.stderr, /INVALID_SHA/);
  assert.equal(bad.stdout, '');
  const inconsistent = capture(service);
  assert.equal(await runCli(['probe', '--git-log', '-'], inconsistent.args), 3);
  assert.deepEqual(JSON.parse(inconsistent.stdout).analysis.contradiction.path, [a]);
});

test('CLI serves without launching and closes the listener on termination', async () => {
  const cli = capture(createAnalysisService(dependencies()));
  const printed = once(cli.written, 'write');
  const launch = () => assert.fail('Unexpected browser launch');
  const running = runCli(['serve', '--no-open'], { ...cli.args, launch });
  const [line] = await printed;
  const url = line.trim();
  try {
    assert.equal((await fetch(url + '/api/seed')).status, 200);
  } finally {
    cli.signals.emit('SIGTERM');
  }
  assert.equal(await running, 0);
  assert.equal(cli.stderr, '');
  await assert.rejects(fetch(url + '/api/seed'));
});
