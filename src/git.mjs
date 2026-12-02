import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { canonicalSha, compareText, EvidenceError } from './model.mjs';

const exec = promisify(execFile);

/** Return commits, parent-to-child edges and optional ref labels in stable order. */
export function parseGitLog(input, { source = '<git log>', refs = [] } = {}) {
  const records = new Map();
  let width;
  for (const [index, raw] of input.split(/\r?\n/).entries()) {
    const record = raw.trim();
    if (!record) continue;
    const location = { source, line: index + 1 };
    const [sha, ...parents] = record.split(/[ \t]+/).map(value => canonicalSha(value, location));
    width ??= sha.length;
    if ([sha, ...parents].some(value => value.length !== width)) {
      throw new EvidenceError('HASH_WIDTH', 'Commit and parent hashes must use one object format.', location);
    }
    if (records.has(sha) || new Set(parents).size !== parents.length) {
      throw new EvidenceError('DUPLICATE_RECORD', 'Duplicate commit record or parent SHA.', location);
    }
    records.set(sha, { sha, parents: parents.sort(compareText), location });
  }
  const ordered = [...records.keys()].sort(compareText);
  const children = new Map(ordered.map(sha => [sha, []]));
  const edges = [];
  const indegree = new Map();
  for (const sha of ordered) {
    const { parents, location } = records.get(sha);
    indegree.set(sha, parents.length);
    for (const parent of parents) {
      if (!children.has(parent)) {
        throw new EvidenceError('MISSING_PARENT', `Missing parent ${parent}. Export complete ancestry without path or range filters.`, location);
      }
      children.get(parent).push(sha);
      edges.push({ parent, child: sha });
    }
  }
  const queue = ordered.filter(sha => indegree.get(sha) === 0);
  for (let index = 0; index < queue.length; index++) {
    for (const child of children.get(queue[index])) {
      const remaining = indegree.get(child) - 1;
      indegree.set(child, remaining);
      if (!remaining) queue.push(child);
    }
  }
  if (queue.length !== ordered.length) {
    const sha = ordered.find(value => indegree.get(value) > 0);
    throw new EvidenceError('CYCLE', 'Commit ancestry contains a cycle.', records.get(sha).location);
  }
  const labels = refs.map(({ name, sha }) => {
    sha = canonicalSha(sha, { source });
    if (!records.has(sha)) {
      throw new EvidenceError('UNKNOWN_REF', 'Ref points outside imported ancestry.', { source });
    }
    return { name, sha };
  }).sort((a, b) => compareText(a.name, b.name) || compareText(a.sha, b.sha));
  return {
    commits: queue.map(sha => ({ sha, parents: records.get(sha).parents })),
    edges: edges.sort((a, b) => compareText(a.parent, b.parent) || compareText(a.child, b.child)),
    refs: labels,
  };
}

export async function readGitRepository(directory) {
  const source = directory;
  async function git(args, input) {
    try {
      const command = exec('git', ['--no-replace-objects', '-C', directory, ...args], {
        encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true,
      });
      if (input !== undefined) {
        command.child.stdin.on('error', () => {});
        command.child.stdin.end(input);
      }
      const { stdout } = await command;
      return stdout.trim();
    } catch (error) {
      throw new EvidenceError('GIT_READ', error.stderr?.trim() || error.message, { source });
    }
  }

  if (await git(['rev-parse', '--is-shallow-repository']) === 'true') {
    throw new EvidenceError('SHALLOW_HISTORY', 'Fetch complete ancestry with git fetch --unshallow and retry.', { source });
  }
  const names = await git(['for-each-ref', '--format=%(refname)%09%(objecttype)%09%(objectname)']);
  const refs = [];
  const tags = [];
  for (const line of names.split(/\r?\n/).filter(Boolean)) {
    const [name, type, sha] = line.split('\t');
    if (type === 'commit') refs.push({ name, sha });
    if (type === 'tag') tags.push({ name, sha });
  }
  if (tags.length) {
    // Peel the captured object IDs recursively, even if the refs have moved.
    const input = tags.map(({ sha }) => sha + '^{}').join('\n') + '\n';
    const targets = await git(['cat-file', '--batch-check=%(objectname) %(objecttype)'], input);
    for (const [index, target] of targets.split(/\r?\n/).entries()) {
      const [sha, type] = target.split(' ');
      const { name } = tags[index];
      if (type === 'missing') {
        throw new EvidenceError('GIT_READ', `Cannot resolve tag target for ${name}.`, { source });
      }
      if (type === 'commit') refs.push({ name, sha });
    }
  }
  const head = await git(['rev-parse', '--revs-only', 'HEAD']);
  const tips = [...new Set([...refs.map(ref => ref.sha), ...(head ? [head] : [])])];
  if (!tips.length) return parseGitLog('', { source });
  // stdin scales independently of the platform's command-line length limit.
  const log = await git([
    'log', '--topo-order', '--no-show-signature', '--no-notes', '--no-decorate',
    '--no-color', '--format=%H %P', '--stdin',
  ], tips.join('\n') + '\n');
  return parseGitLog(log, { source, refs });
}
