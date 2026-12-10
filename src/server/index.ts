/**
 * AIPlug HTTP server.
 *
 * Exposes an OpenAI-compatible API on `127.0.0.1:3711` by default so any
 * OpenAI client SDK can point at it without changes. The active transport
 * (from the global config) serves the actual upstream call.
 *
 * Endpoints:
 *   POST /v1/chat/completions   (OpenAI Chat Completions; SSE when stream=true)
 *   POST /v1/responses          (alias for /v1/chat/completions)
 *   POST /v1/embeddings
 *   POST /v1/images/generations
 *   POST /v1/audio/speech
 *   POST /v1/audio/transcriptions
 *   GET  /v1/models
 *   GET  /healthz
 *   GET  /v1/providers          (provider list — for host UIs)
 *   GET  /v1/providers/:slug    (single provider config schema)
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { loadTransport } from '../registry.js';
import { readGlobal } from '../cli/commands/transport-shared.js';
import { makeError } from '../errors.js';
import {
  configSchema,
  describeProvider,
  listProviders,
  searchProviders,
} from '../introspect.js';
import type { AiplugConfig, ChatRequest, ImageRequest, AudioRequest, TranscriptionRequest, EmbeddingsRequest } from '../types.js';
import type { Transport } from '../transport.js';

export interface ServeOptions {
  port: number;
  host: string;
  /** Print the actual bound port to stdout (used with --port=0 for ephemeral). */
  printPort?: boolean;
  /** Maximum request body size in bytes (default: 10 MiB JSON, 25 MiB multipart). */
  maxBodyBytes?: number;
  /** Allow cross-origin browser requests from non-loopback Origins (default: false). */
  allowExternalOrigins?: boolean;
}

interface ServerContext {
  transport: Transport;
  transportName: string;
  /** Default model from the active global-config entry, used when a request omits `model`. */
  defaultModel?: string;
}

async function loadActive(): Promise<ServerContext> {
  const cfg = readGlobal();
  const active = cfg.active;
  if (!active || !cfg.transports[active]) {
    throw makeError({
      code: 'INVALID_CONFIGURATION',
      transport: 'unknown',
      message: 'No active transport configured. Run `aiplug transport add <name>` then `aiplug transport use <name>`.',
    });
  }
  const entry = cfg.transports[active]!;
  const instanceConfig: AiplugConfig = {
    transport: active,
    ...(entry.apiKey !== undefined ? { apiKey: entry.apiKey } : {}),
    ...(entry.baseURL !== undefined ? { baseURL: entry.baseURL } : {}),
    ...(entry.model !== undefined ? { model: entry.model } : {}),
    ...(entry.headers !== undefined ? { headers: entry.headers } : {}),
  };
  const { transport } = await loadTransport(active, instanceConfig);
  const ctx: ServerContext = { transport, transportName: active };
  if (entry.model !== undefined) ctx.defaultModel = entry.model;
  return ctx;
}

/* ---------------------------------------------------------------------------
 * Request body reading
 * ------------------------------------------------------------------------- */

const DEFAULT_MAX_JSON_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_MULTIPART_BYTES = 25 * 1024 * 1024;

class BodyTooLargeError extends Error {
  public readonly status = 413;
  public readonly code = 'payload_too_large';
  constructor(limit: number) {
    super(`Request body exceeds maximum allowed size (${limit} bytes)`);
  }
}

async function readBodyBuffer(req: IncomingMessage, maxBytes = DEFAULT_MAX_JSON_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      req.destroy();
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

async function readBody(req: IncomingMessage, maxBytes = DEFAULT_MAX_JSON_BYTES): Promise<string> {
  const buf = await readBodyBuffer(req, maxBytes);
  return buf.toString('utf-8');
}

export function isLoopbackOriginAllowed(origin: string | undefined, allowExternal = false): boolean {
  if (!origin || allowExternal) return true;
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function isLoopbackHostAllowed(hostHeader: string | undefined, allowExternal = false): boolean {
  if (allowExternal) return true;
  if (!hostHeader) return false;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function sendJSON(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text, 'utf-8'),
  });
  res.end(text);
}

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJSON(res, status, { error: { type: code, code, message, param: null } });
}

/* ---------------------------------------------------------------------------
 * OpenAI-compatible routes
 * ------------------------------------------------------------------------- */

