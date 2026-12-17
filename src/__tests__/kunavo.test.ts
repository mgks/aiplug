import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeProvider } from '../introspect.js';
import { loadTransport } from '../registry.js';

test('Kunavo uses the registered base URL and preserves the unprefixed model ID', async (t) => {
  const model = 'claude-haiku-4-5';
  const info = describeProvider('kunavo');
  assert.equal(info.envVar, 'KUNAVO_API_KEY');
  assert.ok(info.popularModels.includes(model));

  const send = t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    assert.equal(String(input), 'https://api.kunavo.com/v1/chat/completions');
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer mock-key');
    assert.equal(JSON.parse(String(init.body)).model, model);
    return Response.json({
      id: 'mock-chat',
      object: 'chat.completion',
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    });
  });
  const { transport } = await loadTransport('kunavo', {
    transport: 'kunavo',
    apiKey: 'mock-key',
    model,
  });
  const caps = transport.capabilities();
  assert.equal(caps.name, 'kunavo');
  assert.deepEqual(caps.capabilities, info.capabilities);
  assert.ok(caps.capabilities.includes('chat'));
  for (const capability of ['audio-stt', 'audio-tts', 'embeddings', 'json-mode'] as const) {
    assert.ok(!caps.capabilities.includes(capability));
  }
  const reply = await transport.chat({ model, messages: [{ role: 'user', content: 'Hello' }] });
  assert.equal(send.mock.callCount(), 1);
  assert.equal(reply.message.content, 'ok');
});

test('Kunavo lists only supported routes with per-model capabilities', async (t) => {
  const { signal } = new AbortController();
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    assert.equal(String(input), 'https://api.kunavo.com/v1/models');
    assert.equal(init.method, 'GET');
    assert.equal(init.signal, signal);
    return Response.json({ data: [
      { id: 'text', kunavo: { endpoint: 'chat', capabilities: ['streaming', 'function'] } },
      { id: 'video', kunavo: { endpoint: 'video' } },
      { id: 'generate', kunavo: { endpoint: 'image' } },
      { id: 'edit', kunavo: { endpoint: 'image_edit' } },
      { id: 'unclassified' },
      { id: 'basic', kunavo: { endpoint: 'chat' } },
      { id: 'multimodal', kunavo: { endpoint: 'chat', capabilities: ['vision'] } },
    ] });
  });
  const { transport } = await loadTransport('kunavo', { transport: 'kunavo', apiKey: 'mock-key' });
  assert.deepEqual(await transport.models(signal), [
    { id: 'text', transport: 'kunavo', capabilities: ['chat', 'streaming', 'tools', 'function-calling'] },
    { id: 'generate', transport: 'kunavo', capabilities: ['images'] },
    { id: 'basic', transport: 'kunavo', capabilities: ['chat'] },
    { id: 'multimodal', transport: 'kunavo', capabilities: ['chat', 'vision'] },
  ]);
});
