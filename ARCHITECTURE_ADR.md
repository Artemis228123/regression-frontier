# ADR 001 — Explain regression boundaries on a commit DAG

## Context
A service fails its first post-merge CI run. One parent last passed three days ago, the other has missing reports, and a retry passed on the merge itself. An engineer needs to know which introductions the evidence permits, which run to request next, and whether a retry invalidates the working assumption.

## Decision
Analyze one test identity in one complete ancestry snapshot at a time. Orient edges from parent to child. A labeling is monotone when every descendant of a failure also fails. A first failure is a failing commit whose immediate parents all pass. A labeling can have several first failures. Every result is relative to the imported history and the selected trust decisions.

### Eight production ESM modules
`src/model.mjs` defines canonical IDs, observations, review decisions, diagnostics and API contracts. `src/git.mjs` reads local repositories and parses exported history. `src/junit.mjs` parses and binds reports. `src/frontier.mjs` computes feasibility and certificates. `src/probes.mjs` ranks tests. `src/service.mjs` composes import, analysis and HTTP handlers. `bin/cli.mjs` provides the process entry point. `src/ui/app.mjs` renders the workbench. Static HTML, CSS, samples, tests and the benchmark sit outside this module count. Use Node.js v24, package type `module`, built-ins and browser APIs throughout.

### Evidence boundary
Read local history using argument-vector Git subprocesses and full SHAs. Capture ref tips, then walk those immutable commits. Accept pasted `git log --topo-order --format='%H %P'` records. Validate duplicate records, hash widths, cycles and absent parents. Reject shallow or truncated ancestry with an actionable diagnostic because a missing parent could change a boundary. Branch names are optional annotations. Read JUnit `testsuite` and `testsuites` documents with a bounded XML tokenizer. Bind each report to a full commit via an explicit CLI association or browser selector. Use the pair `(classname, name)` as the test key. Preserve report provenance and individual attempts. Treat skipped or absent results as unknown, failure and error as failed attempts, and conflicting attempts as unresolved. An explicit review can select pass, fail or unknown while retaining the original attempts. Reject unsupported retry encodings explicitly.

### Exact inference
Let P contain trusted passes and their ancestors. Let F contain trusted failures and their descendants. A trusted failure reaching a trusted pass makes the model inconsistent. Return the actual parent-to-child path with both observation references, including a zero-edge path for conflicting trusted assertions at one commit. Suppress candidate and probe claims for inconsistent evidence.

On consistent input, v is feasible as a first failure exactly when v is outside P and no parent of v belongs to F. Necessity follows from monotonicity. For sufficiency, assign fail to F union the descendants of v, including v, and pass everywhere else. This labeling satisfies all observations and makes v a first failure. Return this witness as a lazy certificate keyed by v. Expand it on selection or CLI request. A boundary is confirmed exactly when v belongs to F and every parent belongs to P. Both parent tests hold vacuously at a root. With no observed failure, label candidates as conditional possibilities and indicate that an all-pass labeling is feasible. Closure and candidate classification take O(V+E) time and space per selected test, excluding optional witness expansion.

### Probe objective
Rank untested, unforced commits by the larger of the two remaining counts of possible-but-unconfirmed boundaries after hypothetical pass and fail observations. Minimize that count, break ties by the sum of the two counts and then by full SHA. Return both predicted counts. Mixed commits require review and are excluded from automatic probes. Score all eligible commits exactly, with worst-case time O(U(V+E)) for U eligible probes. Report whether the frontier is settled, a review is needed, or a probe is available.

### Local interaction
`node bin/cli.mjs serve` starts on loopback, opens the seeded workbench and prints its URL. `--no-open` supports automation. `analyze` and `probe` accept local repositories, exported logs and repeated commit/report pairs. The browser submits file contents to the same analysis service. Fixed asset routes, bounded request bodies and same-origin mutation checks keep the service local in scope. The graph shows branch lanes, parent links, SHA labels, evidence states and a selectable certificate. A review triggers fresh analysis. The browser discards stale responses when edits arrive out of order.

### Verification and trade-offs
Freeze contracts and fixtures before opening four disjoint implementation worktrees. An independent oracle enumerates complete labelings and checks edges directly. Compare two rendered UI designs and use blinded cross-provider critique when available. Package only after keyboard, contrast and viewport checks in Chromium. Git is needed for repository reads and native bisect trace capture. Browser verification uses an installed Chromium executable through its debugging protocol. Neither requires an npm package. The restricted benchmark reads bundled histories and recorded Git decisions without starting child processes.