async function handleChatCompletions(ctx: ServerContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: Record<string, unknown>;
  try {
    const raw = await readBody(req);
    body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(res, 413, err.code, err.message);
      return;
    }
    sendError(res, 400, 'invalid_request_error', 'invalid JSON body');
    return;
  }
  // Fall back to the active transport's configured model; never to a URL.
  const model = typeof body['model'] === 'string' ? body['model'] : ctx.defaultModel ?? '';
  const stream = body['stream'] === true;
  const chatReq: ChatRequest = (() => {
    const r: ChatRequest = {
      model,
      messages: Array.isArray(body['messages'])
        ? (body['messages'] as ChatRequest['messages'])
        : [],
    };
    if (Array.isArray(body['tools'])) {
      const tools = body['tools'] as ChatRequest['tools'];
      if (tools !== undefined) r.tools = tools;
    }
    if (body['tool_choice'] !== undefined) {
      const tc = body['tool_choice'] as ChatRequest['toolChoice'];
      if (tc !== undefined) r.toolChoice = tc;
    }
    if (body['temperature'] !== undefined || body['max_tokens'] !== undefined) {
      const sampling: NonNullable<ChatRequest['sampling']> = {};
      if (body['temperature'] !== undefined) sampling.temperature = Number(body['temperature']);
      if (body['max_tokens'] !== undefined) sampling.maxTokens = Number(body['max_tokens']);
      r.sampling = sampling;
    }
    return r;
  })();

  if (stream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const ac = new AbortController();
    req.on('close', () => ac.abort());
    try {
      for await (const chunk of ctx.transport.stream(chatReq, ac.signal)) {
        if (chunk.type === 'text-delta') {
          const data = {
            id: `aiplug-${Date.now()}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta: { content: chunk.delta }, finish_reason: null }],
          };
          res.write(`data: ${JSON.stringify(data)}\n\n`);
        } else if (chunk.type === 'tool-call') {
          const data = {
            id: `aiplug-${Date.now()}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{
              index: 0,
              delta: {
                tool_calls: [{
                  index: 0,
                  id: chunk.toolCall.id,
                  type: 'function',
                  function: { name: chunk.toolCall.name, arguments: chunk.toolCall.rawArguments ?? JSON.stringify(chunk.toolCall.arguments) },
                }],
              },
              finish_reason: null,
            }],
          };
          res.write(`data: ${JSON.stringify(data)}\n\n`);
        } else if (chunk.type === 'usage') {
          const data = {
            id: `aiplug-${Date.now()}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta: {}, finish_reason: null }],
            ...(chunk.usage ? { usage: chunk.usage } : {}),
          };
          res.write(`data: ${JSON.stringify(data)}\n\n`);
        } else if (chunk.type === 'finish') {
          const data = {
            id: `aiplug-${Date.now()}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta: {}, finish_reason: chunk.reason }],
          };
          res.write(`data: ${JSON.stringify(data)}\n\n`);
        }
      }
      res.write('data: [DONE]\n\n');
      res.end();
    } catch (err) {
      const e = err as { code?: string; message?: string; status?: number };
      const data = {
        error: {
          type: e.code ?? 'internal_error',
          code: e.code ?? 'INTERNAL_ERROR',
          message: e.message ?? 'stream failed',
          param: null,
        },
      };
      try {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
        res.end();
      } catch {
        /* noop */
      }
    }
    return;
  }

  try {
    const resp = await ctx.transport.chat(chatReq);
    // Wrap into OpenAI ChatCompletion shape.
    sendJSON(res, 200, {
      id: resp.id ?? `aiplug-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: resp.model,
      choices: [{
        index: 0,
        message: {
          role: resp.message.role,
          content: resp.message.content,
          ...(resp.message.toolCalls ? { tool_calls: resp.message.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.rawArguments ?? JSON.stringify(tc.arguments) },
          })) } : {}),
        },
        finish_reason: resp.finishReason ?? 'stop',
      }],
      ...(resp.usage ? { usage: resp.usage } : {}),
    });
  } catch (err) {
    const e = err as { code?: string; message?: string; status?: number };
    sendError(res, e.status ?? 500, e.code ?? 'internal_error', e.message ?? 'chat failed');
  }
}

async function handleEmbeddings(ctx: ServerContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: Record<string, unknown>;
  try {
    const raw = await readBody(req);
    body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(res, 413, err.code, err.message);
      return;
    }
    sendError(res, 400, 'invalid_request_error', 'invalid JSON body');
    return;
  }
  const model = typeof body['model'] === 'string' ? body['model'] : '';
  const input = body['input'] as string | string[] | undefined;
  if (typeof model !== 'string' || input === undefined) {
    sendError(res, 400, 'invalid_request_error', 'embeddings requires model + input');
    return;
  }
  const embReq: EmbeddingsRequest = { model, input };
  try {
    const data = await ctx.transport.embeddings(embReq);
    sendJSON(res, 200, {
      object: 'list',
      data: data.embeddings.map((e) => ({ object: 'embedding', embedding: e.vector, index: e.index })),
      model: data.model,
      ...(data.usage ? { usage: data.usage } : {}),
    });
  } catch (err) {
    const e = err as { code?: string; message?: string; status?: number };
    sendError(res, e.status ?? 500, e.code ?? 'internal_error', e.message ?? 'embeddings failed');
  }
}

async function handleImages(ctx: ServerContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: Record<string, unknown>;
  try {
    const raw = await readBody(req);
    body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(res, 413, err.code, err.message);
      return;
    }
    sendError(res, 400, 'invalid_request_error', 'invalid JSON body');
    return;
  }
  const model = typeof body['model'] === 'string' ? body['model'] : '';
  const prompt = typeof body['prompt'] === 'string' ? body['prompt'] : '';
  if (!model || !prompt) {
    sendError(res, 400, 'invalid_request_error', 'images/generations requires model + prompt');
    return;
  }
  const imgReq: ImageRequest = {
    model,
    prompt,
    ...(typeof body['n'] === 'number' ? { n: body['n'] } : {}),
    ...(typeof body['size'] === 'string' ? { size: body['size'] } : {}),
  };
  try {
    const data = await ctx.transport.images(imgReq);
    const items: Array<{ b64_json?: string; url?: string }> = [];
    for (const b64 of data.base64 ?? []) items.push({ b64_json: b64 });
    for (const u of data.urls ?? []) items.push({ url: u });
    sendJSON(res, 200, {
      created: Math.floor(Date.now() / 1000),
      data: items,
    });
  } catch (err) {
    const e = err as { code?: string; message?: string; status?: number };
    sendError(res, e.status ?? 500, e.code ?? 'internal_error', e.message ?? 'images failed');
  }
}

async function handleAudioSpeech(ctx: ServerContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: Record<string, unknown>;
  try {
    const raw = await readBody(req);
    body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(res, 413, err.code, err.message);
      return;
    }
    sendError(res, 400, 'invalid_request_error', 'invalid JSON body');
    return;
  }
  const model = typeof body['model'] === 'string' ? body['model'] : '';
  const input = typeof body['input'] === 'string' ? body['input'] : '';
  if (!model || !input) {
    sendError(res, 400, 'invalid_request_error', 'audio/speech requires model + input');
    return;
  }
  const audioReq: AudioRequest = {
    model,
    input,
    ...(typeof body['voice'] === 'string' ? { voice: body['voice'] } : {}),
    ...(typeof body['response_format'] === 'string' ? { format: body['response_format'] } : {}),
    ...(typeof body['speed'] === 'number' ? { speed: body['speed'] } : {}),
  };
  try {
    const data = await ctx.transport.audio(audioReq);
    res.writeHead(200, {
      'content-type': data.mimeType ?? 'audio/mpeg',
      'content-length': data.audio.byteLength,
    });
    res.end(Buffer.from(data.audio));
  } catch (err) {
    const e = err as { code?: string; message?: string; status?: number };
    sendError(res, e.status ?? 500, e.code ?? 'internal_error', e.message ?? 'audio/speech failed');
  }
}

async function handleAudioTranscriptions(ctx: ServerContext, req: IncomingMessage, res: ServerResponse, maxBytes = DEFAULT_MAX_MULTIPART_BYTES): Promise<void> {
  // Lossless binary multipart parser for `file` and `model` fields (never decodes audio bytes as UTF-8).
  const ctype = req.headers['content-type'] ?? '';
  const match = /boundary=(?:"([^"]+)"|([^;]+))/.exec(ctype);
  const boundaryToken = (match?.[1] ?? match?.[2] ?? '').trim();
  if (!boundaryToken) {
    sendError(res, 400, 'invalid_request_error', 'multipart/form-data required');
    return;
  }

  let rawBuf: Buffer;
  try {
    rawBuf = await readBodyBuffer(req, maxBytes);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(res, 413, err.code, err.message);
      return;
    }
    sendError(res, 400, 'invalid_request_error', 'failed to read multipart body');
    return;
  }

  const boundaryBuf = Buffer.from(`--${boundaryToken}`, 'utf-8');
  const headerSep = Buffer.from('\r\n\r\n', 'utf-8');
  let model = '';
  let audio: Uint8Array | null = null;
  let filename = 'audio.mp3';

  let pos = rawBuf.indexOf(boundaryBuf);
  while (pos !== -1) {
    const partStart = pos + boundaryBuf.length;
    if (rawBuf[partStart] === 45 && rawBuf[partStart + 1] === 45) break; // `--boundary--`
    const nextPos = rawBuf.indexOf(boundaryBuf, partStart);
    if (nextPos === -1) break;

    const headerEnd = rawBuf.indexOf(headerSep, partStart);
    if (headerEnd !== -1 && headerEnd < nextPos) {
      const headerText = rawBuf.subarray(partStart, headerEnd).toString('utf-8');
      let contentEnd = nextPos;
      if (rawBuf[contentEnd - 2] === 13 && rawBuf[contentEnd - 1] === 10) {
        contentEnd -= 2;
      }
      const contentSlice = rawBuf.subarray(headerEnd + 4, contentEnd);
      const nameMatch = /name="([^"]+)"/.exec(headerText);
      if (nameMatch) {
        const fieldName = nameMatch[1];
        if (fieldName === 'model') {
          model = contentSlice.toString('utf-8').trim();
        } else if (fieldName === 'file') {
          audio = new Uint8Array(contentSlice.buffer, contentSlice.byteOffset, contentSlice.byteLength);
          const filenameMatch = /filename="([^"]+)"/.exec(headerText);
          if (filenameMatch && filenameMatch[1]) {
            // Strip directory components from uploaded filename
            filename = filenameMatch[1].replace(/^.*[/\\]/, '') || 'audio.mp3';
          }
        }
      }
    }
    pos = nextPos;
  }
  if (!model || !audio) {
    sendError(res, 400, 'invalid_request_error', 'transcriptions requires model + file');
    return;
  }
  const txReq: TranscriptionRequest = { model, audio, filename };
  try {
    const data = await ctx.transport.transcription(txReq);
    sendJSON(res, 200, { text: data.text, ...(data.language !== undefined ? { language: data.language } : {}) });
  } catch (err) {
    const e = err as { code?: string; message?: string; status?: number };
    sendError(res, e.status ?? 500, e.code ?? 'internal_error', e.message ?? 'transcription failed');
  }
}

async function handleModels(ctx: ServerContext, res: ServerResponse): Promise<void> {
  try {
    const models = await ctx.transport.models();
    sendJSON(res, 200, {
      object: 'list',
      data: models.map((m) => ({ id: m.id, object: 'model', created: 0, owned_by: m.transport })),
    });
  } catch (err) {
    const e = err as { code?: string; message?: string; status?: number };
    sendError(res, e.status ?? 500, e.code ?? 'internal_error', e.message ?? 'list models failed');
  }
}

/* ---------------------------------------------------------------------------
 * Server bootstrap
 * ------------------------------------------------------------------------- */

/**
 * Start the OpenAI-compatible HTTP server. Resolves to the underlying
 * `http.Server` once it's listening, so callers (especially tests) can
 * shut it down deterministically. SIGINT/SIGTERM still trigger graceful
 * shutdown if no caller owns the handle.
 */
export async function startServer(opts: ServeOptions): Promise<import('node:http').Server> {
  const ctx = await loadActive();

  const server = createServer(async (req, res) => {
    try {
      const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
      if (!isLoopbackHostAllowed(hostHeader, opts.allowExternalOrigins === true)) {
        sendError(res, 403, 'host_not_allowed', 'Non-loopback Host header blocked (DNS rebinding protection)');
        return;
      }

      const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      if (!isLoopbackOriginAllowed(originHeader, opts.allowExternalOrigins === true)) {
        sendError(res, 403, 'origin_not_allowed', 'Cross-origin requests from external websites are blocked');
        return;
      }

      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const pathname = url.pathname;

      if (pathname === '/healthz' && req.method === 'GET') {
        sendJSON(res, 200, { ok: true, transport: ctx.transportName });
        return;
      }

      if (req.method !== 'POST') {
        if (pathname === '/v1/models' && req.method === 'GET') return handleModels(ctx, res);
        if (pathname === '/v1/providers' && req.method === 'GET') {
          sendJSON(res, 200, { providers: listProviders() });
          return;
        }
        if (pathname === '/v1/detect' && req.method === 'GET') {
          // Auto-detect providers and local runtimes. Time-bound scan
          // (~1s per probe); safe to call from any UI surface.
          const { detect } = await import('../detect.js');
          sendJSON(res, 200, await detect());
          return;
        }
        if (pathname === '/v1/providers/search' && req.method === 'GET') {
          const q = url.searchParams.get('q') ?? '';
          const searchOpts: import('../introspect.js').SearchProvidersOptions = {};
          const cat = url.searchParams.get('category');
          if (cat) searchOpts.category = cat;
          const cap = url.searchParams.get('capability') as any;
          if (cap) searchOpts.capability = cap;
          const lim = url.searchParams.get('limit');
          if (lim) searchOpts.limit = Number(lim);
          sendJSON(res, 200, {
            providers: searchProviders(q, searchOpts),
          });
          return;
        }
        if (pathname?.startsWith('/v1/providers/') && pathname.endsWith('/models') && req.method === 'GET') {
          const slug = decodeURIComponent(pathname.slice('/v1/providers/'.length, -('/models'.length)));
          try {
            const authHeader = req.headers['authorization'];
            let apiKey: string | undefined;
            if (authHeader && authHeader.startsWith('Bearer ')) {
              apiKey = authHeader.slice(7).trim();
            }
            const { AIPlug } = await import('../client.js');
            const models = await AIPlug.getDynamicModels(slug, apiKey);
            sendJSON(res, 200, {
              object: 'list',
              provider: slug,
              data: models.map((m) => ({ id: m.id, object: 'model', owned_by: slug })),
            });
          } catch {
            try {
              const desc = describeProvider(slug);
              sendJSON(res, 200, {
                object: 'list',
                provider: slug,
                data: desc.popularModels.map((id) => ({ id, object: 'model', owned_by: slug })),
                fallback: true,
              });
            } catch (err) {
              const e = err as { code?: string; message?: string; status?: number };
              sendError(res, e.status ?? 404, e.code ?? 'not_found', e.message ?? 'unknown provider');
            }
          }
          return;
        }
        if (pathname?.startsWith('/v1/providers/') && req.method === 'GET') {
          const slug = decodeURIComponent(pathname.slice('/v1/providers/'.length));
          try {
            sendJSON(res, 200, {
              descriptor: describeProvider(slug),
              config: configSchema(slug),
            });
          } catch (err) {
            const e = err as { code?: string; message?: string; status?: number };
            sendError(res, e.status ?? 404, e.code ?? 'not_found', e.message ?? 'unknown provider');
          }
          return;
        }
        sendError(res, 405, 'method_not_allowed', `Method ${req.method} not allowed`);
        return;
      }

      if (pathname === '/v1/chat/completions' || pathname === '/v1/responses') {
        await handleChatCompletions(ctx, req, res);
        return;
      }
      if (pathname === '/v1/embeddings') {
        await handleEmbeddings(ctx, req, res);
        return;
      }
      if (pathname === '/v1/images/generations') {
        await handleImages(ctx, req, res);
        return;
      }
      if (pathname === '/v1/audio/speech') {
        await handleAudioSpeech(ctx, req, res);
        return;
      }
      if (pathname === '/v1/audio/transcriptions') {
        await handleAudioTranscriptions(ctx, req, res, opts.maxBodyBytes ?? DEFAULT_MAX_MULTIPART_BYTES);
        return;
      }
      sendError(res, 404, 'not_found', `No route for ${pathname}`);
    } catch (err) {
      const e = err as { code?: string; message?: string; status?: number };
      sendError(res, e.status ?? 500, e.code ?? 'internal_error', e.message ?? 'internal error');
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : opts.port;
  const banner = `aiplug server listening on http://${opts.host}:${boundPort} (transport: ${ctx.transportName})\n`;
  process.stdout.write(banner);
  if (opts.printPort) {
    process.stdout.write(`PORT=${boundPort}\n`);
  }

  // Graceful shutdown with listener cleanup on server.close().
  const shutdown = (): void => {
    process.stdout.write('\nShutting down...\n');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  server.once('close', () => {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
  });

  return server;
}