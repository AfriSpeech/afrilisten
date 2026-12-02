import { config } from './config.mjs';
import { chunkBySentences } from './chunk.mjs';

const AFRICA_TTS_VOICES = new Set([
  'ada', 'aha', 'ajg', 'amh', 'bas', 'bci', 'bem', 'bin', 'bsq', 'bum',
  'cce', 'cjk', 'daf', 'dga', 'din', 'dua', 'dyu', 'eng', 'ewe', 'ewo',
  'fat', 'fon', 'gaa', 'gur', 'guw', 'gxx', 'hau', 'her', 'ibo', 'iso',
  'kab', 'kam', 'kbp', 'kea', 'kik', 'kin', 'kmb', 'kri', 'kss', 'leh',
  'lin', 'lom', 'lub', 'lue', 'lug', 'lun', 'mer', 'mfe', 'mgh', 'mlg',
  'mos', 'naq', 'nba', 'ndo', 'ngb', 'ngl', 'nnb', 'nse', 'nso', 'nya',
  'nzi', 'pov', 'rng', 'run', 'sag', 'seh', 'sfw', 'shr', 'sna', 'sop',
  'ssw', 'swh', 'tir', 'tiv', 'tll', 'tog', 'toh', 'toi', 'tsc', 'tso',
  'tui', 'tum', 'twi', 'umb', 'urh', 'ven', 'vmw', 'wol', 'xho', 'xpe',
  'yao', 'yor', 'zul',
]);

const AFRICA_TTS_CODE = {
  aka: 'twi',
  twi: 'twi',
  luo: 'luw',
  ktu: 'mkw',
};

/* Africa TTS languages that are experimental: not in model training, but readable
   through africa-g2p and spoken with the nearest trained language's default voice.
   The Africa TTS server resolves the nearest voice from this code itself. */
const AFRICA_TTS_EXPERIMENTAL = new Set([
  'aar', 'ach', 'afr', 'alz', 'arb', 'bam', 'cgg',
  'fuv', 'knc', 'luw', 'mkw', 'nus', 'sus',
]);

export function ttsVoiceForLanguage(lang) {
  const code = String(lang?.code || '').toLowerCase();
  const google = String(lang?.google || '').toLowerCase();
  const override = config.ttsVoiceMap[code] || config.ttsVoiceMap[google];
  if (override) return override;
  const candidate = AFRICA_TTS_CODE[code] || code;
  const supported = AFRICA_TTS_VOICES.has(candidate) || AFRICA_TTS_EXPERIMENTAL.has(candidate);
  return supported ? candidate : null;
}

export function isAfricaTtsLanguage(lang) {
  return Boolean(ttsVoiceForLanguage(lang));
}

export function isExperimentalTtsLanguage(lang) {
  const code = String(lang?.code || '').toLowerCase();
  const candidate = AFRICA_TTS_CODE[code] || code;
  return AFRICA_TTS_EXPERIMENTAL.has(candidate);
}

function parseWav(bytes) {
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Africa TTS returned audio that is not a WAV file');
  }

  let fmt = null;
  let data = null;
  let offset = 12;

  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > bytes.length) break;
    if (id === 'fmt ') fmt = bytes.subarray(start, start + size);
    if (id === 'data') data = bytes.subarray(start, start + size);
    offset = start + size + (size % 2);
  }

  if (!fmt || fmt.length < 16 || !data) {
    throw new Error('Africa TTS returned an incomplete WAV file');
  }

  const format = fmt.readUInt16LE(0);
  const channels = fmt.readUInt16LE(2);
  const sampleRate = fmt.readUInt32LE(4);
  const bitsPerSample = fmt.readUInt16LE(14);
  if (format !== 1 || channels !== 1 || bitsPerSample !== 16) {
    throw new Error('Africa TTS returned WAV that is not mono 16-bit PCM');
  }

  return { data, sampleRate };
}

export function concatWav(buffers) {
  if (!buffers.length) throw new Error('Africa TTS returned no audio');
  const parsed = buffers.map(parseWav);
  const sampleRate = parsed[0].sampleRate;
  if (parsed.some((part) => part.sampleRate !== sampleRate)) {
    throw new Error('Africa TTS returned clips at mixed sample rates');
  }

  const total = parsed.reduce((sum, part) => sum + part.data.length, 0);
  const out = Buffer.alloc(44 + total);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + total, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(total, 40);

  let offset = 44;
  for (const part of parsed) {
    part.data.copy(out, offset);
    offset += part.data.length;
  }
  return out;
}

async function synthesizeChunk(text, voice) {
  const headers = {
    accept: 'audio/wav',
    'content-type': 'application/json',
  };
  if (config.ttsApiKey) headers.authorization = `Bearer ${config.ttsApiKey}`;

  let response;
  try {
    response = await fetch(`${config.ttsBaseUrl}/v1/tts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text, lang: voice, format: 'wav' }),
      signal: AbortSignal.timeout(config.ttsTimeoutMs),
    });
  } catch (error) {
    throw new Error(`Africa TTS could not be reached: ${error.message}`);
  }

  if (!response.ok) {
    const detail = (await response.text()).trim().slice(0, 300);
    throw new Error(`Africa TTS returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  parseWav(bytes);
  return bytes;
}

export async function synthesizeSpeech(text, lang, { chunk = true } = {}) {
  const voice = ttsVoiceForLanguage(lang);
  if (!voice) {
    const error = new Error('Africa TTS has no voice for this language');
    error.code = 'unsupported';
    throw error;
  }

  const clean = String(text || '').trim();
  const chunks = chunk ? chunkBySentences(clean, config.chunkChars) : [clean];
  if (!chunks.length || chunks.some((item) => !item.trim())) {
    throw new Error('Africa TTS was given no speech text');
  }

  const clips = [];
  for (const item of chunks) {
    clips.push(await synthesizeChunk(item, voice));
  }

  return { audio: concatWav(clips), voice, chunks: chunks.length };
}
