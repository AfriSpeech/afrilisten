import assert from 'node:assert/strict';

process.env.AFRICA_TTS_BASE_URL = 'https://tts.test';
process.env.AFRICA_TTS_MODEL = 'pocket-tts';
process.env.LISTEN_TTS_CHUNK_CHARS = '100';

const { ttsVoiceForLanguage, isAfricaTtsLanguage, isExperimentalTtsLanguage, concatWav, synthesizeSpeech } = await import('../src/lib/tts.mjs');

let passed = 0;
const t = async (name, fn) => {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); }
  catch (error) { console.log(`  FAIL ${name}\n       ${error.message}`); process.exitCode = 1; }
};

function wav(samples = 16) {
  const dataLength = samples * 2;
  const out = Buffer.alloc(44 + dataLength);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataLength, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(24000, 24);
  out.writeUInt32LE(48000, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataLength, 40);
  return out;
}

await t('Twi is voiced by the Africa TTS twi preset', () => {
  assert.equal(ttsVoiceForLanguage({ code: 'aka', google: 'ak' }), 'twi');
});

await t('languages without an Africa TTS voice are not offered', () => {
  assert.equal(isAfricaTtsLanguage({ code: 'yor', google: 'yo' }), true);
  assert.equal(isAfricaTtsLanguage({ code: 'som', google: 'so' }), false);
});

await t('Africa TTS experimental languages are offered and marked experimental', () => {
  for (const code of ['aar', 'ach', 'afr', 'alz', 'arb', 'bam', 'cgg', 'fuv', 'knc', 'luw', 'mkw', 'nus', 'sus']) {
    assert.equal(isAfricaTtsLanguage({ code, google: code }), true, `${code} should be offerable`);
    assert.equal(isExperimentalTtsLanguage({ code, google: code }), true, `${code} should be experimental`);
  }
  assert.equal(isExperimentalTtsLanguage({ code: 'yor', google: 'yo' }), false);
});

await t('WAV clips are concatenated into one 16-bit mono WAV', () => {
  const joined = concatWav([wav(4), wav(6)]);
  assert.equal(joined.toString('ascii', 0, 4), 'RIFF');
  assert.equal(joined.readUInt32LE(40), 20);
  assert.equal(joined.length, 64);
});

await t('speech sends each chunk to the Africa TTS server endpoint', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      headers: new Headers({ 'content-type': 'audio/wav' }),
      arrayBuffer: async () => wav(8),
    };
  };

  try {
    const result = await synthesizeSpeech(
      'This is the first sentence that is long enough to split. This is the second sentence that is also long.',
      { code: 'yor', google: 'yo' },
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://tts.test/v1/tts');
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      text: 'This is the first sentence that is long enough to split.',
      lang: 'yor',
      format: 'wav',
    });
    assert.equal(result.voice, 'yor');
    assert.equal(result.audio.toString('ascii', 0, 4), 'RIFF');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await t('direct speech sends the whole text to Africa TTS untouched', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      headers: new Headers({ 'content-type': 'audio/wav' }),
      arrayBuffer: async () => wav(8),
    };
  };

  try {
    await synthesizeSpeech(
      'This is the first sentence. This is the second sentence.',
      { code: 'yor', google: 'yo' },
      { chunk: false },
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      text: 'This is the first sentence. This is the second sentence.',
      lang: 'yor',
      format: 'wav',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

console.log(`\n  ${passed} speech checks passed`);
