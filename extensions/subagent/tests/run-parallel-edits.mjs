import { run } from 'node:test';
import { createReadStream, mkdirSync, mkdtempSync, appendFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect, parseArgs } from 'node:util';

const suites = ['parallel-edits', 'parallel-edits-paths', 'parallel-edits-process', 'parallel-edits-tool'];
const testDir = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(testDir, '../../..');
const qualifier = ' :: ';
const nestingSeparator = ' > ';
const usage = 'Usage: node extensions/subagent/tests/run-parallel-edits.mjs '
  + '[--all | --case "SUITE :: TEST [ > SUBTEST ...]" ...] [--failures-only | --human]';

function parseCommandLine(args) {
  const { values } = parseArgs({ args, options: {
    all: { type: 'boolean' },
    case: { type: 'string', multiple: true },
    'failures-only': { type: 'boolean' },
    human: { type: 'boolean' },
    help: { type: 'boolean' },
  } });
  if (values.all && values.case) throw new Error('--all and --case cannot be combined');
  if (values.human && values['failures-only']) throw new Error('--human and --failures-only cannot be combined');
  const selections = new Map();
  for (const selector of values.case ?? []) {
    const [suite, path, extra] = selector.split(qualifier);
    if (!suites.includes(suite) || !path || extra !== undefined || path.split(nestingSeparator).some(name => !name)) {
      throw new Error('Expected an exact qualified --case name from a parallel-edits suite');
    }
    if (!selections.has(suite)) selections.set(suite, new Set());
    selections.get(suite).add(path);
  }
  return { selections, human: values.human, failuresOnly: values['failures-only'], help: values.help };
}

