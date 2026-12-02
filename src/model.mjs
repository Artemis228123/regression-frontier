/** Canonical evidence primitives. IDs use JSON tuples to avoid delimiter collisions. */
export const LIMITS = Object.freeze({ junitBytes: 8 * 1024 * 1024, xmlDepth: 128, requestBytes: 32 * 1024 * 1024 });
export const CLI_EXIT = Object.freeze({ OK: 0, INPUT_ERROR: 1, USAGE: 2, INCONSISTENT: 3 });
export const HTTP_ROUTES = Object.freeze({ seed: '/api/seed', analyze: '/api/analyze', certificate: '/api/certificate' });
export const OUTCOMES = Object.freeze(['pass', 'fail', 'unknown']);

export function sanitizeDiagnostic(value) {
  return String(value).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, char => '\\u{' + char.codePointAt(0).toString(16) + '}');
}

export class EvidenceError extends Error {
  constructor(code, message, { source = '<input>', line = 1, column = 1 } = {}) {
    super(sanitizeDiagnostic(message));
    this.name = 'EvidenceError';
    this.code = code;
    this.source = sanitizeDiagnostic(source);
    this.line = line;
    this.column = column;
  }

  toJSON() {
    const { code, message, source, line, column } = this;
    return { code, message, source, line, column };
  }
}

export function canonicalSha(value, location) {
  if (typeof value !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)) {
    throw new EvidenceError('INVALID_SHA', 'Expected a full 40- or 64-digit hexadecimal commit SHA.', location);
  }
  return value.toLowerCase();
}

export function testKey(classname, name) {
  return JSON.stringify([classname, name]);
}

export function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
