// Exercise the installed TypeScript callbacks against the real recorder. The
// small API double does not assert that a particular host version loads them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'atel-runtime-'));
after(() => rmSync(root, { recursive: true, force: true }));
const bin = join(root, 'atel');
execFileSync('go', ['build', '-o', bin, './cmd/atel'], { cwd: fileURLToPath(new URL('../../', import.meta.url)) });
for (const key of Object.keys(process.env)) if (key.startsWith('ATEL_')) delete process.env[key];
process.env.PI_CODING_AGENT_DIR = join(root, 'pi-agent');

function fixture(name) {
  const cwd = join(root, name);
  mkdirSync(cwd);
  const run = (...args) => execFileSync(bin, ['--project', cwd, ...args], { cwd, encoding: 'utf8' });
  run('init', '--storage-only');
  const events = () => JSON.parse(run('--json', 'events'));
  const listeners = new Map(), commands = new Map(), entries = [];
  let status;
  const api = {
    events: { on() {} },
    on(type, fn) { assert(!listeners.has(type), `duplicate listener: ${type}`); listeners.set(type, fn); },
    registerCommand(name, cmd) { commands.set(name, cmd); },
    appendEntry(customType, data) { entries.push({ type: 'custom', customType, data }); },
  };
  const ctx = {
    cwd, mode: 'tui', isProjectTrusted: () => true,
    ui: { setStatus(_, value) { status = value; }, notify() {} },
    sessionManager: { getSessionId: () => name, getEntries: () => entries },
    agent: { id: 'child', parentId: 'parent' },
  };
  const emit = (type, data = {}) => listeners.get(type)({ type, ...data }, ctx);
  return { cwd, run, events, api, ctx, emit, commands, entries, status: () => status };
}

async function load(path) { return (await import(pathToFileURL(path).href)).default; }

test('Pi records arguments and final results by default and honors session opt-out', async () => {
  const f = fixture('pi');
  f.run('attach', 'pi');
  const install = await load(join(f.cwd, '.pi/extensions/atel.ts'));
  install(f.api);
  install(f.api);
  f.emit('session_start');
  assert.match(f.status(), /REC/);
  const call = { toolCallId: 'abc', toolName: 'bash', parentToolCallId: 'outer' };
  const args = { command: 'pwd', timeout: 3 };
  const result = { content: [{ type: 'text', text: 'demo output\n第二行' }], details: { exitCode: 1 } };
  f.emit('tool_execution_start', { ...call, args, prompt: 'PRIVATE' });
  f.emit('tool_execution_end', { ...call, result, durationMs: 12.5, isError: true, unrelated: 'PRIVATE' });
  const toggle = action => f.commands.get('atel').handler(action, f.ctx);
  await toggle('off');
  assert.equal(f.status(), undefined);
  f.emit('tool_execution_start', { ...call, args: { command: 'PRIVATE' } });
  f.emit('tool_execution_end', { ...call, result: 'PRIVATE' });
  f.emit('turn_start');
  f.emit('session_shutdown');
  f.emit('session_start');
  assert.equal(f.events().length, 3);
  f.ctx.sessionManager.getSessionId = () => 'other';
  f.emit('session_start');
  assert.match(f.status(), /REC/);
  f.emit('session_shutdown');
  f.ctx.sessionManager.getSessionId = () => 'pi';
  f.emit('session_start');
  await toggle('on');
  f.emit('turn_start');
  const events = f.events();
  assert.deepEqual(events.map(e => e.type), ['session_start', 'tool_execution_start', 'tool_execution_end', 'session_start', 'session_shutdown', 'capture.resumed', 'turn_start']);
  assert(!JSON.stringify(events).includes('PRIVATE'));
  assert.notEqual(events[0].session_id, events[3].session_id, 'switching Pi conversations must not merge standalone recordings');
  assert.equal(events[3].session_id, events[4].session_id);
  assert.equal(events[0].payload.toolCapture, 'full');
  assert.equal(events[1].payload.parentToolCallId, 'outer');
  assert.deepEqual(events[1].payload.args, args);
  assert.deepEqual(events[2].payload.result, result);
  const [action] = JSON.parse(f.run('--json', 'actions', '--command', 'pwd'));
  assert.equal(action.state, 'result_observed');
  assert.equal(action.reported_duration_ms, 12.5);
  assert.equal(action.tool_error, true);
  assert(!JSON.stringify(action).includes('demo output'));
  const detail = JSON.parse(f.run('--json', 'action', '--input', '--output', action.id));
  assert.deepEqual(detail.input, args);
  assert.equal(detail.output.format, 'text');
  assert.equal(detail.output.text, result.content[0].text);
  assert.equal(detail.output.event_id, events[2].id);
  const bounded = JSON.parse(f.run('--json', 'action', '--output', '--output-limit', '10', action.id));
  assert.equal(bounded.output.truncated, true);
  assert(Buffer.byteLength(bounded.output.text) <= 10);
});

