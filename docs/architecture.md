# Architecture and verification

## ADR 002 — Keep native capture separate from read-only replay

**Status** Accepted. The inference and interface decisions are in [ADR 001](../ARCHITECTURE_ADR.md).

Native Git decisions depend on the Git version and can include behavior around skipped revisions that a midpoint approximation cannot reproduce. Capture actual sessions in a disposable bare repository and bundle their versioned traces. Require only filesystem reads for the benchmark. Evaluate each strategy against the same hidden labeling, starting evidence and unavailable commits, then score all acquired evidence with the same exhaustive oracle.

The capture scripts start Git processes and create temporary Git objects and bisect state. Regenerate on a host that allows those operations, outside Node's restricted benchmark permission mode. The replay keeps Git's stopping rule intact. A first-bad result and a complete frontier can therefore differ on a merge. The compact corpus is inspectable but too small for a general claim about strategy performance.

## Model and interfaces

Edges run from parent to child. Every descendant of a trusted failure must fail, and every ancestor of a trusted pass must pass. A failing commit is a first failure when all of its immediate parents pass. A root satisfies the parent condition automatically. The union of first failures across feasible labelings gives the candidates. Their intersection gives the confirmed boundaries. If all-pass is feasible, candidates describe conditional possibilities.

`src/git.mjs` imports immutable commit IDs and ancestry. `src/junit.mjs` associates individual attempts with commits and test identities. `src/service.mjs` validates the evidence snapshot and calls the production analyzer and ranker used by the CLI and browser. The browser serves through the CLI's loopback process and reads the seed, analysis and lazily expanded certificate through HTTP. Input edits are reanalyzed as snapshots. Mixed attempts require review before supplying a trusted assertion, and a review of unknown removes the assertion while retaining its evidence.

Classification uses pass and fail closures in O(V + E). For a candidate v, a witness labels the failure closure and descendants of v as failed, then labels the remaining commits as passed. Inconsistent input produces a parent-to-child path from a trusted failure to a trusted pass, including a one-vertex path when both assertions concern the same SHA. The probe ranker minimizes the larger count of possible-but-unconfirmed boundaries across pass and fail. It breaks ties by the sum of the two counts, then full SHA. Scoring U eligible commits costs O(U(V + E)).

## Exhaustive verification

The oracle uses generated parent rows directly and checks each full pass/fail assignment against edges and trusted assertions. It never uses production closures to form expected results. It measures satisfiability, the candidate union, confirmed intersection and all-pass feasibility. For each candidate it checks that the expanded witness partitions the graph, satisfies the evidence and edges, and introduces failure at the selected SHA. For each contradiction it checks both evidence references and every directed edge in the path.

The xorshift32 seed is `0x5eed017`. The workload visits 24 DAGs in generation order with 20 evidence scenarios per graph, including empty evidence, conflicting same-commit assertions, mixed attempts and overrides. It examines 62,080 complete labelings over 480 cases. `exactCaseAgreement` is fully passing cases divided by all cases. A case with any failed invariant counts once as a failure.

## Paired replay

The three captured histories have seven commits apiece and start with one passing root and one failing tip. The ranker and midpoint share eligible commits whose label can still be either outcome and which have not been skipped. Midpoint picks the upper middle of that list in canonical topological order, where roots and child adjacency are visited in SHA order. Both stop when the frontier is resolved or no eligible probe remains. Native Git uses its own ancestry window and stopping rule. The recorded Git pool is the ancestors of the current bad commit minus ancestors of all good commits, the bad commit itself, and previously skipped commits. Git selects from that pool using its native algorithm. Replay independently checks the recorded pool and feeds the recorded choice the same hidden outcome as the other methods.

Attempts include skips. Skips add no pass/fail evidence. First discovery means any true boundary is confirmed by the shared oracle. Complete resolution means every remaining possible boundary is confirmed. Zero would mean the initial evidence sufficed. A dash represents an event the strategy did not reach. Residual is the number of possible-but-unconfirmed boundaries at stop.

| History | Strategy | Attempts | First discovery | Complete resolution | Residual | Stop |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| Linear | Ranker | 3 | 3 | 3 | 0 | Frontier resolved |
| Linear | Midpoint | 2 | 2 | 2 | 0 | Frontier resolved |
| Linear | Git | 2 | 2 | 2 | 0 | First bad |
| Parallel introductions | Ranker | 3 | 2 | 3 | 0 | Frontier resolved |
| Parallel introductions | Midpoint | 4 | 3 | 4 | 0 | Frontier resolved |
| Parallel introductions | Git | 2 | 2 | — | 2 | First bad |
| Unavailable boundary | Ranker | 4 | — | — | 3 | No eligible probes |
| Unavailable boundary | Midpoint | 4 | — | — | 3 | No eligible probes |
| Unavailable boundary | Git | 4 | — | — | 3 | Ambiguous after skips |

### Regenerate the native traces

```sh
git --version
node bench/capture.mjs
node --permission --allow-fs-read=. benchmark.mjs
```

The capture command writes [the version 1 bundle](../bench/git-bisect.v1.json). It uses fixed parent lists, introductions, skips, author and committer metadata, and English Git output. It records the `BISECT_HEAD` decisions, Git's output, the terminal status and the `git bisect log` transcript. Two captures using Git 2.45.2.windows.1 produced identical bytes on the reference machine. When changing Git versions, review changes to the probe order and rerun the paired tests before publishing updated numbers. Git and Mercurial both use subdivision to locate a transition. The shared score here measures the larger question of how much evidence those probes acquire about all boundaries in a DAG. [Git bisect documentation](https://git-scm.com/docs/git-bisect), [Mercurial bisect documentation](https://mercurial-scm.org/help/commands/bisect)

## Reference run and product verification

Windows build 26200, Intel Core i7-13700KF, 24 logical processors, 64 GiB RAM, Node v24.19.0 and Git 2.45.2.windows.1. One restricted run recorded 61.7 ms for corpus generation, oracle checks and paired replay, and 76,672 KiB process peak RSS via `process.resourceUsage()`. Latency excludes Node startup, static module loading and JSON output. Peak RSS includes the Node runtime. Both numbers are observations and vary by host and run.

```sh
node --test tests/integration/oracle.test.mjs tests/integration/replay.test.mjs tests/integration/product.test.mjs
```

On a host with complete Git ancestry and a launchable Chromium installation, this command exercises the actual CLI, including repository import, the production HTTP endpoints and a fresh browser. The browser test starts `node bin/cli.mjs serve --no-open`, opens its printed URL in a fresh browser profile, selects the seeded merge and waits for its witness. It measures from CLI launch to that witness against a 30-second target. It then drops imported Git and JUnit files into the workbench and checks the resulting evidence.

All 49 unit and integration tests pass on Node.js v24 (`npm test`), and headless Chrome desktop (`1440 × 860`), mobile (`390 × 844`), and interactive demo captures live under `docs/images/`.
