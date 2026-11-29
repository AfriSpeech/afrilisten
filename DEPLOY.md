# Deploying AfriListen with Africa TTS on a VPS

AfriListen now runs speech generation through Africa TTS. The browser reads the
page, sends the extracted text to this Node service, and receives a finished
WAV. The service translates the text, converts it to IPA with `africa-g2p`, and
asks an audio.cpp server running the Africa TTS GGUF model to synthesize audio.

## Architecture

```text
browser widget -> Node service (/speak) -> audio.cpp server (/v1/audio/speech)
                         |                         |
                         +-- Google Translate      +-- africa-tts-q8_0.gguf
                         +-- africa-g2p            +-- voices/*.wav
```

The audio.cpp server should stay private to the VPS. Only the Node service
needs to reach it. Browsers never talk to audio.cpp and never receive a speech
API key.

## 1. Set up audio.cpp on the VPS

Install build tools, clone audio.cpp, and build the server:

```bash
sudo apt-get update
sudo apt-get install -y build-essential cmake git wget curl
git clone https://github.com/0xShug0/audio.cpp.git
cd audio.cpp
scripts/build_linux.sh --deployment-build --backend cpu --target audiocpp_server
```

For a CUDA VPS, use `--backend cuda` instead. The binary is written to
`build/linux-cpu-release/bin/audiocpp_server` or
`build/linux-cuda-release/bin/audiocpp_server`.

Download the Africa TTS GGUF model and reference voices:

```bash
sudo mkdir -p /srv/africa-tts/gguf /srv/africa-tts/voices
cd /srv/africa-tts
wget https://huggingface.co/AfriSpeech/africa-tts/resolve/main/gguf/africa-tts-q8_0.gguf -O gguf/africa-tts-q8_0.gguf
for code in twi yor hau swh amh ibo zul xho; do
  wget "https://huggingface.co/AfriSpeech/africa-tts/resolve/main/voices/${code}.wav" -O "voices/${code}.wav"
done
```

Fetch all voice files you intend to offer. `GET /v1/audio/voices` on the
audio.cpp server lists the WAV basenames it can see. The widget only offers
languages whose AfriSpeech code maps to one of those voices; Twi (`aka`) maps
to the `twi` voice by default.

Create `/srv/africa-tts/server.json`:

```json
{
  "host": "127.0.0.1",
  "port": 8080,
  "backend": "cpu",
  "threads": 4,
  "lazy_load": true,
  "max_loaded_models": 1,
  "voice_dir": "/srv/africa-tts/voices",
  "models": [
    {
      "id": "pocket-tts",
      "family": "pocket_tts",
      "path": "/srv/africa-tts/gguf/africa-tts-q8_0.gguf",
      "task": "tts",
      "mode": "offline",
      "default_request_options": { "seed": 123 }
    }
  ]
}
```

Use `"backend": "cuda"` and `"device": 0` if the VPS has an NVIDIA GPU and the
audio.cpp build includes CUDA support.

Start the server:

```bash
/srv/audio.cpp/build/linux-cpu-release/bin/audiocpp_server --config /srv/africa-tts/server.json
```

Check it:

```bash
curl -s http://127.0.0.1:8080/health
curl -s 'http://127.0.0.1:8080/v1/audio/voices?model=pocket-tts'
curl http://127.0.0.1:8080/v1/audio/speech \
  -H 'content-type: application/json' -o /tmp/test.wav \
  -d '{"model":"pocket-tts","input":"akwaaba","voice":"twi"}'
```

See `docs/AUDIO_CPP.md` in the `AfriSpeech/africa-tts` repository for the
quality trade-off: q8 GGUF is much smaller than fp32 PyTorch, but less natural.

## 2. Run the Node service

The service is a small Node HTTP process. Node 20 or newer is required.

```bash
git clone https://github.com/AfriSpeech/afrilisten.git
cd afrilisten
cp .env.example .env
npm install
npm test
npm start
```

Set these in `.env`:

