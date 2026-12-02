import { checkAuth, corsHeaders } from './lib/auth.mjs';
import { checkFlood, claimBudget } from './lib/ratelimit.mjs';
import { recordFeedback, feedbackReport, renderFeedbackPage } from './lib/feedback.mjs';
import { languageCatalogue, findSpeechLanguage, scopedLanguages, OFFERED_LANGUAGES, defaultForLocale } from './lib/languages.mjs';
import { translateViaThai, clipToLimit } from './lib/translate.mjs';
import { toIpa } from './lib/ipa.mjs';
import { isAfricaTtsLanguage, synthesizeSpeech } from './lib/tts.mjs';
import { config } from './lib/config.mjs';

const USAGE_NOTICE = config.isSharedDefault ? {
  status: 'shared-default',
  message:
    'This is AfriListen\'s own reference deployment, and the widget talks to it by default '
    + 'when a page sets no data-endpoint. It is deliberately a shared public service: the '
    + 'Africa TTS capacity behind it is shared across every site using the default, unvetted '
    + 'per site, so heavy or important traffic should not depend on it being there. Page text '
    + 'is sent here only to translate, phonemise and synthesise it; the browser receives the '
    + 'finished WAV and never needs a speech API key.',
  production:
    'Deploy your own instance with your own Africa TTS server, as DEPLOY.md sets out, and set '
    + 'data-endpoint/data-key on the script tag to point the widget at it instead of this '
    + 'shared default.',
} : {
  status: 'self-hosted',
  message:
    'This endpoint is not a shared public service. It belongs to whoever deployed this '
    + 'code, runs on their own Africa TTS server and limits, and spends their own capacity. '
    + 'Page text is sent here to be translated, phonemised and synthesised; the browser '
    + 'receives the finished WAV.',
  production:
    'Deploy your own instance with your own Africa TTS server, as DEPLOY.md sets out, and '
    + 'point the widget at it. Keep any server-side keys server-side: a key placed in '
    + 'browser code is readable by anyone who loads the page.',
};

export function describe(error) {
  const message = String(error?.message ?? error ?? '');
  if (error?.code === 'unsupported' || /no voice for this language/i.test(message)) {
    return 'This language is not available on this speech server.';
  }
  if (/could not be reached|timeout|timed out|fetch failed|socket hang up/i.test(message)) {
    return 'The speech service is busy just now. Please try again in a moment.';
  }
  return 'The speech service could not produce audio just now. Please try again in a moment.';
}

