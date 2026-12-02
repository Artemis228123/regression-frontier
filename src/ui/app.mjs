const $ = id => document.getElementById(id);
const short = sha => sha.slice(0, 8);
const compact = matchMedia('(max-width: 600px)');
const timeline = document.documentElement.dataset.layout === 'timeline';
const outcomes = { pass: 'Pass', fail: 'Fail', mixed: 'Mixed', unknown: 'Unknown' };
const safeLabel = value => value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu,
  char => '\\u{' + char.codePointAt(0).toString(16) + '}');

let draft = { log: '', refs: [], reports: [], reviews: [] };
let seed, result, request, selected, witness, graphLayout;
let reportIndex = 0;
let generation = 0;
let selection = 0;
let zoom = 1;
let observations = new Map();
let reviews = new Map();
let candidates = new Map();

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function svg(tag, attributes) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

async function api(path, body) {
  const response = await fetch('/api/' + path, body && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const payload = await response.json();
  if (!response.ok) {
    const { code = 'REQUEST_FAILED', message = 'Unable to complete the request.', source, line, column } = payload.error ?? {};
    const where = [source, line, column].filter(Boolean).join(':');
    throw new Error(safeLabel(`${code} · ${message}${where ? ` (${where})` : ''}`));
  }
  return payload;
}

function showError(error) {
  $('error').hidden = !error;
  $('error').textContent = error ? safeLabel(error.message) : '';
}

function markDirty() {
  generation++;
  showError();
  $('analysis-link').hidden = true;
  $('activity').textContent = 'Input changed. Recompute to apply.';
}

function commitOptions() {
  const values = [...new Set(draft.log.split(/\r?\n/).map(line => line.trim().split(/\s+/)[0].toLowerCase())
    .filter(sha => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)))];
  const options = document.createDocumentFragment();
  for (const sha of values) options.append(new Option(sha, sha));
  $('commits').replaceChildren(options);
  return new Set(values);
}

async function recompute(preferredTest, focusReview = document.activeElement?.id === 'review') {
  const version = ++generation;
  const shas = commitOptions();
  const snapshot = structuredClone({ ...draft, testKey: preferredTest,
    refs: draft.refs.filter(ref => shas.has(ref.sha)), reviews: draft.reviews.filter(review => shas.has(review.sha)),
  });
  showError();
  $('analysis-link').hidden = true;
  $('activity').textContent = 'Analyzing evidence…';
  try {
    const data = await api('analyze', snapshot);
    if (version !== generation) return;
    if (data.testKey && !data.testKeys.includes(data.testKey)) return recompute(undefined, focusReview);
    if (request && request.log !== snapshot.log) {
      $('search').value = '';
      $('filter').value = 'all';
    }
    result = data;
    graphLayout = layout(data.history);
    request = snapshot;
    draft.reviews = snapshot.reviews;
    request.testKey = data.testKey;
    observations = new Map(data.observations.filter(item => item.testKey === data.testKey).map(item => [item.sha, item]));
    reviews = new Map(snapshot.reviews.filter(item => item.testKey === data.testKey).map(item => [item.sha, item.outcome]));
    candidates = new Map(data.analysis.candidates.map(item => [item.sha, item]));
    const options = document.createDocumentFragment();
    for (const key of data.testKeys) options.append(new Option(safeLabel(JSON.parse(key).filter(Boolean).join(' / ')), key));
    $('test').replaceChildren(options);
    if (!data.testKeys.length) $('test').add(new Option('No test reports', ''));
    else $('test').value = data.testKey;
    $('test').disabled = !data.testKeys.length;
    $('commit-count').textContent = data.history.commits.length;
    $('candidate-count').textContent = data.analysis.status === 'inconsistent' ? '—' : candidates.size;
    $('mixed-count').textContent = [...observations.values()].filter(item => item.mixed && !reviews.has(item.sha)).length;
    $('model-status').textContent = data.analysis.contradiction ? 'Contradiction' : data.analysis.allPassFeasible ? 'All-pass feasible' : 'Consistent';
    $('activity').textContent = 'Analysis up to date.';
    $('analysis-link').hidden = false;
    const validSelection = data.history.commits.some(commit => commit.sha === selected);
    const initial = data.analysis.contradiction?.path[0] ?? [...observations.values()].find(item => item.mixed)?.sha
      ?? data.analysis.candidates[0]?.sha ?? data.history.commits.at(-1)?.sha;
    const matches = matchingCommits(data.history.commits);
    const preferred = validSelection ? selected : initial;
    inspect(matches.some(item => item.sha === preferred) ? preferred : matches[0]?.sha, false, focusReview);
  } catch (error) {
    if (version !== generation) return;
    showError(error);
    $('activity').textContent = result ? 'Input rejected. Showing the last successful analysis.' : 'Input rejected.';
    $('activity').textContent += ` ${safeLabel(error.message)}`;
    if (focusReview && $('review')) $('review').value = reviews.get(selected) ?? '';
  }
}

