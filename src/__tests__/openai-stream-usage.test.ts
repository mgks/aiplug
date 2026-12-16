import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AIPlug, type StreamChunk } from '../index.js';

const usage = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 };
const mapped = { type: 'usage', usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 } };
const end = { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] };
const finish = { type: 'finish', reason: 'length' };

async function replay(t: TestContext, ...frames: unknown[]): Promise<StreamChunk[]> {
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.openai.com/v1/chat/completions');
    const body = JSON.parse(String(init.body));
    assert.equal(body.stream, true);
    assert.equal(body.stream_options.include_usage, true);
    return new Response(new ReadableStream({
      start(controller) {
        for (const frame of frames) {
          const payload = frame === '[DONE]' ? frame : JSON.stringify(frame);
          controller.enqueue(new TextEncoder().encode(`data: ${payload}\n\n`));
        }
        controller.close();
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

test('OpenAI emits usage carried on the terminal choice', async (t) => {
  assert.deepEqual(await replay(t, { ...end, usage }, '[DONE]'), [mapped, finish]);
});

test('OpenAI preserves the finish reason without usage at [DONE] or EOF', async (t) => {
  assert.deepEqual(await replay(t, end, '[DONE]'), [finish]);
  assert.deepEqual(await replay(t, end), [finish]);
});
