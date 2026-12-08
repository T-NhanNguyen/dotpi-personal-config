import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const host = process.env.PI_TEST_HOST;
if (!host) throw new Error('Set PI_TEST_HOST to the installed @earendil-works/pi-coding-agent directory.');
const require = createRequire(join(host, 'package.json'));
const { createJiti } = require('jiti');
const dependency = (name, entry) => require.resolve.paths(name).map(dir => join(dir, name, entry)).find(existsSync);
const jiti = createJiti(import.meta.url, { alias: {
  '@earendil-works/pi-coding-agent': join(host, 'dist/index.js'),
  '@earendil-works/pi-ai': dependency('@earendil-works/pi-ai', 'dist/compat.js'),
  '@earendil-works/pi-tui': dependency('@earendil-works/pi-tui', 'dist/index.js'),
} });
const { pickProfileModel } = await jiti.import('../profile-model-picker.ts');
const bundledDir = fileURLToPath(new URL('../../../agents/', import.meta.url));

test('checkout fallback respects user links, overrides, disabled masks, and project scopes', async (t) => {
  const { discoverAgents } = await jiti.import('../agents.ts');
  const { CONFIG_DIR_NAME } = await jiti.import(join(host, 'dist/index.js'));
  const temp = mkdtempSync(join(tmpdir(), 'subagent-discovery-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const agentDir = join(temp, 'config');
  const userDir = join(agentDir, 'agents');
  const projectDir = join(temp, 'repo', CONFIG_DIR_NAME, 'agents');
  const cwd = join(temp, 'repo', 'nested');
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  mkdirSync(agentDir);
  mkdirSync(cwd, { recursive: true });
  const byName = scope => new Map(discoverAgents(cwd, scope).agents.map(agent => [agent.name, agent]));
  const fresh = byName('user');
  assert.equal(fresh.get('worker')?.filePath, join(bundledDir, 'worker.md'));
  assert.equal(fresh.get('worker').source, 'user');
  assert.deepEqual(readdirSync(agentDir), []);

  symlinkSync(bundledDir, userDir, 'dir');
  const linked = discoverAgents(cwd, 'user').agents;
  assert.deepEqual(linked.map(agent => agent.name).sort(), [...fresh.keys()].sort());
  assert.equal(linked.find(agent => agent.name === 'worker').filePath, join(userDir, 'worker.md'));
  unlinkSync(userDir);

  mkdirSync(userDir);
  const workerLink = join(userDir, 'linked.md');
  symlinkSync(join(bundledDir, 'worker.md'), workerLink);
  const define = (dir, file, fields) => writeFileSync(join(dir, file), `---\n${fields}\n---\nFixture.\n`);
  define(userDir, 'custom.md', 'name: explore\ndescription: Custom explore');
  define(userDir, 'custom-only.md', 'name: custom-only\ndescription: Only in user scope');
  define(userDir, 'hide.md', 'name: code-auditor\ndisabled: true');
  define(userDir, 'hide-quoted.md', 'name: test-writer\ndisabled: "true"');
  define(userDir, 'video.md', 'name: video-maker\ndescription: Shelved');
  mkdirSync(projectDir, { recursive: true });
  define(projectDir, 'explore.md', 'name: explore\ndescription: Project explore');
  define(projectDir, 'audit.md', 'name: code-auditor\ndescription: Project auditor');
  define(projectDir, 'parked.md', 'name: worker\ndisabled: true');
  define(projectDir, 'video.md', 'name: video-maker\ndescription: Shelved');

  const user = byName('user');
  assert.equal(user.get('worker').filePath, workerLink);
  assert.equal(realpathSync(user.get('worker').filePath), realpathSync(join(bundledDir, 'worker.md')));
  assert.equal(discoverAgents(cwd, 'user').agents.filter(agent => agent.name === 'worker').length, 1);
  assert.equal(user.get('explore').description, 'Custom explore');
  assert.equal(user.get('documentation-reviewer').filePath, fresh.get('documentation-reviewer').filePath);
  for (const masked of ['code-auditor', 'test-writer', 'video-maker']) assert(!user.has(masked));
  assert.deepEqual([...byName('project').keys()].sort(), ['code-auditor', 'explore']);
  const both = byName('both');
  assert.equal(both.get('explore').description, 'Project explore');
  assert.equal(both.get('code-auditor').source, 'project');
  assert.equal(both.get('worker').filePath, workerLink);
  assert(both.has('custom-only'));
  assert(!both.has('test-writer'));
  assert(!both.has('video-maker'));
  assert.equal(discoverAgents(cwd, 'both').projectAgentsDir, projectDir);
});

test('OMLX discovery lists server-only models but saves only a registry model with supported thinking', async () => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.url, req.headers.authorization]);
    if (requests.length === 2) {
      res.writeHead(503).end();
      return;
    }
    res.end(JSON.stringify({ data: [{ id: 'installed' }, { id: 'server-only' }, { id: 'server-only' }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const model = { provider: 'omlx', id: 'installed', name: 'Installed', reasoning: true, baseUrl: `http://127.0.0.1:${server.address().port}/v1/` };
    const notices = [];
    const steps = [
      ['omlx', 'omlx'],
      ['Refresh from OMLX server…', 'Refresh from OMLX server…'],
      ['omlx/server-only (not available in Pi)', 'omlx/server-only (not available in Pi)'],
      ['omlx/installed', 'omlx/installed'],
      ['high', 'high'],
    ];
    const ctx = {
      modelRegistry: { refresh: async () => {}, getAll: () => [model], getAvailable: () => [model], getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'fixture-key' }) },
      ui: {
        select: async (_title, options) => {
          const [expected, selection] = steps.shift();
          assert(options.includes(expected), `Missing ${expected} in ${options}`);
          assert.equal(new Set(options).size, options.length);
          return selection;
        },
        notify: (text, level) => notices.push({ text, level }),
      },
    };
    assert.equal(await pickProfileModel(ctx, 'Edit worker', 'omlx/installed:inherit', true), 'omlx/installed:high');
    assert.equal(steps.length, 0);
    assert(notices.some(({ text, level }) => level === 'warning' && text.includes('not available in Pi')));
    const manual = 'Enter model ID manually…';
    steps.push(['omlx', 'omlx'], ['Refresh from OMLX server…', 'Refresh from OMLX server…'], [manual, manual]);
    const manualIds = ['omlx/server-only', 'omlx/installed:inherit'];
    ctx.ui.input = async () => manualIds.shift();
    assert.equal(await pickProfileModel(ctx, 'Edit worker', 'omlx/installed', true), 'omlx/installed:inherit');
    assert(notices.some(({ text }) => text.startsWith('omlx/server-only is not uniquely available')));
    assert.equal(steps.length, 0);
    assert(notices.some(({ text, level }) => level === 'warning' && text.includes('HTTP 503')));
    ctx.modelRegistry.getAll = ctx.modelRegistry.getAvailable = () => [];
    ctx.modelRegistry.getProvider = () => ({ baseUrl: model.baseUrl });
    ctx.modelRegistry.getProviderAuth = async () => ({ auth: { apiKey: 'fixture-key' } });
    steps.push(['omlx', 'omlx'], ['Refresh from OMLX server…', 'Refresh from OMLX server…'],
      ['omlx/installed (not available in Pi)', undefined]);
    assert.equal(await pickProfileModel(ctx, 'Edit worker', 'omlx/installed', true), undefined);
    assert.equal(steps.length, 0);
    assert.deepEqual(requests, Array.from({ length: 3 }, () => ['/v1/models', 'Bearer fixture-key']));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('profile picker keeps literal colon IDs distinct from explicit thinking policies', async () => {
  const { createProfileMarker } = await jiti.import('../session-profiles.ts');
  const literal = { provider: 'local', id: 'coder:default', reasoning: true };
  const base = { ...literal, id: 'coder' };
  const models = [base, literal];
  const selections = ['local', 'local/coder:default', 'Use child thinking defaults'];
  const ctx = {
    modelRegistry: { refresh: async () => {}, getAll: () => models, getAvailable: () => models },
    ui: {
      select: async (_title, options) => {
        const selected = selections.shift();
        assert(options.includes(selected));
        return selected;
      },
      notify: text => assert.fail(text),
    },
  };
  assert.equal(await pickProfileModel(ctx, 'Edit worker', 'local/coder:default', true), 'local/coder:default:default');
  const agent = { name: 'worker', source: 'user', thinking: 'low' };
  const assignments = spec => createProfileMarker('demo', { worker: spec }, [agent], models).assignments.worker;
  assert.deepEqual(assignments('local/coder:default'), { model: 'local/coder:default', thinking: 'low' });
  assert.deepEqual(assignments('local/coder:default:default'), { model: 'local/coder:default' });
  assert.throws(() => createProfileMarker('demo', { worker: 'local/coder:default' }, [agent], [base], models), /unavailable/);

  selections.push('Enter model ID manually…');
  ctx.ui.input = async () => 'coder:default:high';
  assert.equal(await pickProfileModel(ctx, 'Edit worker', 'local/coder:default', true), 'local/coder:default:high');
  assert.deepEqual(assignments('local/coder:default:high'), { model: 'local/coder:default', thinking: 'high' });
  assert.equal(selections.length, 0);
});

test('Set all preserves thinking, and individual edits immediately refresh only the active session', async () => {
  const { openProfileConfig } = await jiti.import('../profile-editor.ts');
  const { applySubagentProfile, effectivePreferences } = await jiti.import('../model-picker.ts');
  const { discoverAgents } = await jiti.import('../agents.ts');
  const { setAllProfileModels } = await jiti.import('../session-profiles.ts');
  const temp = mkdtempSync(join(tmpdir(), 'profile-set-all-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = temp;
  const file = join(temp, 'subagent-models.json');
  const initial = { worker: 'omlx/old:high', explore: 'omlx/old:inherit', 'documentation-reviewer': 'omlx/old:default', audit: 'omlx/literal:low' };
  const model = (id, reasoning = true) => ({ provider: 'omlx', id, name: id, reasoning });
  const models = [model('old'), model('literal:low'), model('bulk'), model('other'), model('no-thinking', false)];
  try {
    writeFileSync(file, JSON.stringify({ version: 2, agents: {}, profiles: { quick: 'omlx/old', demo: initial } }));
    const branch = [], otherBranch = [];
    const runtime = entries => ({
      pi: { appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }) },
      ctx: {
        cwd: temp, sessionManager: { getBranch: () => entries },
        modelRegistry: { refresh: async () => {}, getAll: () => models, getAvailable: () => models },
      },
    });
    const { pi, ctx } = runtime(branch);
    const other = runtime(otherBranch);
    await applySubagentProfile(other.pi, other.ctx, 'demo');
    const effective = context => effectivePreferences(context, discoverAgents(temp, 'user').agents).preferences;
    const saved = () => JSON.parse(readFileSync(file, 'utf8')).profiles.demo;
    const selections = ['omlx', 'omlx/bulk', 'omlx', 'omlx/other', 'medium', 'low', undefined];
    const views = [
      view => {
        view.handleInput('k');
        assert(view.render(100).some(row => row.startsWith('> kimi')));
        view.handleInput('j');
        assert(view.render(100).some(row => row.startsWith('> quick')));
        view.handleInput('j');
        view.handleInput('\r');
      },
      view => {
        assert(view.render(100).some(row => row.startsWith('> * demo')));
        view.handleInput('e');
      },
      view => {
        assert.equal(view.render(100)[1], '> Set all');
        view.handleInput('t'); // Not applicable on Set all.
        view.handleInput('\x1b[A');
        assert(view.render(100).some(row => row.startsWith('> audit')));
        view.handleInput('\x1b[B');
        assert.equal(view.render(100)[1], '> Set all');
        view.handleInput('\r');
      },
      view => {
        assert.deepEqual(saved(), { worker: 'omlx/bulk:high', explore: 'omlx/bulk:inherit', 'documentation-reviewer': 'omlx/bulk:default', audit: 'omlx/bulk' });
        assert.equal(branch.length, 2);
        assert.deepEqual(effective(ctx)['documentation-reviewer'], { model: 'omlx/bulk' });
        assert.deepEqual(effective(ctx).explore, { model: 'omlx/bulk', thinking: 'low' });
        view.handleInput('j');
        view.handleInput('\r');
      },
      view => {
        assert.equal(saved().worker, 'omlx/other:medium');
        assert.equal(branch.length, 3);
        assert.deepEqual(effective(ctx).worker, { model: 'omlx/other', thinking: 'medium' });
        assert(view.render(100).some(row => row.startsWith('> worker')));
        view.handleInput('t');
      },
      view => {
        assert(view.render(100).some(row => row.startsWith('> worker')));
        view.handleInput('j');
        view.handleInput('t'); // Cancel the thinking picker for explore.
      },
      view => {
        assert(view.render(100).some(row => row.startsWith('> explore')));
        view.handleInput('\x1b');
      },
      view => {
        assert(view.render(100).some(row => row.startsWith('> * demo')));
        assert.equal(branch.length, 4, 'cancelled picker must not append a marker');
        assert.deepEqual(effective(ctx).worker, { model: 'omlx/other', thinking: 'low' });
        assert.deepEqual(effective(ctx).explore, { model: 'omlx/bulk', thinking: 'low' });
        assert.equal(otherBranch.length, 1);
        assert.deepEqual(effective(other.ctx).worker, { model: 'omlx/old', thinking: 'high' });
        view.handleInput('\x1b');
      },
    ];
    await openProfileConfig(pi, {
      ...ctx,
      ui: {
        custom: factory => new Promise(resolve => {
          const view = factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_color, text) => text }, undefined, resolve);
          views.shift()(view);
        }),
        select: async (title, options) => {
          assert(selections.length > 0);
          const next = selections.shift();
          if (next === 'low') assert.equal(title, 'omlx/other: thinking');
          if (next === undefined) assert.equal(title, 'omlx/bulk: thinking');
          else assert(options.includes(next));
          return next;
        },
        notify: (text, level) => { if (level === 'error') assert.fail(text); },
      },
    });
    assert.deepEqual(saved(), { worker: 'omlx/other:low', explore: 'omlx/bulk:inherit', 'documentation-reviewer': 'omlx/bulk:default', audit: 'omlx/bulk' });
    assert.equal(views.length + selections.length, 0);
    assert.throws(() => setAllProfileModels(initial, 'omlx/no-thinking', models), /does not support thinking 'high'/);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});

test('shared model edits validate active snapshots and leave implicit defaults unpinned', async () => {
  const { openProfileConfig } = await jiti.import('../profile-editor.ts');
  const { applySubagentProfile, effectivePreferences } = await jiti.import('../model-picker.ts');
  const { discoverAgents } = await jiti.import('../agents.ts');
  const temp = mkdtempSync(join(tmpdir(), 'profile-shared-edit-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = temp;
  try {
    const file = join(temp, 'subagent-models.json');
    writeFileSync(file, JSON.stringify({ version: 2, agents: {}, profiles: { demo: 'local/first', fallback: 'local/first' }, defaultProfile: 'fallback' }));
    const model = (id, reasoning) => ({ provider: 'local', id, reasoning, name: id });
    const models = [model('first', true), model('second', true), model('plain', false)];
    const branch = [];
    const pi = { appendEntry: (customType, data) => branch.push({ type: 'custom', customType, data }) };
    const ctx = {
      cwd: temp, sessionManager: { getBranch: () => branch },
      modelRegistry: { refresh: async () => {}, getAll: () => models, getAvailable: () => models },
    };
    const worker = () => effectivePreferences(ctx, discoverAgents(temp, 'user').agents).preferences.worker;
    const edit = async (keys, next) => {
      const selections = ['Change shared model', 'local', next];
      const views = [view => {
        for (const key of keys) view.handleInput(key);
        view.handleInput('e');
      }, view => {
        rows = view.render(120);
        view.handleInput('\x1b');
      }];
      let rows;
      await openProfileConfig(pi, { ...ctx, ui: {
        custom: factory => new Promise(resolve => views.shift()(
          factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_color, text) => text }, undefined, resolve))),
        select: async (_title, options) => {
          const choice = selections.shift();
          assert(options.includes(choice));
          return choice;
        },
      } });
      assert.equal(views.length + selections.length, 0);
      return rows;
    };
    await edit([], 'local/second'); // The configured default is highlighted, but not selected.
    assert.equal(branch.length, 0);
    assert.equal(worker().model, 'local/second');
    await applySubagentProfile(pi, ctx, 'demo');
    await edit([], 'local/second');
    assert.equal(branch.length, 2);
    assert.equal(worker().model, 'local/second');
    const before = readFileSync(file, 'utf8');
    const rows = await edit([], 'local/plain');
    assert(rows.some(row => row.includes('does not support thinking')));
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(branch.length, 2);
    assert.equal(worker().model, 'local/second');
    await edit(['j'], 'local/first'); // Edit fallback while demo is explicitly selected.
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).profiles.fallback, 'local/first');
    assert.equal(branch.length, 2);
    assert.equal(branch.at(-1).data.profile, 'demo');
    assert.equal(worker().model, 'local/second');
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});

