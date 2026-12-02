import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { analyze, expandCertificate } from '../../src/frontier.mjs';
import { parseGitLog } from '../../src/git.mjs';
import { importJUnitReports } from '../../src/junit.mjs';
import { compareText, EvidenceError, testKey } from '../../src/model.mjs';

const key = testKey('Checkout', 'authorizes');
const [a, b, c, d, e, f, g, h] = 'abcdefgh'.split('').map((_, index) => (index + 10).toString(16).padStart(40, '0'));
const historyOf = (...rows) => parseGitLog(rows.map(row => row.join(' ')).join('\r\n'));
const observation = (sha, outcome, selectedKey = key) => ({
  sha, outcome, testKey: selectedKey, id: JSON.stringify([sha, selectedKey]), mixed: false, attempts: [],
});
const review = (sha, outcome) => ({ sha, outcome, testKey: key });
const inputFor = (history, observations = [], reviews = []) => ({ history, observations, testKey: key, reviews });
const candidate = (sha, confirmed, conditional = false) => ({ sha, confirmed, conditional, certificateKey: sha });
const endpoint = (sha, observed, reviewed = false) => ({
  sha, testKey: key, observationId: observed ? observation(sha).id : null, reviewed,
});

for (const name of ['consistent', 'contradictory', 'reviewed', 'empty-evidence']) {
  test(`matches the ${name} contract with imported Git and JUnit evidence`, () => {
    const { request, response, certificate } = JSON.parse(readFileSync(
      new URL(`../fixtures/contracts/${name}.json`, import.meta.url), 'utf8',
    ));
    const history = parseGitLog(request.log, { refs: request.refs });
    const observations = importJUnitReports(history, request.reports);
    const input = { history, observations, testKey: response.testKey, reviews: request.reviews };
    assert.deepEqual(analyze(input), response.analysis);
    if (certificate) {
      assert.deepEqual(expandCertificate(input, certificate.request.certificateKey), certificate.response);
    }
  });
}

function checkWitness(input, selected) {
  const { sha, pass, fail } = expandCertificate(input, selected);
  assert.equal(sha, selected);
  assert.deepEqual(pass, pass.toSorted());
  assert.deepEqual(fail, fail.toSorted());
  assert.deepEqual([...pass, ...fail].sort(), input.history.commits.map(commit => commit.sha).sort());
  const failing = new Set(fail);
  assert.ok(failing.has(selected));
  for (const parent of input.history.commits.find(commit => commit.sha === selected).parents) {
    assert.ok(!failing.has(parent));
  }
  for (const { parent, child } of input.history.edges) {
    assert.ok(!failing.has(parent) || failing.has(child));
  }
  const effective = new Map();
  for (const item of input.observations) {
    if (item.testKey === input.testKey && !item.mixed) effective.set(item.sha, item.outcome);
  }
  for (const item of input.reviews) {
    if (item.testKey === input.testKey) effective.set(item.sha, item.outcome);
  }
  for (const [commit, outcome] of effective) {
    if (outcome !== 'unknown') assert.equal(failing.has(commit), outcome === 'fail');
  }
}

test('classifies octopus merges, disconnected tips and simultaneous introductions', () => {
  const history = historyOf([g, f], [e, b, c, d], [d, a], [c, a], [b, a], [a], [f], [h]);
  const input = inputFor(history, [
    observation(b, 'pass'), observation(c, 'pass'), observation(d, 'pass'),
    observation(a, 'pass'), observation(e, 'fail'), observation(f, 'fail'),
    observation(g, 'fail'), observation(h, 'fail', testKey('Other', 'authorizes')),
  ]);
  const expected = [candidate(e, true), candidate(f, true), candidate(h, false)];
  assert.deepEqual(analyze(input).candidates, expected);
  assert.deepEqual(analyze({ ...input, observations: input.observations.toReversed() }).candidates, expected);
  for (const { sha } of expected) checkWitness(input, sha);
  assert.deepEqual(expandCertificate(input, h), { sha: h, pass: [a, b, c, d], fail: [e, f, g, h] });
});

test('no trusted failures permits all-pass and makes each candidate conditional', () => {
  const input = inputFor(historyOf([a], [b, a], [c]), [
    observation(a, 'pass'), { ...observation(b, 'unknown'), mixed: true }, observation(c, 'fail'),
  ], [review(c, 'unknown')]);
  assert.deepEqual(analyze(input), {
    status: 'consistent', allPassFeasible: true, contradiction: null,
    candidates: [candidate(b, false, true), candidate(c, false, true)],
  });
  checkWitness(input, b);
  checkWitness(input, c);
});