| Variable | Secret | Meaning |
| --- | --- | --- |
| `AFRICA_TTS_BASE_URL` | no | audio.cpp URL, usually `http://127.0.0.1:8080`. |
| `AFRICA_TTS_MODEL` | no | Model id in `server.json`, default `pocket-tts`. |
| `AFRICA_TTS_API_KEY` | yes | Optional bearer token if audio.cpp is behind auth. |
| `AFRICA_TTS_TIMEOUT_MS` | no | Per-chunk synthesis timeout, default `60000`. |
| `AFRICA_TTS_VOICE_MAP` | no | Optional overrides like `aka:twi,yor:yor`. |
| `LISTEN_API_KEY` | yes | The public key the widget sends as `x-listen-key`. |
| `LISTEN_ALLOWED_ORIGINS` | no | Comma-separated origins allowed to call `/speak`. |
| `LISTEN_MAX_CHARS` | no | Maximum page text read, default `1000`. |
| `LISTEN_TTS_CHUNK_CHARS` | no | Synthesis piece size, default `200`. |
| `LISTEN_RATE_*` / `LISTEN_BUDGET_PER_DAY` | no | Request and daily ceilings. |
| `LISTEN_FEEDBACK_DIR` | no | Persistent directory for rating data. |
| `PORT` / `HOST` | no | Node listener, default `8787` / `0.0.0.0`. |

Put TLS and a public HTTPS domain in front of the Node service. Keep audio.cpp
bound to `127.0.0.1` unless it is otherwise protected.

## 3. Verify a deployment

```bash
curl -s https://<host>/languages
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<host>/speak
curl -s -X POST https://<host>/speak \
  -H 'content-type: application/json' -H 'x-listen-key: <key>' \
  -o /tmp/afrilisten.wav \
  -d '{"text":"Akwaaba. Yɛfrɛ me Kofi.","lang":"aka","source":"tw"}'
file /tmp/afrilisten.wav
```

Expected results: `/languages` returns 200, the unauthenticated `/speak` call
returns 401, and the authenticated call writes a mono PCM WAV.

Run a live speech check against a configured VPS:

```bash
AFRICA_TTS_BASE_URL=http://127.0.0.1:8080 AFRICA_TTS_E2E=1 npm run test:e2e
```

## 4. API reference

### `GET /languages`

Public. Returns the supported language list and speech settings:

```json
{
  "languages": [
    {
      "code": "swh",
      "name": "Swahili",
      "google": "sw",
      "countries": ["KE", "TZ"],
      "voice": "swh"
    }
  ],
  "speech": {
    "model": "pocket-tts",
    "maxChars": 1000,
    "chunkChars": 200
  }
}
```

### `POST /speak`

Requires `x-listen-key` when `LISTEN_API_KEY` is set.

```http
POST /speak
x-listen-key: <your-listen-key>
content-type: application/json

{
  "text": "The president addressed the nation today.",
  "lang": "swh",
  "source": "en",
  "voice": "swh"
}
```

Response: `audio/wav` bytes. Headers include `x-africa-tts-voice` and
`x-africa-tts-chunks`.

`POST /token` is retired and returns 410.

### Feedback routes

`POST /feedback`, `GET /feedback`, and `GET /feedback/report` keep working as
before. Feedback is pooled across deployments at
`https://listen.afrispeech.org/feedback`.

## 5. Widget CDN caching & versioning

When embedding via jsDelivr:

```html
<script src="https://cdn.jsdelivr.net/gh/AfriSpeech/afrilisten@main/public/afrilisten.js" defer></script>
```

- jsDelivr pulls `@main` roughly every 12 hours. Purge `public/afrilisten.js`
  and `public/afrispeech/readability.min.js` after a deploy if needed.
- Browsers may cache the script for up to 7 days. Pin to a commit SHA for an
  immediate immutable update.

## 6. Pointing the website at it

The widget accepts `data-endpoint` and `data-key` on its script tag. Configure
those from the site template to point to the Node service.

`data-key` is not a secret: every visitor can read it from the page source. It
is a label for widget traffic. `LISTEN_ALLOWED_ORIGINS` and the rate limits are
what protect the service.

## 7. Development

```bash
npm test                  # offline unit checks
npm run test:e2e          # live Africa TTS check; requires env vars above
```

| File | Purpose |
| --- | --- |
| `src/index.mjs` | Routes: `/languages`, `/speak`, `/feedback`, `/feedback/report`. |
| `src/lib/tts.mjs` | Language-to-voice mapping, audio.cpp requests, WAV concat. |
| `src/lib/translate.mjs` | Google Translate with Thai pivot. |
| `src/lib/ipa.mjs` | `africa-g2p` worker. |
| `src/lib/feedback.mjs` | Records and reports thumbs up/down ratings. |
| `src/lib/auth.mjs` | Shared key and origin allowlist. |
| `src/lib/ratelimit.mjs` | Per-address and shared-budget limits. |
| `src/lib/languages.mjs` | Language catalogue and Africa TTS voice filtering. |
| `public/afrilisten.js` | Browser widget served from jsDelivr. |
