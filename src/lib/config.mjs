function clampInt(name, raw, min, max, fallback) {
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) return fallback;
  const clamped = Math.min(Math.max(value, min), max);
  if (clamped !== value) {
    console.warn(
      `[config] ${name} is ${value}, outside ${min}-${max}. Using ${clamped} instead.`,
    );
  }
  return clamped;
}

function parseVoiceMap(raw) {
  const map = {};
  for (const pair of String(raw || '').split(',')) {
    const pieces = pair.split(':').map((value) => value.trim());
    if (pieces.length === 2 && pieces[0] && pieces[1]) {
      map[pieces[0].toLowerCase()] = pieces[1];
    }
  }
  return map;
}

export const config = {
  ttsBaseUrl: (process.env.AFRICA_TTS_BASE_URL || 'http://127.0.0.1:8080').replace(/\/+$/, ''),
  ttsModel: process.env.AFRICA_TTS_MODEL || 'pocket-tts',
  ttsApiKey: process.env.AFRICA_TTS_API_KEY || '',
  ttsTimeoutMs: clampInt('AFRICA_TTS_TIMEOUT_MS', process.env.AFRICA_TTS_TIMEOUT_MS, 5000, 300000, 60000),
  ttsVoiceMap: parseVoiceMap(process.env.AFRICA_TTS_VOICE_MAP),

  maxChars: clampInt('LISTEN_MAX_CHARS', process.env.LISTEN_MAX_CHARS, 200, 5000, 1000),
  chunkChars: clampInt('LISTEN_TTS_CHUNK_CHARS', process.env.LISTEN_TTS_CHUNK_CHARS, 40, 500, 200),

  allowedLanguages: (process.env.LISTEN_LANGUAGES || '')
    .split(',').map((v) => v.trim()).filter(Boolean),
  allowedCountries: (process.env.LISTEN_COUNTRIES || '')
    .split(',').map((v) => v.trim()).filter(Boolean),

  rateEnabled: process.env.LISTEN_RATE_ENABLED !== '0',
  ratePerMinute: clampInt('LISTEN_RATE_PER_MINUTE', process.env.LISTEN_RATE_PER_MINUTE, 0, 600, 5),
  ratePerDay: clampInt('LISTEN_RATE_PER_DAY', process.env.LISTEN_RATE_PER_DAY, 0, 100000, 100),
  budgetPerDay: clampInt('LISTEN_BUDGET_PER_DAY', process.env.LISTEN_BUDGET_PER_DAY, 0, 1000000, 5000),

  isSharedDefault: process.env.LISTEN_SHARED_DEFAULT === '1',

  apiKey: process.env.LISTEN_API_KEY || '',
  allowedOrigins: (process.env.LISTEN_ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
};
