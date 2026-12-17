<div align="center">

  <h1>aiplug</h1>

  <p>
    <b>Universal AI provider transport layer and OpenAI-compatible HTTP gateway.</b><br/>
    Unifies 490+ AI providers behind one consistent TypeScript runtime and CLI.
  </p>

  <p>
    <a href="https://www.npmjs.com/package/aiplug"><img src="https://img.shields.io/npm/v/aiplug.svg?style=flat-square&color=CB3837" alt="npm version"></a>
    <a href="https://www.npmjs.com/package/aiplug?activeTab=versions"><img src="https://img.shields.io/npm/dm/aiplug.svg?style=flat-square&color=38bd24" alt="monthly downloads"></a>
    <a href="https://github.com/mgks/aiplug"><img src="https://img.shields.io/github/stars/mgks/aiplug?style=flat-square&logo=github" alt="GitHub stars"></a>
    <a href="https://github.com/mgks/aiplug/blob/main/LICENSE"><img src="https://img.shields.io/github/license/mgks/aiplug.svg?style=flat-square&color=A31F34" alt="MIT licence"></a>
  </p>

  <p><b>
    <a href="https://docs.docmd.io/aiplug/">Documentation</a> &nbsp;•&nbsp;
    <a href="https://www.npmjs.com/package/aiplug">npm</a> &nbsp;•&nbsp;
    <a href="https://github.com/mgks/aiplug/issues">Issues</a>
  </b></p>

</div>

## Install

```bash
npm install aiplug
```

## Quick Start

```bash
npx aiplug init
npx aiplug transport add anthropic
npx aiplug transport use anthropic
npx aiplug serve
```

Point any OpenAI-compatible SDK at `http://localhost:3711/v1` and switch providers without modifying application code:

```ts
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://localhost:3711/v1',
  apiKey: 'local'
});
```

## Capabilities

* **490+ providers, one interface:** Native wire adapters for major APIs plus broad OpenAI-compatible provider coverage.
* **Lightweight TypeScript runtime:** Minimal footprint with predictable streaming, middleware hooks, and explicit fallback control.
* **CLI, REPL, and HTTP gateway:** Manage provider transports, run interactive chats, or serve a local `/v1` gateway from one binary.
* **Offline testing:** Built-in mock transport for deterministic unit tests and CI pipelines.

**[Read the full aiplug documentation →](https://docs.docmd.io/aiplug/)**

## Ecosystem

`aiplug` is an independent library maintained within the [docmd](https://github.com/docmd-io/docmd) ecosystem.

## Licence

MIT Licence. See [LICENSE](https://github.com/mgks/aiplug/blob/main/LICENSE) for details.