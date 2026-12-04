#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createReadStream, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseGitLog, readGitRepository } from '../src/git.mjs';
import { CLI_EXIT, EvidenceError, LIMITS, sanitizeDiagnostic, testKey } from '../src/model.mjs';
import { createAnalysisService, loadSeed, startServer } from '../src/service.mjs';

const usage = `Usage
  node bin/cli.mjs analyze (--repo DIR | --git-log FILE) [--report SHA FILE]... [--test CLASSNAME NAME] [--certificate SHA] [--json]
  node bin/cli.mjs probe   (--repo DIR | --git-log FILE) [--report SHA FILE]... [--test CLASSNAME NAME] [--json]
  node bin/cli.mjs serve [--no-open]

--log is an alias for --git-log. Use - as the log FILE to read stdin.
Analysis and probe results are always JSON. Diagnostics go to stderr.
Exit codes
  0  Success
  1  Invalid evidence or runtime failure
  2  Invalid invocation
  3  Inconsistent evidence (JSON result on stdout)
`;

class UsageError extends Error {}

function parseArgs([command, ...args]) {
  if (command === '--help' || command === '-h' ||
      (['analyze', 'probe', 'serve'].includes(command) && args.length === 1 && args[0] === '--help')) {
    return { command: 'help' };
  }
  if (!['analyze', 'probe', 'serve'].includes(command)) throw new UsageError('Expected analyze, probe or serve.');
  const options = { command, reports: [], open: true };
  const seen = new Set();
  let index = 0;
  function take(flag, allowEmpty = false) {
    const value = args[index++];
    if (value === undefined || (!allowEmpty && !value) || value.startsWith('--')) {
      throw new UsageError('Missing argument for ' + flag + '.');
    }
    return value;
  }

  while (index < args.length) {
    const arg = args[index++];
    const flag = arg === '--log' ? '--git-log' : arg;
    if (flag !== '--report' && seen.has(flag)) throw new UsageError('Repeated option ' + flag + '.');
    seen.add(flag);
    if (command === 'serve' && flag === '--no-open') {
      options.open = false;
      continue;
    }
    if (command === 'serve') throw new UsageError('Unknown serve option ' + flag + '.');
    switch (flag) {
      case '--repo': options.repo = take(flag); break;
      case '--git-log': options.log = take(flag); break;
      case '--report': options.reports.push({ sha: take(flag), file: take(flag) }); break;
      case '--test': options.testKey = testKey(take(flag, true), take(flag)); break;
      case '--json': break;
      case '--certificate':
        if (command !== 'analyze') throw new UsageError('--certificate requires analyze.');
        options.certificateKey = take(flag);
        break;
      default: throw new UsageError('Unknown option ' + flag + '.');
    }
  }
  if (command !== 'serve' && Boolean(options.repo) === Boolean(options.log)) {
    throw new UsageError('Specify exactly one of --repo or --git-log.');
  }
  return options;
}

async function readText(stream, limit, source) {
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit) throw new EvidenceError('INPUT_TOO_LARGE', 'Input exceeds the byte limit.', { source });
      chunks.push(chunk);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
  } catch (error) {
    if (error instanceof EvidenceError) throw error;
    throw new EvidenceError('INPUT_READ', error.code ? 'Unable to read input (' + error.code + ').' : 'Expected UTF-8 input.', { source });
  }
}

function launchBrowser(url) {
  const command = process.platform === 'win32' ? 'rundll32.exe' :
    process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function loadProductionService() {
  const [{ analyze, expandCertificate }, { rankProbes }] = await Promise.all([
    import('../src/frontier.mjs'), import('../src/probes.mjs'),
  ]);
  return createAnalysisService({ analyze, expandCertificate, rankProbes });
}

export async function runCli(args, {
  stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, signals = process,
  service, launch = launchBrowser,
} = {}) {
  try {
    const options = parseArgs(args);
    if (options.command === 'help') {
      stdout.write(usage);
      return CLI_EXIT.OK;
    }
    service ??= await loadProductionService();
    if (options.command === 'serve') {
      const server = await startServer({ service, seed: await loadSeed(), launch, open: options.open });
      try {
        await new Promise((resolve, reject) => {
          function stop() {
            signals.off('SIGINT', stop);
            signals.off('SIGTERM', stop);
            server.close().then(resolve, reject);
          }
          signals.once('SIGINT', stop);
          signals.once('SIGTERM', stop);
          stdout.write(server.url + '\n');
        });
      } finally {
        await server.close();
      }
      return CLI_EXIT.OK;
    }
    const history = options.repo ? await readGitRepository(options.repo) : parseGitLog(
      await readText(options.log === '-' ? stdin : createReadStream(options.log), LIMITS.requestBytes, options.log),
      { source: options.log },
    );
    const reports = [];
    for (const { sha, file } of options.reports) {
      reports.push({ sha, source: file, xml: await readText(createReadStream(file), LIMITS.junitBytes, file) });
    }
    const result = await service.analyzeHistory(history, { reports, testKey: options.testKey }, options.certificateKey);
    const inconsistent = result.analysis.status === 'inconsistent';
    stdout.write(JSON.stringify(options.command === 'probe' && !inconsistent ? result.ranking : result) + '\n');
    if (inconsistent) {
      stderr.write('Evidence is inconsistent.\n');
      return CLI_EXIT.INCONSISTENT;
    }
    return CLI_EXIT.OK;
  } catch (error) {
    const diagnostic = error instanceof EvidenceError ? error.source + ':' + error.line + ':' + error.column + ' ' +
      error.code + ' ' + error.message : error.message;
    stderr.write(sanitizeDiagnostic(diagnostic) + '\n');
    if (error instanceof UsageError) {
      stderr.write(usage);
      return CLI_EXIT.USAGE;
    }
    return CLI_EXIT.INPUT_ERROR;
  }
}

const invokedDirectly = Boolean(process.argv[1]) && (() => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  }
})();

if (invokedDirectly) {
  process.exitCode = await runCli(process.argv.slice(2));
}
