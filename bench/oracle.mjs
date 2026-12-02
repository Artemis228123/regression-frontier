import assert from 'node:assert/strict';
import { analyze, expandCertificate } from '../src/frontier.mjs';
import { parseGitLog } from '../src/git.mjs';
import { testKey } from '../src/model.mjs';

export const seed = 0x5eed017;
export const key = testKey('Benchmark', 'regression');
export const observation = (sha, outcome) => ({
  sha, outcome, testKey: key, id: sha + ':' + outcome, mixed: false, attempts: [],
});

export function* workload() {
  let state = seed;
  function next() {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  }
  for (let graph = 0; graph < 24; graph++) {
    const shas = Array.from({ length: 3 + graph % 7 }, (_, index) =>
      (index + 1).toString(16).padStart(40, '0'));
    const rows = shas.map((sha, index) => [sha, ...shas.slice(0, index).filter(() => next() % 4 === 0)]);
    const history = parseGitLog(rows.map(row => row.join(' ')).join('\n'));
    for (let scenario = 0; scenario < 20; scenario++) {
      const observations = [];
      const reviews = [];
      for (const sha of shas) {
        const outcome = ['unknown', 'pass', 'fail'][next() % 3];
        if (scenario === 0) continue;
        const item = observation(sha, outcome);
        item.mixed = next() % 7 === 0;
        observations.push(item);
        if (next() % 5 === 0) reviews.push({ sha, testKey: key, outcome: ['pass', 'fail', 'unknown'][next() % 3] });
      }
      if (scenario === 1) {
        reviews.length = 0;
        observations.push(observation(shas[0], 'pass'), observation(shas[0], 'fail'));
      }
      yield { id: graph + '/' + scenario, rows, input: { history, observations, reviews, testKey: key } };
    }
  }
}

function assertions({ observations, reviews }) {
  const reviewed = new Set(reviews.map(item => item.sha));
  return observations.filter(item => !item.mixed && !reviewed.has(item.sha) && item.outcome !== 'unknown')
    .map(item => ({ ...item, reviewed: false, observationId: item.id }))
    .concat(reviews.filter(item => item.outcome !== 'unknown').map(item => ({
      ...item, reviewed: true,
      observationId: observations.filter(obs => obs.sha === item.sha).map(obs => obs.id).sort()[0] ?? null,
    })));
}

function agrees(failing, rows, evidence) {
  return rows.every(([child, ...parents]) => failing.has(child) || parents.every(parent => !failing.has(parent))) &&
    evidence.every(({ sha, outcome }) => failing.has(sha) === (outcome === 'fail'));
}

export function enumerate(rows, evidence) {
  const counts = new Map();
  let valid = 0;
  let allPassFeasible = false;
  for (let bits = 0; bits < 2 ** rows.length; bits++) {
    const failing = new Set(rows.filter((_, index) => bits & (1 << index)).map(([sha]) => sha));
    if (!agrees(failing, rows, evidence)) continue;
    valid++;
    allPassFeasible ||= bits === 0;
    for (const [sha, ...parents] of rows) {
      if (failing.has(sha) && parents.every(parent => !failing.has(parent))) {
        counts.set(sha, (counts.get(sha) ?? 0) + 1);
      }
    }
  }
  const candidates = [...counts.keys()].sort();
  return { valid, allPassFeasible, candidates, confirmed: candidates.filter(sha => counts.get(sha) === valid) };
}

export function checkCase({ rows, input }) {
  const evidence = assertions(input);
  const expected = enumerate(rows, evidence);
  const actual = analyze(input);
  assert.equal(actual.status, expected.valid ? 'consistent' : 'inconsistent');
  assert.equal(actual.allPassFeasible, expected.allPassFeasible);
  assert.deepEqual(actual.candidates.map(item => item.sha), expected.candidates);
  assert.deepEqual(actual.candidates.filter(item => item.confirmed).map(item => item.sha), expected.confirmed);
  if (!expected.valid) {
    const { path, failure, pass } = actual.contradiction;
    for (const [outcome, endpoint] of [['fail', failure], ['pass', pass]]) {
      assert.ok(evidence.some(item => item.outcome === outcome &&
        ['sha', 'testKey', 'reviewed', 'observationId'].every(field => item[field] === endpoint[field])));
    }
    assert.equal(path[0], failure.sha);
    assert.equal(path.at(-1), pass.sha);
    for (let index = 1; index < path.length; index++) {
      assert.ok(rows.some(([child, ...parents]) => child === path[index] && parents.includes(path[index - 1])));
    }
    return { witnesses: 0, contradictions: 1, labelings: 2 ** rows.length };
  }
  assert.equal(actual.contradiction, null);
  for (const { sha, conditional, certificateKey } of actual.candidates) {
    assert.equal(conditional, expected.allPassFeasible);
    const witness = expandCertificate(input, certificateKey);
    const failing = new Set(witness.fail);
    assert.equal(witness.sha, sha);
    assert.deepEqual([...witness.pass, ...witness.fail].sort(), rows.map(([id]) => id).sort());
    assert.ok(agrees(failing, rows, evidence));
    assert.ok(failing.has(sha));
    assert.ok(rows.find(([id]) => id === sha).slice(1).every(parent => !failing.has(parent)));
  }
  return { witnesses: actual.candidates.length, contradictions: 0, labelings: 2 ** rows.length };
}