test('Pi keeps source conversations under the explicit launch ID', async () => {
  const f = fixture('launch-pi');
  f.run('attach', 'pi');
  const install = await load(join(f.cwd, '.pi/extensions/atel.ts'));
  process.env.ATEL_SESSION_ID = 'explicit';
  try { install(f.api); } finally { delete process.env.ATEL_SESSION_ID; }
  f.emit('session_start');
  f.emit('session_shutdown');
  f.ctx.sessionManager.getSessionId = () => 'switched';
  f.emit('session_start');
  assert.deepEqual(f.events().map(e => [e.session_id, e.source_session_id]), [
    ['explicit', 'launch-pi'], ['explicit', 'launch-pi'], ['explicit', 'switched'],
  ]);
});

test('Pi stores user text and reconciles assistant usage without recording replies or images', async () => {
  const f = fixture('messages');
  f.run('attach', 'pi');
  const install = await load(join(f.cwd, '.pi/extensions/atel.ts'));
  install(f.api);
  f.emit('session_start');
  const send = message => f.emit('message_end', { message });
  send({ role: 'user', content: 'PROMPT one', timestamp: 100 });
  send({ role: 'user', content: [
    { type: 'text', text: 'PROMPT two', textSignature: 'EXCLUDED' },
    { type: 'image', data: 'EXCLUDED' }, { type: 'text', text: 'line two' },
  ] });
  send({ role: 'user', content: [{ type: 'image', data: 'EXCLUDED' }] });
  send({ role: 'toolResult', content: 'EXCLUDED' });
  send({ role: 'custom', content: 'EXCLUDED' });
  const message = {
    role: 'assistant', provider: 'openai', model: 'requested-alias', responseModel: 'gpt-4.1-mini',
    responseId: 'r1', stopReason: 'toolUse', content: [{ type: 'text', text: 'EXCLUDED' }],
    diagnostics: ['EXCLUDED'], errorMessage: 'EXCLUDED',
    usage: { input: 100, cacheRead: 50, cacheWrite: 0, output: 10, reasoning: 3, totalTokens: 160,
      extra: 'EXCLUDED', cost: { total: 0.001, totalFromProvider: true, extra: 'EXCLUDED' } },
  };
  send(message);
  send(message);
  f.emit('turn_end', { turnIndex: 0, message });
  await f.commands.get('atel').handler('off', f.ctx);
  send({ role: 'user', content: 'EXCLUDED' });
  send({ ...message, responseId: 'EXCLUDED' });
  const events = f.events();
  assert(!JSON.stringify(events).includes('EXCLUDED'));
  assert.equal(events[0].payload.capturePrompts, true);
  assert.equal(events[0].payload.captureUsage, true);
  const messages = events.filter(e => e.type === 'message_end').map(e => e.payload.message);
  assert.deepEqual(messages.map(m => m.role), ['user', 'user', 'assistant', 'assistant']);
  assert.equal(messages[0].content, 'PROMPT one');
  assert.deepEqual(messages[1].content, [{ type: 'text', text: 'PROMPT two' }, { type: 'text', text: 'line two' }]);
  const id = events[0].session_id;
  const cost = JSON.parse(f.run('--json', 'cost', '--session', id, '--details'));
  assert.equal(cost.records.length, 1);
  assert.equal(cost.records[0].evidence.length, 2);
  assert.equal(cost.records[0].model, 'gpt-4.1-mini');
  assert.equal(cost.records[0].requested_model, 'requested-alias');
  assert.equal(cost.records[0].usage.reasoning, 3);
  assert.equal(JSON.parse(cost.records[0].reported_cost).totalFromProvider, true);
  assert.equal(cost.summary.coverage.priced, 1);
  assert.deepEqual(cost.summary.known_tokens, { input: '100', cache_read: '50', cache_write: '0', output: '10' });
  const summary = JSON.parse(f.run('--json', 'summary', id));
  const report = JSON.parse(f.run('--json', 'report', '--details'));
  assert.deepEqual(summary.usage.summary.known_tokens, cost.summary.known_tokens);
  assert.deepEqual(report.cost.summary.known_tokens, cost.summary.known_tokens);
  assert(!JSON.stringify([cost, summary, report]).includes('PROMPT'));
});

