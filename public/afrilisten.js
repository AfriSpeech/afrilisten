/**
 * AfriListen widget.
 *
 *   <script src="https://cdn.jsdelivr.net/gh/AfriSpeech/afrilisten@main/public/afrilisten.js" defer></script>
 *
 * Optional attributes:
 *   data-lang      force a starting language (an afriso code, e.g. "swa")
 *   data-position  "bottom-right" (default) or "bottom-left"
 *   data-label     button text, default "Listen"
 *   data-endpoint  a speech service other than this project's own shared default
 *   data-key       the x-listen-key that endpoint expects (only needed with data-endpoint)
 *
 * With neither data-endpoint nor data-key set, this talks to AfriListen's own
 * reference deployment, on Africa TTS capacity shared across every site using
 * the default -- a genuine drop-in, at the cost of that shared capacity being
 * the ceiling. Deploy your own instance (see DEPLOY.md) and set both
 * attributes once that is not enough, or if you would rather your traffic not
 * share a server with anyone else's.
 *
 * The page is read in the browser rather than fetched by our server, so it
 * works on pages that block automated requests and on anything rendered by
 * JavaScript. Readability is only downloaded once someone actually clicks.
 *
 * The widget sends the extracted page text to the speech service, which speaks
 * it with Africa TTS. Translation and phonemisation are optional service layers
 * on top of Africa TTS, not required paths. The browser receives one finished
 * clip and plays it immediately.
 *
 * The finished clip is cached in the reader's own browser (IndexedDB), keyed
 * by a hash of the exact text and language, so listening to the same page
 * again in the same language is instant and spends no server capacity at all.
 *
 * Styles are shipped in this file on purpose: the host site's stylesheet does
 * not know about our class names, and Tailwind is not present on their page.
 */
