import { checkCase, seed, workload } from './bench/oracle.mjs';
import { loadTraces, replay } from './bench/replay.mjs';

const started = performance.now();
const failures = [];
let cases = 0;
let passingCases = 0;
let labelings = 0;
let witnesses = 0;
let contradictions = 0;
for (const item of workload()) {
  cases++;
  labelings += 2 ** item.rows.length;
  try {
    const checked = checkCase(item);
    passingCases++;
    witnesses += checked.witnesses;
    contradictions += checked.contradictions;
  } catch {
    failures.push(item.id);
  }
}
if (!cases) throw new Error('Empty oracle corpus.');
const { gitVersion, cases: traces } = loadTraces();
const replays = traces.flatMap(trace => ['ranker', 'midpoint', 'git'].map(strategy => replay(trace, strategy)));
const output = {
  seed, cases, passingCases, failures, labelings, witnesses, contradictions,
  exactCaseAgreement: passingCases / cases, gitVersion, replays,
  latencyMs: performance.now() - started,
  peakRssKiB: process.resourceUsage().maxRSS,
};
process.stdout.write(JSON.stringify(output) + '\n');
if (failures.length) process.exitCode = 1;