test('Pi prompt and usage controls are independent', async () => {
  for (const key of ['ATEL_PI_PROMPTS', 'ATEL_PI_USAGE']) {
    const f = fixture(key);
    f.run('attach', 'pi');
    const install = await load(join(f.cwd, '.pi/extensions/atel.ts'));
    process.env[key] = '0';
    try { install(f.api); } finally { delete process.env[key]; }
    f.emit('session_start');
    f.emit('message_end', { message: { role: 'user', content: 'test' } });
    f.emit('message_end', { message: { role: 'assistant', model: 'demo', stopReason: 'aborted' } });
    const events = f.events();
    assert.equal(events.length, 2);
    assert.equal(events[1].payload.message.role, key === 'ATEL_PI_PROMPTS' ? 'assistant' : 'user');
    if (key === 'ATEL_PI_PROMPTS') {
      const summary = JSON.parse(f.run('--json', 'summary', events[0].session_id));
      assert.equal(summary.usage.summary.coverage.missing_usage, 1);
      assert(summary.observations.some(o => o.kind === 'interruption'));
    }
  }
});

test('ATEL_PI_TOOLS=0 omits payloads but preserves error and timing metadata', async () => {
  const f = fixture('metadata');
  f.run('attach', 'pi');
  const install = await load(join(f.cwd, '.pi/extensions/atel.ts'));
  process.env.ATEL_PI_TOOLS = '0';
  try { install(f.api); } finally { delete process.env.ATEL_PI_TOOLS; }
  f.emit('session_start');
  f.emit('message_end', { message: { role: 'user', content: 'PRIVATE' } });
  f.emit('message_end', { message: { role: 'assistant', provider: 'PRIVATE', usage: { input: 123 } } });
  const call = { toolCallId: 'meta', toolName: 'read' };
  f.emit('tool_execution_start', { ...call, args: { path: 'PRIVATE' } });
  f.emit('tool_execution_end', { ...call, result: 'PRIVATE', isError: false, durationMs: 0 });
  const events = f.events();
  assert.equal(events[0].payload.toolCapture, 'metadata');
  assert(!JSON.stringify(events).includes('PRIVATE'));
  assert(!('args' in events[1].payload));
  assert(!('result' in events[2].payload));
  const detail = JSON.parse(f.run('--json', 'action', '--input', '--output', events[1].id));
  assert.equal(detail.input, undefined);
  assert.equal(detail.output, undefined);
  assert.equal(detail.tool_error, false);
  assert.equal(detail.reported_duration_ms, 0);
});

test('global Pi discovers ancestors, respects legacy consent, and yields to a trusted local install', async () => {
  const f = fixture('auto');
  f.run('attach', '--global', 'pi');
  const install = await load(join(process.env.PI_CODING_AGENT_DIR, 'extensions/atel-auto.ts'));
  install(f.api);
  f.ctx.cwd = join(f.cwd, 'nested');
  mkdirSync(f.ctx.cwd);
  f.api.appendEntry('telemetry.capture-off.v1', 'auto');
  f.emit('session_start');
  assert.equal(f.events().length, 0);
  await f.commands.get('atel').handler('on', f.ctx);
  f.emit('tool_execution_start', { toolCallId: 'global', toolName: 'read', args: { path: 'sample' } });
  f.emit('tool_execution_end', { toolCallId: 'global', toolName: 'read', result: null, isError: false });
  f.emit('session_shutdown');
  f.run('attach', 'pi');
  f.ctx.cwd = f.cwd;
  f.emit('session_start');
  f.emit('turn_start');
  const events = f.events();
  assert.deepEqual(events.map(e => e.type), ['capture.resumed', 'tool_execution_start', 'tool_execution_end', 'session_shutdown']);
  assert.equal(events[0].payload.toolCapture, 'full');
  assert.deepEqual(events[1].payload.args, { path: 'sample' });
  assert.equal(events[2].payload.result, null);
});

