import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AIPlug, type StreamChunk } from '../index.js';

const usage = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 };
const mapped = { type: 'usage', usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 } };
const end = { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] };
const finish = { type: 'finish', reason: 'length' };

function openStream(t: TestContext, ...frames: unknown[]) {
  const failure = frames.at(-1) instanceof Error ? frames.pop() : undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.openai.com/v1/chat/completions');
    const body = JSON.parse(String(init.body));
    assert.equal(body.stream, true);
    assert.equal(body.stream_options.include_usage, true);
    return new Response(new ReadableStream({
      start(controller) {
        for (const frame of frames) {
          if (frame instanceof Uint8Array) {
            controller.enqueue(frame);
            continue;
          }
          const payload = frame === '[DONE]' ? frame : JSON.stringify(frame);
          controller.enqueue(new TextEncoder().encode(`data: ${payload}\n\n`));
        }
        if (!failure) controller.close();
      },
      pull(controller) {
        controller.error(failure);
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  });
  const client = new AIPlug({ transport: 'openai', model: 'fixture', apiKey: 'test-only' });
  return client.stream({ model: 'fixture', messages: [{ role: 'user', content: 'hi' }] });
}

async function replay(t: TestContext, ...frames: unknown[]): Promise<StreamChunk[]> {
  const events: StreamChunk[] = [];
  for await (const event of openStream(t, ...frames)) {
    events.push(event);
  }
  return events;
}

test('OpenAI emits the final empty-choices usage frame before finish', async (t) => {
  const text = { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] };
  assert.deepEqual(await replay(t, text, end, { choices: [], usage }, '[DONE]'), [
    { type: 'text-delta', delta: 'ok' }, mapped, finish,
  ]);
});

test('OpenAI tolerates socket loss only after a complete choice', async (t) => {
  const cause = Object.assign(new Error('peer closed'), { code: 'UND_ERR_SOCKET' });
  const lost = new TypeError('terminated', { cause });
  assert.deepEqual(await replay(t, end, lost), [finish]);
  await assert.rejects(replay(t, lost), /terminated/);
  const partial = new TextEncoder().encode('data: {"usage":');
  await assert.rejects(replay(t, end, partial, lost), /terminated/);
  const pending = new TextEncoder().encode('data: {"usage":\n');
  await assert.rejects(replay(t, end, pending, lost), /terminated/);
  await assert.rejects(replay(t, end, new TypeError('decode failed')), /decode failed/);
});

test('OpenAI emits usage carried on the terminal choice', async (t) => {
  assert.deepEqual(await replay(t, { ...end, usage }, '[DONE]'), [mapped, finish]);
});

test('OpenAI preserves the finish reason without usage at [DONE] or EOF', async (t) => {
  assert.deepEqual(await replay(t, end, '[DONE]'), [finish]);
  assert.deepEqual(await replay(t, end), [finish]);
});

test('OpenAI surfaces explicit stream errors even after a choice finishes', async (t) => {
  const failed = { error: { type: 'upstream_error', code: 'upstream_disconnect' } };
  await assert.rejects(replay(t, failed, '[DONE]'), { code: 'STREAM_ERROR' });
  await assert.rejects(replay(t, end, failed, '[DONE]'), { code: 'STREAM_ERROR' });
});

test('OpenAI rejects a choice error before finalizing an incomplete tool call', async (t) => {
  const error = { code: 503, message: 'provider unavailable' };
  const tool = { index: 0, id: 'call', function: { name: 'demo', arguments: '{"x":' } };
  const partial = { choices: [{ index: 0, delta: { tool_calls: [tool] } }] };
  const failed = { choices: [{ index: 0, delta: {}, finish_reason: 'error', error }] };
  const events: StreamChunk[] = [];
  await assert.rejects(async () => {
    for await (const event of openStream(t, partial, failed, '[DONE]')) events.push(event);
  }, { code: 'STREAM_ERROR' });
  assert.deepEqual(events.map((event) => event.type), ['tool-call-delta']);
});

test('OpenAI checks the selected choice for errors while awaiting optional usage', async (t) => {
  const error = { code: 503, message: 'provider unavailable' };
  const failed = { choices: [{ index: 0, finish_reason: 'error', error }] };
  await assert.rejects(replay(t, end, failed, '[DONE]'), { code: 'STREAM_ERROR' });
  await assert.rejects(replay(t, failed, '[DONE]'), { code: 'STREAM_ERROR' });
  const ok = { choices: [{ ...end.choices[0], error: null }, { index: 1, error }] };
  assert.deepEqual(await replay(t, ok, { choices: [], usage }, '[DONE]'), [mapped, finish]);
});

test('OpenAI joins data lines for a single usage event across reads', async (t) => {
  const start = new TextEncoder().encode('data: {"choices":[],\r\n: ping\r\ndata: "usage":\r');
  const rest = new TextEncoder().encode(`\ndata: ${JSON.stringify(usage)}}\r\n\r\n`);
  assert.deepEqual(await replay(t, end, start, rest, '[DONE]'), [mapped, finish]);
});

test('OpenAI rejects a multiline error instead of completing a partial tool call', async (t) => {
  const tool = { index: 0, id: 'call', function: { name: 'demo', arguments: '{"x":' } };
  const partial = { choices: [{ index: 0, delta: { tool_calls: [tool] } }] };
  const error = new TextEncoder().encode('data: {"error":\ndata: {"code":"failed"}}\n\n');
  await assert.rejects(replay(t, partial, error, '[DONE]'), { code: 'STREAM_ERROR' });
});

test('OpenAI recovers after invalid data even if the next event lacks a separator', async (t) => {
  const encode = (s: string) => new TextEncoder().encode(s);
  const error = 'data: {"error":{"code":"failed"}}\n\n';
  await assert.rejects(replay(t, encode('data: !\n\n' + error), '[DONE]'), { code: 'STREAM_ERROR' });
  await assert.rejects(replay(t, encode('data: {\n' + error), '[DONE]'), { code: 'STREAM_ERROR' });
  const next = encode(`data: {\ndata: ${JSON.stringify({ choices: [], usage })}\n\n`);
  assert.deepEqual(await replay(t, end, next, '[DONE]'), [mapped, finish]);
});

test('OpenAI bounds an unterminated multiline event', async (t) => {
  const oversized = new TextEncoder().encode('data: {\ndata: ' + 'x'.repeat(1_048_576) + '\n');
  await assert.rejects(replay(t, end, oversized, '[DONE]'), { code: 'STREAM_ERROR' });
});