test('chooses contradiction endpoints by SHA before shortest path and path ties', () => {
  const history = historyOf([a], [b], [c, a], [d, a], [e, b, d, c], [f, a], [g, f], [h, g]);
  const evidence = [
    observation(f, 'pass'), observation(b, 'fail'), { ...observation(e, 'unknown'), mixed: true },
  ];
  const input = inputFor(history, evidence, [review(e, 'pass'), review(a, 'fail')]);
  assert.deepEqual(analyze(input), {
    status: 'inconsistent', allPassFeasible: false, candidates: [],
    contradiction: { path: [a, c, e], failure: endpoint(a, false, true), pass: endpoint(e, true, true) },
  });
  assert.throws(() => expandCertificate(input, c), { code: 'INVALID_CERTIFICATE' });
});

test('prefers a shorter path even when the longer route starts at a smaller SHA', () => {
  const input = inputFor(historyOf([a], [b, a], [c, b], [d, a], [e, c, d]),
    [observation(a, 'fail'), observation(e, 'pass')]);
  assert.deepEqual(analyze(input).contradiction.path, [a, d, e]);
});

test('preserves both trusted endpoints of a same-commit conflict', () => {
  const input = inputFor(historyOf([a]), [observation(a, 'pass'), observation(a, 'fail')]);
  assert.deepEqual(analyze(input), {
    status: 'inconsistent', allPassFeasible: false, candidates: [],
    contradiction: { path: [a], failure: endpoint(a, true), pass: endpoint(a, true) },
  });
  assert.deepEqual(analyze({ ...input, reviews: [review(a, 'fail')] }).candidates, [candidate(a, true)]);
});

test('rejects missing, blocked and malformed witness selections with safe diagnostics', () => {
  const input = inputFor(historyOf([a], [b, a], [c, b]), [observation(a, 'pass'), observation(b, 'fail')]);
  for (const sha of [a, c, d]) assert.throws(() => expandCertificate(input, sha), { code: 'INVALID_CERTIFICATE' });
  assert.throws(() => expandCertificate(input, 'bad\u001b\n'), error => {
    assert.ok(error instanceof EvidenceError);
    assert.equal(error.code, 'INVALID_SHA');
    assert.doesNotMatch(error.message, /[\u001b\n]/);
    return true;
  });
  assert.throws(() => analyze({ ...input, reviews: [review(b, 'pass'), review(b, 'unknown')] }), {
    code: 'INVALID_REVIEW',
  });
});

test('agrees with exhaustive labelings of a diamond and disconnected root', () => {
  const shas = [a, b, c, d, e];
  const history = historyOf([a], [b, a], [c, a], [d, b, c], [e]);
  const labelings = Array.from({ length: 2 ** shas.length }, (_, bits) => new Set(
    shas.filter((_, index) => bits & (1 << index)),
  )).filter(fail => history.edges.every(({ parent, child }) => !fail.has(parent) || fail.has(child)));
  for (let scenario = 0; scenario < 3 ** shas.length; scenario++) {
    const observations = shas.map((sha, index) => observation(sha,
      ['unknown', 'pass', 'fail'][Math.floor(scenario / (3 ** index)) % 3]));
    const input = inputFor(history, observations);
    const valid = labelings.filter(fail => observations.every(({ sha, outcome }) =>
      outcome === 'unknown' || fail.has(sha) === (outcome === 'fail')));
    const actual = analyze(input);
    assert.equal(actual.status, valid.length ? 'consistent' : 'inconsistent', `scenario ${scenario}`);
    assert.equal(actual.allPassFeasible, valid.some(fail => fail.size === 0));
    const expected = [];
    for (const { sha, parents } of history.commits) {
      const count = valid.filter(fail => fail.has(sha) && parents.every(parent => !fail.has(parent))).length;
      if (count) expected.push(candidate(sha, count === valid.length, actual.allPassFeasible));
    }
    assert.deepEqual(actual.candidates, expected.sort((left, right) => compareText(left.sha, right.sha)));
    for (const { sha } of expected) checkWitness(input, sha);
    if (!valid.length) {
      const { path, failure, pass } = actual.contradiction;
      assert.equal(path[0], failure.sha);
      assert.equal(path.at(-1), pass.sha);
      assert.ok(observations.some(item => item.id === failure.observationId && item.outcome === 'fail'));
      assert.ok(observations.some(item => item.id === pass.observationId && item.outcome === 'pass'));
      for (let index = 1; index < path.length; index++) {
        assert.ok(history.edges.some(edge => edge.parent === path[index - 1] && edge.child === path[index]));
      }
    }
  }
});

test('expands witnesses and contradictions iteratively on deep SHA-256 ancestry', () => {
  const shas = Array.from({ length: 15_000 }, (_, index) => index.toString(16).padStart(64, '0'));
  const tip = shas.at(-1);
  const history = historyOf(...shas.map((sha, index) => index ? [sha, shas[index - 1]] : [sha]));
  const consistent = inputFor(history, [observation(shas[0], 'pass'), observation(tip, 'fail')]);
  assert.equal(analyze(consistent).candidates.length, shas.length - 1);
  checkWitness(consistent, shas[1]);
  const inconsistent = inputFor(history, [observation(shas[0], 'fail'), observation(tip, 'pass')]);
  assert.deepEqual(analyze(inconsistent).contradiction.path, shas);
});
