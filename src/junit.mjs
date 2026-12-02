import { createHash } from 'node:crypto';
import { canonicalSha, compareText, EvidenceError, LIMITS, testKey } from './model.mjs';

// XML 1.0 NameStartChar ranges, excluding the namespace separator.
const nameStart = String.raw`A-Z_a-z\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u02ff\u0370-\u037d\u037f-\u1fff\u200c-\u200d\u2070-\u218f\u2c00-\u2fef\u3001-\ud7ff\uf900-\ufdcf\ufdf0-\ufffd\u{10000}-\u{effff}`;
const namePart = new RegExp(
  '[' + nameStart + '][' + nameStart + String.raw`0-9.\-\u00b7\u0300-\u036f\u203f-\u2040]` + '*',
  'uy',
);
const whitespace = /[ \t\r\n]*/y;
const validChars = /^[\x09\x0a\x0d\x20-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]*$/u;
const entities = new Map(Object.entries({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }));
const children = new Map([
  ['testsuites', ['testsuites', 'testsuite', 'properties', 'system-out', 'system-err']],
  ['testsuite', ['testsuite', 'testcase', 'properties', 'system-out', 'system-err']],
  ['testcase', ['failure', 'error', 'skipped', 'properties', 'system-out', 'system-err']],
  ['properties', ['property']],
]);
const textElements = new Set(['failure', 'error', 'skipped', 'system-out', 'system-err', 'property']);
const namespaces = 'http://www.w3.org/XML/1998/namespace';

