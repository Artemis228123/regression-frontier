import { compareText } from './model.mjs';

function remainingBoundaries({ candidates }) {
  return candidates.reduce((count, { confirmed }) => count + Number(!confirmed), 0);
}

function forcedStates(commits, outcomes) {
  const passes = new Set();
  const failures = new Set();
  // Canonical history lists parents before their children.
  for (const { sha, parents } of commits) {
    if (outcomes.get(sha) === 'fail' || parents.some(parent => failures.has(parent))) {
      failures.add(sha);
    }
  }
  for (let index = commits.length - 1; index >= 0; index--) {
    const { sha, parents } = commits[index];
    if (outcomes.get(sha) === 'pass') passes.add(sha);
    if (passes.has(sha)) for (const parent of parents) passes.add(parent);
  }
  return { passes, failures };
}

function countResidual(commits, outcomes, sha, outcome) {
  const { passes, failures } = forcedStates(commits, new Map(outcomes).set(sha, outcome));
  let count = 0;
  for (const { sha, parents } of commits) {
    // A boundary is possible outside pass closure with no failing parent.
    if (passes.has(sha) || parents.some(parent => failures.has(parent))) continue;
    // A possible boundary is confirmed when it fails and all parents pass.
    if (failures.has(sha) && parents.every(parent => passes.has(parent))) continue;
    count++;
  }
  return count;
}

/** Rank probes, optionally using a supplied pure analyzer for both counterfactuals. */
export function rankProbes(input, analysis, analyze = undefined) {
  if (analysis.status === 'inconsistent') return { status: 'inconsistent', probes: [] };

  const { history: { commits }, observations, testKey, reviews = [] } = input;
  const selectedReviews = new Map(reviews.filter(review => review.testKey === testKey)
    .map(({ sha, outcome }) => [sha, outcome]));
  const outcomes = new Map(selectedReviews);
  const mixed = new Set();
  for (const observation of observations) {
    const { sha } = observation;
    if (observation.testKey !== testKey || selectedReviews.has(sha)) continue;
    if (observation.mixed) mixed.add(sha);
    else outcomes.set(sha, observation.outcome);
  }

  const statusWithoutProbes = mixed.size ? 'review-needed' : 'settled';
  if (!remainingBoundaries(analysis)) return { status: statusWithoutProbes, probes: [] };

  const { passes, failures } = forcedStates(commits, outcomes);

  const probes = [];
  for (const { sha } of commits) {
    if (mixed.has(sha) || passes.has(sha) || failures.has(sha)) continue;

    function score(outcome) {
      if (analyze === undefined) return countResidual(commits, outcomes, sha, outcome);

      // Replace an existing unknown review while preserving all imported attempts.
      const otherReviews = selectedReviews.has(sha)
        ? reviews.filter(review => review.sha !== sha || review.testKey !== testKey)
        : reviews;
      const result = analyze({ ...input, reviews: [...otherReviews, { sha, testKey, outcome }] });
      if (result.status !== 'consistent') {
        throw new Error('The analyzer returned an inconsistent result for an eligible probe.');
      }
      return remainingBoundaries(result);
    }
    probes.push({ sha, remainingIfPass: score('pass'), remainingIfFail: score('fail') });
  }

  probes.sort((a, b) =>
    Math.max(a.remainingIfPass, a.remainingIfFail) - Math.max(b.remainingIfPass, b.remainingIfFail) ||
    (a.remainingIfPass + a.remainingIfFail) - (b.remainingIfPass + b.remainingIfFail) ||
    compareText(a.sha, b.sha));
  return { status: mixed.size ? 'review-needed' : probes.length ? 'available' : 'settled', probes };
}
