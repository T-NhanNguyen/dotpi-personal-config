import assert from 'node:assert/strict';
import { ChildProcess, execFileSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { recordDir, waitFor } from './parallel-edits-fixtures/repo.mjs';

const host = process.env.PI_TEST_HOST;
if (!host || !fs.existsSync(path.join(host, 'package.json'))) {
  throw new Error('Set PI_TEST_HOST to the installed @earendil-works/pi-coding-agent directory.');
}
const require = createRequire(path.join(path.resolve(host), 'package.json'));
const { createJiti } = require('jiti');
const { Value } = require('typebox/value');
const hostDependency = (name, entry) => {
  const file = require.resolve.paths(name).map(dir => path.join(dir, name, entry)).find(fs.existsSync);
  if (!file) throw new Error(`Cannot resolve ${name}/${entry} from ${host}`);
  return file;
};
const jiti = createJiti(import.meta.url, { moduleCache: false, alias: {
  '@earendil-works/pi-coding-agent': path.resolve(host, 'dist/index.js'),
  '@earendil-works/pi-ai': hostDependency('@earendil-works/pi-ai', 'dist/compat.js'),
  '@earendil-works/pi-agent-core': hostDependency('@earendil-works/pi-agent-core', 'dist/index.js'),
  '@earendil-works/pi-tui': hostDependency('@earendil-works/pi-tui', 'dist/index.js'),
  typebox: require.resolve('typebox'),
} });

const agent = 'parallel-edits-tool-fixture';
const edits = [
  { agent, task: 'Edit the waiting file', owns: ['waiting.txt'], forbidden: ['shared.txt'] },
  { agent, task: 'Edit the releasing file', owns: ['releasing.txt'], forbidden: [] },
];
const verifyOnlyEdit = { ...edits[1], task: 'Edit without setup or teardown' };
const referenceEdit = { ...edits[1], agent: 'parallel-edits-reference-fixture', task: 'Edit with a preloaded reference' };
const literalArg = 'literal argument & echo %NO_EXPANSION%';
const original = 'base contents\n';
const replacement = 'contents from fake Pi\n';
const identityKeys = ['PI_EDIT_RUN_ID', 'COMPOSE_PROJECT_NAME', 'PI_EDIT_DB_NAME'];

function git(cwd, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', timeout: 15_000 });
}

// Run the same disposable script as the Pi child and as each literal recipe argv.
async function fakePi({ events, runtime, edits, verifyOnlyEdit, referenceEdit, literalArg, original, replacement, identityKeys }) {
  const args = process.argv.slice(2);
  const phase = args.includes('--mode') ? 'worker' : args[0];
  const cwd = fs.realpathSync(process.cwd());
  const entry = fs.mkdtempSync(path.join(events, `${phase}-`));
  const identity = identityKeys.map(key => process.env[key] ?? null);
  const [id] = identity;
  const observation = {
    phase, cwd, identity, args,
    linked: fs.lstatSync(path.join(cwd, '.git')).isFile(),
    databaseUrlPresent: Object.hasOwn(process.env, 'DATABASE_URL'),
    editWorktree: process.env.PI_EDIT_WORKTREE ? fs.realpathSync(process.env.PI_EDIT_WORKTREE) : null,
  };
  const record = () => fs.writeFileSync(path.join(entry, 'event.json'), JSON.stringify(observation));
  record();
  const edit = [...edits, verifyOnlyEdit, referenceEdit].find(({ task }) => args.at(-1)?.startsWith(`Task: ${task}\n`));
  const marker = path.join(runtime, String(id));
  const releasingMarker = `${marker}.releasing`;
  const release = path.join(runtime, 'releasing-worktree.json');
  const files = edits.map(({ owns }) => owns[0]);

  if (phase === 'setup') {
    fs.writeFileSync(marker, id, { flag: 'wx' });
    if (args[1] === 'remove-reference') fs.unlinkSync(args[2]);
  } else if (phase === 'worker') {
    const promptArg = args.indexOf('--append-system-prompt');
    assert.ok(promptArg >= 0, 'Pi receives the selected agent prompt');
    const instructions = args.at(-1) === 'Task: Legacy project task' ? 'Dirty project instructions.' : 'Fixture instructions.';
    const prompt = fs.readFileSync(args[promptArg + 1], 'utf8').trim();
    if (edit === referenceEdit) {
      assert.match(prompt, /^Fixture instructions\./);
      assert.match(prompt, /### Reference: reference\.md\r?\nBenign external reference\.$/);
    } else {
      assert.equal(prompt, instructions);
    }
    if (edit) {
      if (edit === verifyOnlyEdit) assert.equal(fs.existsSync(marker), false, 'verify-only has no setup');
      else assert.equal(fs.readFileSync(marker, 'utf8'), id, 'setup is active in the worker');
      const file = edit.owns[0];
      assert.equal(fs.readFileSync(file, 'utf8'), original, 'the worker starts at committed contents');
      observation.head = git(cwd, 'rev-parse', 'HEAD').trim();
      observation.branch = git(cwd, 'branch', '--show-current').trim();
      observation.commonDir = fs.realpathSync(git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim());
      record();
      fs.writeFileSync(file, replacement);
    }
    console.log(JSON.stringify({ type: 'message_end', message: {
      role: 'assistant', content: [{ type: 'text', text: 'Fake Pi completed' }], stopReason: 'stop',
    } }));
  } else if (phase === 'teardown') {
    assert.equal(fs.readFileSync(marker, 'utf8'), id, 'setup is still active in teardown');
    assert.notEqual(cwd, observation.editWorktree, 'teardown has its own checkout');
    for (const file of files) assert.equal(fs.readFileSync(file, 'utf8'), original, 'teardown sees committed base inputs');
    observation.head = git(cwd, 'rev-parse', 'HEAD').trim();
    observation.branch = git(cwd, 'branch', '--show-current').trim();
    record();
    fs.unlinkSync(marker);
    if (fs.existsSync(releasingMarker)) {
      fs.unlinkSync(releasingMarker);
      const signal = `${release}.tmp`;
      fs.writeFileSync(signal, JSON.stringify(observation.editWorktree));
      fs.renameSync(signal, release);
    }
  } else if (phase === 'verify') {
    const changed = files.filter(file => fs.readFileSync(file, 'utf8') === replacement);
    assert.equal(changed.length, 1, 'verify sees exactly one worker\'s edits');
    if (args[1] === 'verify-only') {
      assert.deepEqual(args, ['verify', 'verify-only', literalArg], 'recipe arguments remain literal');
      assert.equal(fs.existsSync(marker), false, 'verify-only has no setup');
      assert.deepEqual(changed, verifyOnlyEdit.owns);
    } else if (changed[0] === edits[0].owns[0]) {
      assert.equal(fs.readFileSync(marker, 'utf8'), id, 'setup is still active in verify');
      // Do not let input 0 finish first: wait for input 1's completed worktree cleanup, not a fixed delay.
      const deadline = Date.now() + 20_000;
      let releasingWorktree;
      while (Date.now() < deadline) {
        if (releasingWorktree && !fs.existsSync(releasingWorktree)) return;
        if (!releasingWorktree && fs.existsSync(release)) {
          releasingWorktree = JSON.parse(fs.readFileSync(release, 'utf8'));
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error('The second edit did not clean up its worktree while the first edit was verifying');
    } else {
      assert.equal(fs.readFileSync(marker, 'utf8'), id, 'setup is still active in verify');
      fs.writeFileSync(releasingMarker, id);
    }
  } else {
    throw new Error(`Unexpected fixture phase: ${phase}`);
  }
}

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-edits-tool-')));
const config = path.join(temp, 'agent-config');
const fixture = path.join(temp, 'fake-pi.mjs');
const events = path.join(temp, 'events');
const runtime = path.join(temp, 'runtime');
const hooks = path.join(temp, 'empty git hooks');
const previousArgv = process.argv[1];
const overrides = { PI_CODING_AGENT_DIR: config, DATABASE_URL: 'fixture-only' };
const previousEnv = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));

function createRepo(name, recipeKind, setupArgs = []) {
  const cwd = path.join(temp, name);
  fs.mkdirSync(path.join(cwd, '.pi', 'agents'), { recursive: true });
  fs.copyFileSync(path.join(config, 'agents', `${agent}.md`), path.join(cwd, '.pi', 'agents', `${agent}.md`));
  for (const file of ['waiting.txt', 'releasing.txt', 'shared.txt']) fs.writeFileSync(path.join(cwd, file), original);
  if (recipeKind) {
    const recipe = recipeKind === 'verify-only'
      ? { verify: [process.execPath, fixture, 'verify', 'verify-only', literalArg] }
      : Object.fromEntries(['setup', 'verify', 'teardown'].map(phase => [phase, [process.execPath, fixture, phase, ...(phase === 'setup' ? setupArgs : [])]]));
    fs.writeFileSync(path.join(cwd, '.pi', 'parallel-edits.json'), JSON.stringify(recipe));
  }
  git(cwd, 'init', '--template=', '--initial-branch=fixture');
  git(cwd, 'config', '--local', 'core.hooksPath', hooks);
  git(cwd, 'config', 'core.autocrlf', 'false');
  git(cwd, 'add', '--all');
  git(cwd, '-c', 'user.name=Tool Test', '-c', 'user.email=tool-test@example.invalid', 'commit', '--no-gpg-sign', '-m', 'Fixture base');
  return { cwd, base: git(cwd, 'rev-parse', 'HEAD').trim() };
}

function repoState(cwd) {
  return {
    worktrees: git(cwd, 'worktree', 'list', '--porcelain', '-z'),
    branches: git(cwd, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/'),
    status: git(cwd, 'status', '--porcelain=v1', '-z'),
    index: git(cwd, 'ls-files', '--stage', '-z'),
  };
}

try {
  Object.assign(process.env, overrides);
  fs.mkdirSync(path.join(config, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(config, 'agents', `${agent}.md`), `---\nname: ${agent}\ndescription: Tool integration fixture\n---\nFixture instructions.\n`);
  fs.mkdirSync(events);
  fs.mkdirSync(runtime);
  fs.mkdirSync(hooks);
  fs.writeFileSync(fixture, `import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
${git.toString()}
await (${fakePi.toString()})(${JSON.stringify({ events, runtime, edits, verifyOnlyEdit, referenceEdit, literalArg, original, replacement, identityKeys })});
`);

  const loadTool = async (modulePath) => {
    const factory = await jiti.import(modulePath, { default: true });
    let tool;
    factory({ registerCommand() {}, registerTool(value) { if (value.name === 'subagent') tool = value; } });
    assert.ok(tool, 'the extension registers the public subagent tool');
    return tool;
  };
  const tool = await loadTool('../index.ts');
  process.argv[1] = fixture; // The real spawn path will relaunch this script with the Pi CLI arguments.
  const context = (cwd, trusted = true) => ({
    cwd, hasUI: false, isProjectTrusted: () => trusted,
    modelRegistry: { refresh: async () => {}, getAll: () => [], getAvailable: () => [] },
  });
  const execute = (args, ctx, signal, registeredTool = tool) => {
    const params = registeredTool.prepareArguments(args);
    assert.equal(Value.Check(registeredTool.parameters, params), true, 'the public schema accepts the prepared input');
    return registeredTool.execute('parallel-edits-tool-test', params, signal, undefined, ctx);
  };
  const eventNames = () => fs.readdirSync(events).sort();
  const readEvents = (names) => names.map(name => JSON.parse(fs.readFileSync(path.join(events, name, 'event.json'), 'utf8')));
  const resultText = result => result.content.map(({ text }) => text).join('\n');

  await test('public edits dispatch real Pi children with isolated identities and return branch-only handoffs in input order', async () => {
    const { cwd, base } = createRepo('trusted', 'full');
    const file = path.join(cwd, edits[0].owns[0]);
    fs.writeFileSync(file, 'caller staged\n');
    git(cwd, 'add', '--', edits[0].owns[0]);
    fs.writeFileSync(file, 'caller unstaged\n');
    const manifest = path.join(cwd, '.pi', 'parallel-edits.json');
    fs.writeFileSync(manifest, 'dirty caller recipe must not be read\n');
    const before = repoState(cwd);
    const starts = eventNames();

    const result = await execute({ edits }, context(cwd));
    assert.equal(result.isError, false, resultText(result));
    assert.equal(result.details.mode, 'edits');
    assert.match(resultText(result), /2\/2 succeeded.*Nothing was merged/);
    assert.deepEqual(result.details.edits.map(({ task }) => task), edits.map(({ task }) => task));

    const observed = readEvents(eventNames().filter(name => !starts.includes(name)));
    assert.equal(observed.length, 8, 'each edit starts setup, Pi, verify and teardown exactly once');
    const workers = observed.filter(({ phase }) => phase === 'worker');
    assert.equal(workers.length, 2);
    assert.notEqual(workers[0].cwd, workers[1].cwd);
    for (const [index, key] of identityKeys.entries()) {
      assert.notEqual(workers[0].identity[index], workers[1].identity[index], `${key} is unique per edit`);
    }
    for (const [index, handoff] of result.details.edits.entries()) {
      const { task, owns, forbidden } = edits[index];
      const worker = workers.find(({ args }) => args.at(-1).startsWith(`Task: ${task}\n`));
      assert.ok(worker, `Pi received ${task}`);
      assert.ok(worker.args.includes('--no-session'));
      assert.ok(worker.args.at(-1).includes(`Owned paths (the only paths you may modify): ${JSON.stringify(owns)}`));
      assert.ok(worker.args.at(-1).includes(`Forbidden paths (do not modify): ${JSON.stringify(forbidden)}`));
      assert.notEqual(worker.cwd, cwd);
      assert.equal(worker.commonDir, fs.realpathSync(path.join(cwd, '.git')));
      assert.equal(worker.head, base);
      const [id] = worker.identity;
      assert.match(id, /^edit_[0-9a-f]{32}$/);
      const lifetime = observed.filter(entry => entry.identity[0] === id);
      assert.deepEqual(lifetime.map(({ phase }) => phase).sort(), ['setup', 'teardown', 'verify', 'worker']);
      for (const entry of lifetime) {
        assert.equal(entry.linked, true);
        assert.deepEqual(entry.identity, [id, id, id]);
        assert.equal(entry.editWorktree, worker.cwd);
        assert.equal(entry.databaseUrlPresent, false, `${entry.phase} should not inherit the caller database URL`);
        if (entry.phase === 'teardown') {
          assert.ok(![cwd, ...workers.map(({ cwd }) => cwd)].includes(entry.cwd));
          assert.equal(entry.head, base);
          assert.equal(entry.branch, '', 'teardown checkout is detached');
          assert.equal(fs.existsSync(entry.cwd), false, 'teardown checkout is disposed');
        } else {
          assert.equal(entry.cwd, worker.cwd);
        }
      }
      assert.deepEqual([handoff.agent, handoff.ok, handoff.workerExit, handoff.verifyExit, handoff.cleanup], [agent, true, 0, 0, 'clean']);
      assert.equal(handoff.worktree, undefined);
      assert.equal(fs.existsSync(worker.cwd), false);
      assert.equal(handoff.branch, worker.branch);
      assert.equal(git(cwd, 'rev-parse', `refs/heads/${handoff.branch}`).trim(), handoff.commit);
      assert.equal(git(cwd, 'rev-parse', `${handoff.commit}^`).trim(), base);
      assert.equal(git(cwd, 'diff', '--name-only', base, handoff.commit).trim(), owns[0]);
      assert.equal(git(cwd, 'show', `${handoff.commit}:${owns[0]}`), replacement);
    }
    const after = repoState(cwd);
    assert.equal(after.worktrees, before.worktrees);
    assert.equal(after.status, before.status);
    assert.equal(after.index, before.index);
    assert.equal(git(cwd, 'branch', '--show-current').trim(), 'fixture');
    assert.equal(git(cwd, 'rev-parse', 'HEAD').trim(), base);
    assert.equal(fs.readFileSync(file, 'utf8'), 'caller unstaged\n');
    assert.equal(fs.readFileSync(manifest, 'utf8'), 'dirty caller recipe must not be read\n');
    assert.deepEqual(fs.readdirSync(runtime), ['releasing-worktree.json'], 'teardown removes both setup markers');
  });

  await test('verify-only edits run the worker and literal verify argv without runtime hooks', async () => {
    const { cwd, base } = createRepo('verify-only', 'verify-only');
    const before = repoState(cwd);
    const starts = eventNames();
    const result = await execute({ edits: [verifyOnlyEdit] }, context(cwd));
    assert.equal(result.isError, false, resultText(result));
    const [handoff] = result.details.edits;
    assert.deepEqual([handoff.ok, handoff.workerExit, handoff.verifyExit, handoff.cleanup], [true, 0, 0, 'clean']);
    assert.equal(handoff.worktree, undefined);
    assert.equal(git(cwd, 'rev-parse', `${handoff.commit}^`).trim(), base);
    assert.equal(git(cwd, 'show', `${handoff.commit}:${verifyOnlyEdit.owns[0]}`), replacement);
    const observed = readEvents(eventNames().filter(name => !starts.includes(name)));
    assert.deepEqual(observed.map(({ phase }) => phase), ['verify', 'worker']);
    const [verify, worker] = observed;
    assert.deepEqual(verify.identity, worker.identity);
    assert.equal(verify.cwd, worker.cwd);
    assert.equal(verify.editWorktree, worker.cwd);
    assert.equal(fs.existsSync(worker.cwd), false);
    const after = repoState(cwd);
    assert.deepEqual({ ...after, branches: before.branches }, before);
  });

  await test('cancelled managed worker returns an outstanding handoff when its supervisor never closes', { timeout: 45_000 }, async (t) => {
    const { cwd } = createRepo('cancelled-worker', 'full');
    const starts = eventNames();
    const supervisor = fileURLToPath(new URL('../edit-process-supervisor.mjs', import.meta.url));
    const stalled = path.join(temp, 'stalled-supervisor.mjs');
    const ready = path.join(temp, 'stalled-ready.json');
    const leaseClosed = path.join(temp, 'stalled-lease-closed');
    const release = path.join(temp, 'stalled-release');
    fs.writeFileSync(stalled, `import fs from 'node:fs';
const [guard, ready, leaseClosed, release] = process.argv.slice(2);
let request = '';
process.stdin.setEncoding('utf8').on('data', (chunk) => {
  request += chunk;
  if (!request.endsWith('\\n')) return;
  const { args, env } = JSON.parse(request);
  const promptIndex = args.indexOf('--append-system-prompt');
  fs.writeFileSync(ready + '.tmp', JSON.stringify({ guard, id: env.PI_EDIT_RUN_ID, prompt: args[promptIndex + 1] }));
  fs.renameSync(ready + '.tmp', ready);
});
process.stdin.on('end', () => fs.writeFileSync(leaseClosed, ''));
// The supervisor is stuck before dispatch: the intent is durable, but EOF does not unblock it.
const failsafe = Date.now() + 35_000;
const timer = setInterval(() => {
  if (fs.existsSync(release) || Date.now() >= failsafe) clearInterval(timer);
}, 20);
`);
    let child;
    let closed;
    const spawn = ChildProcess.prototype.spawn;
    t.mock.method(ChildProcess.prototype, 'spawn', function (options) {
      const [, script, guard] = options.args;
      const id = options.cwd && path.basename(options.cwd);
      // The next supervisor in the edit checkout after setup is Pi's. Redirect only
      // its executable script, preserving real spawn, lease and guard creation.
      if (!child && script === supervisor && path.dirname(guard) === recordDir(cwd) && fs.existsSync(path.join(runtime, id))) {
        child = this;
        closed = new Promise(resolve => this.once('close', resolve));
        return spawn.call(this, { ...options, args: [options.args[0], stalled, guard, ready, leaseClosed, release] });
      }
      return spawn.call(this, options);
    });

    const controller = new AbortController();
    const run = execute({ edits: [edits[0]] }, context(cwd), controller.signal);
    let finished = false;
    void run.then(() => { finished = true; }, () => { finished = true; });
    let milestone;
    try {
      await waitFor('stalled supervisor to receive the worker request', () => fs.existsSync(ready));
      milestone = JSON.parse(fs.readFileSync(ready, 'utf8'));
      const journal = fs.readFileSync(milestone.guard, 'utf8');
      controller.abort();
      await waitFor('stalled supervisor to receive controller lease EOF', () => fs.existsSync(leaseClosed));
      await waitFor('public tool to return without supervisor close', () => finished, 12_000);
      const result = await run;
      assert.equal(result.isError, true, resultText(result));
      const [handoff] = result.details.edits;
      assert.deepEqual([handoff.ok, handoff.workerExit, handoff.verifyExit, handoff.cleanup], [false, 130, null, 'outstanding']);
      assert.match(handoff.error, /aborted; supervisor close could not be confirmed/);
      assert.match(handoff.cleanupError, /Edit processes outstanding.*\.guard/);
      assert.equal(child.exitCode, null, 'the supervisor is still running when the tool returns');
      assert.equal(child.signalCode, null);
      assert.ok([child.stdin, child.stdout, child.stderr].every(pipe => pipe.destroyed));
      assert.deepEqual(getEventListeners(controller.signal, 'abort'), []);
      assert.equal(fs.readFileSync(milestone.guard, 'utf8'), journal, 'the guard was not cleared or changed');
      const record = JSON.parse(fs.readFileSync(path.join(recordDir(cwd), `${milestone.id}.json`), 'utf8'));
      assert.equal(record.owner, null, 'the lifecycle made the record available for recovery');
      assert.ok(fs.existsSync(handoff.worktree));
      assert.equal(fs.readFileSync(milestone.prompt, 'utf8').trim(), 'Fixture instructions.');
      assert.deepEqual(readEvents(eventNames().filter(name => !starts.includes(name))).map(({ phase }) => phase), ['setup']);
    } finally {
      controller.abort();
      fs.writeFileSync(release, '');
      child?.ref();
      await closed;
      await run;
      if (milestone?.prompt) fs.rmSync(path.dirname(milestone.prompt), { recursive: true, force: true });
    }
  });

  await test('mixed edits, declined trust, project agents, and an unknown sibling start no worktrees or processes', async () => {
    const { cwd } = createRepo('rejected', 'full');
    fs.appendFileSync(path.join(cwd, '.pi', 'agents', `${agent}.md`), 'Dirty project instructions.\n');
    const before = repoState(cwd);
    const starts = eventNames();
    const rejected = result => {
      assert.equal(result.isError, true);
      assert.deepEqual(result.details, { mode: 'edits', edits: [] });
      assert.deepEqual(repoState(cwd), before);
      assert.deepEqual(eventNames(), starts, 'neither Pi nor a recipe hook started');
      return resultText(result);
    };
    const ctx = context(cwd);
    const legacyTask = { agent, task: 'Legacy alongside edits' };
    for (const legacy of [legacyTask, { agent: null }, { task: '' }, { tasks: [] }, { chain: [] }, { cwd: '' }]) {
      const mixed = { edits, ...legacy };
      assert.throws(() => tool.prepareArguments(mixed), /Provide edits without/);
      assert.match(rejected(await tool.execute('mixed', mixed, undefined, undefined, ctx)), /Provide edits without/);
    }
    assert.match(rejected(await execute({ edits, confirmProjectAgents: false }, context(cwd, false))), /requires Pi project trust/);
    const unknown = 'unknown-parallel-edits-tool-fixture';
    assert.match(rejected(await execute({ edits: [edits[0], { ...edits[1], agent: unknown }] }, ctx)),
      /Unknown edit agent.*unknown-parallel-edits-tool-fixture/);
    let confirmations = 0;
    const ui = { ...ctx, hasUI: true, ui: { confirm: async () => { confirmations++; return true; } } };
    assert.match(rejected(await execute({ edits, agentScope: 'project' }, ui)), /cannot use project-local agents/);
    assert.match(rejected(await execute({ edits, agentScope: 'both', confirmProjectAgents: false }, ctx)), /cannot use project-local agents/);
    assert.equal(confirmations, 0, 'approval cannot override the edit agent boundary');
  });

  await test('edits reject aliased repository prompt inputs before setup and freeze an external symlinked prompt', async () => {
    const installed = createRepo('prompt-install').cwd;
    const definition = path.join(installed, 'installed.md');
    const reference = path.join(installed, 'reference.md');
    const userLink = path.join(config, 'agents', `${referenceEdit.agent}.md`);
    const { cwd } = createRepo('prompt-boundary', 'full', ['remove-reference', reference]);
    const linked = path.join(temp, 'prompt-linked-worktree');
    git(cwd, 'worktree', 'add', '--detach', '--', linked, 'HEAD');
    const directoryAlias = path.join(temp, 'prompt-repo-alias');
    fs.symlinkSync(cwd, directoryAlias, process.platform === 'win32' ? 'junction' : 'dir');
    const repoDefinition = path.join(cwd, 'caller-definition.md');
    const linkedReference = path.join(linked, 'caller-reference.md');
    const source = `---\nname: ${referenceEdit.agent}\ndescription: Prompt boundary fixture\nreferences: reference.md\n---\nFixture instructions.\n`;
    fs.writeFileSync(repoDefinition, source);
    fs.writeFileSync(definition, source);
    fs.writeFileSync(linkedReference, 'Dirty linked worktree instructions.\n');

    const rejected = async (pattern) => {
      const starts = eventNames();
      const before = repoState(cwd);
      const result = await execute({ edits: [edits[0], referenceEdit] }, context(cwd));
      assert.equal(result.isError, true);
      assert.deepEqual(result.details, { mode: 'edits', edits: [] });
      assert.match(resultText(result), pattern);
      assert.deepEqual(eventNames(), starts, 'neither Pi nor a recipe hook started for either task');
      assert.deepEqual(repoState(cwd), before);
    };
    try {
      fs.symlinkSync(path.join(directoryAlias, path.basename(repoDefinition)), userLink, 'file');
      await rejected(/Unknown edit agent.*parallel-edits-reference-fixture.*install a separate copy/);
      fs.unlinkSync(userLink);
      fs.symlinkSync(definition, userLink, 'file');
      fs.symlinkSync(linkedReference, reference, 'file');
      await rejected(/reference "reference\.md" failed.*Reference resolves inside the edit repository/);
      fs.unlinkSync(reference);
      fs.writeFileSync(reference, 'Benign external reference.\n');

      const starts = eventNames();
      const result = await execute({ edits: [referenceEdit] }, context(cwd));
      assert.equal(result.isError, false, resultText(result));
      assert.equal(fs.existsSync(reference), false, 'setup removed the reference before Pi started');
      assert.deepEqual(readEvents(eventNames().filter(name => !starts.includes(name))).map(({ phase }) => phase),
        ['setup', 'teardown', 'verify', 'worker']);
    } finally {
      fs.rmSync(userLink, { force: true });
    }
  });

  await test('bundled definitions residing in the repository being edited require a separate install', async () => {
    const { cwd } = createRepo('bundled-install', 'full');
    const source = fileURLToPath(new URL('../../../', import.meta.url));
    const extension = path.join(cwd, 'extensions', 'subagent');
    fs.cpSync(path.join(source, 'extensions', 'subagent'), extension, {
      recursive: true,
      filter: entry => path.basename(entry) !== 'tests',
    });
    fs.cpSync(path.join(source, 'prompt-catalog'), path.join(cwd, 'prompt-catalog'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'agents'));
    fs.copyFileSync(path.join(source, 'agents', 'worker.md'), path.join(cwd, 'agents', 'worker.md'));
    const bundledTool = await loadTool(path.join(extension, 'index.ts'));
    const starts = eventNames();
    const before = repoState(cwd);
    const result = await execute({ edits: [{ ...verifyOnlyEdit, agent: 'worker' }] }, context(cwd), undefined, bundledTool);
    assert.equal(result.isError, true);
    assert.deepEqual(result.details, { mode: 'edits', edits: [] });
    assert.match(resultText(result), /Unknown edit agent.*worker.*install a separate copy/);
    assert.deepEqual(eventNames(), starts);
    assert.deepEqual(repoState(cwd), before);
  });

  await test('legacy tasks spawn Pi in the caller checkout without project trust or a recipe', async () => {
    const { cwd } = createRepo('legacy');
    const before = repoState(cwd);
    const starts = eventNames();
    const result = await execute({ tasks: [{ agent, task: 'Legacy task' }] }, context(cwd, false));
    assert.ok(!result.isError, resultText(result));
    assert.equal(result.details.mode, 'parallel');
    assert.deepEqual(result.details.results.map(({ agent, task, exitCode }) => [agent, task, exitCode]), [[agent, 'Legacy task', 0]]);
    assert.match(resultText(result), /Fake Pi completed/);
    const observed = readEvents(eventNames().filter(name => !starts.includes(name)));
    assert.deepEqual(observed.map(({ phase, cwd, linked }) => [phase, cwd, linked]), [['worker', cwd, false]]);
    assert.equal(observed[0].args.at(-1), 'Task: Legacy task');
    assert.equal(observed[0].databaseUrlPresent, true, 'legacy tasks still inherit their normal environment');
    assert.deepEqual(repoState(cwd), before);
  });

  await test('legacy parallel still allows project-local agents after confirmation', async () => {
    const { cwd } = createRepo('legacy-project');
    fs.writeFileSync(path.join(cwd, '.pi', 'agents', `${agent}.md`),
      `---\nname: ${agent}\ndescription: Dirty caller agent\n---\nDirty project instructions.\n`);
    const starts = eventNames();
    const args = { tasks: [{ agent, task: 'Legacy project task' }], agentScope: 'both' };
    const confirmations = [];
    const ctx = { ...context(cwd), hasUI: true, ui: { confirm: async (title) => { confirmations.push(title); return false; } } };
    assert.match(resultText(await execute(args, ctx)), /project-local agents not approved/);
    assert.deepEqual(eventNames(), starts);
    ctx.ui.confirm = async (title) => { confirmations.push(title); return true; };
    const result = await execute(args, ctx);
    assert.ok(!result.isError, resultText(result));
    assert.deepEqual(confirmations, ['Run project-local agents?', 'Run project-local agents?']);
    assert.equal(result.details.results[0].agentSource, 'project');
    const observed = readEvents(eventNames().filter(name => !starts.includes(name)));
    assert.deepEqual(observed.map(({ phase, cwd, linked }) => [phase, cwd, linked]), [['worker', cwd, false]]);
  });
} finally {
  process.argv[1] = previousArgv;
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(temp, { recursive: true, force: true });
}
