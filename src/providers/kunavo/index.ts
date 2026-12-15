// @aiplug:keep
// Reuse the OpenAI wire format without inheriting every OpenAI capability.
import { OpenAICompatibleTransport } from '../openai-compatible/index.js';
import { makeError } from '../../errors.js';
import type { OpenAICompatibleConfig } from '../openai-compatible/index.js';
import type { TransportMetadata } from '../../types.js';

export interface ProviderConfig extends OpenAICompatibleConfig {}

export class KunavoTransport extends OpenAICompatibleTransport {
  constructor(config: ProviderConfig) {
    if (!config.baseURL) {
      throw makeError({
        code: 'INVALID_CONFIGURATION',
        transport: 'kunavo',
        message: 'Transport "kunavo" requires a baseURL',
      });
    }
    super(config);
  }

  override capabilities(): TransportMetadata {
    return {
      ...super.capabilities(),
      name: 'kunavo',
      defaultBaseURL: DEFAULT_BASE_URL,
      capabilities: ['chat', 'streaming', 'tools', 'function-calling', 'vision', 'images'],
    };
  }
}

/** Canonical default base URL for this provider. */
export const DEFAULT_BASE_URL = 'https://api.kunavo.com/v1';
