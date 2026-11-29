import assert from 'node:assert/strict';
import { synthesizeSpeech } from '../src/lib/tts.mjs';
import { translateViaThai } from '../src/lib/translate.mjs';
import { toIpa } from '../src/lib/ipa.mjs';
import { config } from '../src/lib/config.mjs';

if (!process.env.AFRICA_TTS_BASE_URL || process.env.AFRICA_TTS_E2E !== '1') {
  console.log('  skipped: set AFRICA_TTS_BASE_URL and AFRICA_TTS_E2E=1 to run the live speech check');
  process.exit(0);
}

let passed = 0;
const t = async (name, fn) => {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); }
  catch (error) { console.log(`  FAIL ${name}\n       ${error.message}`); process.exitCode = 1; }
};

console.log(`  model ${config.ttsModel}, endpoint ${config.ttsBaseUrl}\n`);

const trans = await translateViaThai('The weather today is sunny and warm.', 'yo', 'en');
const ipa = await toIpa(trans.text, 'yor');
console.log(`  translation: "${trans.text}" -> IPA: "${ipa}"\n`);

const result = await synthesizeSpeech(ipa, { code: 'yor', google: 'yo' });

await t('Africa TTS produced a real WAV', () => {
  assert.ok(result.audio.length > 44, `only ${result.audio.length} bytes came back`);
  assert.equal(result.audio.toString('ascii', 0, 4), 'RIFF');
  assert.equal(result.audio.toString('ascii', 8, 12), 'WAVE');
  assert.equal(result.voice, 'yor');
});

await t('the WAV is not silent', () => {
  const dataSize = result.audio.readUInt32LE(40);
  let peak = 0;
  for (let i = 44; i < 44 + dataSize - 1; i += 2) {
    const sample = Math.abs(result.audio.readInt16LE(i));
    if (sample > peak) peak = sample;
  }
  assert.ok(peak > 100, `peak sample ${peak}: this looks like silence`);
});

console.log(`\n  ${passed} end-to-end checks passed`);
