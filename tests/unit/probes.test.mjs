import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseGitLog } from '../../src/git.mjs';
import { importJUnitReports } from '../../src/junit.mjs';
import { compareText, testKey } from '../../src/model.mjs';
import { rankProbes } from '../../src/probes.mjs';

const [a, b, c, d] = Array.from('abcd', digit => digit.repeat(40));
const key = testKey('Suite', 'case');
const otherKey = testKey('Suite', 'other');

function snapshot(records, reviews = [], reports = []) {
  const history = parseGitLog(records.map(row => row.join(' ')).join('\n'));
  return { history, testKey: key, observations: importJUnitReports(history, reports), reviews };
}

const review = (sha, outcome, testKey = key) => ({ sha, testKey, outcome });
const probe = (sha, remainingIfPass, remainingIfFail) => ({ sha, remainingIfPass, remainingIfFail });

// Contract double: enumerate complete labelings and check each edge directly.
function analyze({ history: { commits, edges }, observations, reviews = [], testKey }) {
  const shas = commits.map(({ sha }) => sha);
  const outcomes = new Map();
  for (const record of [...observations, ...reviews]) {
    if (record.testKey === testKey) outcomes.set(record.sha, record.outcome);
  }
  const boundaryCounts = new Map(shas.map(sha => [sha, 0]));
  let valid = 0;
  let allPassFeasible = false;
  for (let bits = 0; bits < 2 ** shas.length; bits++) {
    const fails = new Set(shas.filter((_, index) => bits & (1 << index)));
    if (edges.some(({ parent, child }) => fails.has(parent) && !fails.has(child))) continue;
    if ([...outcomes].some(([sha, outcome]) =>
      outcome !== 'unknown' && fails.has(sha) !== (outcome === 'fail'))) continue;
    valid++;
    allPassFeasible ||= fails.size === 0;
    for (const { sha, parents } of commits) {
      if (fails.has(sha) && parents.every(parent => !fails.has(parent))) {
        boundaryCounts.set(sha, boundaryCounts.get(sha) + 1);
      }
    }
  }
  const candidates = [...boundaryCounts].sort(([left], [right]) => compareText(left, right))
    .filter(([, count]) => count > 0)
    .map(([sha, count]) => ({ sha, confirmed: count === valid, conditional: allPassFeasible, certificateKey: sha }));
  return { status: valid ? 'consistent' : 'inconsistent', allPassFeasible, candidates, contradiction: null };
}

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

test('sorts first by worst case, then by summed ambiguity', () => {
  const input = snapshot([[c], [b, c], [a, b]]);
  assert.deepEqual(rankProbes(input, analyze(input), analyze), {
    status: 'available',
    probes: [probe(c, 2, 0), probe(b, 1, 2), probe(a, 0, 3)],
  });
});

test('breaks symmetric branch ties by full SHA and excludes both inherited closures', () => {
  const stem = '1'.repeat(63);
  const left = stem + 'a';
  const right = stem + 'b';
  const [root, rightBase, leftBase, merge, tip] = Array.from('bcdef', digit => digit.repeat(64));
  const input = snapshot([
    [tip, merge], [merge, left, right], [right, rightBase], [left, leftBase],
    [leftBase, root], [rightBase, root], [root],
  ], [review(leftBase, 'pass'), review(rightBase, 'pass'), review(merge, 'fail')]);
  assert.deepEqual(input.history.commits.map(({ sha }) => sha).filter(sha => sha === left || sha === right),
    [right, left]);
  assert.deepEqual(rankProbes(input, analyze(input), analyze), {
    status: 'available',
    probes: [probe(left, 2, 1), probe(right, 2, 1)],
  });
});

test('one probe can confirm multiple boundaries while preserving existing confirmations', () => {
  const input = snapshot([[a], [b, a], [c, a], [d]], [review(b, 'fail'), review(c, 'fail'), review(d, 'fail')]);
  const baseline = analyze(input);
  assert.deepEqual(baseline.candidates.filter(candidate => candidate.confirmed).map(({ sha }) => sha), [d]);
  const confirmed = [];
  const ranking = rankProbes(input, baseline, hypothetical => {
    const result = analyze(hypothetical);
    confirmed.push(result.candidates.filter(candidate => candidate.confirmed).map(({ sha }) => sha));
    return result;
  });
  assert.deepEqual(confirmed, [[b, c, d], [a, d]]);
  assert.deepEqual(ranking, { status: 'available', probes: [probe(a, 0, 0)] });
  assert.deepEqual(rankProbes(input, baseline), ranking);
});