(function () {
  'use strict';

  var script = document.currentScript ||
    document.querySelector('script[src*="afrilisten"]');
  if (!script || script.dataset.afrispeechReady) return;
  script.dataset.afrispeechReady = '1';

  /* The directory this very script was loaded from, not just its origin: the
     widget is served from a path (jsDelivr's /gh/org/repo@ref/public/...),
     not necessarily from a site's root, and Readability has to be found
     relative to that path rather than relative to the host. Stripping only
     the origin, the way an earlier version of this file did, silently broke
     the moment the widget stopped being served from a site's own root. */
  var SCRIPT_URL = script.src;
  var SCRIPT_DIR = SCRIPT_URL.slice(0, SCRIPT_URL.lastIndexOf('/') + 1);
  /* The synthesis service is a separate deployment: it runs Africa TTS on a
     VPS, so it lives apart from the site that embeds this widget.

     data-endpoint and data-key are both optional. With neither set, this
     widget is a true drop-in: it talks to this project's own reference
     deployment, on Africa TTS capacity shared across every site that has not
     set up its own. See DEPLOY.md for the steps to run your own deployment. */
  var DEFAULT_SPEECH = 'https://listen.afrispeech.org';
  var DEFAULT_SPEECH_KEY = '098c7a395adcc7ed92698eece81d3fdd6ad2e5148650675e';
  var SPEECH = script.dataset.endpoint || DEFAULT_SPEECH;
  /* A browser-delivered key is not a secret: anyone can read it from the page
     source, including the default above. It exists to let the service tell
     widget traffic apart from stray calls, and nothing more. */
  var SPEECH_KEY = script.dataset.key || DEFAULT_SPEECH_KEY;
  var READABILITY = SCRIPT_DIR + 'afrispeech/readability.min.js';
  // An hour, not a day: long enough that picking a language does not cost a
  // request every time, short enough that a change to the list (a benchmark
  // rerun, a deployer's LISTEN_LANGUAGES) reaches an open tab on its own
  // rather than needing a cleared cache. The key carries a version so a
  // change to what gets cached here invalidates what is already stored,
  // rather than a stale shape lingering until its TTL happens to expire.
  var CATALOGUE_CACHE_KEY = 'afrilisten.languages.v4';
  var CATALOGUE_TTL = 60 * 60 * 1000;
  // Feedback is a shared, cross-deployment signal -- every widget everywhere
  // reports to the one place ratings accumulate, rather than each deployer
  // running their own separate pool that starts back at zero.
  var FEEDBACK_ENDPOINT = 'https://listen.afrispeech.org';
  var MIN_CHARS = 180;
  var UNSUPPORTED = 'Sorry, this webpage is not supported.';
  var SPEECH_TIMEOUT_MS = 180000;

  var cfg = {
    lang: script.dataset.lang || '',
    position: script.dataset.position === 'bottom-left' ? 'left' : 'right',
    label: script.dataset.label || 'Listen',
  };

  /* ------------------------------------------------------------- catalogue */

  /** Every call to the speech service goes through here. */
  function speechUrl(path) {
    return SPEECH + path;
  }

  /**
   * The language list, plus the speech settings the service uses: the model
   * id, how much of a page to read, and the piece size Africa TTS synthesizes.
   */
  function loadCatalogue() {
    var fresh = readCache();
    if (fresh) return Promise.resolve(fresh);
    return fetch(speechUrl('/languages'), { headers: { accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var list = (data && data.languages) || [];
        if (!list.length) throw new Error('empty catalogue');
        var speech = (data && data.speech) || {};
        writeCache(list, speech);
        return { list: list, speech: speech };
      });
  }

  function readCache() {
    try {
      var raw = localStorage.getItem(CATALOGUE_CACHE_KEY);
      if (!raw) return null;
      var box = JSON.parse(raw);
      if (!box || !box.list || !box.list.length || !box.speech || !box.speech.model) return null;
      if (Date.now() - box.at > CATALOGUE_TTL) return null;
      return { list: box.list, speech: box.speech };
    } catch (e) { return null; }
  }

  function writeCache(list, speech) {
    try {
      localStorage.setItem(CATALOGUE_CACHE_KEY, JSON.stringify({ at: Date.now(), list: list, speech: speech }));
    } catch (e) { /* private mode; we just refetch next time */ }
  }

  /* ------------------------------------------------------------- extraction */

  var readabilityPromise = null;

  function loadReadability() {
    if (window.Readability) return Promise.resolve(window.Readability);
    if (readabilityPromise) return readabilityPromise;
    readabilityPromise = new Promise(function (resolve, reject) {
      var tag = document.createElement('script');
      tag.src = READABILITY;
      tag.async = true;
      tag.onload = function () {
        if (window.Readability) resolve(window.Readability);
        else reject(new Error('Readability did not load'));
      };
      tag.onerror = function () { reject(new Error('Readability failed to load')); };
      document.head.appendChild(tag);
    });
    return readabilityPromise;
  }

  /** Read the page we are sitting on, without sending it anywhere first. */
  function readThisPage() {
    return loadReadability().then(function (Readability) {
      var clone = document.cloneNode(true);
      // Readability chokes on our own widget markup if it is left in place.
      var panels = clone.querySelectorAll('[data-afrispeech-root]');
      for (var i = 0; i < panels.length; i += 1) panels[i].remove();

      var article = new Readability(clone, { charThreshold: 200 }).parse();
      var text = (article && article.textContent ? article.textContent : '')
        .replace(/\s+/g, ' ')
        .trim();

      if (text.length < MIN_CHARS) {
        var err = new Error(UNSUPPORTED);
        err.code = 'unsupported';
        throw err;
      }

      return { text: text };
    });
  }

  /* ------------------------------------------------------------------ audio */

  function speechHeaders(extra) {
    var headers = { accept: 'application/json' };
    if (SPEECH_KEY) headers['x-listen-key'] = SPEECH_KEY;
    for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) headers[k] = extra[k];
    return headers;
  }

  function speechError(response, fallback) {
    return response.json().catch(function () { return {}; }).then(function (body) {
      var err = new Error(body.error || fallback);
      err.code = body.error === UNSUPPORTED ? 'unsupported' : 'failed';
      err.status = response.status;
      throw err;
    });
  }

  /** Ask the service to translate, phonemise and synthesize the text. */
  function fetchSpeech(text, lang, source, voice, signal) {
    return fetch(speechUrl('/speak'), {
      method: 'POST',
      headers: speechHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ text: text, lang: lang, source: source || '', voice: voice || 'native' }),
      signal: signal,
    }).then(function (response) {
      if (!response.ok) return speechError(response, 'We could not speak this page.');
      return response.blob().then(function (blob) {
        if (!blob || blob.size < 44) throw new Error('The speech service returned no audio.');
        return {
          blob: blob,
          voice: response.headers.get('x-africa-tts-voice') || voice || 'native',
          chunks: Number(response.headers.get('x-africa-tts-chunks')) || 1,
        };
      });
    });
  }

  /**
   * Send a thumbs up or down for the language and voice just heard.
   */
  function sendFeedback(languageCode, rating, voice) {
    return fetch(FEEDBACK_ENDPOINT + '/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ languageCode: languageCode, rating: rating, voice: voice || 'native' }),
    }).then(function (response) { return response.ok; }, function () { return false; });
  }

  /* --------------------------------------------------------- audio, cached */
  /* Listening again to a page already read costs another synthesis for no
     reason: the words have not changed. The finished clip is
     kept in IndexedDB (not localStorage, which cannot hold a Blob this size
     without a base64 round trip that would bloat it further), keyed by a
     hash of the exact text, language and voice, so an edited page, a different
     language or a different voice is a cache miss rather than stale audio. */

  var AUDIO_DB_NAME = 'afrispeech.audio-cache';
  var AUDIO_STORE = 'clips';
  var AUDIO_CACHE_TTL = 30 * 24 * 60 * 60 * 1000;

  function cacheKeyFor(text, languageCode, voice) {
    if (!window.crypto || !window.crypto.subtle) return Promise.reject(new Error('no SubtleCrypto'));
    var bytes = new TextEncoder().encode((voice || 'native') + '\u0000' + languageCode + '\u0000' + text);
    return crypto.subtle.digest('SHA-256', bytes).then(function (digest) {
      var hex = '';
      var view = new Uint8Array(digest);
      for (var i = 0; i < view.length; i += 1) {
        hex += (view[i] < 16 ? '0' : '') + view[i].toString(16);
      }
      return hex;
    });
  }

  function openAudioDb() {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) { reject(new Error('no indexedDB')); return; }
      var req = indexedDB.open(AUDIO_DB_NAME, 1);
      req.onupgradeneeded = function () { req.result.createObjectStore(AUDIO_STORE); };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('indexedDB open failed')); };
    });
  }

  /** The cached blob and meta for `key`, or null on a miss, an expired entry, or any failure. */
  function getCachedAudio(key) {
    return openAudioDb().then(function (db) {
      return new Promise(function (resolve) {
        var req = db.transaction(AUDIO_STORE, 'readonly').objectStore(AUDIO_STORE).get(key);
        req.onsuccess = function () {
          var entry = req.result;
          resolve(entry && Date.now() - entry.at <= AUDIO_CACHE_TTL ? entry : null);
        };
        req.onerror = function () { resolve(null); };
      });
    }).catch(function () { return null; });
  }

  /** Best-effort: a reader who is already hearing the audio should not be held up by this. */
  function putCachedAudio(key, blob, meta) {
    return openAudioDb().then(function (db) {
      return new Promise(function (resolve) {
        var tx = db.transaction(AUDIO_STORE, 'readwrite');
        tx.objectStore(AUDIO_STORE).put({ blob: blob, meta: meta, at: Date.now() }, key);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { resolve(); };
      });
    }).catch(function () {});
  }

  /* ------------------------------------------------------------- clipping */

  /** Clip text to at most `limit` characters (default 100), landing on a boundary. */
  function clipToLimit(text, limit) {
    var max = limit || 100;
    var clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (clean.length <= max) return clean;
    var slice = clean.slice(0, max);
    var lastStop = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('! '), slice.lastIndexOf('? '));
    if (lastStop >= max * 0.6) return slice.slice(0, lastStop + 1).trim();
    var lastSpace = slice.lastIndexOf(' ');
    if (lastSpace >= max * 0.5) return slice.slice(0, lastSpace).trim();
    return slice.trim();
  }

  /* ----------------------------------------------------------- Africa TTS */

  function buildAudio(text, lang, languageName, source, chosenVoice, sessionHolder) {
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var aborted = false;

    if (sessionHolder) {
      sessionHolder.stop = function () {
        aborted = true;
        if (controller) controller.abort();
      };
    }

    var timer = setTimeout(function () {
      aborted = true;
      if (controller) controller.abort();
    }, SPEECH_TIMEOUT_MS);

    return fetchSpeech(text, lang, source, chosenVoice, controller ? controller.signal : null)
      .then(function (result) {
        if (aborted) return null;
        return {
          blob: result.blob,
          fromCache: false,
          meta: {
            language: languageName,
            voice: result.voice,
            chunks: result.chunks,
            chars: (text || '').length,
            totalChars: (text || '').length,
            truncated: false,
          },
          stop: function () { aborted = true; },
        };
      })
      .then(function (result) {
        clearTimeout(timer);
        return result;
      }, function (error) {
        clearTimeout(timer);
        throw error;
      });
  }

  /* ------------------------------------------------------------------- view */

  var root = document.createElement('div');
  root.setAttribute('data-afrispeech-root', '');
  root.className = 'afs-listen afs-listen--' + cfg.position;

  var style = document.createElement('style');
  style.textContent = [
    '.afs-listen{position:fixed;bottom:20px;z-index:2147483000;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;line-height:1.4}',
    '.afs-listen--right{right:20px}','.afs-listen--left{left:20px}',
    '.afs-listen__row{display:flex;align-items:stretch;background:#fff;border:1px solid #D4DAD6;border-radius:999px;box-shadow:0 8px 24px rgba(16,24,40,.12);overflow:hidden}',
    '.afs-listen__btn{appearance:none;border:0;background:#52B788;color:#081C15;font-weight:600;font-size:14px;padding:11px 18px;cursor:pointer;display:flex;align-items:center;gap:8px;white-space:nowrap}',
    '.afs-listen__btn:hover{background:#37845F;color:#fff}','.afs-listen__btn:disabled{opacity:.65;cursor:progress}',
    '.afs-listen__btn svg{width:16px;height:16px;fill:currentColor}',
    '.afs-listen__sel{appearance:none;-webkit-appearance:none;border:0;border-left:1px solid #D4DAD6;background:#fff url(\'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="10" height="6" viewBox="0 0 10 6"%3E%3Cpath d="M1 1l4 4 4-4" fill="none" stroke="%233B4540" stroke-width="1.5"/%3E%3C/svg%3E\') no-repeat right 10px center;background-size:10px 6px;color:#3B4540;font-size:13px;padding:0 26px 0 12px;cursor:pointer;max-width:150px}',
    '.afs-listen__sel--voice{max-width:100px;font-size:12px;color:#5F6F66}',
    '.afs-listen__panel{margin-top:10px;background:#fff;border:1px solid #D4DAD6;border-radius:12px;box-shadow:0 8px 24px rgba(16,24,40,.12);padding:14px;width:300px;max-width:calc(100vw - 40px)}',
    '.afs-listen__panel[hidden]{display:none}',
    '.afs-listen__audio{width:100%;margin:2px 0 8px}',
    '.afs-listen__player{display:flex;align-items:center;gap:12px;background:#F4F7F5;border:1px solid #D4DAD6;border-radius:10px;padding:8px 12px;margin:4px 0 10px}',
    '.afs-listen__play-btn{appearance:none;border:0;background:#52B788;color:#081C15;border-radius:50%;width:32px;height:32px;display:flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0}',
    '.afs-listen__play-btn:hover{background:#37845F;color:#fff}',
    '.afs-listen__play-btn svg{width:16px;height:16px;fill:currentColor}',
    '.afs-listen__player-status{font-size:12px;font-weight:600;color:#2D6A4F}',
    '.afs-listen__wave{display:inline-flex;align-items:flex-end;gap:3px;height:16px;flex-shrink:0}',
    '.afs-listen__wave span{width:3px;background:#2D6A4F;border-radius:2px;animation:afs-wave 0.9s ease-in-out infinite}',
    '.afs-listen__wave span:nth-child(1){height:6px;animation-delay:0.1s}',
    '.afs-listen__wave span:nth-child(2){height:16px;animation-delay:0.3s}',
    '.afs-listen__wave span:nth-child(3){height:10px;animation-delay:0.2s}',
    '.afs-listen__wave span:nth-child(4){height:14px;animation-delay:0.4s}',
    '.afs-listen__wave span:nth-child(5){height:8px;animation-delay:0.15s}',
    '@keyframes afs-wave{0%,100%{height:4px}50%{height:16px}}',
    '.afs-listen__status{display:flex;align-items:center;gap:10px;padding:8px 0;margin:2px 0 6px}',
    '.afs-listen__status-text{font-size:13px;color:#2D6A4F;font-weight:600}',
    '.afs-listen__pulse{width:8px;height:8px;border-radius:50%;background:#52B788;animation:afs-pulse 1.2s ease-in-out infinite;flex-shrink:0}',
    '@keyframes afs-pulse{0%,100%{opacity:0.3;transform:scale(0.8)}50%{opacity:1;transform:scale(1.2)}}',
    '.afs-listen__note{font-size:12px;color:#5F6F66;margin:0 0 6px}',
    '.afs-listen__note--warn{background:#FDF3E3;border:1px solid #E8C88A;color:#7A5410;border-radius:8px;padding:8px 10px;margin:0 0 8px}',
    '.afs-listen__err{font-size:13px;color:#9B2C2C;margin:0}','.afs-listen__link{color:#2D6A4F;font-size:12px}',
    '.afs-listen__head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px}',
    '.afs-listen__lang{font-size:12px;font-weight:600;color:#2D6A4F}',
    '.afs-listen__close{border:0;background:none;color:#717E76;cursor:pointer;font-size:18px;line-height:1;padding:2px 4px}',
    '.afs-listen__rate{display:flex;align-items:center;gap:10px;margin:2px 0 8px}',
    '.afs-listen__rate-label{font-size:12px;color:#5F6F66}',
    '.afs-listen__rate-btn{appearance:none;border:1px solid #D4DAD6;background:#fff;color:#5F6F66;border-radius:8px;padding:4px 8px;cursor:pointer;line-height:1;display:inline-flex}',
    '.afs-listen__rate-btn:hover{border-color:#52B788;color:#2D6A4F}',
    '.afs-listen__rate-btn svg{width:14px;height:14px;fill:currentColor}',
    '.afs-listen__rate-btn[aria-pressed="true"]{border-color:#2D6A4F;background:#EAF3EE;color:#2D6A4F}',
    '.afs-listen__rate-btn:disabled{cursor:default;opacity:.55}',
  ].join('');

  function icon() {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4zm12.5 3a3.5 3.5 0 0 0-2-3.15v6.3a3.5 3.5 0 0 0 2-3.15z"/></svg>';
  }

  function playIcon() {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
  }

  function pauseIcon() {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>';
  }

  /** The same thumb, flipped for "down" via a viewBox transform. */
  function thumbIcon(down) {
    // The transform has to sit on an inner <g>, not the <svg> root: some
    // browsers simply ignore a transform attribute there, which is what left
    // an empty button outline with the icon rendered off in the corner.
    var open = down ? '<g transform="translate(0,24) scale(1,-1)">' : '<g>';
    return '<svg viewBox="0 0 24 24" aria-hidden="true">' + open +
      '<path d="M2 21h3V10H2v11zm19-11a2 2 0 0 0-2-2h-6.31l.95-4.57.03-.32a1.5 1.5 0 0 0-.44-1.06L12.17 1 6.59 6.59A2 2 0 0 0 6 8v11a2 2 0 0 0 2 2h9a2 2 0 0 0 1.83-1.2l3.02-7.05A2 2 0 0 0 22 12v-1.83z"/>' +
      '</g></svg>';
  }

  function build() {
    document.head.appendChild(style);
    document.body.appendChild(root);

    root.innerHTML =
      '<div class="afs-listen__row">' +
        '<button class="afs-listen__btn" type="button">' + icon() + '<span class="afs-listen__text">' + cfg.label + '</span></button>' +
        '<select class="afs-listen__sel" aria-label="Language"></select>' +
      '</div>' +
      '<div class="afs-listen__panel" hidden></div>';

    var button = root.querySelector('.afs-listen__btn');
    var select = root.querySelector('.afs-listen__sel');
    var panel = root.querySelector('.afs-listen__panel');

    var speechConfig = null;

    loadCatalogue().then(function (info) {
      speechConfig = info.speech;
      /* The first option is a prompt, not a choice: it carries no language and
         cannot be selected, so nothing is chosen until the reader picks. The
         catalogue is only ever the languages the service can actually speak, so
         it is not padded with English to fill the gap. */
      select.innerHTML = placeholder() + info.list.map(function (l) {
        return '<option value="' + l.code + '" data-experimental="' + (l.experimental ? 'true' : 'false') + '" data-voice="' + escapeHtml(l.voice || 'native') + '">' + escapeHtml(l.name) + (l.experimental ? ' (experimental)' : '') + '</option>';
      }).join('');
    }).catch(function (err) {
      /* Catalogue unreachable: there is nothing honest to offer, and quietly
         defaulting to a language the reader did not ask for is worse than
         saying so. */
      select.innerHTML = placeholder();
      /* Tell the reader, but keep the reason for whoever maintains the page: a
         reader cannot act on "not configured", a site owner can. */
      select.setAttribute('data-error', err && err.message ? err.message : 'catalogue unreachable');
      select.disabled = true;
      button.disabled = true;
      panel.hidden = false;
      panel.innerHTML = '<p class="afs-listen__note">The list of languages could not be ' +
        'loaded, so Listen is unavailable just now.</p>';
    });

    function placeholder() {
      return '<option value="" disabled selected>Select a language</option>';
    }

    button.addEventListener('click', function () { start(); });
    select.addEventListener('click', function (event) { event.stopPropagation(); });

    function start() {
      if (button.disabled) return;
      if (!select.value) {
        try { select.showPicker(); } catch (e) { select.focus(); }
        return;
      }

      var chosen = select.options[select.selectedIndex];
      var languageName = chosen ? chosen.textContent : 'audio';
      var chosenVoice = chosen ? chosen.getAttribute('data-voice') : 'native';

      var currentSession = { stop: function () {} };
      var ratedRating = null;

      function stopAndClose() {
        if (currentSession && currentSession.stop) currentSession.stop();
        var audioEl = panel.querySelector('audio');
        if (audioEl) { try { audioEl.pause(); audioEl.removeAttribute('src'); } catch (e) {} }
        panel.hidden = true;
        reset();
      }

      function bindRatingButtons() {
        if (!ratedRating) {
          var rateButtons = panel.querySelectorAll('.afs-listen__rate .afs-listen__rate-btn');
          var rateLabel = panel.querySelector('.afs-listen__rate-label');
          rateButtons.forEach(function (btn) {
            btn.addEventListener('click', function () {
              ratedRating = btn.getAttribute('data-rating');
              rateButtons.forEach(function (b) {
                b.disabled = true;
                b.setAttribute('aria-pressed', String(b === btn));
              });
              if (rateLabel) rateLabel.textContent = 'Thanks for the feedback!';
              sendFeedback(select.value, ratedRating, chosenVoice);
            });
          });
        }
      }

      function setStatus(text) {
        panel.innerHTML =
          '<div class="afs-listen__head">' +
            '<span class="afs-listen__lang">' + escapeHtml(languageName) + '</span>' +
            '<button class="afs-listen__close" type="button" aria-label="Close">&times;</button>' +
          '</div>' +
          '<div class="afs-listen__status">' +
            '<span class="afs-listen__pulse"></span>' +
            '<span class="afs-listen__status-text">' + escapeHtml(text) + '</span>' +
          '</div>' +
          '<p class="afs-listen__note" style="margin-top:6px">Powered by ' +
            '<a class="afs-listen__link" href="https://afrispeech.org" target="_blank" rel="noopener">AfriSpeech</a></p>';

        var closeBtn = panel.querySelector('.afs-listen__close');
        if (closeBtn) closeBtn.addEventListener('click', stopAndClose);
      }

      button.disabled = true;
      button.querySelector('.afs-listen__text').textContent = 'Preparing…';
      panel.hidden = false;
      setStatus('Translating to ' + languageName + '…');

      readThisPage()
        .then(function (page) {
          var langCode = select.value;
          var pageLang = (document.documentElement.lang || (document.body && document.body.getAttribute('lang')) || '')
            .toLowerCase().split('-')[0].trim();

          return cacheKeyFor(page.text, langCode, chosenVoice)
            .catch(function () { return null; }) // no SubtleCrypto: skip the cache, not the reading
            .then(function (key) {
              return (key ? getCachedAudio(key) : Promise.resolve(null)).then(function (cached) {
                if (cached) return { blob: cached.blob, meta: cached.meta, fromCache: true };

                setStatus('Synthesizing in ' + languageName + '…');
                return buildAudio(page.text, langCode, languageName, pageLang, chosenVoice, currentSession).then(function (result) {
                  if (!result) return null;
                  if (key) putCachedAudio(key, result.blob, result.meta);
                  return result;
                });
              });
            });
        })
        .then(function (result) {
          if (!result || !result.blob) {
            reset();
            return;
          }
          var url = URL.createObjectURL(result.blob);
          var meta = result.meta;
          var autoplayAttr = ' autoplay';

          panel.innerHTML =
            '<div class="afs-listen__head"><span class="afs-listen__lang">' +
              escapeHtml(meta.language || 'Audio') + '</span>' +
              '<button class="afs-listen__close" type="button" aria-label="Close">&times;</button></div>' +
            '<audio class="afs-listen__audio" controls' + autoplayAttr + ' src="' + url + '"></audio>' +
            '<div class="afs-listen__rate">' +
              '<span class="afs-listen__rate-label">' + (ratedRating ? 'Thanks for the feedback!' : 'How did that sound?') + '</span>' +
              '<button class="afs-listen__rate-btn" type="button" data-rating="up" aria-label="Good" aria-pressed="' + String(ratedRating === 'up') + '"' + (ratedRating ? ' disabled' : '') + '>' + thumbIcon(false) + '</button>' +
              '<button class="afs-listen__rate-btn" type="button" data-rating="down" aria-label="Not good" aria-pressed="' + String(ratedRating === 'down') + '"' + (ratedRating ? ' disabled' : '') + '>' + thumbIcon(true) + '</button>' +
            '</div>' +
            '<p class="afs-listen__note">Powered by ' +
              '<a class="afs-listen__link" href="https://afrispeech.org" target="_blank" rel="noopener">AfriSpeech</a></p>';

          var close = panel.querySelector('.afs-listen__close');
          close.addEventListener('click', stopAndClose);

          bindRatingButtons();
          reset();
        })
        .catch(function (error) {
          panel.innerHTML = error.code === 'unsupported'
            ? '<p class="afs-listen__err">' + UNSUPPORTED + '</p>'
            : '<p class="afs-listen__err">' + escapeHtml(error.message) + '</p>';
          reset();
        });
    }

    function reset() {
      button.disabled = false;
      button.querySelector('.afs-listen__text').textContent = cfg.label;
    }
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', build);
  } else {
    build();
  }
})();
