import test from 'node:test';
import assert from 'node:assert/strict';
import { redactString, normalizeSSE } from '../index.js';
import { isLoopbackOriginAllowed } from '../server/index.js';

test('redactString scrubs Gemini, Groq, HuggingFace, Perplexity, Replicate, Fireworks, and AWS keys', () => {
  const sample = [
    'gemini=AIzaSyDaGmWKa4JsXZ-fakeKey0123456789abcd',
    'groq=gsk_0123456789abcdefghijklmno',
    'hf=hf_0123456789abcdefghijklmno',
    'pplx=pplx-0123456789abcdefghijklmno',
    'rep=r8_0123456789abcdefghijklmno',
    'fw=fw_0123456789abcdefghijklmno',
    'aws=AKIAIOSFODNN7EXAMPLE',
  ].join(' ');

  const scrubbed = redactString(sample);
  assert.ok(!scrubbed.includes('AIzaSyDaGmWKa4JsXZ'));
  assert.ok(!scrubbed.includes('gsk_0123456789'));
  assert.ok(!scrubbed.includes('hf_0123456789'));
  assert.ok(!scrubbed.includes('pplx-0123456789'));
  assert.ok(!scrubbed.includes('r8_0123456789'));
  assert.ok(!scrubbed.includes('fw_0123456789'));
  assert.ok(!scrubbed.includes('AKIAIOSFODNN7EXAMPLE'));
});

test('normalizeSSE isolates multi-byte UTF-8 TextDecoder state across concurrent streams', async () => {
  // Split 4-byte emoji 🎉 (F0 9F 8E 89) across two chunks in two concurrent streams
  const makeSplitStream = (label: string) => {
    const prefix = new TextEncoder().encode(`data: {"type":"text-delta","delta":"${label}-`);
    const emoji = new Uint8Array([0xf0, 0x9f, 0x8e, 0x89]);
    const suffix = new TextEncoder().encode('"}\n\ndata: [DONE]\n\n');

    const chunk1 = new Uint8Array(prefix.length + 2);
    chunk1.set(prefix, 0);
    chunk1.set(emoji.subarray(0, 2), prefix.length);

    const chunk2 = new Uint8Array(2 + suffix.length);
    chunk2.set(emoji.subarray(2), 0);
    chunk2.set(suffix, 2);

    let step = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((r) => setTimeout(r, 5));
        if (step === 0) {
          step++;
          controller.enqueue(chunk1);
        } else if (step === 1) {
          step++;
          controller.enqueue(chunk2);
        } else {
          controller.close();
        }
      },
    });
    return new Response(stream, { status: 200 });
  };

  const collect = async (res: Response) => {
    let out = '';
    for await (const chunk of normalizeSSE(res)) {
      if (chunk.type === 'text-delta') out += chunk.delta;
    }
    return out;
  };

  const [a, b] = await Promise.all([
    collect(makeSplitStream('A')),
    collect(makeSplitStream('B')),
  ]);

  assert.equal(a, 'A-🎉');
  assert.equal(b, 'B-🎉');
});

test('isLoopbackOriginAllowed blocks drive-by external website origins unless explicitly allowed', () => {
  assert.equal(isLoopbackOriginAllowed(undefined), true);
  assert.equal(isLoopbackOriginAllowed('http://localhost:3000'), true);
  assert.equal(isLoopbackOriginAllowed('http://127.0.0.1:5173'), true);
  assert.equal(isLoopbackOriginAllowed('http://[::1]:8080'), true);
  assert.equal(isLoopbackOriginAllowed('https://evil.example.com'), false);
  assert.equal(isLoopbackOriginAllowed('https://evil.example.com', true), true);
});
