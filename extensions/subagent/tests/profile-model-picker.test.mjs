import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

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

test('Set all preserves thinking, and individual model and thinking-only edits stay independent', async () => {
  const { openProfileConfig } = await jiti.import('../profile-editor.ts');
  const { setAllProfileModels } = await jiti.import('../session-profiles.ts');
  const temp = mkdtempSync(join(tmpdir(), 'profile-set-all-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = temp;
  const file = join(temp, 'subagent-models.json');
  const initial = { worker: 'omlx/old:high', explore: 'omlx/old:inherit', audit: 'omlx/literal:low' };
  const model = (id, reasoning = true) => ({ provider: 'omlx', id, name: id, reasoning });
  const models = [model('old'), model('literal:low'), model('bulk'), model('other'), model('no-thinking', false)];
  try {
    writeFileSync(file, JSON.stringify({ version: 2, agents: {}, profiles: { quick: 'omlx/old', demo: initial } }));
    for (const dir of [join(temp, 'agents'), join(temp, '.pi', 'agents')]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'video.md'), '---\nname: video-maker\ndescription: Shelved agent fixture\n---\nTest.');
    }
    writeFileSync(join(temp, 'agents', 'worker.md'), '---\nname: worker\ndescription: Worker fixture\n---\nTest.');
    const { discoverAgents } = await jiti.import('../agents.ts');
    assert.deepEqual(discoverAgents(temp, 'both').agents.map(agent => agent.name), ['worker']);
    const branch = [];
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
        assert.deepEqual(saved(), { worker: 'omlx/bulk:high', explore: 'omlx/bulk:inherit', audit: 'omlx/bulk' });
        view.handleInput('j');
        view.handleInput('\r');
      },
      view => {
        assert.deepEqual(saved(), { worker: 'omlx/other:medium', explore: 'omlx/bulk:inherit', audit: 'omlx/bulk' });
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
        view.handleInput('\x1b');
      },
    ];
    await openProfileConfig({ appendEntry: (customType, data) => branch.push({ type: 'custom', customType, data }) }, {
      cwd: temp,
      sessionManager: { getBranch: () => branch },
      modelRegistry: { refresh: async () => {}, getAll: () => models, getAvailable: () => models },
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
    assert.deepEqual(saved(), { worker: 'omlx/other:low', explore: 'omlx/bulk:inherit', audit: 'omlx/bulk' });
    assert.equal(views.length + selections.length, 0);
    assert.throws(() => setAllProfileModels(initial, 'omlx/no-thinking', models), /does not support thinking 'high'/);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});

test('profile mutations reject duplicate and reserved names and preserve malformed files', async () => {
  const { defineProfile, renameProfile, deleteProfile } = await jiti.import('../model-picker.ts');
  const temp = mkdtempSync(join(tmpdir(), 'profile-safe-writes-'));
  try {
    const file = join(temp, 'subagent-models.json');
    await defineProfile('demo', { worker: 'omlx/test:inherit' }, 'create', file);
    const contents = readFileSync(file, 'utf8');
    await assert.rejects(defineProfile('demo', 'omlx/new', 'create', file), /already in use/);
    await assert.rejects(defineProfile('missing', 'omlx/new', 'edit', file), /No user profile/);
    for (const name of ['list', 'ls', 'clear', '--config']) {
      assert.throws(() => defineProfile(name, 'omlx/test', 'create', file), /reserved/);
      assert.throws(() => renameProfile('demo', name, file), /reserved/);
    }
    assert.equal(readFileSync(file, 'utf8'), contents);
    for (const malformed of ['[]', 'null', '{"version":2,"agents":{"worker":{}}}', '{"version":2,"agents":{},"profiles":{"demo":[]}}']) {
      writeFileSync(file, malformed);
      await assert.rejects(defineProfile('demo', 'omlx/test', 'create', file));
      await assert.rejects(deleteProfile('demo', file));
      await assert.rejects(renameProfile('demo', 'new', file));
      assert.equal(readFileSync(file, 'utf8'), malformed);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('project provider matching skips an unavailable same-provider preset', async () => {
  const { applyMatchingSubagentProfile } = await jiti.import('../model-picker.ts');
  const temp = mkdtempSync(join(tmpdir(), 'profile-provider-match-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = temp;
  try {
    mkdirSync(join(temp, 'agents'));
    writeFileSync(join(temp, 'agents', 'worker.md'), '---\nname: worker\ndescription: Worker fixture\n---\nTest.');
    writeFileSync(join(temp, 'subagent-models.json'), JSON.stringify({
      version: 2, agents: {}, profiles: { fallback: 'openai/test' },
    }));
    const available = { provider: 'openai', id: 'test', reasoning: true };
    const unavailable = { provider: 'openai', id: 'gpt-6.2-sol', reasoning: true };
    const marks = [];
    const pi = { appendEntry: (_type, marker) => marks.push(marker) };
    const ctx = {
      cwd: temp,
      modelRegistry: { refresh: async () => {}, getAll: () => [available, unavailable], getAvailable: () => [available] },
    };
    assert.equal(await applyMatchingSubagentProfile(pi, ctx, 'openai'), 'fallback');
    assert.equal(await applyMatchingSubagentProfile(pi, ctx, 'omlx'), undefined);
    assert.equal(marks.length, 1);
    assert.equal(marks[0].assignments.worker.model, 'openai/test');
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});

test('config can create a per-agent preset, keep a neighbor after deletion, and convert a shared preset', async () => {
  const { openProfileConfig } = await jiti.import('../profile-editor.ts');
  const temp = mkdtempSync(join(tmpdir(), 'profile-editor-maps-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = temp;
  try {
    mkdirSync(join(temp, 'agents'));
    writeFileSync(join(temp, 'agents', 'worker.md'), '---\nname: worker\ndescription: Worker fixture\n---\nTest.');
    const file = join(temp, 'subagent-models.json');
    writeFileSync(file, JSON.stringify({ version: 2, agents: {}, profiles: { first: 'omlx/test', last: 'omlx/test' } }));
    const profiles = () => JSON.parse(readFileSync(file, 'utf8')).profiles;
    const model = { provider: 'omlx', id: 'test', name: 'Test', reasoning: true };
    const picked = ['Per-agent settings', 'omlx', 'omlx/test', 'Delete fresh', 'Convert to per-agent settings'];
    const views = [
      view => view.handleInput('a'),
      view => {
        assert(view.render(100).some(row => row.startsWith('> fresh')));
        assert.deepEqual(profiles().fresh, { worker: 'omlx/test:inherit' });
        view.handleInput('d');
      },
      view => {
        assert(view.render(100).some(row => row.startsWith('> muse')));
        assert(!Object.hasOwn(profiles(), 'fresh'));
        view.handleInput('k');
        view.handleInput('e');
      },
      view => {
        assert.equal(view.render(100)[1], '> Set all');
        assert.deepEqual(profiles().last, { worker: 'omlx/test:inherit' });
        view.handleInput('\x1b');
      },
      view => view.handleInput('\x1b'),
    ];
    await openProfileConfig({}, {
      cwd: temp,
      modelRegistry: { refresh: async () => {}, getAll: () => [model], getAvailable: () => [model] },
      ui: {
        custom: factory => new Promise(resolve => views.shift()(
          factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_color, text) => text }, undefined, resolve))),
        input: async () => 'fresh',
        select: async (_title, options) => {
          const selection = picked.shift();
          assert(options.includes(selection));
          return selection;
        },
      },
    });
    assert.equal(views.length + picked.length, 0);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});
