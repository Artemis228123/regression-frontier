# Regression Frontier

CI skipped the feature tip and recorded both a pass and a failure at the merge. **Regression Frontier** reads your Git commit DAG and whatever JUnit XML reports you already have, computes every commit that can still explain the failure, flags contradictory histories, and ranks the next commit to test by worst-case remaining candidate count.

`git bisect` already walks merge DAGs well during an interactive run, but it doesn't ingest sparse historical JUnit reports or explain conflicting retries. Regression Frontier doesn't run your test suite for you; it shows what existing CI evidence proves before you spend another CI run.

![Treating merge d93836cb as a trusted pass narrows three candidate commits down to 9818c6e9](docs/images/demo.gif)

*Bundled checkout incident: `d794c48f` and `95791a20` passed, `cddc3d32` never ran CI, merge `d93836cb` has mixed pass/fail attempts, and `9818c6e9` failed. If the merge is reviewed as a trusted pass, `feature/checkout` is ruled out and only `9818c6e9` remains.*

## Run the Incident Locally

Requires Node.js 24+ (and `git` on `PATH` when using `--repo`). Zero npm dependencies.

```sh
# Open the interactive incident map shown above (add --no-open to print the URL only):
node bin/cli.mjs serve

# Reproduce the exact 4-report frontier from the GIF (candidates: cddc3d32, d93836cb, 9818c6e9):
node bin/cli.mjs analyze \
  --git-log samples/history.log \
  --report d794c48f36e9131c748c9776db1c8fe64821e733 samples/base.xml \
  --report 95791a20000b507e017c09f188892659faa088db samples/main.xml \
  --report d93836cb50c4f5efd6f040043611768d8a68d36d samples/merge.xml \
  --report 9818c6e9ab93ea16388829e94751b6647f2e1ba6 samples/followup.xml \
  --test Checkout authorizes --json
```

Against your own Git checkout (or an exported history covering all reported commits and their ancestors via `git log --all --topo-order --format="%H %P" > history.log`):

```sh
BASE_SHA="d794c48f36e9131c748c9776db1c8fe64821e733"
HEAD_SHA="9818c6e9ab93ea16388829e94751b6647f2e1ba6"

node bin/cli.mjs analyze \
  --repo /path/to/repo \
  --report "$BASE_SHA" ./ci/base.xml \
  --report "$HEAD_SHA" ./ci/head.xml \
  --test "<classname>" "<name>"

# Rank the next commit to run by worst-case remaining candidates (pass vs. fail):
node bin/cli.mjs probe \
  --repo /path/to/repo \
  --report "$BASE_SHA" ./ci/base.xml \
  --report "$HEAD_SHA" ./ci/head.xml \
  --test "<classname>" "<name>"
```

Pass `--certificate "$SHA"` to `analyze` to print a full witnessing pass/fail labeling of the DAG. If installed globally (`npm install -g`), invoke `regression-frontier` directly.

## Exit Codes & Evidence Contract

`analyze` and `probe` always emit JSON on stdout (diagnostics go to stderr):

- `0` — Consistent evidence (`analysis.candidates` lists possible/confirmed boundaries; unreviewed conflicting retries on one commit appear in `observations` with `mixed: true`).
- `1` — Invalid evidence or runtime failure (malformed XML, missing parent commit, or shallow clone).
- `2` — Invalid CLI invocation.
- `3` — Trusted observations contradict the monotonic persistence model (for example, a failing ancestor with a passing descendant); stdout JSON includes the contradiction path.

## Inference Model & Limits

- **Possible vs. confirmed boundary:** Under the monotonic model (a failure persists from parent to child), a commit is a *possible boundary* if there is at least one consistent labeling where it fails and all its parents pass. It is *confirmed* when it is a boundary in every consistent labeling. On a merge DAG with parallel branches, multiple incomparable boundaries can coexist.
- **Mixed retries:** Conflicting pass/fail attempts on the same commit stay marked `Mixed` and are excluded from probe ranking until explicitly reviewed in the workbench (as a trusted pass, trusted failure, or unknown).
- **Monotonicity caveat:** A fix-and-rebreak, flaky run, or runner environment change violates monotonicity. Sparse observations can hide a flake until conflicting trusted labels trigger exit `3`.
- **Single test key:** Analysis tracks one JUnit `(classname, name)` pair at a time.

## Source Checkout Verification

```sh
npm test            # 49 unit and integration tests
npm run benchmark   # Exhaustive 480-case check (62,080 labelings across 24 DAGs of 3–9 commits)
```

In the checked-in paired replay study ([docs/architecture.md](docs/architecture.md#paired-replay)), on the parallel-introduction merge fixture the worst-case probe ranker resolved both boundaries in `3` probes vs. `4` for midpoint search (and `git bisect` left 2 unconfirmed candidates after finding the first failure in `2` steps); on the linear fixture, midpoint and `git bisect` resolved the boundary in `2` probes vs. `3` for the ranker.

## License

[MIT](LICENSE)
