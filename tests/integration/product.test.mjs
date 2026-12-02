import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, until } from '../browser/chromium.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const incident = JSON.parse(await readFile(new URL('../../samples/incident.json', import.meta.url), 'utf8'));
const sampleSHA = file => incident.reports.find(report => report.file === file).sha;
const merge = sampleSHA('merge.xml');
const base = sampleSHA('base.xml');
const tip = sampleSHA('followup.xml');
const log = await readFile(new URL('../../samples/history.log', import.meta.url), 'utf8');
const xml = await readFile(new URL('../../samples/base.xml', import.meta.url), 'utf8');
const failure = '<testsuite><testcase classname="Checkout" name="authorizes"><failure/></testcase></testsuite>';
const importedLog = `${tip} ${merge}\n${merge} ${base}\n${base}`;
const importedReports = [
  { sha: base, source: 'base.xml', xml },
  { sha: merge, source: 'first-fail.xml', xml: failure },
  { sha: tip, source: 'tip-fail.xml', xml: failure },
];

async function processFixture(t, command, args) {
  const directory = await mkdtemp(join(tmpdir(), 'frontier-product-'));
  const paths = ['stdout', 'stderr'].map(name => join(directory, name));
  let child;
  let completion;
  t.after(async () => {
    try {
      if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill();
      await completion?.catch(() => {});
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  const handles = await Promise.all(paths.map(path => open(path, 'w')));
  try {
    child = spawn(command, args, {
      cwd: root, stdio: ['ignore', ...handles.map(handle => handle.fd)], windowsHide: true,
    });
    completion = once(child, 'close');
    completion.catch(() => {});
  } finally {
    await Promise.all(handles.map(handle => handle.close()));
  }
  const stdout = () => readFile(paths[0], 'utf8');
  const stderr = () => readFile(paths[1], 'utf8');
  return {
    stdout,
    async result() {
      const [code] = await completion;
      return { code, stdout: await stdout(), stderr: await stderr() };
    },
    async url() {
      return until(async () => {
        const address = (await stdout()).trim();
        if (address) return address;
        if (child.exitCode !== null || !child.pid) throw new Error(await stderr() || 'Server process failed.');
      }, 'CLI loopback URL');
    },
  };
}

async function cli(t, ...args) {
  return (await processFixture(t, process.execPath, ['bin/cli.mjs', ...args])).result();
}

test('CLI analyze and probe import exported Git and JUnit evidence', async t => {
  const args = ['--git-log', 'samples/history.log', '--test', 'Checkout', 'authorizes',
    '--report', base, 'samples/base.xml', '--report', sampleSHA('main.xml'), 'samples/main.xml',
    '--report', merge, 'samples/merge.xml', '--report', sampleSHA('followup.xml'), 'samples/followup.xml'];
  const result = await cli(t, 'analyze', ...args, '--certificate', merge);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const analysis = JSON.parse(result.stdout);
  assert.equal(analysis.analysis.status, 'consistent');
  assert.equal(analysis.history.commits.length, 5);
  assert.ok(analysis.observations.some(item => item.sha === merge && item.mixed));
  assert.equal(analysis.certificate.sha, merge);
  assert.ok(analysis.certificate.fail.includes(merge));
  const probes = await cli(t, 'probe', ...args);
  assert.equal(probes.code, 0, probes.stderr);
  assert.deepEqual(JSON.parse(probes.stdout), analysis.ranking);
  const invalid = await cli(t, 'analyze', '--git-log', 'samples/base.xml');
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /INVALID_SHA/);
  assert.doesNotMatch(invalid.stderr.trimEnd(), /[\x00-\x1f\x7f]/u);
});

test('CLI imports the checked-out repository through Git', async t => {
  const head = await (await processFixture(t, 'git', ['rev-parse', 'HEAD'])).result();
  assert.equal(head.code, 0, head.stderr);
  const result = await cli(t, 'analyze', '--repo', '.');
  assert.equal(result.code, 0, result.stderr);
  assert.ok(JSON.parse(result.stdout).history.commits.some(({ sha }) => sha === head.stdout.trim()));
});

test('production loopback serves the seed, analysis, certificates and imported evidence', async t => {
  const product = await processFixture(t, process.execPath, ['bin/cli.mjs', 'serve', '--no-open']);
  const url = await product.url();
  const html = await fetch(url);
  assert.equal(html.status, 200);
  assert.match(await html.text(), /Recompute incident/);
  const seedResponse = await fetch(url + '/api/seed');
  assert.equal(seedResponse.status, 200);
  const request = await seedResponse.json();
  assert.equal(request.log.trim(), log.trim());
  const post = async (route, body) => {
    const response = await fetch(url + '/api/' + route, { method: 'POST', body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const seeded = await post('analyze', request);
  assert.equal(seeded.analysis.status, 'consistent');
  assert.ok(seeded.analysis.candidates.some(({ sha }) => sha === merge));
  assert.equal((await post('certificate', { ...request, certificateKey: merge })).sha, merge);
  const input = { log: importedLog, reports: importedReports, testKey: request.testKey };
  const imported = await post('analyze', input);
  assert.deepEqual(imported.history.commits, [{ sha: base, parents: [] }, { sha: merge, parents: [base] }, { sha: tip, parents: [merge] }]);
  assert.deepEqual(new Map(imported.observations.map(({ sha, outcome }) => [sha, outcome])),
    new Map([[base, 'pass'], [merge, 'fail'], [tip, 'fail']]));
  assert.deepEqual(imported.analysis.candidates.map(({ sha, confirmed }) => [sha, confirmed]), [[merge, true]]);
  const witness = await post('certificate', { ...input, certificateKey: merge });
  assert.deepEqual(witness, { sha: merge, pass: [base], fail: [tip, merge].sort() });
});

test('fresh CLI server exposes the seeded merge in Chromium and accepts imported files', { timeout: 30000 }, async t => {
  const started = performance.now();
  const product = await processFixture(t, process.execPath, ['bin/cli.mjs', 'serve', '--no-open']);
  const url = await product.url();
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const page = await chromium(t, { width: 1280, height: 900 });
  await page.navigate(url);
  await page.wait('document.querySelectorAll(".commit").length === 5', 'seeded incident');
  await page.evaluate('document.querySelector(".commit[data-sha=' + merge + ']").click()');
  await page.wait('/Witness assigns/.test(document.getElementById("certificate").textContent)', 'selected merge witness');
  assert.equal(await page.evaluate('document.getElementById("inspect-title").textContent'), merge.slice(0, 8));
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 30000);
  t.diagnostic('Fresh CLI to selected merge witness: ' + elapsed.toFixed(1) + ' ms');

  const drop = (id, name, content) => `(() => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([${JSON.stringify(content)}], ${JSON.stringify(name)}));
    document.getElementById(${JSON.stringify(id)}).dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true }));
  })()`;
  for (let index = 0; index < 4; index++) await page.evaluate('document.getElementById("remove").click()');
  await page.evaluate(drop('history', 'history.log', importedLog));
  await page.wait(`document.getElementById("history").value === ${JSON.stringify(importedLog)}`, 'history loaded');
  for (const { sha, source: name, xml: evidence } of importedReports) {
    await page.evaluate(drop('xml-file', name, evidence));
    await page.wait(`document.getElementById("report").selectedOptions[0]?.textContent === ${JSON.stringify(name)}`, 'report loaded');
    await page.evaluate(`document.getElementById("binding").value = "${sha}";
      document.getElementById("binding").dispatchEvent(new Event("input", { bubbles: true }))`);
  }
  await page.evaluate('document.getElementById("recompute").click()');
  await page.wait('document.getElementById("commit-count").textContent === "3" && /Witness assigns/.test(document.getElementById("certificate").textContent)', 'imported witness');
  assert.deepEqual(await page.evaluate(`({
    selected: document.querySelector('.commit[aria-pressed="true"]').dataset.sha,
    inspector: document.querySelector('#inspector-body code.sha').textContent,
    state: document.getElementById('inspect-state').textContent,
    attempts: document.querySelector('.attempts').textContent,
    edges: [...document.querySelectorAll('.edge.witness')].map(node => [node.dataset.parent, node.dataset.child])
  })`), { selected: merge, inspector: merge, state: 'Fail', attempts: 'Fail · first-fail.xml', edges: [[merge, tip]] });
});
