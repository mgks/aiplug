import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AIPlug, type StreamChunk } from '../index.js';

const usage = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 };
const mapped = { type: 'usage', usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 } };
const end = { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] };
const finish = { type: 'finish', reason: 'length' };

async function replay(t: TestContext, ...frames: unknown[]): Promise<StreamChunk[]> {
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
  const events: StreamChunk[] = [];
  for await (const event of client.stream({ model: 'fixture', messages: [{ role: 'user', content: 'hi' }] })) {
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
