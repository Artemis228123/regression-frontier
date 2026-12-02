import assert from 'node:assert/strict';
import test from 'node:test';
import { checkCase, workload } from '../../bench/oracle.mjs';

test('fixed-seed DAGs agree with exhaustive labelings and every certificate is valid', () => {
  let cases = 0;
  let labelings = 0;
  let witnesses = 0;
  let contradictions = 0;
  for (const item of workload()) {
    try {
      const result = checkCase(item);
      cases++;
      labelings += result.labelings;
      witnesses += result.witnesses;
      contradictions += result.contradictions;
    } catch (error) {
      throw new Error('Oracle disagreement in case ' + item.id, { cause: error });
    }
  }
  assert.deepEqual({ cases, labelings, witnesses, contradictions },
    { cases: 480, labelings: 62080, witnesses: 1069, contradictions: 141 });
});