test('scores skipped and absent results without changing evidence or leaking between counterfactuals', () => {
  const input = freeze(snapshot([[a], [b, a], [c]], [
    review(a, 'unknown'), review(a, 'fail', otherKey), review(b, 'fail'),
  ], [{ sha: a, source: 'base.xml', xml: '<testsuite><testcase classname="Suite" name="case"><skipped/></testcase></testsuite>' }]));
  const baseline = freeze(analyze(input));
  const original = structuredClone({ input, baseline });
  const seen = new Map();
  const ranking = rankProbes(input, baseline, hypothetical => {
    assert.deepEqual({ input, baseline }, original);
    assert.deepEqual(hypothetical.history, input.history);
    assert.deepEqual(hypothetical.observations, input.observations);
    const last = hypothetical.reviews.at(-1);
    assert.deepEqual(hypothetical.reviews.slice(0, -1),
      input.reviews.filter(item => item.sha !== last.sha || item.testKey !== last.testKey));
    seen.set(last.sha, [...(seen.get(last.sha) ?? []), last.outcome].sort());
    return analyze(hypothetical);
  });
  assert.deepEqual({ input, baseline }, original);
  assert.deepEqual(seen, new Map([[a, ['fail', 'pass']], [c, ['fail', 'pass']]]));
  assert.deepEqual(ranking, { status: 'available', probes: [probe(a, 1, 1), probe(c, 2, 2)] });
});

test('frozen contract fixtures agree on ranking and status', () => {
  for (const name of ['consistent', 'contradictory', 'reviewed', 'empty-evidence']) {
    const { request, response } = JSON.parse(readFileSync(new URL(`../fixtures/contracts/${name}.json`, import.meta.url)));
    const { history, observations, testKey, analysis, ranking } = response;
    const input = { history, observations, testKey, reviews: request.reviews };
    assert.deepEqual(rankProbes(input, analysis, analyze), ranking, name);
    assert.deepEqual(rankProbes(input, analysis), ranking, name);
  }
});

test('scores both outcomes through the two-argument API on a history with empty evidence', () => {
  const { response: empty } = JSON.parse(readFileSync(new URL('../fixtures/contracts/empty-evidence.json', import.meta.url)));
  const { request } = JSON.parse(readFileSync(new URL('../fixtures/contracts/consistent.json', import.meta.url)));
  // The empty fixture has no commits, so supply an imported DAG to reach scoring.
  const input = freeze({ history: parseGitLog(request.log), observations: empty.observations, testKey: key });
  const original = structuredClone(input);
  const e = 'e'.repeat(40);
  assert.deepEqual(rankProbes(input, analyze(input)), {
    status: 'available',
    probes: [probe(b, 3, 3), probe(c, 3, 3), probe(a, 4, 0), probe(d, 1, 4), probe(e, 0, 5)],
  });
  assert.deepEqual(input, original);
});

test('requires review even if a mixed commit is forced and the frontier is confirmed', () => {
  const mixedReport = {
    sha: b,
    xml: '<testsuite><testcase classname="Suite" name="case"/><testcase classname="Suite" name="case"><failure/></testcase></testsuite>',
  };
  const input = snapshot([[a], [b, a]], [review(a, 'fail'), review(a, 'fail', otherKey)], [mixedReport]);
  const unexpected = () => assert.fail('No counterfactual should be analyzed.');
  assert.deepEqual(rankProbes(input, analyze(input), unexpected), { status: 'review-needed', probes: [] });
  const otherTest = { ...input, testKey: otherKey };
  assert.deepEqual(rankProbes(otherTest, analyze(otherTest), unexpected), { status: 'settled', probes: [] });
  const reviewed = { ...input, reviews: [...input.reviews, review(b, 'unknown')] };
  assert.deepEqual(rankProbes(reviewed, analyze(reviewed), unexpected), { status: 'settled', probes: [] });
});

test('returns review-needed when the only unforced commit has mixed evidence', () => {
  const input = snapshot([[a], [b, a]], [review(b, 'fail')], [{
    sha: a,
    xml: '<testsuite><testcase classname="Suite" name="case"/><testcase classname="Suite" name="case"><failure/></testcase></testsuite>',
  }]);
  assert.deepEqual(rankProbes(input, analyze(input), () => assert.fail('Mixed and forced commits are ineligible.')),
    { status: 'review-needed', probes: [] });
});