for (const harness of ['pi', 'omp']) {
  test(`${harness} records large results and leaves no named payload on failure`, async () => {
    const f = fixture(`large-${harness}`);
    f.run('attach', harness);
    const install = await load(join(f.cwd, `.${harness}/extensions/atel.ts`));
    const pending = join(f.cwd, 'pending'), scratch = join(f.cwd, 'scratch');
    mkdirSync(pending);
    mkdirSync(scratch);
    const keys = ['ATEL_CAPTURE_STATUS_DIR', 'TMPDIR', 'ATEL_BIN'];
    const saved = keys.map(key => process.env[key]);
    try {
      process.env.ATEL_CAPTURE_STATUS_DIR = pending;
      process.env.TMPDIR = scratch;
      install(f.api);
      f.emit('session_start');
      const text = 'x'.repeat(4 * 1024 * 1024) + '終';
      f.emit('tool_execution_end', { toolName: 'bash', toolCallId: 'large',
        result: { content: [{ type: 'text', text }] }, isError: false });
      const events = JSON.parse(execFileSync(bin, ['--project', f.cwd, '--json', 'events'],
        { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }));
      assert.ok(events.at(-1).payload.result.content[0].text === text);
      assert.deepEqual(readdirSync(pending), []);
      assert.deepEqual(readdirSync(scratch), []);

      // Inspect stdin while the child is alive, before any finally cleanup.
      if (process.platform === 'win32') return;
      const fail = fixture(`failed-${harness}`);
      process.env.ATEL_BIN = join(fail.cwd, 'fail');
      writeFileSync(process.env.ATEL_BIN, `#!/bin/sh
[ -f /dev/stdin ] || exit 21
[ -z "$(ls -A "$TMPDIR")" ] || exit 22
printf 'bad\\033[31m\\ninput' >&2
exit 23
`, { mode: 0o700 });
      install(fail.api);
      assert.throws(() => fail.emit('session_start'), error => {
        assert.match(error.message, /status 23, signal null/);
        assert.ok(error.message.includes('bad\\u001b[31m\\u000ainput'));
        return true;
      });
      assert.equal(readdirSync(pending).length, 1);
      assert.deepEqual(readdirSync(scratch), []);
    } finally {
      keys.forEach((key, i) => {
        if (saved[i] === undefined) delete process.env[key];
        else process.env[key] = saved[i];
      });
    }
  });
}

test('omp preserves subagent identity and keeps failed acknowledgements pending', async () => {
  const f = fixture('omp');
  f.run('attach', 'omp');
  const install = await load(join(f.cwd, '.omp/extensions/atel.ts'));
  const pending = join(root, 'pending');
  mkdirSync(pending);
  process.env.ATEL_CAPTURE_STATUS_DIR = pending;
  process.env.ATEL_SESSION_ID = 'launched';
  install(f.api);
  install(f.api);
  f.emit('message_end', { message: { role: 'assistant', content: 'done' } });
  const [event] = f.events();
  assert.equal(event.session_id, 'launched');
  assert.equal(event.source_session_id, 'omp');
  assert.equal(event.agent_id, 'child');
  assert.equal(event.parent_agent_id, 'parent');
  assert.equal(event.payload.message.content, 'done');
  const call = { toolName: 'bash', toolCallId: 'omp-call' };
  f.emit('tool_execution_start', { ...call, args: { command: 'pwd' } });
  f.emit('tool_execution_end', { ...call, result: { content: [{ type: 'text', text: '/sample' }] }, isError: false });
  const [action] = JSON.parse(f.run('--json', 'actions', '--session', 'launched', '--command', 'pwd'));
  const detail = JSON.parse(f.run('--json', 'action', '--input', '--output', action.id));
  assert.equal(detail.input.command, 'pwd');
  assert.equal(detail.output.text, '/sample');
  assert.equal(detail.tool_error, false);
  assert.deepEqual(readdirSync(pending), []);
  const circular = {};
  circular.self = circular;
  assert.throws(() => f.emit('message_end', { message: circular }), /capture failed/);
  f.emit('turn_end');
  assert.equal(readdirSync(pending).length, 1);
});

