// @aiplug:keep
// Reuse the OpenAI wire format without inheriting every OpenAI capability.
import { OpenAICompatibleTransport } from '../openai-compatible/index.js';
import { makeError } from '../../errors.js';
import type { OpenAICompatibleConfig } from '../openai-compatible/index.js';
import type { ModelInfo, TransportMetadata } from '../../types.js';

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

  override async models(signal?: AbortSignal): Promise<ModelInfo[]> {
    // The catalog mixes chat and image generation with routes AIPlug doesn't implement.
    type Row = { id: string; kunavo?: { endpoint?: string; capabilities?: string[] } };
    const { data } = await this.getJSON<{ data: Row[] }>('/models', signal);
    const models: ModelInfo[] = [];
    for (const { id, kunavo } of data) {
      if (kunavo?.endpoint === 'image') {
        models.push({ id, transport: 'kunavo', capabilities: ['images'] });
      } else if (kunavo?.endpoint === 'chat') {
        const hints = Array.isArray(kunavo.capabilities) ? kunavo.capabilities : [];
        const capabilities: ModelInfo['capabilities'] = ['chat'];
        if (hints.includes('streaming')) capabilities.push('streaming');
        if (hints.includes('function')) capabilities.push('tools', 'function-calling');
        if (hints.includes('vision')) capabilities.push('vision');
        models.push({ id, transport: 'kunavo', capabilities });
      }
    }
    return models;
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
