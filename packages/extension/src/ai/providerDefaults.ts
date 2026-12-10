export const PROVIDER_IDS = ['anthropic', 'openai', 'google', 'local'] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export interface ProviderInfo {
  readonly id: ProviderId;
  readonly label: string;
  readonly company: string;
  readonly baseUrl: string;
  readonly needsKey: boolean;
  readonly keyHint: string;
}

export const PROVIDERS: Readonly<Record<ProviderId, ProviderInfo>> = {
  anthropic: {
    id: 'anthropic',
    label: 'Claude',
    company: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    needsKey: true,
    keyHint: 'An Anthropic API key, from console.anthropic.com',
  },
  openai: {
    id: 'openai',
    label: 'ChatGPT',
    company: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    needsKey: true,
    keyHint: 'An OpenAI API key, from platform.openai.com',
  },
  google: {
    id: 'google',
    label: 'Gemini',
    company: 'Google',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    needsKey: true,
    keyHint: 'A Gemini API key, from aistudio.google.com',
  },
  local: {
    id: 'local',
    label: 'Local model',
    company: 'your local model server',
    baseUrl: 'http://localhost:11434/v1',
    needsKey: false,
    keyHint: 'A key, only if your local server needs one',
  },
};

export const ANTHROPIC_VERSION = '2023-06-01';
export const MAX_OUTPUT_TOKENS = 8_192;
export const MAX_LISTED_MODELS = 200;
export const MAX_ERROR_CHARS = 300;
export const OPENAI_NON_CHAT =
  /embed|tts|whisper|dall-e|davinci|babbage|moderation|audio|transcribe|image|realtime|search|computer-use/i;
export const LOOPBACK_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];