function limitResponse(limit, cors) {
  return Response.json(
    { error: limit.error },
    {
      status: limit.status,
      headers: {
        ...cors,
        'retry-after': String(limit.retryAfter ?? 60),
        'x-listen-limit': limit.scope ?? '',
      },
    },
  );
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const cors = corsHeaders(request);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname === '/languages' && (request.method === 'GET' || request.method === 'HEAD')) {
      return Response.json(
        {
          notice: USAGE_NOTICE,
          languages: languageCatalogue(scopedLanguages(config.allowedLanguages, config.allowedCountries)),
          speech: {
            model: config.ttsModel,
            maxChars: config.maxChars,
            chunkChars: config.chunkChars,
          },
        },
        { headers: { ...cors, 'cache-control': 'public, max-age=3600' } },
      );
    }

    if (url.pathname === '/feedback' && request.method === 'POST') {
      const flood = await checkFlood(request);
      if (!flood.ok) return limitResponse(flood, cors);

      let body;
      try {
        body = JSON.parse(await request.clone().text());
      } catch {
        return Response.json({ error: 'invalid JSON' }, { status: 400, headers: cors });
      }

      const language = findSpeechLanguage(body?.languageCode);
      if (!language) {
        return Response.json({ error: 'unknown languageCode' }, { status: 400, headers: cors });
      }
      if (body?.rating !== 'up' && body?.rating !== 'down') {
        return Response.json({ error: "rating must be \"up\" or \"down\"" }, { status: 400, headers: cors });
      }

      const voice = (typeof body?.voice === 'string' && body.voice.trim())
        ? body.voice.trim()
        : 'native';

      await recordFeedback({ languageCode: language.code, rating: body.rating, voice });
      return Response.json({ ok: true }, { headers: cors });
    }

    if ((url.pathname === '/feedback' || url.pathname === '/performance') && (request.method === 'GET' || request.method === 'HEAD')) {
      const report = await feedbackReport();
      const html = renderFeedbackPage(report, OFFERED_LANGUAGES);
      return new Response(request.method === 'HEAD' ? null : html, {
        headers: {
          ...cors,
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    }

    if (url.pathname === '/feedback/report' && (request.method === 'GET' || request.method === 'HEAD')) {
      const report = await feedbackReport();
      const accept = request.headers.get('accept') || '';
      const wantsHtml = url.searchParams.get('format') === 'html' || accept.includes('text/html');

      if (wantsHtml) {
        const html = renderFeedbackPage(report, OFFERED_LANGUAGES);
        return new Response(request.method === 'HEAD' ? null : html, {
          headers: {
            ...cors,
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
          },
        });
      }

      return Response.json(request.method === 'HEAD' ? null : { report }, { headers: { ...cors, 'cache-control': 'no-store' } });
    }

    const auth = checkAuth(request);
    if (!auth.ok) {
      return Response.json({ error: auth.error }, { status: auth.status, headers: cors });
    }

    if (url.pathname === '/token' && request.method === 'POST') {
      return Response.json(
        { error: 'POST /token is retired. Use POST /speak.' },
        { status: 410, headers: cors },
      );
    }

    if (url.pathname === '/speak' && request.method === 'POST') {
      const flood = await checkFlood(request);
      if (!flood.ok) return limitResponse(flood, cors);

      let body = {};
      if ((request.headers.get('content-type') || '').includes('application/json')) {
        const raw = await request.clone().text();
        if (raw.length <= 20_000) {
          try { body = JSON.parse(raw) ?? {}; } catch { body = {}; }
        }
      }
      if (typeof body !== 'object' || Array.isArray(body) || body === null) body = {};

      if (typeof body.text !== 'string' || !body.text.trim()) {
        return Response.json({ error: 'text is required' }, { status: 400, headers: cors });
      }

      const requested = body.lang || body.languageCode
        || (body.locale ? defaultForLocale(body.locale) : null);
      const targetLang = findSpeechLanguage(requested);
      if (!targetLang || !isAfricaTtsLanguage(targetLang)) {
        return Response.json({ error: 'unsupported language' }, { status: 400, headers: cors });
      }

      let sourceGoogle = 'auto';
      if (body.source && typeof body.source === 'string' && body.source.trim() && body.source !== 'auto') {
        const sourceMatch = findSpeechLanguage(body.source.trim());
        sourceGoogle = sourceMatch ? sourceMatch.google : body.source.trim().toLowerCase().split('-')[0];
      }

      // `direct` (or an explicit opt-out of translation/phonemisation) sends the
      // caller's text to Africa TTS untouched, so Africa TTS's own frontend is
      // the only phoneme-conversion implementation in the path. This is the
      // mode used by demos that try to match the official Africa TTS demo.
      const directTts = body.direct === true
        || body.translate === false
        || body.phonemise === false
        || body.phonemize === false;

      const budget = await claimBudget(request);
      if (!budget.ok) return limitResponse(budget, cors);

      const clipped = clipToLimit(body.text, config.maxChars || 1000);
      let speechText = clipped;

      if (!directTts) {
        let translated = clipped;
        try {
          const result = await translateViaThai(clipped, targetLang.google || 'sw', sourceGoogle, config.maxChars || 1000);
          translated = result.text || clipped;
        } catch {
          translated = clipped;
        }

        const ipa = targetLang.code ? await toIpa(translated, targetLang.code) : translated;
        speechText = ipa || translated;
      }

      let synthesized;
      try {
        synthesized = await synthesizeSpeech(speechText, targetLang, { chunk: !directTts });
      } catch (error) {
        if (error?.code === 'unsupported') {
          return Response.json({ error: describe(error) }, { status: 400, headers: cors });
        }
        return Response.json({ error: describe(error) }, { status: 503, headers: cors });
      }

      return new Response(synthesized.audio, {
        headers: {
          ...cors,
          'content-type': 'audio/wav',
          'cache-control': 'no-store',
          'x-africa-tts-voice': synthesized.voice,
          'x-africa-tts-chunks': String(synthesized.chunks),
        },
      });
    }

    return Response.json({ error: 'not found' }, { status: 404, headers: cors });
  },
};
