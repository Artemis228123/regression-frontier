import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseGitLog, readGitRepository } from '../../src/git.mjs';
import { parseJUnit, importJUnitReports } from '../../src/junit.mjs';
import { LIMITS, testKey } from '../../src/model.mjs';

const [a, b, c] = ['a', 'b', 'c'].map(value => value.repeat(40));

test('imports real merge history identically to an exported full-SHA log', async t => {
  const repo = mkdtempSync(join(tmpdir(), 'regression-frontier-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (args, input) => execFileSync('git', ['-C', repo, ...args], { input, encoding: 'utf8' }).trim();
  git(['init', '--quiet']);
  const tree = git(['mktree'], '');
  const commit = (message, ...parents) => git([
    '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit-tree', tree,
    ...parents.flatMap(parent => ['-p', parent]), '-m', message,
  ]);
  const root = commit('root');
  const left = commit('left', root);
  const right = commit('right', root);
  const merge = commit('merge', left, right);
  writeFileSync(join(repo, '.git', 'HEAD'), merge + '\n');
  const log = git(['log', '--topo-order', '--format=%H %P']);
  const expected = parseGitLog(log);
  assert.deepEqual(await readGitRepository(repo), expected);
  assert.deepEqual(parseGitLog(log.split('\n').reverse().join('\n')), expected);
  assert.deepEqual(expected.commits.map(({ sha }) => sha), [root, ...[left, right].sort(), merge]);
  assert.equal(expected.edges.length, 4);

  const sideRoot = commit('side root');
  const sideTip = commit('side tip', sideRoot);
  const innerTag = git(['mktag'], [
    'object ' + sideTip, 'type commit', 'tag inner',
    'tagger Example <example@example.invalid> 1700000000 +0000', '', 'Inner tag', '',
  ].join('\n'));
  const tag = (name, target) => git([
    '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'advice.nestedTag=false',
    'tag', '-a', name, target, '-m', name,
  ]);
  tag('outer', innerTag);
  tag('tree-only', tree);
  const taggedLog = git(['log', '--topo-order', '--format=%H %P', merge, sideTip]);
  const refs = [{ name: 'refs/tags/outer', sha: sideTip }];
  const taggedHistory = await readGitRepository(repo);
  assert.deepEqual(taggedHistory, parseGitLog(taggedLog, { refs }));
  assert.ok(taggedHistory.edges.some(({ parent, child }) => parent === sideRoot && child === sideTip));

  writeFileSync(join(repo, '.git', 'shallow'), merge + '\n');
  await assert.rejects(readGitRepository(repo), { code: 'SHALLOW_HISTORY' });
});

test('diagnoses invalid, incomplete, duplicate and cyclic Git history', () => {
  assert.throws(() => parseGitLog(a + ' ' + b), { code: 'MISSING_PARENT', line: 1 });
  assert.throws(() => parseGitLog(a + '\n123', { source: 'bad\u001blog' }), {
    code: 'INVALID_SHA', line: 2, source: 'bad\\u{1b}log',
  });
  assert.throws(() => parseGitLog(a + ' ' + 'b'.repeat(64)), { code: 'HASH_WIDTH' });
  assert.throws(() => parseGitLog(a + '\n' + a.toUpperCase()), { code: 'DUPLICATE_RECORD' });
  assert.throws(() => parseGitLog(a + ' ' + b + '\n' + b + ' ' + a), { code: 'CYCLE' });
});

const report = `<?xml version="1.0" encoding="UTF-8"?>
<j:testsuites xmlns:j="urn:junit"><j:testsuite><j:testsuite>
  <j:testcase classname="A&amp;B" name="case &quot;&#x31;&quot;"><j:error><![CDATA[<broken>]]></j:error></j:testcase>
  <j:testcase classname="A&amp;B" name="case &quot;1&quot;"/>
  <j:testcase name="skip"><j:skipped/></j:testcase>
</j:testsuite></j:testsuite></j:testsuites>`;

test('parses JUnit namespaces and preserves mixed attempts and source aliases', () => {
  const attempts = parseJUnit(report);
  assert.deepEqual(attempts.map(({ status, outcome, line, column }) => [status, outcome, line, column]), [
    ['error', 'fail', 3, 3], ['pass', 'pass', 4, 3], ['skipped', 'unknown', 5, 3],
  ]);
  const history = parseGitLog(a + '\n' + b + ' ' + a);
  const inputs = [{ sha: a, source: 'z', xml: report }, { sha: a.toUpperCase(), source: 'a', xml: report },
    { sha: b, source: 'z', xml: report }];
  const evidence = importJUnitReports(history, inputs);
  assert.deepEqual(importJUnitReports(history, inputs.toReversed()), evidence);
  const mixed = evidence.filter(item => item.testKey === testKey('A&B', 'case "1"'));
  assert.equal(mixed.length, 2);
  assert.ok(mixed.every(item => item.mixed && item.outcome === 'unknown' && item.attempts.length === 2));
  assert.deepEqual(mixed[0].attempts[0].sources, ['a', 'z']);
  assert.notEqual(mixed[0].attempts[0].id, mixed[1].attempts[0].id);
  assert.throws(() => importJUnitReports(history, [{ xml: report }]), { code: 'MISSING_BINDING' });
  assert.throws(() => importJUnitReports(history, [{ sha: c, xml: report }]), { code: 'UNKNOWN_COMMIT' });
});

test('rejects malformed XML, DTDs, retry encodings and oversized reports with locations', () => {
  for (const [xml, code, column] of [
    ['<!DOCTYPE testsuite><testsuite/>', 'FORBIDDEN_XML', 1],
    ['<testsuite><testcase name="x"><flakyFailure/></testcase></testsuite>', 'UNSUPPORTED_RETRY', 31],
    ['<testsuite></testsuites>', 'INVALID_XML', 12],
    ['<testsuite name="&oops;"/>', 'INVALID_XML', 18],
    ['<j:testsuite/>', 'INVALID_XML', 1],
    [' '.repeat(LIMITS.junitBytes + 1), 'INPUT_TOO_LARGE', 1],
  ]) {
    assert.throws(() => parseJUnit('\n' + xml, { source: 'input.xml' }), {
      code, source: 'input.xml', line: code === 'INPUT_TOO_LARGE' ? 1 : 2, column,
    });
  }
});

test('validates both parts of qualified XML names', () => {
  const prefix = '<testsuite xmlns:p="urn:junit"><testcase name="x" ';
  for (const name of ['p:1bad', '1bad:p', 'p:', ':bad', 'p:bad:extra']) {
    assert.throws(() => parseJUnit(prefix + name + '="value"/></testsuite>'), {
      code: 'INVALID_XML', line: 1, column: prefix.length + 1,
    });
  }
  assert.equal(parseJUnit(prefix + 'p:good\u00b7name="value"/></testsuite>')[0].outcome, 'pass');
});

test('reports entity positions against the original attribute text', () => {
  assert.throws(() => parseJUnit('<testsuite name="suite\r\n&oops;"/>', { source: 'crlf.xml' }), {
    code: 'INVALID_XML', source: 'crlf.xml', line: 2, column: 1,
  });
  const [attempt] = parseJUnit('<testsuite><testcase name="x\r\ny\tz&#13;&#10;&#9;"/></testsuite>');
  assert.equal(attempt.name, 'x y z\r\n\t');
});

test('contract fixtures carry canonical history and observations from their requests', () => {
  for (const name of ['consistent', 'contradictory', 'reviewed', 'empty-evidence']) {
    const { request, response } = JSON.parse(readFileSync(new URL(`../fixtures/contracts/${name}.json`, import.meta.url), 'utf8'));
    assert.deepEqual(parseGitLog(request.log, { refs: request.refs }), response.history);
    assert.deepEqual(importJUnitReports(response.history, request.reports), response.observations);
  }
});