function state(sha) {
  const item = observations.get(sha);
  return reviews.get(sha) ?? (item?.mixed ? 'mixed' : item?.outcome) ?? 'unknown';
}

function layout({ commits, refs }) {
  const entries = new Map(commits.map(commit => [commit.sha, { ...commit, refs: [] }]));
  const occupied = new Map();
  const names = [];
  for (const entry of entries.values()) {
    entry.depth = Math.max(-1, ...entry.parents.map(sha => entries.get(sha).depth)) + 1;
    if (!occupied.has(entry.depth)) occupied.set(entry.depth, new Set());
  }
  function assign(entry, lane) {
    entry.lane = lane;
    occupied.get(entry.depth).add(lane);
  }
  // Anchor named lanes at tips, then follow the deepest available ancestry.
  const ordered = refs.toSorted((a, b) => Number(b.name === 'refs/heads/main') - Number(a.name === 'refs/heads/main'));
  for (const { sha, name } of ordered) {
    let entry = entries.get(sha);
    entry.refs.push(safeLabel(name.replace(/^refs\/heads\//, '')));
    if (entry.lane !== undefined) continue;
    const lane = names.push(entry.refs.at(-1)) - 1;
    while (entry && entry.lane === undefined) {
      assign(entry, lane);
      entry = entry.parents.map(parent => entries.get(parent)).toSorted((a, b) => b.depth - a.depth)[0];
    }
  }
  for (const entry of entries.values()) {
    if (entry.lane !== undefined) continue;
    const used = occupied.get(entry.depth);
    let lane = 0;
    while (used.has(lane)) lane++;
    names[lane] ??= lane ? `Ancestry ${lane + 1}` : 'Ancestry';
    assign(entry, lane);
  }
  return { entries, names };
}

function matchingCommits(commits) {
  const query = $('search').value.trim().toLowerCase();
  const filter = $('filter').value;
  return commits.filter(({ sha }) => sha.startsWith(query) && (filter === 'all' ||
    (filter === 'candidate' && candidates.has(sha)) || (filter === 'confirmed' && candidates.get(sha)?.confirmed) ||
    (filter === 'mixed' && observations.get(sha)?.mixed && !reviews.has(sha))));
}

function drawGraph(focus = false) {
  if (!result) return;
  const { history, analysis } = result;
  const { entries, names } = graphLayout;
  const vertical = compact.matches || timeline;
  const w = (timeline ? 212 : 124) * zoom;
  const h = 62 * zoom;
  const step = (timeline ? 75 : vertical ? 89 : 164) * zoom;
  const cross = (vertical ? 153 : 112) * zoom;
  const timelineInset = (42 + Math.min(5, names.length) * 10) * zoom;
  let width = 0;
  let height = 0;
  const painted = [...entries.values()];
  for (const [index, node] of painted.entries()) {
    const along = (timeline ? index : node.depth) * step;
    node.x = timeline ? timelineInset : vertical ? 14 + node.lane * cross : 18 + along;
    node.y = timeline ? 15 + along : vertical ? 29 + along : 38 + node.lane * cross;
    width = Math.max(width, node.x + w + 14);
    height = Math.max(height, node.y + h + 16);
  }
  const graph = $('graph');
  graph.style.width = `${width}px`;
  graph.style.height = `${height}px`;
  const overlay = svg('svg', { width, height, class: 'connections', 'aria-hidden': 'true' });
  const defs = svg('defs', {});
  for (const kind of ['plain', 'witness', 'contradiction']) {
    const arrow = svg('marker', { id: `arrow-${kind}`, markerWidth: 7, markerHeight: 7, refX: 6, refY: 3, orient: 'auto' });
    arrow.append(svg('path', { d: 'M0 0 L6 3 L0 6 Z', fill: `var(--${{ plain: 'edge', witness: 'violet', contradiction: 'red' }[kind]})` }));
    defs.append(arrow);
  }
  overlay.append(defs);
  if (!timeline) names.forEach((name, lane) => {
    const x = vertical ? 15 + lane * cross : 18;
    const y = vertical ? 17 : 26 + lane * cross;
    const label = svg('text', { x, y, class: 'graph-label' });
    label.textContent = name.length > 21 ? `${name.slice(0, 20)}…` : name;
    overlay.append(label);
  });
  const path = analysis.contradiction?.path ?? [];
  const conflict = new Set(path);
  const conflictEdges = new Map(path.slice(1).map((sha, i) => [sha, path[i]]));
  const failures = new Set(witness?.fail);
  $('witness-legend').hidden = !witness;
  $('conflict-legend').hidden = !path.length;
  const links = history.edges.map(({ parent, child }) => {
    const a = entries.get(parent);
    const b = entries.get(child);
    const kind = conflictEdges.get(child) === parent ? 'contradiction' : failures.has(parent) && failures.has(child) ? 'witness' : 'plain';
    const x = a.x + w / 2, y = a.y + h / 2;
    const port = b.parents.indexOf(parent);
    const mergeOffset = b.parents.length === 1 ? 0 : ((port + 1) / (b.parents.length + 1) - .5) * .8;
    const bx = b.x + w * (.5 + mergeOffset), by = b.y + h * (.5 + mergeOffset);
    const rail = (16 + (a.lane % 6) * 10) * zoom;
    const gap = (vertical ? 11 : 16) * zoom;
    let d;
    if (timeline) {
      d = `M${a.x} ${y} H${rail} V${by} H${b.x - 1}`;
    } else if (vertical) {
      const parentExit = a.y + h + gap;
      const childEntry = b.y - (step - h - gap);
      const detour = b.depth > a.depth + 1 ? ` H${a.x + w + gap} V${childEntry}` : '';
      d = `M${x} ${a.y + h} V${parentExit}${detour} H${bx} V${b.y - 1}`;
    } else {
      const parentExit = a.x + w + gap;
      const childEntry = b.x - (step - w - gap);
      const detour = b.depth > a.depth + 1 ? ` V${a.y + h + gap} H${childEntry}` : '';
      d = `M${a.x + w} ${y} H${parentExit}${detour} V${by} H${b.x - 1}`;
    }
    return { kind, line: svg('path', { d, class: `edge ${kind}`, 'marker-end': `url(#arrow-${kind})`,
      'data-parent': parent, 'data-child': child }) };
  });
  links.sort((a, b) => Number(a.kind !== 'plain') - Number(b.kind !== 'plain'));
  for (const { line } of links) overlay.append(line);

  const matches = matchingCommits(painted);
  const visible = new Set(matches.map(item => item.sha));
  const tabStop = visible.has(selected) ? selected : matches[0]?.sha;
  const buttons = painted.map(node => {
    const { sha } = node;
    const outcome = state(sha);
    const label = outcomes[outcome] + (reviews.has(sha) ? ' · reviewed' : '');
    const boundary = candidates.get(sha);
    const ref = node.refs.join(', ') || (timeline ? names[node.lane] : '');
    const button = element('button', undefined, `commit ${outcome}`);
    button.type = 'button';
    button.dataset.sha = sha;
    button.disabled = !visible.has(sha);
    button.tabIndex = sha === tabStop ? 0 : -1;
    button.style.cssText = `left:${node.x}px;top:${node.y}px;width:${w}px;height:${h}px;`;
    button.setAttribute('aria-pressed', String(sha === selected));
    button.setAttribute('aria-label', [sha, ref, label, boundary && (boundary.confirmed ? 'Confirmed boundary' : 'Possible boundary'),
      node.parents.length ? `Parents ${node.parents.map(short).join(', ')}` : 'Root commit'].filter(Boolean).join(', '));
    if (boundary) button.dataset.boundary = boundary.confirmed ? 'confirmed' : 'possible';
    if (conflict.has(sha)) button.classList.add('contradiction');
    if (failures.has(sha)) button.classList.add('witness');
    if (ref) button.append(element('span', ref, 'ref'));
    else if (node.parents.length > 1) button.append(element('span', 'Merge', 'ref'));
    button.append(element('code', short(sha)), element('small', label));
    button.title = button.getAttribute('aria-label');
    button.addEventListener('click', () => inspect(sha, true));
    button.addEventListener('keydown', event => {
      const index = matches.findIndex(item => item.sha === sha);
      const next = { ArrowLeft: index - 1, ArrowUp: index - 1, ArrowRight: index + 1, ArrowDown: index + 1,
        Home: 0, End: matches.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      inspect(matches[Math.max(0, Math.min(next, matches.length - 1))].sha, true);
    });
    return button;
  });
  const contents = document.createDocumentFragment();
  contents.append(overlay);
  for (const button of buttons) contents.append(button);
  graph.replaceChildren(contents);
  $('graph-message').hidden = matches.length === painted.length && painted.length > 0;
  $('graph-message').textContent = matches.length ? `${matches.length} of ${painted.length} commits match.`
    : entries.size ? 'No commits match the current search and filter.' : 'No commits in this history.';
  if (focus) graph.querySelector('[tabindex="0"]')?.focus();
}

function jump(sha) {
  $('search').value = '';
  $('filter').value = 'all';
  inspect(sha, true);
}

function inspector() {
  const body = $('inspector-body');
  const probe = $('probe');
  body.replaceChildren();
  probe.replaceChildren();
  const commit = result.history.commits.find(item => item.sha === selected);
  $('inspect-title').textContent = commit ? short(selected) : 'Select a commit';
  $('inspect-link').hidden = !commit;
  if (commit) $('inspect-link').textContent = `Read evidence for ${short(selected)} ↓`;
  const outcome = commit ? state(selected) : 'unknown';
  $('inspect-state').className = outcome;
  $('inspect-state').textContent = commit ? outcomes[outcome] : '';
  if (!commit) {
    body.append(element('p', 'Choose a matching commit to see its CI attempts and any failure witness.'));
    return;
  }

  body.append(element('code', selected, 'sha'));
  const refs = result.history.refs.filter(ref => ref.sha === selected);
  if (refs.length) body.append(element('p', refs.map(ref => safeLabel(ref.name.replace(/^refs\/heads\//, ''))).join(', '), 'sha'));
  const parents = element('div');
  parents.append(element('h3', commit.parents.length > 1 ? 'Merge parents' : 'Parent commit'));
  const links = element('div', undefined, 'links');
  for (const sha of commit.parents) {
    const button = element('button', short(sha));
    button.setAttribute('aria-label', `Inspect parent ${sha}`);
    button.addEventListener('click', () => jump(sha));
    links.append(button);
  }
  parents.append(commit.parents.length ? links : element('p', 'Root of this ancestry'));
  body.append(parents);

  const attempts = element('div');
  const item = observations.get(selected);
  attempts.append(element('h3', item?.mixed ? 'CI attempts · mixed evidence' : 'CI attempts'));
  if (item?.attempts.length) {
    const list = element('ul', undefined, 'attempts');
    for (const attempt of item.attempts) list.append(element('li', `${outcomes[attempt.outcome] ?? attempt.outcome} · ${safeLabel(attempt.source)}`, attempt.outcome));
    attempts.append(list);
  } else attempts.append(element('p', 'No result for this test at this commit.'));
  body.append(attempts);

  if (result.testKey) {
    const review = element('label', 'Trust decision', 'review');
    const control = element('select');
    control.id = 'review';
    control.replaceChildren(new Option('Use imported evidence', ''), new Option('Trust pass', 'pass'),
      new Option('Trust failure', 'fail'), new Option('Treat as unknown', 'unknown'));
    control.value = reviews.get(selected) ?? '';
    control.addEventListener('change', () => {
      draft.reviews = draft.reviews.filter(entry => entry.sha !== selected || entry.testKey !== result.testKey);
      if (control.value) draft.reviews.push({ sha: selected, testKey: result.testKey, outcome: control.value });
      recompute(result.testKey);
    });
    review.append(control);
    body.append(review);
  }

  const { contradiction } = result.analysis;
  const candidate = candidates.get(selected);
  const certificate = element('div', undefined, `certificate${contradiction ? ' conflict' : ''}`);
  certificate.id = 'certificate';
  certificate.setAttribute('role', 'status');
  if (contradiction) {
    certificate.append(element('h3', 'Contradiction path'), element('p', contradiction.path.map(short).join(' → ')),
      element('p', 'A trusted failure reaches a trusted pass.'));
  } else if (candidate) {
    certificate.append(element('h3', candidate.confirmed ? 'Confirmed boundary' : candidate.conditional ? 'Conditional boundary' : 'Possible boundary'),
      element('p', 'Loading failure witness…'));
  } else certificate.append(element('p', 'Outside the possible first failures.'));
  body.append(certificate);

  const next = result.ranking.probes[0];
  probe.append(element('h3', 'Next investigation step'));
  if (next) {
    probe.append(element('p', `Run the selected test. ${next.remainingIfPass} unconfirmed if pass · ${next.remainingIfFail} if fail.`));
    const button = element('button', `Inspect ${short(next.sha)}`);
    button.addEventListener('click', () => jump(next.sha));
    probe.append(button);
  } else {
    const prompts = { 'review-needed': 'Review mixed CI attempts.', inconsistent: 'Reconcile the conflicting evidence.', settled: 'No further probes are ranked.' };
    probe.append(element('p', prompts[result.ranking.status] ?? 'No probe is available.'));
  }
}

async function inspect(sha, focus = false, focusReview = false) {
  selected = sha;
  const token = ++selection;
  const analysis = result;
  witness = undefined;
  drawGraph(focus);
  inspector();
  if (focusReview) $('review')?.focus();
  const candidate = candidates.get(sha);
  if (!candidate) return;
  try {
    const data = await api('certificate', { ...request, certificateKey: candidate.certificateKey });
    if (token !== selection || analysis !== result) return;
    witness = data;
    const current = $('graph').contains(document.activeElement);
    drawGraph(current);
    $('certificate').lastElementChild.textContent = `Witness assigns ${data.pass.length} pass and ${data.fail.length} fail. Violet marks its failing commits and links.`;
  } catch (error) {
    if (token === selection && analysis === result) $('certificate').lastElementChild.textContent = safeLabel(error.message);
  }
}

function renderReports() {
  const options = document.createDocumentFragment();
  for (const [index, { source }] of draft.reports.entries()) options.append(new Option(safeLabel(source), index));
  $('report').replaceChildren(options);
  $('report').value = reportIndex;
  const report = draft.reports[reportIndex];
  $('binding').value = report?.sha ?? '';
  $('xml').value = report?.xml ?? '';
  for (const id of ['binding', 'xml', 'remove', 'report']) $(id).disabled = !report;
}

function addReport(source, xml = '') {
  reportIndex = draft.reports.push({ source, xml, sha: '' }) - 1;
  renderReports();
  markDirty();
}

function restore() {
  if (!seed) return;
  draft = structuredClone({ ...seed, reviews: [] });
  selected = undefined;
  reportIndex = 0;
  $('search').value = '';
  $('filter').value = 'all';
  $('history').value = draft.log;
  renderReports();
  recompute(seed.testKey);
}

function acceptFiles(inputId, targetIds, receive) {
  const input = $(inputId);
  let upload = 0;
  async function read(file) {
    if (!file) return;
    const token = ++upload;
    markDirty();
    const version = generation;
    try {
      const content = await file.text();
      if (token === upload && version === generation) receive(file.name, content);
    } catch (error) {
      if (token === upload && version === generation) showError(error);
    }
  }
  input.addEventListener('change', () => { read(input.files[0]); input.value = ''; });
  for (const targetId of targetIds) {
    const target = $(targetId);
    target.addEventListener('dragover', event => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      target.classList.add('drop-active');
    });
    target.addEventListener('dragleave', () => target.classList.remove('drop-active'));
    target.addEventListener('drop', event => {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      target.classList.remove('drop-active');
      read(event.dataTransfer.files[0]);
    });
  }
}

$('history').addEventListener('input', () => { draft.log = $('history').value; commitOptions(); markDirty(); });
$('report').addEventListener('change', () => { reportIndex = Number($('report').value); renderReports(); });
$('binding').addEventListener('input', () => { draft.reports[reportIndex].sha = $('binding').value.trim(); markDirty(); });
$('xml').addEventListener('input', () => { draft.reports[reportIndex].xml = $('xml').value; markDirty(); });
$('add').addEventListener('click', () => { addReport('Pasted JUnit report'); $('binding').focus(); });
$('remove').addEventListener('click', () => {
  draft.reports.splice(reportIndex, 1);
  reportIndex = Math.max(0, Math.min(reportIndex, draft.reports.length - 1));
  renderReports();
  markDirty();
  $('add').focus();
});
acceptFiles('history-file', ['history'], (_name, content) => {
  $('history').value = draft.log = content;
  commitOptions();
});
acceptFiles('xml-file', ['xml', 'xml-file'], addReport);
$('reset').addEventListener('click', restore);
$('recompute').addEventListener('click', () => recompute(result?.testKey));
$('test').addEventListener('change', () => recompute($('test').value));
function updateMatches() {
  if (!result) return;
  const matches = matchingCommits(result.history.commits);
  if (matches.some(item => item.sha === selected)) drawGraph();
  else if (selected !== matches[0]?.sha) inspect(matches[0]?.sha);
  else drawGraph();
}

$('search').addEventListener('input', updateMatches);
$('sha-search').addEventListener('submit', event => {
  event.preventDefault();
  $('graph').querySelector('[tabindex="0"]')?.focus();
});
$('filter').addEventListener('change', updateMatches);
compact.addEventListener('change', () => drawGraph($('graph').contains(document.activeElement)));
for (const [id, delta] of [['zoom-in', .15], ['zoom-out', -.15]]) $(id).addEventListener('click', () => {
  zoom = Math.max(.85, Math.min(1.9, zoom + delta));
  $('zoom-label').textContent = `${Math.round(zoom * 100)}%`;
  drawGraph();
});
$('theme').addEventListener('click', () => {
  const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  $('theme').textContent = theme === 'dark' ? 'Light mode' : 'Dark mode';
});
if (timeline) {
  $('map-title').textContent = 'Topological timeline';
  $('map-caption').textContent = 'Parents precede children. Use ↑ or ↓ to inspect commits.';
}

const initialization = generation;
renderReports();
try {
  seed = await api('seed');
  if (generation === initialization) restore();
} catch (error) {
  if (generation === initialization) showError(error);
}
