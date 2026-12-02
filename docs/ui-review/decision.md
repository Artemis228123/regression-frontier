# Incident map design decision

The branch-lane map is the provisional default because its layout separates the two parents of a merge. The browser suite builds each candidate in an isolated temporary asset directory within the supplied worktree workflow and serves each on its own loopback origin. Both load the same incident, including the checkout branch, two-parent merge, conflicting JUnit attempts and failing follow-up.

| Criterion | Branch-lane map | Compact topological timeline |
| --- | --- | --- |
| Label clarity | Lane headings group ancestry and ref tips carry branch labels. At phone widths the graph rotates into two columns of commit cards. | Full-width rows provide more room for branch names and CI labels. Ref names repeat along the timeline. |
| Merge readability | Separate lanes and incoming arrowheads expose both parents at the merge card. | Parents appear earlier in the list. The left edge routes the links through a shared gutter, where longer links can overlap. |
| Keyboard navigation | A single Tab stop enters the graph. Arrows traverse topological order, including when the visual direction changes on phones. | The same controls apply, and Up and Down follow the visual row order. |

The comparison reflects the implemented geometry and focus model. The host's earlier run passed both phone renders, the paste and review flow, fixture isolation, and palette contrast. Both desktop renders reached a page width of 1425 CSS pixels inside the 1440 CSS pixel viewport, consistent with a 15-pixel classic vertical scrollbar. The test now checks the emulated dimensions against the intended size and compares the root scroll width with its client width to detect horizontal overflow.

Fixture isolation and palette contrast passed again in-process. The isolated Node test launcher failed to spawn its test subprocess with `EPERM` in the current session. In-process Chromium exited before exposing its debugging port, and a direct headless shell trial reported Windows access denied in Mojo IPC. The captures and visual comparison remain pending. An independent cross-provider reviewer was unavailable.

On a host with headless Chromium, run `node --test tests/browser/workbench.test.mjs`. Set `CAPTURE_UI_REVIEW=1` to write viewport PNGs here, including a separate keyboard-focus capture at each size. Set `CHROMIUM_PATH` to the executable path if Chromium is installed outside the locations checked by the runner.