function oneLine(value, limit = 320) {
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function invalid(name, reason) {
  return { case: name, status: 'invalid', reason: oneLine(reason) };
}

function failureLocation(data, error) {
  // Use a frame in the test file when available, not the assertion's internals.
  const url = data.file ? pathToFileURL(data.file).href : undefined;
  for (const frame of (error?.stack ?? '').split('\n').slice(1)) {
    const index = url ? frame.indexOf(`${url}:`) : -1;
    const line = index >= 0 && /^:(\d+):\d+/.exec(frame.slice(index + url.length));
    if (line) return `${relative(root, data.file)}:${line[1]}`;
  }
  return `${relative(root, data.file)}:${data.line}`;
}

function caseOutcome(name, data, passed, hasChildren) {
  const { error, type } = data.details;
  if (data.skip !== undefined) return invalid(name, data.skip === true ? 'Skipped' : `Skipped: ${data.skip}`);
  if (data.todo !== undefined) return invalid(name, data.todo === true ? 'TODO' : `TODO: ${data.todo}`);
  if (passed && !hasChildren) {
    return type === 'suite' ? invalid(name, 'Empty suite') : { case: name, status: 'pass' };
  }
  // Containers do not add a pass or duplicate a descendant's failure. A
  // container's own assertion, timeout, or hook failure still counts.
  if (passed || (hasChildren && error?.failureType === 'subtestsFailed')) return;
  if (['testCodeFailure', 'hookFailed', 'testTimeoutFailure', 'uncaughtException', 'unhandledRejection', 'expectedFailure'].includes(error?.failureType)
      && data.file && Number.isInteger(data.line)) {
    const cause = error.cause ?? error;
    const firstLine = String(cause.message ?? cause).split(/\r?\n/).find(line => line.trim());
    return { case: name, status: 'fail', at: failureLocation(data, cause), assert: oneLine(firstLine ?? error.message) };
  }
  return invalid(name, error?.message ?? 'Node did not provide a usable case result');
}

async function runSuite(suite, selectors, signal, log, emit) {
  const path = join(testDir, `${suite}.test.mjs`);
  const qualify = name => `${suite}${qualifier}${name}`;
  const cases = new Map();
  const names = new Set();
  const issues = new Set();
  let fileResult;
  let childSummary;
  let runnerSummary;
  let childTerminals = 0;

  function finish(test, data, passed) {
    test.completed = passed;
    const record = caseOutcome(qualify(test.name), data, passed, test.hasChildren);
    if (record) emit(record);
    if (data.details.error?.failureType === 'subtestsFailed' && !test.hasChildren) {
      issues.add('A failing container had no observed children');
    }
  }

  log(`\n=== ${suite} (${selectors ? [...selectors].join(', ') : 'all'}) ===\n`);
  if (signal.aborted) {
    emit(invalid(`${suite}.test.mjs`, 'Not run: interrupted'));
    return;
  }
  // Native name filters inherit a matching parent's name. Select the top-level
  // subtree once, then confirm each exact requested path against its event roster.
  const topNames = selectors && new Set([...selectors].map(name => name.split(nestingSeparator)[0]));
  const testNamePatterns = topNames && [...topNames].map(name => new RegExp(`^${RegExp.escape(name)}(?![\\s\\S])`));
  try {
    for await (const { type, data } of run({ cwd: root, files: [path], isolation: 'process', testNamePatterns, signal })) {
      if (type === 'test:stdout' || type === 'test:stderr') {
        log(`[${type.slice(5)}] ${data.message}`);
        continue;
      }
      if (type !== 'test:dequeue' && type !== 'test:start') {
        log(`${type} ${inspect(data, { colors: false, depth: null, maxArrayLength: null, maxStringLength: null, customInspect: false })}\n`);
      }
      // Wrapper and child IDs overlap. entryFile marks events forwarded from
      // the isolated child; the wrapper's own complete event carries its exit.
      if (!data.entryFile) {
        if (type === 'test:complete') fileResult = data.details;
        if (type === 'test:summary') runnerSummary = data;
        continue;
      }
      if (type === 'test:summary') {
        if (childSummary) issues.add('Duplicate child summary');
        childSummary = data;
        continue;
      }
      const test = cases.get(data.testId);
      if (type === 'test:enqueue') {
        if (test || !Number.isInteger(data.testId)) {
          issues.add('Duplicate or missing Node case ID');
          continue;
        }
        const parent = data.nesting === 0 ? undefined : cases.get(data.parentId);
        if (parent) parent.hasChildren = true;
        if (!parent && data.nesting !== 0) issues.add('Missing parent for a nested case');
        if (data.name.includes(nestingSeparator) || data.name.includes(qualifier)) issues.add('A case name contains a reserved separator');
        const name = parent ? `${parent.name}${nestingSeparator}${data.name}` : data.name;
        if (names.has(name)) issues.add('Duplicate qualified case name');
        names.add(name);
        cases.set(data.testId, { name });
      } else if (type === 'test:complete' || type === 'test:pass' || type === 'test:fail') {
        if (type !== 'test:complete') childTerminals++;
        if (!test) {
          issues.add('Case result without a matching enqueue event');
          continue;
        }
        if (type === 'test:complete') {
          if (test.completed !== undefined) issues.add('Duplicate case completion');
          else finish(test, data, data.details.passed);
        } else {
          const passed = type === 'test:pass';
          if (test.terminal !== undefined) issues.add('Duplicate terminal case result');
          test.terminal = passed;
          if (test.completed === undefined) {
            issues.add('Terminal case result without a completion event');
            finish(test, data, passed);
          } else if (test.completed !== passed) {
            issues.add('Case completion and terminal result disagree');
          }
        }
      }
    }
  } catch (error) {
    issues.add('Node test runner could not finish');
    log(inspect(error) + '\n');
  }

  for (const test of cases.values()) {
    if (test.completed === undefined) emit(invalid(qualify(test.name), 'Case was enqueued but did not complete'));
    else if (test.terminal === undefined) issues.add('A completed case is missing its terminal result');
  }
  for (const name of selectors ?? []) {
    if (!names.has(name)) emit(invalid(qualify(name), 'Exact selector not observed'));
  }
  if (!selectors && !cases.size) issues.add('No cases were observed');
  if (!childSummary || !runnerSummary || !fileResult) issues.add('Missing child summary or file completion evidence');
  if (childSummary && childSummary.counts.tests + childSummary.counts.suites !== childTerminals) {
    issues.add('Child summary does not reconcile with terminal results');
  }
  const fileError = fileResult?.error;
  if (fileResult?.passed === false && !(fileError?.failureType === 'subtestsFailed'
      && fileError.exitCode === 1 && !fileError.signal && childSummary?.success === false)) {
    issues.add(`Isolated test file failed (exit ${fileError?.exitCode ?? 'unknown'}${fileError?.signal ? `, ${fileError.signal}` : ''})`);
  }
  if (signal.aborted) issues.add('Interrupted');
  if (issues.size) {
    log(`Invalid execution: ${[...issues].join('; ')}\n`);
    emit(invalid(`${suite}.test.mjs`, [...issues].join('; ')));
  }
}

async function main() {
  let options;
  try {
    options = parseCommandLine(process.argv.slice(2));
  } catch (error) {
    console.error(`${oneLine(error.message)}\n${usage}`);
    return 2;
  }
  if (options.help) {
    console.log(usage);
    return 0;
  }
  if (Number(process.versions.node.split('.')[0]) !== 26) {
    console.error('This runner uses the Node 26 test event stream. Run it with Node 26.');
    return 2;
  }

  const runs = join(root, '.dev-vault', 'tests', 'runs');
  mkdirSync(runs, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runDir = mkdtempSync(join(runs, `${timestamp}-parallel-edits-`));
  const report = join(runDir, 'report.jsonl');
  const log = join(runDir, 'run.log');
  appendFileSync(log, `Node ${process.version}\n`);
  const total = { pass: 0, fail: 0, invalid: 0, targets: 0 };
  const write = (record, show = true) => {
    const line = JSON.stringify(record) + '\n';
    appendFileSync(report, line);
    if (!options.human && show) process.stdout.write(line);
  };

  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    for (const suite of suites) {
      if (options.selections.size && !options.selections.has(suite)) continue;
      const counts = { pass: 0, fail: 0, invalid: 0 };
      await runSuite(suite, options.selections.get(suite), controller.signal, text => appendFileSync(log, text), record => {
        counts[record.status]++;
        write(record, !options.failuresOnly || record.status !== 'pass');
      });
      for (const status of Object.keys(counts)) total[status] += counts[status];
      total.targets++;
      write({ summary: { target: suite, kind: 'node:test', ...counts, report, log } });
    }
    write({ rollup: total });
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
  if (options.human) {
    await pipeline(createReadStream(log), process.stdout, { end: false });
    console.error(`Report: ${report}\nLog: ${log}`);
  }
  return total.fail || total.invalid ? 1 : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`Parallel-edits runner: ${oneLine(error.message)}`);
  process.exitCode = 2;
}
