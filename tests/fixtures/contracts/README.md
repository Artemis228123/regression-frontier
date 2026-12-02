# Regression Frontier contracts v1

Canonical records are JSON-compatible. IDs are lowercase full 40- or 64-digit
hex SHAs of one width per graph. A test key is JSON.stringify([classname, name]),
with an empty classname when omitted. History is { commits: [{ sha, parents }],
edges: [{ parent, child }], refs: [{ name, sha }] }. Commits are emitted by Kahn
FIFO traversal, with SHA-sorted roots and SHA-sorted children per parent.
Parents are SHA-sorted, edges are sorted by (parent, child), refs by (name, sha).
All string sorting uses JavaScript code-unit order.

## Import

- git.mjs exports parseGitLog(text, { source?, refs? }?) and async
  readGitRepository(directory). Both return History.
- junit.mjs exports parseJUnit(xml, { source? }?) and
  importJUnitReports(history, [{ sha, source?, xml }]). The latter returns
  Observation[]. Observations contain { id, sha, testKey, outcome, mixed, attempts }.
  Observation IDs encode [sha, testKey]. Attempts contain { id, reportId,
  ordinal, testKey, classname, name, line, column, status, outcome, source,
  sources }. Ordinals and locations are one-based. Report IDs encode
  [sha, sha256(xml encoded as UTF-16LE)]. Attempt IDs encode [reportId, ordinal].
  All ID tuples use JSON.stringify. Aliases in sources are unique and sorted.
  Observations sort by (sha, testKey), attempts by (reportId, ordinal).
- Outcomes are pass, fail or unknown. Attempt status is pass, failure, error
  or skipped. Known outcomes agree when skips accompany them. Pass and fail
  together are mixed and unresolved. Missing observations are unknown.
- EvidenceError serializes as { code, message, source, line, column }. Render
  user-provided strings as text in the browser. Use sanitized diagnostics for
  terminal output.

## Pure modules

- frontier.mjs exports analyze({ history, observations, testKey, reviews = [] }).
  Review is { sha, testKey, outcome }. At most one review per (sha, testKey).
  A review replaces the effective outcome while preserving imported evidence.
  Analyze returns { status, allPassFeasible, candidates, contradiction }.
  Status is consistent or inconsistent. Each candidate is
  { sha, confirmed, conditional, certificateKey }, with certificateKey equal
  to the SHA. Conditional is true when all-pass is feasible. Sort candidates
  by SHA. Contradiction is null or { path, failure, pass }. The path is a
  parent-to-child SHA array, including both endpoints. Each endpoint is
  { sha, testKey, observationId, reviewed }, with observationId null when
  no imported observation exists. Choose the lexicographically first
  (failure SHA, pass SHA) connected pair, then a shortest path using SHA
  order for ties. Inconsistency sets candidates to [] and allPassFeasible false.
- frontier.mjs exports expandCertificate(input, certificateKey), returning
  { sha, pass: SHA[], fail: SHA[] } with both lists SHA-sorted. The witness
  fails the selected commit, its descendants and the trusted failure closure.
- probes.mjs exports rankProbes(input, analysis), returning { status, probes }.
  Status is inconsistent, settled, review-needed or available. Contradiction
  suppresses probes. An unreviewed mixed observation takes precedence over
  settled and available, while eligible probes may still be ranked. Settled
  means no possible-but-unconfirmed boundaries or no eligible probes.
  Probes contain { sha, remainingIfPass, remainingIfFail }; sort by maximum
  count, sum, then SHA. Skipped and absent observations are unknown. Exclude
  unreviewed mixed commits and commits forced by trusted closure.

## HTTP, browser and CLI

- GET /api/seed returns an AnalyzeRequest. POST /api/analyze accepts that
  request and returns { history, observations, testKeys, testKey, analysis,
  ranking }. AnalyzeRequest is { log, refs?, reports, testKey?, reviews? }.
  Use the first sorted test key if none is selected. Use null for no selected
  key and include review keys when enumerating available tests.
- POST /api/certificate accepts the same request plus certificateKey and
  returns the expanded witness. A valid contradiction is HTTP 200 from
  /api/analyze. Invalid evidence or certificate selection returns HTTP 400,
  oversized requests HTTP 413, and rejected origins HTTP 403. Errors use
  { error: Diagnostic }. Responses use JSON and require no server-side state.
- Browser analysis sends the current request snapshot after each import or
  review, applying only the latest response. Certificate requests use the
  same snapshot and discard results after a selection or analysis change.
- CLI analyze and probe take one of --repo DIR or --log FILE, repeated
  --report SHA FILE, and optional --test CLASSNAME NAME. Analyze also accepts
  --certificate SHA. Serve accepts --no-open. Machine results go to stdout
  as JSON and diagnostics to stderr. Exit codes are 0 success (including empty
  evidence), 1 invalid evidence or runtime failure, 2 invalid invocation,
  and 3 inconsistent evidence (with its structured result on stdout).