test('profile mutations reject duplicate and reserved names and preserve malformed files', async () => {
  const { copyProfile, defineProfile, renameProfile, deleteProfile } = await jiti.import('../model-picker.ts');
  const temp = mkdtempSync(join(tmpdir(), 'profile-safe-writes-'));
  try {
    const file = join(temp, 'subagent-models.json');
    await defineProfile('demo', { worker: 'omlx/test:inherit' }, 'create', file);
    const contents = readFileSync(file, 'utf8');
    await assert.rejects(defineProfile('demo', 'omlx/new', 'create', file), /already in use/);
    await assert.rejects(defineProfile('missing', 'omlx/new', 'edit', file), /No user profile/);
    await assert.rejects(copyProfile('missing', 'copy', file), /No profile named/);
    await assert.rejects(copyProfile('demo', 'demo', file), /already in use/);
    await assert.rejects(copyProfile('demo', 'deepseek', file), /already in use/);
    for (const name of ['list', 'ls', 'clear', '--config']) {
      assert.throws(() => defineProfile(name, 'omlx/test', 'create', file), /reserved/);
      assert.throws(() => renameProfile('demo', name, file), /reserved/);
      assert.throws(() => copyProfile('demo', name, file), /reserved/);
    }
    assert.equal(readFileSync(file, 'utf8'), contents);
    for (const malformed of ['[]', 'null', '{"version":2,"agents":{"worker":{}}}', '{"version":2,"agents":{},"profiles":{"demo":[]}}']) {
      writeFileSync(file, malformed);
      await assert.rejects(defineProfile('demo', 'omlx/test', 'create', file));
      await assert.rejects(deleteProfile('demo', file));
      await assert.rejects(renameProfile('demo', 'new', file));
      await assert.rejects(copyProfile('muse', 'copy', file));
      assert.equal(readFileSync(file, 'utf8'), malformed);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('project provider matching skips unavailable presets and inherits only base thinking', async () => {
  const { applyMatchingSubagentProfile, applySubagentProfile } = await jiti.import('../model-picker.ts');
  const temp = mkdtempSync(join(tmpdir(), 'profile-provider-match-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = temp;
  try {
    mkdirSync(join(temp, 'agents'));
    writeFileSync(join(temp, 'agents', 'worker.md'), '---\nname: worker\ndescription: Worker fixture\n---\nTest.');
    writeFileSync(join(temp, 'subagent-models.json'), JSON.stringify({
      version: 2,
      agents: { worker: { model: 'old/model', thinking: 'medium' } },
      profiles: { fallback: 'openai/test', outgoing: { worker: 'local/test:off' } },
      defaultProfile: 'outgoing',
    }));
    const available = { provider: 'openai', id: 'test', reasoning: true };
    const unavailable = { provider: 'openai', id: 'gpt-6.2-sol', reasoning: true };
    const local = { provider: 'local', id: 'test', reasoning: true };
    const branch = [];
    const pi = { appendEntry: (customType, data) => branch.push({ type: 'custom', customType, data }) };
    const ctx = {
      cwd: temp,
      sessionManager: { getBranch: () => branch },
      modelRegistry: { refresh: async () => {}, getAll: () => [available, unavailable, local], getAvailable: () => [available, local] },
    };
    const expected = { model: 'openai/test', thinking: 'medium' };
    assert.equal(await applyMatchingSubagentProfile(pi, ctx, 'openai'), 'fallback');
    assert.deepEqual(branch.at(-1).data.assignments.worker, expected);
    await applySubagentProfile(pi, ctx, 'outgoing');
    assert.equal(branch.at(-1).data.assignments.worker.thinking, 'off');
    assert.equal(await applyMatchingSubagentProfile(pi, ctx, 'openai'), 'fallback');
    assert.deepEqual(branch.at(-1).data.assignments.worker, expected);
    assert.equal(await applyMatchingSubagentProfile(pi, ctx, 'omlx'), undefined);
    assert.equal(branch.length, 3);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});

test('fresh installed-layout config creates, edits, copies and switches bundled-agent presets without links', async () => {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'profile-editor-maps-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const agentDir = join(temp, 'config');
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const installed = join(temp, 'node_modules', 'dotpi-personal-config');
    const cwd = join(temp, 'workspace');
    mkdirSync(agentDir);
    mkdirSync(cwd);
    mkdirSync(join(installed, 'extensions'), { recursive: true });
    cpSync(bundledDir, join(installed, 'agents'), { recursive: true });
    cpSync(new URL('../', import.meta.url), join(installed, 'extensions', 'subagent'), {
      recursive: true, filter: source => basename(source) !== 'tests',
    });
    cpSync(new URL('../../shared-menu.ts', import.meta.url), join(installed, 'extensions', 'shared-menu.ts'));
    const { openProfileConfig } = await jiti.import(join(installed, 'extensions/subagent/profile-editor.ts'));
    const { BUILTIN_PROFILES } = await jiti.import(join(installed, 'extensions/subagent/session-profiles.ts'));
    const { discoverAgents } = await jiti.import(join(installed, 'extensions/subagent/agents.ts'));
    const bundledNames = readdirSync(bundledDir).filter(name => name.endsWith('.md')).map(name => name.slice(0, -3));
    const bundledMap = Object.fromEntries(bundledNames.map(name => [name, 'omlx/test:inherit']));
    assert.equal(discoverAgents(cwd, 'user').agents.find(agent => agent.name === 'worker')?.filePath, join(installed, 'agents', 'worker.md'));
    const file = join(agentDir, 'subagent-models.json');
    assert(!existsSync(file));
    const profiles = () => JSON.parse(readFileSync(file, 'utf8')).profiles;
    const model = { provider: 'omlx', id: 'test', name: 'Test', reasoning: true };
    const models = [model, { ...model, id: 'edited', name: 'Edited' }];
    const branch = [];
    const pi = { appendEntry: (customType, data) => branch.push({ type: 'custom', customType, data }) };
    const selected = () => branch.at(-1)?.data;
    const inputs = ['last', 'fresh', 'user-copy', 'user-copy', 'builtin-copy'];
    const picked = ['One model for all agents', 'omlx', 'omlx/test', 'Per-agent settings', 'omlx', 'omlx/test',
      'Delete fresh', 'Convert to per-agent settings', 'omlx', 'omlx/edited'];
    const views = [
      view => view.handleInput('a'),
      view => {
        assert.equal(profiles().last, 'omlx/test');
        view.handleInput('a');
      },
      view => {
        assert(view.render(100).some(row => row.startsWith('> fresh')));
        assert.deepEqual(profiles().fresh, bundledMap);
        view.handleInput('d');
      },
      view => {
        assert(view.render(100).some(row => row.startsWith('> muse')));
        assert(!Object.hasOwn(profiles(), 'fresh'));
        view.handleInput('k');
        view.handleInput('\r');
      },
      view => {
        assert.equal(selected().profile, 'last');
        assert.deepEqual(Object.keys(selected().assignments).sort(), [...bundledNames].sort());
        assert(Object.values(selected().assignments).every(({ model }) => model === 'omlx/test'));
        view.handleInput('e');
      },
      view => {
        assert.equal(view.render(100)[1], '> Set all');
        assert.deepEqual(profiles().last, bundledMap);
        assert.equal(branch.length, 2);
        assert.deepEqual(selected(), branch[0].data, 'active conversion preserves all resolved assignments');
        view.handleInput('\r'); // Set all edits the stored map.
      },
      view => view.handleInput('\x1b'),
      view => {
        assert(view.render(120).some(row => row.includes('Updated last.')));
        assert.equal(branch.length, 3);
        assert.equal(selected().assignments.worker.model, 'omlx/edited');
        assert.equal(profiles().last.worker, 'omlx/edited:inherit');
        view.handleInput('c');
      },
      view => {
        assert.deepEqual(profiles()['user-copy'], profiles().last);
        assert.equal(branch.length, 3);
        assert(view.render(120).some(row => row.startsWith('> user-copy')));
        view.handleInput('c'); // Duplicate name must not create or apply anything.
      },
      view => {
        assert(view.render(120).some(row => row.includes('already in use')));
        assert.equal(branch.length, 3);
        view.handleInput('\r');
      },
      view => {
        assert.equal(selected().profile, 'user-copy');
        assert.equal(selected().assignments.worker.model, 'omlx/edited');
        for (let i = 0; i < 3; i++) view.handleInput('j');
        assert(view.render(120).some(row => row.startsWith('> deepseek (built-in)')));
        view.handleInput('c');
      },
      view => {
        assert.deepEqual(profiles()['builtin-copy'], BUILTIN_PROFILES.deepseek);
        assert(!Object.hasOwn(profiles(), 'deepseek'));
        assert.equal(branch.length, 4);
        view.handleInput('\r'); // Unavailable model: no partial activation.
      },
      view => {
        assert(view.render(120).some(row => row.includes('is unavailable')));
        assert.equal(branch.length, 4);
        assert.equal(selected().profile, 'user-copy');
        view.handleInput('\x1b');
      },
    ];
    const ctx = {
      cwd,
      sessionManager: { getBranch: () => branch },
      modelRegistry: { refresh: async () => {}, getAll: () => models, getAvailable: () => models },
      ui: {
        custom: factory => new Promise(resolve => views.shift()(
          factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_color, text) => text }, undefined, resolve))),
        input: async () => inputs.shift(),
        select: async (_title, options) => {
          const selection = picked.shift();
          assert(options.includes(selection));
          return selection;
        },
      },
    };
    await openProfileConfig(pi, ctx);
    assert.equal(views.length + picked.length + inputs.length, 0);
    assert.deepEqual(readdirSync(agentDir), ['subagent-models.json']);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});
