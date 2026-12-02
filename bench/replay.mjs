import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyze } from '../src/frontier.mjs';
import { parseGitLog } from '../src/git.mjs';
import { rankProbes } from '../src/probes.mjs';
import { enumerate, key, observation } from './oracle.mjs';

export function loadTraces() {
  const bundle = JSON.parse(readFileSync(new URL('./git-bisect.v1.json', import.meta.url), 'utf8'));
  assert.equal(bundle.schemaVersion, 1);
  return bundle;
}

function ancestors(history, tips) {
  const reachable = new Set(tips);
  for (const { sha, parents } of history.commits.toReversed()) {
    if (reachable.has(sha)) for (const parent of parents) reachable.add(parent);
  }
  return reachable;
}

export function replay(trace, strategy) {
  assert.ok(['ranker', 'midpoint', 'git'].includes(strategy));
  const history = parseGitLog(trace.log);
  const rows = history.commits.map(({ sha, parents }) => [sha, ...parents]);
  const truth = history.commits.map(({ sha }) => ({ sha, outcome: trace.outcomes[sha] }));
  assert.ok(truth.every(({ outcome }) => outcome === 'pass' || outcome === 'fail'));
  const actual = enumerate(rows, truth);
  assert.equal(actual.valid, 1);
  assert.ok(trace.initial.every(({ sha, outcome }) => trace.outcomes[sha] === outcome));
  const evidence = trace.initial.slice();
  const skipped = new Set();
  const steps = [];
  let bad = evidence.find(item => item.outcome === 'fail').sha;
  let firstDiscovery = null;
  let completeResolution = null;
  let stopReason;
  let state;
  while (true) {
    state = enumerate(rows, evidence);
    assert.ok(state.valid > 0);
    if (state.confirmed.length && firstDiscovery === null) firstDiscovery = steps.length;
    if (state.candidates.length === state.confirmed.length && completeResolution === null) {
      completeResolution = steps.length;
    }
    let eligible;
    let sha;
    if (strategy === 'git') {
      const recorded = trace.steps[steps.length];
      if (!recorded) {
        stopReason = trace.stop.reason;
        if (stopReason === 'first-bad') {
          assert.equal(trace.stop.status, 0);
          const [reported] = trace.stop.output.match(/^([a-f0-9]+) is the first bad commit/m)?.slice(1) ?? [];
          assert.ok(state.confirmed.includes(reported));
        } else {
          assert.equal(stopReason, 'ambiguous-after-skips');
          assert.equal(trace.stop.status, 2);
          assert.match(trace.stop.output, /first bad commit could be any of/);
          const possibilities = trace.stop.output.split('\n').filter(line => /^[a-f0-9]{40}$/.test(line));
          assert.ok(possibilities.includes(bad) && possibilities.some(id => skipped.has(id)));
        }
        break;
      }
      const good = ancestors(history, evidence.filter(item => item.outcome === 'pass').map(item => item.sha));
      eligible = [...ancestors(history, [bad])]
        .filter(id => id !== bad && !good.has(id) && !skipped.has(id)).sort();
      assert.deepEqual(eligible, recorded.eligible);
      sha = recorded.sha;
    } else {
      if (completeResolution !== null) {
        stopReason = 'frontier-resolved';
        break;
      }
      eligible = rows.map(([id]) => id).filter(id => !skipped.has(id) &&
        ['pass', 'fail'].every(outcome => enumerate(rows, [...evidence, { sha: id, outcome }]).valid));
      if (!eligible.length) {
        stopReason = 'no-eligible-probes';
        break;
      }
      if (strategy === 'midpoint') {
        sha = eligible[Math.floor(eligible.length / 2)];
      } else {
        const input = { history, testKey: key, observations: evidence.map(item => observation(item.sha, item.outcome)) };
        sha = rankProbes(input, analyze(input)).probes.find(probe => !skipped.has(probe.sha))?.sha;
      }
    }
    assert.ok(eligible.includes(sha));
    const outcome = trace.skips.includes(sha) ? 'skip' : trace.outcomes[sha];
    if (strategy === 'git') assert.equal(outcome, trace.steps[steps.length].outcome);
    if (outcome === 'skip') skipped.add(sha);
    else evidence.push({ sha, outcome });
    if (outcome === 'fail') bad = sha;
    steps.push({ sha, outcome, eligible });
  }
  return {
    id: trace.id, strategy, initial: trace.initial, unavailable: trace.skips, steps, stopReason,
    firstDiscovery, completeResolution, trueBoundaries: actual.confirmed,
    confirmed: state.confirmed, residual: state.candidates.filter(sha => !state.confirmed.includes(sha)),
  };
}
