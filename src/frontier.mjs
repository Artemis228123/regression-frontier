import { canonicalSha, EvidenceError, OUTCOMES } from './model.mjs';

// Fixed-width hexadecimal SHAs permit linear-time lexicographic ordering.
function orderBySha(commits) {
  let ordered = commits.slice();
  let next = new Array(ordered.length);
  const offsets = new Uint32Array(123);
  for (let digit = (ordered[0]?.sha.length ?? 0) - 1; digit >= 0; digit--) {
    offsets.fill(0);
    for (const { sha } of ordered) offsets[sha.charCodeAt(digit)]++;
    let start = 0;
    for (let code = 0; code < offsets.length; code++) {
      const count = offsets[code];
      offsets[code] = start;
      start += count;
    }
    for (const commit of ordered) next[offsets[commit.sha.charCodeAt(digit)]++] = commit;
    [ordered, next] = [next, ordered];
  }
  return ordered;
}

function classify({ history, observations, testKey, reviews = [] }) {
  const bySha = new Map(history.commits.map(({ sha }) => [sha, {
    sha, parents: [], children: [], trustedPass: null, trustedFail: null,
    forcedPass: false, forcedFail: false, feasible: false,
  }]));
  // History commits are in topological order and edges are sorted by parent and child.
  const commits = [...bySha.values()];
  for (const { parent, child } of history.edges) {
    bySha.get(parent).children.push(bySha.get(child));
    bySha.get(child).parents.push(bySha.get(parent));
  }

  const selectedReviews = new Map();
  for (const review of reviews) {
    if (review.testKey !== testKey) continue;
    const sha = canonicalSha(review.sha);
    if (!bySha.has(sha) || !OUTCOMES.includes(review.outcome) || selectedReviews.has(sha)) {
      throw new EvidenceError('INVALID_REVIEW', 'Expected one valid review per commit and test in the imported history.');
    }
    selectedReviews.set(sha, { outcome: review.outcome, observationId: null });
  }
  for (const observation of observations) {
    if (observation.testKey !== testKey) continue;
    const { sha, id, outcome, mixed } = observation;
    const review = selectedReviews.get(sha);
    if (review) {
      if (review.observationId === null || id < review.observationId) review.observationId = id;
    } else if (!mixed) {
      addAssertion(bySha.get(sha), testKey, outcome, id, false);
    }
  }
  for (const [sha, { outcome, observationId }] of selectedReviews) {
    addAssertion(bySha.get(sha), testKey, outcome, observationId, true);
  }

  for (let index = commits.length - 1; index >= 0; index--) {
    const commit = commits[index];
    commit.forcedPass = !!commit.trustedPass || commit.children.some(child => child.forcedPass);
  }
  let allPassFeasible = true;
  for (const commit of commits) {
    const failingParent = commit.parents.some(parent => parent.forcedFail);
    commit.forcedFail = !!commit.trustedFail || failingParent;
    commit.feasible = !commit.forcedPass && !failingParent;
    if (commit.trustedFail) allPassFeasible = false;
  }
  const ordered = orderBySha(commits);
  const conflictingFailure = ordered.find(commit => commit.trustedFail && commit.forcedPass);
  return { bySha, commits, ordered, allPassFeasible, conflictingFailure };
}

function addAssertion(commit, testKey, outcome, observationId, reviewed) {
  if (outcome === 'unknown') return;
  const field = outcome === 'pass' ? 'trustedPass' : 'trustedFail';
  if (!commit[field] || observationId < commit[field].observationId) {
    commit[field] = { sha: commit.sha, testKey, observationId, reviewed };
  }
}

function contradictionFrom(failure, ordered) {
  // Sorted adjacency makes BFS prefer the lexicographically first shortest path.
  const predecessor = new Map([[failure, null]]);
  const queue = [failure];
  for (let index = 0; index < queue.length; index++) {
    const commit = queue[index];
    for (const child of commit.children) {
      if (child.forcedPass && !predecessor.has(child)) {
        predecessor.set(child, commit);
        queue.push(child);
      }
    }
  }
  const pass = ordered.find(commit => commit.trustedPass && predecessor.has(commit));
  const path = [];
  for (let commit = pass; commit; commit = predecessor.get(commit)) path.push(commit.sha);
  return { path: path.reverse(), failure: failure.trustedFail, pass: pass.trustedPass };
}

export function analyze(input) {
  const { ordered, allPassFeasible, conflictingFailure } = classify(input);
  if (conflictingFailure) {
    return {
      status: 'inconsistent', allPassFeasible: false, candidates: [],
      contradiction: contradictionFrom(conflictingFailure, ordered),
    };
  }
  const candidates = [];
  for (const commit of ordered) {
    if (commit.feasible) {
      candidates.push({
        sha: commit.sha,
        confirmed: commit.forcedFail && commit.parents.every(parent => parent.forcedPass),
        conditional: allPassFeasible,
        certificateKey: commit.sha,
      });
    }
  }
  return { status: 'consistent', allPassFeasible, candidates, contradiction: null };
}

export function expandCertificate(input, certificateKey) {
  const sha = canonicalSha(certificateKey);
  const { bySha, commits, ordered, conflictingFailure } = classify(input);
  const selected = bySha.get(sha);
  if (conflictingFailure || !selected?.feasible) {
    throw new EvidenceError('INVALID_CERTIFICATE', 'Select a feasible first failure from consistent evidence.');
  }
  // Propagate the added failure through the same topological order.
  selected.forcedFail = true;
  for (const commit of commits) {
    commit.forcedFail ||= commit.parents.some(parent => parent.forcedFail);
  }
  const pass = [];
  const fail = [];
  for (const commit of ordered) (commit.forcedFail ? fail : pass).push(commit.sha);
  return { sha, pass, fail };
}