export function parseJUnit(xml, { source = '<JUnit>' } = {}) {
  let offset = 0;
  const lineBreaks = /\r\n|\r|\n/g;
  let line = 1;
  let lineStart = 0;
  let nextBreak;
  function location(at) {
    if (at < lineStart) {
      const preceding = xml.slice(0, at).split(/\r\n|\r|\n/);
      return { source, line: preceding.length, column: preceding.at(-1).length + 1 };
    }
    if (nextBreak === undefined) nextBreak = lineBreaks.exec(xml);
    while (nextBreak && nextBreak.index + nextBreak[0].length <= at) {
      line++;
      lineStart = nextBreak.index + nextBreak[0].length;
      nextBreak = lineBreaks.exec(xml);
    }
    return { source, line, column: at - lineStart + 1 };
  }
  function fail(message, at = offset, code = 'INVALID_XML') {
    throw new EvidenceError(code, message, location(at));
  }
  if (Buffer.byteLength(xml) > LIMITS.junitBytes) fail('JUnit report exceeds the byte limit.', 0, 'INPUT_TOO_LARGE');
  if (!validChars.test(xml)) {
    const bad = /[^\x09\x0a\x0d\x20-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.exec(xml);
    fail('Invalid XML character.', bad.index);
  }
  if (xml.startsWith('\uFEFF')) offset++;
  const start = offset;
  const stack = [];
  const attempts = [];
  let rootSeen = false;

  function consume(pattern) {
    pattern.lastIndex = offset;
    const match = pattern.exec(xml);
    if (!match) return '';
    offset = pattern.lastIndex;
    return match[0];
  }

  function name() {
    const at = offset;
    if (!consume(namePart)) fail('Expected an XML qualified name.', at);
    if (xml[offset] === ':') {
      offset++;
      if (!consume(namePart) || xml[offset] === ':') fail('Expected an XML qualified name.', at);
    }
    return xml.slice(at, offset);
  }

  function decode(value, at, attribute = false) {
    const references = attribute ? /&(?:[^&;\s<]*;)?|\r\n|[\r\n\t]/g : /&(?:[^&;\s<]*;)?/g;
    return value.replace(references, (entity, index) => {
      if (entity[0] !== '&') return ' ';
      const key = entity.slice(1, -1);
      if (entities.has(key)) return entities.get(key);
      if (/^&#(?:[0-9]+|x[0-9a-fA-F]+);$/.test(entity)) {
        const cp = key[1] === 'x' ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
        if (cp <= 0x10ffff && validChars.test(String.fromCodePoint(cp))) return String.fromCodePoint(cp);
      }
      fail('Invalid XML entity reference.', at + index);
    });
  }

  function readDelimited(end, message) {
    const at = offset;
    const close = xml.indexOf(end, offset);
    if (close < 0) fail(message, at);
    offset = close + end.length;
    return xml.slice(at, close);
  }

  function closeElement() {
    const element = stack.pop();
    if (element.attempt) {
      const { line, column } = location(element.at);
      attempts.push({ ...element.attempt, line, column, outcome: element.outcome ?? 'pass' });
    }
  }

  while (offset < xml.length) {
    const at = offset;
    const parent = stack.at(-1);
    if (xml[offset] !== '<') {
      const end = xml.indexOf('<', offset);
      offset = end < 0 ? xml.length : end;
      const value = xml.slice(at, offset);
      if (value.includes(']]>')) fail('Unexpected CDATA terminator.', at + value.indexOf(']]>'));
      decode(value, at);
      if (!textElements.has(parent?.local) && /[^ \t\r\n]/.test(value)) fail('Unexpected character data.', at);
      continue;
    }
    if (xml.startsWith('<!--', offset)) {
      offset += 4;
      const comment = readDelimited('-->', 'Unterminated XML comment.');
      if (comment.includes('--') || comment.endsWith('-')) fail('Invalid XML comment.', at);
      continue;
    }
    if (xml.startsWith('<?', offset)) {
      offset += 2;
      const target = name();
      const body = readDelimited('?>', 'Unterminated processing instruction.');
      if (body && !/^[ \t\r\n]/.test(body)) fail('Expected whitespace after processing instruction target.', at);
      if (/^xml$/i.test(target) && (target !== 'xml' || at !== start ||
        !/^\s+version\s*=\s*(['"])1\.0\1(?:\s+encoding\s*=\s*(['"])[A-Za-z][A-Za-z0-9._-]*\2)?(?:\s+standalone\s*=\s*(['"])(?:yes|no)\3)?\s*$/.test(body))) {
        fail('Invalid XML declaration.', at);
      }
      continue;
    }
    if (xml.startsWith('<![CDATA[', offset)) {
      if (!textElements.has(parent?.local)) fail('Unexpected CDATA section.', at);
      offset += 9;
      readDelimited(']]>', 'Unterminated CDATA section.');
      continue;
    }
    if (xml.startsWith('<!', offset)) fail('DTDs and markup declarations are forbidden.', at, 'FORBIDDEN_XML');
    if (xml.startsWith('</', offset)) {
      offset += 2;
      const qualified = name();
      consume(whitespace);
      if (xml[offset++] !== '>' || parent?.qualified !== qualified) fail('Mismatched closing tag.', at);
      closeElement();
      continue;
    }

    offset++;
    const qualified = name();
    const attrs = new Map();
    while (true) {
      const space = consume(whitespace);
      if (xml.startsWith('/>', offset) || xml[offset] === '>') break;
      if (!space) fail('Expected whitespace before an XML attribute.');
      const attr = name();
      if (attrs.has(attr)) fail('Duplicate XML attribute.');
      consume(whitespace);
      if (xml[offset++] !== '=') fail('Expected an attribute assignment.', offset - 1);
      consume(whitespace);
      const quote = xml[offset++];
      if (quote !== '"' && quote !== "'") fail('Expected a quoted attribute.', offset - 1);
      const valueAt = offset;
      const value = readDelimited(quote, 'Unterminated attribute.');
      if (value.includes('<')) fail('Unexpected markup in attribute.', valueAt + value.indexOf('<'));
      attrs.set(attr, decode(value, valueAt, true));
    }
    const selfClosing = xml[offset] === '/';
    offset += selfClosing ? 2 : 1;
    if (stack.length >= LIMITS.xmlDepth) fail('JUnit XML exceeds the depth limit.', at, 'INPUT_TOO_LARGE');

    const ns = new Map(parent?.ns ?? [['xml', namespaces]]);
    for (const [attr, value] of attrs) {
      if (attr === 'xmlns' || attr.startsWith('xmlns:')) {
        const prefix = attr === 'xmlns' ? '' : attr.slice(6);
        if (prefix === 'xmlns' || value === 'http://www.w3.org/2000/xmlns/' ||
          (prefix === 'xml') !== (value === namespaces) || (prefix && !value)) {
          fail('Invalid XML namespace declaration.', at);
        }
        ns.set(prefix, value);
      }
    }
    function expanded(value, isAttribute) {
      const parts = value.split(':');
      if (parts.length === 2 && !ns.has(parts[0])) fail('Undeclared XML namespace prefix.', at);
      return JSON.stringify([parts.length === 2 ? ns.get(parts[0]) : (isAttribute ? '' : ns.get('') ?? ''), parts.at(-1)]);
    }
    expanded(qualified, false);
    const expandedAttrs = new Set();
    for (const attr of attrs.keys()) {
      if (attr === 'xmlns' || attr.startsWith('xmlns:')) continue;
      const key = expanded(attr, true);
      if (expandedAttrs.has(key)) fail('Duplicate expanded XML attribute.', at);
      expandedAttrs.add(key);
    }

    const local = qualified.split(':').at(-1);
    if (/rerun|retry|flaky/i.test(local)) fail('Unsupported JUnit retry element.', at, 'UNSUPPORTED_RETRY');
    if (parent ? !children.get(parent.local)?.includes(local) : rootSeen || !['testsuites', 'testsuite'].includes(local)) {
      fail('Unexpected JUnit element.', at);
    }
    rootSeen = true;
    const element = { qualified, local, ns, at };
    if (local === 'testcase') {
      const classname = attrs.get('classname') ?? '';
      const caseName = attrs.get('name');
      if (!caseName) fail('Testcase requires a name.', at);
      element.attempt = { testKey: testKey(classname, caseName), classname, name: caseName, ordinal: attempts.length + 1, status: 'pass' };
    }
    if (parent?.attempt && ['failure', 'error', 'skipped'].includes(local)) {
      const outcome = local === 'skipped' ? 'unknown' : 'fail';
      if (parent.outcome && parent.outcome !== outcome) fail('Conflicting status elements in one testcase.', at);
      if (!parent.outcome || local === 'error') parent.attempt.status = local;
      parent.outcome = outcome;
    }
    stack.push(element);
    if (selfClosing) closeElement();
  }
  if (stack.length || !rootSeen) fail('Incomplete JUnit document.');
  return attempts;
}