function openCodeFixture() {
  let queued = [], wake, done = false, signal, handled = 0, handledWaiters = [];
  const markHandled = () => {
    handled++;
    const waiters = handledWaiters;
    handledWaiters = [];
    for (const resolve of waiters) resolve();
  };
  const stream = {
    subscribe(options) {
      signal = options?.signal;
      signal?.addEventListener('abort', () => { done = true; wake?.(); wake = undefined; }, { once: true });
      return {
        async *[Symbol.asyncIterator]() {
          while (!done) {
            if (queued.length === 0) {
              await new Promise(resolve => { wake = resolve; });
              continue;
            }
            const event = queued.shift();
            yield event;
            markHandled();
          }
        },
      };
    },
    push(event) {
      queued.push(event);
      wake?.();
      wake = undefined;
    },
    async handled(count) {
      while (handled < count) await new Promise(resolve => handledWaiters.push(resolve));
    },
    get signal() { return signal; },
  };
  const handlers = { session: new Map(), tool: new Map() };
  const disposed = [];
  const context = {
    location: { directory: '' },
    session: {
      async hook(name, callback) {
        handlers.session.set(name, callback);
        return { dispose() { disposed.push('session:' + name); } };
      },
    },
    tool: {
      async hook(name, callback) {
        handlers.tool.set(name, callback);
        return { dispose() { disposed.push('tool:' + name); } };
      },
    },
    event: stream,
  };
  return { context, handlers, disposed, stream };
}

test('OpenCode plugin records prompts, tools, model usage and idle as Pi-shaped events', async () => {
  const f = fixture('opencode');
  f.run('attach', 'opencode');
  const install = await load(join(f.cwd, '.opencode/plugins/atel.ts'));
  const mock = openCodeFixture();
  mock.context.location.directory = f.cwd;
  const cleanup = await install.setup(mock.context);
  assert.equal(typeof cleanup, 'function');

  const source = 'opencode-session';
  mock.stream.push({
    type: 'session.created', created: 1000,
    data: { sessionID: source, parentID: 'parent-session', location: { directory: f.cwd } },
  });
  await mock.stream.handled(1);
  mock.handlers.session.get('prompt')({
    sessionID: source, messageID: 'msg-user', prompt: { text: 'run ls' }, delivery: 'steer',
  });
  const args = { command: 'ls -la' };
  const result = { output: { exitCode: 0, output: 'file.txt\n' }, content: [{ type: 'text', text: 'file.txt\n' }] };
  mock.handlers.tool.get('execute.before')({
    tool: 'bash', sessionID: source, agent: 'build', messageID: 'msg-a', id: 'call-1', input: args,
  });
  mock.handlers.tool.get('execute.after')({
    tool: 'bash', sessionID: source, agent: 'build', messageID: 'msg-a', id: 'call-1',
    input: args, status: 'completed', result,
  });
  mock.handlers.tool.get('execute.before')({
    tool: 'read', sessionID: source, agent: 'build', messageID: 'msg-a', id: 'call-2', input: { path: 'missing' },
  });
  mock.handlers.tool.get('execute.after')({
    tool: 'read', sessionID: source, agent: 'build', messageID: 'msg-a', id: 'call-2',
    input: { path: 'missing' }, status: 'error', error: new Error('no such file'),
  });
  mock.stream.push({
    type: 'session.step.started', created: 1500,
    data: { sessionID: source, assistantMessageID: 'assistant-1', agent: 'build',
      model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go', variant: 'default' }, started: 1400 },
  });
  await mock.stream.handled(2);
  mock.stream.push({
    type: 'session.step.ended', created: 2000,
    data: { sessionID: source, assistantMessageID: 'assistant-1', finish: 'tool-calls', cost: 0.0012,
      tokens: { input: 100, output: 20, reasoning: 4, cache: { read: 10, write: 0 } } },
  });
  await mock.stream.handled(3);
  mock.stream.push({ type: 'session.idle', created: 2100, data: { sessionID: source } });
  mock.stream.push({ type: 'session.execution.succeeded', created: 2200, data: { sessionID: source } });
  await mock.stream.handled(5);

  await cleanup();
  assert.equal(mock.stream.signal?.aborted, true);
  assert.deepEqual(mock.disposed.sort(), ['session:prompt', 'tool:execute.after', 'tool:execute.before']);

  const events = f.events();
  assert.deepEqual(events.map(e => e.type), [
    'session_start', 'message_end', 'tool_execution_start', 'tool_execution_end',
    'tool_execution_start', 'tool_execution_end', 'message_end', 'turn_end', 'turn_end',
  ]);
  assert.equal(events[0].harness, 'opencode');
  assert.equal(events[0].source_session_id, source);
  assert.equal(events[0].payload.session_start ?? events[0].payload.type, 'session_start');
  assert.equal(events[0].payload.reason, 'created');
  assert.equal(events[0].payload.parentSessionID, 'parent-session');
  assert.equal(events[0].payload.toolCapture, 'full');
  assert.equal(events[0].payload.capturePrompts, true);
  assert.equal(events[0].payload.captureUsage, true);
  assert.equal(events[1].payload.message.role, 'user');
  assert.deepEqual(events[1].payload.message.content, [{ type: 'text', text: 'run ls' }]);
  assert.equal(typeof events[1].payload.message.timestamp, 'number');
  assert.deepEqual(events[2].payload, {
    type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash', args,
  });
  assert.equal(events[3].payload.toolCallId, 'call-1');
  assert.equal(events[3].payload.isError, false);
  assert.deepEqual(events[3].payload.result, result);
  assert.equal(typeof events[3].payload.durationMs, 'number');
  assert.equal(events[4].payload.toolCallId, 'call-2');
  assert.equal(events[5].payload.isError, true);
  assert.deepEqual(events[5].payload.result, { name: 'Error', message: 'no such file' });
  const assistant = events[6].payload.message;
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.provider, 'opencode-go');
  assert.equal(assistant.model, 'deepseek-v4.1-flash');
  assert.equal(assistant.stopReason, 'toolUse');
  assert.equal(assistant.timestamp, 2000);
  assert.deepEqual(assistant.usage, {
    input: 100, output: 24, cacheRead: 10, cacheWrite: 0, reasoning: 4, totalTokens: 134,
    cost: { total: 0.0012 },
  });
  assert.deepEqual(events[7].payload, { type: 'turn_end' });
  assert.deepEqual(events[8].payload, { type: 'turn_end', reason: 'succeeded' });

  const [action] = JSON.parse(f.run('--json', 'actions', '--command', 'ls -la'));
  assert.equal(action.harness, 'opencode');
  assert.equal(action.state, 'result_observed');
  assert.equal(action.tool_error, false);
  const detail = JSON.parse(f.run('--json', 'action', '--input', '--output', action.id));
  assert.deepEqual(detail.input, args);
  assert.equal(detail.output.text, 'file.txt\n');
  const sessionID = events[0].session_id;
  const cost = JSON.parse(f.run('--json', 'cost', '--session', sessionID, '--details'));
  assert.equal(cost.summary.known_tokens.input, '100');
  assert.equal(cost.summary.known_tokens.output, '24');
  assert.equal(cost.summary.known_tokens.cache_read, '10');
  assert.equal(cost.summary.known_tokens.cache_write, '0');
  assert.equal(cost.records[0].usage.reasoning, 4);
});

