import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { parseGitLog } from './git.mjs';
import { importJUnitReports } from './junit.mjs';
import { canonicalSha, compareText, EvidenceError, HTTP_ROUTES, LIMITS, OUTCOMES, testKey } from './model.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/src/ui/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/src/ui/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/src/ui/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
]);

const samples = new URL('../samples/', import.meta.url);
const readSample = file => readFile(new URL(file, samples), 'utf8');

export async function loadSeed() {
  const { log, reports, refs, testKey } = JSON.parse(await readSample('incident.json'));
  return {
    log: await readSample(log),
    refs,
    reports: await Promise.all(reports.map(async ({ sha, file }) => ({
      sha, source: file, xml: await readSample(file),
    }))),
    testKey,
  };
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function validateTestKey(key) {
  let identity;
  if (typeof key === 'string') {
    try {
      identity = JSON.parse(key);
    } catch {
      // Report malformed and noncanonical identities with the same diagnostic.
    }
  }
  return Array.isArray(identity) && identity.length === 2 && typeof identity[0] === 'string' &&
    typeof identity[1] === 'string' && identity[1] !== '' && testKey(...identity) === key;
}

export function createAnalysisService({ analyze, rankProbes, expandCertificate }) {
  function prepare(history, request) {
    const { reports, reviews = [] } = request;
    if (!Array.isArray(reports) || reports.some(report => !isRecord(report) ||
      (report.source !== undefined && typeof report.source !== 'string'))) {
      throw new EvidenceError('INVALID_REPORTS', 'Expected an array of report content bindings.');
    }
    if (!Array.isArray(reviews)) {
      throw new EvidenceError('INVALID_REVIEW', 'Expected an array of review decisions.');
    }
    const commits = new Set(history.commits.map(commit => commit.sha));
    const decisions = new Set();
    const normalizedReviews = reviews.map(review => {
      if (!isRecord(review) || !validateTestKey(review.testKey) || !OUTCOMES.includes(review.outcome)) {
        throw new EvidenceError('INVALID_REVIEW', 'Expected a review with a commit SHA, test identity and pass, fail or unknown outcome.');
      }
      const sha = canonicalSha(review.sha);
      const id = JSON.stringify([sha, review.testKey]);
      if (!commits.has(sha) || decisions.has(id)) {
        throw new EvidenceError('INVALID_REVIEW', 'Reviews must reference imported commits and be unique per commit and test.');
      }
      decisions.add(id);
      return { sha, testKey: review.testKey, outcome: review.outcome };
    });
    const observations = importJUnitReports(history, reports);
    const testKeys = [...new Set([...observations, ...normalizedReviews].map(item => item.testKey))].sort(compareText);
    const selected = request.testKey ?? testKeys[0] ?? null;
    if (selected !== null && !validateTestKey(selected)) {
      throw new EvidenceError('INVALID_TEST', 'Expected a canonical test identity.');
    }
    return { history, observations, testKeys, testKey: selected, reviews: normalizedReviews };
  }

  function importRequest(request) {
    if (!isRecord(request) || typeof request.log !== 'string') {
      throw new EvidenceError('INVALID_REQUEST', 'Expected exported Git log content.');
    }
    const { refs = [] } = request;
    if (!Array.isArray(refs) || refs.some(ref => !isRecord(ref) || typeof ref.name !== 'string')) {
      throw new EvidenceError('INVALID_REFS', 'Expected an array of named refs.');
    }
    return prepare(parseGitLog(request.log, { refs }), request);
  }

  async function run(input) {
    const { history, observations, testKeys, testKey, reviews } = input;
    const evidence = { history, observations, testKey, reviews };
    const analysis = await analyze(evidence);
    const ranking = await rankProbes(evidence, analysis);
    return { history, observations, testKeys, testKey, analysis, ranking };
  }

  function expand({ history, observations, testKey, reviews }, key) {
    return expandCertificate({ history, observations, testKey, reviews }, canonicalSha(key));
  }

  return {
    async analyze(request) {
      return run(importRequest(request));
    },
    async analyzeHistory(history, request, certificateKey) {
      const input = prepare(history, request);
      const result = await run(input);
      if (certificateKey !== undefined && result.analysis.status !== 'inconsistent') {
        result.certificate = await expand(input, certificateKey);
      }
      return result;
    },
    async certificate(request) {
      return expand(importRequest(request), request.certificateKey);
    },
  };
}

const jsonType = 'application/json; charset=utf-8';

function send(response, status, data, type = jsonType, headers = {}) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
  response.writeHead(status, {
    'Content-Type': type,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  response.end(body);
}

class HttpError extends EvidenceError {
  constructor(status, code, message) {
    super(code, message);
    this.status = status;
  }
}

async function readJson(request, limit) {
  const tooLarge = () => new HttpError(413, 'INPUT_TOO_LARGE', 'Request exceeds the byte limit.');
  if (Number(request.headers['content-length']) > limit) throw tooLarge();
  const chunks = [];
  let size = 0;
  // Leave the socket available for the error response when a chunked body exceeds the limit.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'Expected a UTF-8 JSON request body.');
  }
}

export async function startServer({
  service, seed, launch, open = true, port = 0, bodyLimit = LIMITS.requestBytes,
  assetRoot = new URL('./ui/', import.meta.url),
}) {
  let url;
  let authority;
  const server = createServer(async (request, response) => {
    try {
      const { host, origin } = request.headers;
      if (host !== authority || (origin !== undefined && origin !== url) ||
          request.headers['sec-fetch-site'] === 'cross-site') {
        throw new HttpError(403, 'FORBIDDEN_ORIGIN', 'Requests must originate from this loopback server.');
      }
      const path = request.url.split('?')[0];
      if (request.method === 'GET' && path === HTTP_ROUTES.seed) {
        return send(response, 200, seed);
      }
      if (request.method === 'POST' && (path === HTTP_ROUTES.analyze || path === HTTP_ROUTES.certificate)) {
        const snapshot = await readJson(request, bodyLimit);
        const result = path === HTTP_ROUTES.analyze ? await service.analyze(snapshot) : await service.certificate(snapshot);
        return send(response, 200, result);
      }
      const asset = request.method === 'GET' && assets.get(path);
      if (asset) {
        const [file, type] = asset;
        try {
          return send(response, 200, await readFile(new URL(file, assetRoot)), type);
        } catch (error) {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        }
      }
      throw new HttpError(404, 'NOT_FOUND', 'Resource not found.');
    } catch (error) {
      if (response.destroyed) return;
      const known = error instanceof EvidenceError;
      const status = error instanceof HttpError ? error.status : known ? 400 : 500;
      const diagnostic = known ? error : new EvidenceError('INTERNAL_ERROR', 'Unable to complete the request.');
      send(response, status, { error: diagnostic }, jsonType,
        request.complete ? {} : { Connection: 'close' });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      authority = '127.0.0.1:' + server.address().port;
      url = 'http://' + authority;
      server.removeListener('error', reject);
      resolve();
    });
  });
  let closing;
  function close() {
    closing ??= new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    return closing;
  }

  try {
    if (open) await launch(url);
    return { url, close };
  } catch (error) {
    await close();
    throw error;
  }
}
