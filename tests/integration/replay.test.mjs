import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTraces, replay } from '../../bench/replay.mjs';

test('paired runs use the same evidence and score first discovery and resolution separately', () => {
  const { gitVersion, cases } = loadTraces();
  assert.match(gitVersion, /^git version /);
  assert.deepEqual(cases.map(item => item.id), ['linear', 'parallel-introductions', 'unavailable-boundary']);
  const results = [];
  for (const trace of cases) {
    assert.equal(trace.steps.length, trace.transcript.split('\n').filter(line => /^git bisect (good|bad|skip) /.test(line)).length);
    for (const strategy of ['ranker', 'midpoint', 'git']) {
      const run = replay(trace, strategy);
      assert.deepEqual(run.initial, trace.initial);
      assert.equal(new Set(run.steps.map(step => step.sha)).size, run.steps.length);
      assert.ok(run.confirmed.every(sha => run.trueBoundaries.includes(sha)));
      assert.ok(run.trueBoundaries.every(sha => run.confirmed.includes(sha) || run.residual.includes(sha)));
      assert.deepEqual(run.steps.filter(step => step.outcome === 'skip').map(step => step.sha).sort(), trace.skips.toSorted());
      results.push([run.steps.length, run.firstDiscovery, run.completeResolution, run.residual.length, run.stopReason]);
    }
  }
  assert.deepEqual(results, [
    [3, 3, 3, 0, 'frontier-resolved'],
    [2, 2, 2, 0, 'frontier-resolved'],
    [2, 2, 2, 0, 'first-bad'],
    [3, 2, 3, 0, 'frontier-resolved'],
    [4, 3, 4, 0, 'frontier-resolved'],
    [2, 2, null, 2, 'first-bad'],
    [4, null, null, 3, 'no-eligible-probes'],
    [4, null, null, 3, 'no-eligible-probes'],
    [4, null, null, 3, 'ambiguous-after-skips'],
  ]);
});