test('OpenCode plugin reports recorder failures to stderr without throwing into the host', async () => {
  const f = fixture('opencode-fail');
  f.run('attach', 'opencode');
  const fail = join(f.cwd, 'fail-atel');
  writeFileSync(fail, `#!/bin/sh
printf 'bad\\033[31m\\ninput' >&2
exit 23
`, { mode: 0o700 });
  const install = await load(join(f.cwd, '.opencode/plugins/atel.ts'));
  const mock = openCodeFixture();
  mock.context.location.directory = f.cwd;
  process.env.ATEL_BIN = fail;
  let stderr = '';
  const originalWrite = process.stderr.write;
  process.stderr.write = chunk => { stderr += String(chunk); return true; };
  let cleanup;
  try {
    cleanup = await install.setup(mock.context);
    assert.doesNotThrow(() => mock.handlers.session.get('prompt')({
      sessionID: 'failed-session', prompt: { text: 'SECRET prompt' },
    }));
  } finally {
    if (cleanup) await cleanup();
    process.stderr.write = originalWrite;
    delete process.env.ATEL_BIN;
  }
  assert.match(stderr, /atel: failed to record message_end/);
  assert.match(stderr, /status 23/);
  assert(stderr.includes('bad\\u001b[31m\\u000ainput'));
  assert(!stderr.includes('SECRET'));
  assert(!stderr.includes('\x1b'));
  assert.equal(f.events().length, 0);
});