/** Bind explicit reports and aggregate known outcomes without collapsing attempts. */
export function importJUnitReports(history, reports) {
  const commits = new Set(history.commits.map(({ sha }) => sha));
  const unique = new Map();
  for (const { sha: binding, source = '<JUnit>', xml } of reports) {
    if (binding == null || binding === '') {
      throw new EvidenceError('MISSING_BINDING', 'Bind the report explicitly to a full commit SHA.', { source });
    }
    const sha = canonicalSha(binding, { source });
    if (!commits.has(sha)) throw new EvidenceError('UNKNOWN_COMMIT', 'Report binding is outside imported ancestry.', { source });
    if (typeof xml !== 'string') throw new EvidenceError('INVALID_XML', 'Expected JUnit XML text.', { source });
    if (Buffer.byteLength(xml) > LIMITS.junitBytes) {
      throw new EvidenceError('INPUT_TOO_LARGE', 'JUnit report exceeds the byte limit.', { source });
    }
    const digest = createHash('sha256').update(xml, 'utf16le').digest('hex');
    const reportId = JSON.stringify([sha, digest]);
    if (!unique.has(reportId)) unique.set(reportId, { sha, xml, sources: new Set() });
    unique.get(reportId).sources.add(source);
  }
  const groups = new Map();
  for (const reportId of [...unique.keys()].sort(compareText)) {
    const { sha, xml, sources } = unique.get(reportId);
    const orderedSources = [...sources].sort(compareText);
    for (const attempt of parseJUnit(xml, { source: orderedSources[0] })) {
      const id = JSON.stringify([sha, attempt.testKey]);
      if (!groups.has(id)) groups.set(id, { id, sha, testKey: attempt.testKey, attempts: [] });
      groups.get(id).attempts.push({
        ...attempt, id: JSON.stringify([reportId, attempt.ordinal]), reportId, source: orderedSources[0], sources: orderedSources,
      });
    }
  }
  return [...groups.values()].sort((a, b) => compareText(a.sha, b.sha) || compareText(a.testKey, b.testKey)).map(observation => {
    const outcomes = new Set(observation.attempts.map(attempt => attempt.outcome));
    const mixed = outcomes.has('pass') && outcomes.has('fail');
    const outcome = mixed ? 'unknown' : outcomes.has('pass') ? 'pass' : outcomes.has('fail') ? 'fail' : 'unknown';
    return { ...observation, mixed, outcome };
  });
}
