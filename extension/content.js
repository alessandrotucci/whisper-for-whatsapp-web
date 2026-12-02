// Mondo isolato di web.whatsapp.com: interfaccia sotto i vocali e ponte tra page.js e il service worker.
//
// page.js marca gli elementi dei vocali con data-wwt-voice="1" e data-wwt-key;
// qui, per ognuno, si aggiunge sotto la bolla un riquadro .wwt-box che mostra
// lo stato della trascrizione (pulsante, in coda, in corso, testo, errore).
// Sotto i messaggi scritti in arrivo in un'altra lingua (data-wwt-text="1") un riquadro
// .wwt-trbox offre o mostra la traduzione. La lingua la riconosce il browser: i messaggi
// nella lingua dell'utente non vanno mai all'IA, come quelli senza lettere fuori dai link.
//
// Ogni chat può avere una lingua (etichetta 🌐 nell'intestazione): Whisper trascrive i vocali
// in quella lingua e i messaggi scritti in arrivo si traducono da quella lingua. Se è diversa
// da quella dell'utente, una barra sopra la casella di scrittura mostra la traduzione del
// testo in corso, e Invio manda la traduzione al posto dell'originale.
(() => {
  'use strict';
  if (window.__wwtContentLoaded) return;
  window.__wwtContentLoaded = true;

  const states = new Map(); // key -> stato ricevuto dal service worker
  const asked = new Set(); // key per cui lo stato è già stato chiesto
  let settings = { autoVisible: false, autoOutgoing: false };

  // Dopo una ricarica dell'estensione questo script resta nella pagina ma scollegato:
  // chrome.runtime.id può restare valorizzato, getManifest() invece fallisce.
  let detached = false;
  const alive = () => {
    if (detached) return false;
    try {
      if (chrome.runtime && chrome.runtime.id && chrome.runtime.getManifest()) return true;
    } catch (_) { /* contesto invalidato */ }
    detached = true;
    stop();
    return false;
  };
  const stoppers = [];
  function stop() {
    for (const fn of stoppers.splice(0)) {
      try { fn(); } catch (_) { /* già fermo */ }
    }
  }
  const t = (key, ...subs) => (alive() && chrome.i18n.getMessage(key, subs.map(String))) || key;

  // Gli errori di page.js e del componente locale arrivano come codici "E:<nome>[:dettaglio]",
  // tradotti qui con la voce err_<nome> del catalogo; il resto si mostra com'è.
  function errorText(raw) {
    const m = /E:([a-z_]+)(?::(.*))?/.exec(raw || '');
    if (!m) return raw || t('box_unknown_error');
    const text = t('err_' + m[1], m[2] || '');
    return text === 'err_' + m[1] ? raw : text;
  }

  function send(message) {
    if (!alive()) return Promise.resolve(null);
    return chrome.runtime.sendMessage(message).catch(() => null);
  }

  chrome.storage.local.get('settings').then((s) => {
    settings = { ...settings, ...(s.settings || {}) };
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) settings = { ...settings, ...(changes.settings.newValue || {}) };
  });

  // ---------- ponte verso page.js ----------

  let reqSeq = 0;
  const waiting = new Map();

  function pageRequest(op, data = {}, timeoutMs = 60000) {
    const reqId = 'r' + (++reqSeq) + '-' + Math.random().toString(36).slice(2);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(reqId);
        reject(new Error(t('err_wa_no_reply')));
      }, timeoutMs);
      waiting.set(reqId, { resolve, reject, timer });
      window.postMessage({ __wwt: 'req', reqId, op, ...data }, location.origin);
    });
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data) return;
    const d = ev.data;
    if (d.__wwt === 'res') {
      const w = waiting.get(d.reqId);
      if (!w) return;
      waiting.delete(d.reqId);
      clearTimeout(w.timer);
      if (d.ok) w.resolve(d.result);
      else w.reject(new Error(d.error));
    } else if (d.__wwt === 'evt' && d.type === 'newVoice') {
      send({ cmd: 'autoEnqueue', key: d.key, fromMe: d.fromMe, chat: d.chat });
    } else if (d.__wwt === 'evt' && d.type === 'chat') {
      setCurrentChat(d.id || '');
    } else if (d.__wwt === 'evt' && d.type === 'sentText') {
      onSentText(d.key, d.chat);
    }
  });

  // ---------- lingua delle chat ----------

  // id chat -> {lang, typing}; typing false spegne la traduzione mentre si scrive.
  let chatLangs = {};
  let currentChat = '';
  const baseLang = (code) => String(code || '').split('-')[0].toLowerCase();
  const chatOfKey = (key) => String(key || '').split('_')[1] || '';
  const chatLangOf = (chat) => (chatLangs[chat] && chatLangs[chat].lang) || '';

  chrome.storage.local.get('chatLangs').then((s) => {
    chatLangs = s.chatLangs || {};
    schedule();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.chatLangs) return;
    const before = chatLangs;
    chatLangs = changes.chatLangs.newValue || {};
    const langIn = (map, c) => (map[c] && map[c].lang) || '';
    const changed = new Set([...Object.keys(before), ...Object.keys(chatLangs)].filter((c) => langIn(before, c) !== langIn(chatLangs, c)));
    if (changed.size) forgetTextStates(changed);
    composerReset();
    schedule();
  });

  function saveChatLang(chat, value) {
    if (!chat) return;
    const next = { ...chatLangs };
    if (value && value.lang) next[chat] = value;
    else delete next[chat];
    chrome.storage.local.set({ chatLangs: next });
  }

  function setCurrentChat(id) {
    if (id === currentChat) return;
    currentChat = id;
    closeChatPanel();
    composerReset();
    schedule();
  }

  // Gli stati dei messaggi scritti delle chat con la lingua cambiata si ricalcolano, tranne
  // quelli tradotti o scelti a mano.
  function forgetTextStates(chats) {
    for (const [key, st] of trStates) {
      if (!chats.has(chatOfKey(key)) || st.manual || st.state === 'done' || st.state === 'running') continue;
      trStates.delete(key);
      trSeen.delete(key);
    }
  }

  // Vero se, tolti i link, il testo ha almeno una lettera.
  const hasWords = (text) => /\p{L}/u.test(String(text || '').replace(/(?:https?:\/\/|www\.)\S+/gi, ''));

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.cmd === 'fetchAudio') {
      pageRequest('fetchAudio', { key: msg.key, context: !!msg.context })
        .then((result) => sendResponse({ ok: true, result }))
        .catch((e) => sendResponse({ ok: false, error: e.message }));
      return true;
    }
    if (msg.cmd === 'chatVoices') {
      pageRequest('chatVoices')
        .then((result) => sendResponse({ ok: true, result }))
        .catch((e) => sendResponse({ ok: false, error: e.message }));
      return true;
    }
    if (msg.cmd === 'update') {
      for (const u of msg.updates) {
        const prev = states.get(u.key) || {};
        // Un aggiornamento di coda non cancella un testo già pronto.
        if (prev.state === 'done' && u.state === 'queued') continue;
        states.set(u.key, u.state === 'none' ? { state: 'none' } : { ...(u.state === prev.state ? prev : {}), ...u });
        renderKey(u.key);
      }
      return false;
    }
    if (msg.cmd === 'trUpdate') {
      for (const u of msg.updates) {
        const prev = trStates.get(u.key) || {};
        trStates.set(u.key, u.state === 'done' && !u.translation ? { state: 'same' } : { ...u, text: prev.text, language: u.language || prev.language });
        renderTrKey(u.key);
      }
      return false;
    }
    if (msg.cmd === 'translateChat') {
      translateChat()
        .then((n) => sendResponse({ ok: true, result: n }))
        .catch((e) => sendResponse({ ok: false, error: e.message }));
      return true;
    }
    if (msg.cmd === 'reset') {
      states.clear();
      asked.clear();
      trStates.clear();
      trSeen.clear();
      origStates.clear();
      origAsked.clear();
      document.querySelectorAll('.wwt-box:not(.wwt-compbar)').forEach((b) => b.remove());
      return false;
    }
    return false;
  });

  // ---------- interfaccia ----------

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function button(label, title, onClick) {
    const b = el('button', 'wwt-btn', label);
    b.type = 'button';
    if (title) b.title = title;
    b.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      onClick(ev);
    });
    return b;
  }

  // Menu delle lingue: un'intestazione non selezionabile, le voci di firstOptions
  // ([valore, etichetta]), le lingue più comuni e le altre in ordine di nome.
  const COMMON_LANGS = ['it', 'pt', 'es', 'en', 'fr', 'de'];
  const OTHER_LANGS = ['nl', 'ro', 'pl', 'ru', 'uk', 'el', 'tr', 'ar', 'he', 'hi', 'zh', 'ja', 'ko', 'sq', 'sr', 'hr', 'cs', 'hu', 'sv', 'da', 'no', 'fi', 'ca', 'gl', 'id', 'vi', 'th', 'fa', 'bn', 'ur', 'tl'];
  function langSelect(cls, header, firstOptions, current, onPick, title) {
    const sel = el('select', cls);
    if (title) sel.title = title;
    const add = (value, label, parent, extra) => {
      const o = el('option', null, label);
      o.value = value;
      Object.assign(o, extra || {});
      (parent || sel).append(o);
    };
    add('__header', header, null, { disabled: true });
    const seen = new Set(['__header']);
    for (const [value, label, extra] of firstOptions) {
      add(value, label, null, extra);
      seen.add(value);
    }
    for (const c of COMMON_LANGS) if (!seen.has(c)) { add(c, langName(c)); seen.add(c); }
    const others = el('optgroup');
    others.label = t('lang_others');
    OTHER_LANGS.filter((c) => !seen.has(c)).map((c) => [c, langName(c)]).sort((a, b) => a[1].localeCompare(b[1])).forEach(([c, l]) => add(c, l, others));
    sel.append(others);
    sel.value = current;
    for (const ev of ['click', 'mousedown', 'pointerdown', 'keydown']) sel.addEventListener(ev, (e) => e.stopPropagation());
    sel.addEventListener('change', (e) => {
      e.stopPropagation();
      if (sel.value !== current) onPick(sel.value);
    });
    return sel;
  }

  // Interruttore a segmenti: options è [[valore, etichetta, titolo], ...].
  function segmented(options, current, onPick) {
    const wrap = el('span', 'wwt-seg');
    for (const [value, label, title] of options) {
      const b = el('button', value === current ? 'on' : null, label);
      b.type = 'button';
      if (title) b.title = title;
      b.setAttribute('aria-pressed', String(value === current));
      b.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (value !== current) onPick(value);
      });
      wrap.append(b);
    }
    return wrap;
  }

  function fmtDuration(s) {
    if (!s && s !== 0) return '';
    s = Math.round(s);
    return s >= 60 ? Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') + ' min' : s + ' s';
  }

  const STATE_LABEL = {
    queued: 'state_queued',
    downloading: 'state_downloading',
    waiting: 'state_waiting',
    waiting_lock: 'state_waiting_lock',
    loading_model: 'state_loading_model',
    transcribing: 'state_transcribing',
  };

  function requestTranscription(key, force, language) {
    const chatEl = document.querySelector('#main header span[dir="auto"]');
    states.set(key, { state: 'queued' });
    renderKey(key);
    send({ cmd: 'enqueue', key, manual: true, force: !!force, language: language || null, chat: chatEl ? chatEl.textContent : '' }).then((r) => {
      if (r && r.state) {
        states.set(key, r);
        renderKey(key);
      }
    });
  }

  // Una revisione rimasta "in corso" oltre questo tempo si considera persa, per esempio
  // perché il service worker è stato terminato: il riquadro offre di ripeterla.
  const REVIEW_STALE_MS = 150000;
  // Testo scelto con l'interruttore, "whisper" o "revised", finché il record salvato non lo riporta.
  const viewChoice = new Map();

  const AI_ERR = {
    key: 'ai_err_key',
    rate: 'ai_err_rate',
    timeout: 'ai_err_timeout',
    network: 'ai_err_network',
    model: 'ai_err_model',
    format: 'ai_err_format',
    notr: 'ai_err_notr',
  };
  const aiErrText = (code) => t(AI_ERR[code] || 'ai_err_http');

  function reviewState(st) {
    const rv = st.review;
    if (!rv) return null;
    if (rv.state === 'running' && Date.now() - (rv.since || 0) > REVIEW_STALE_MS) return 'stale';
    return rv.state;
  }

  // Testo rivisto: le parole cambiate sono sottolineate e mostrano quelle di Whisper al passaggio.
  function revisedText(segments) {
    const div = el('div', 'wwt-text wwt-final');
    for (const [text, orig] of segments) {
      if (orig == null) {
        div.append(text);
      } else {
        const span = el('span', 'wwt-fix', text);
        span.title = orig ? t('box_fix_title', orig) : t('box_fix_added');
        div.append(span);
      }
    }
    return div;
  }

  // Testo di Whisper con evidenziate, nell'ordine, le parole che la revisione ha cambiato.
  function originalText(text, segments) {
    const div = el('div', 'wwt-text wwt-final');
    let pos = 0;
    for (const [, orig] of segments) {
      if (!orig) continue;
      const i = text.indexOf(orig, pos);
      if (i < 0) continue;
      div.append(text.slice(pos, i), el('span', 'wwt-orig', orig));
      pos = i + orig.length;
    }
    div.append(text.slice(pos));
    return div;
  }

  function renderDone(box, key, st) {
    const rv = st.review;
    const rstate = reviewState(st);
    const done = rstate === 'done';
    const fixes = done && rv.revised && (rv.segments || []).some(([, orig]) => orig != null);
    const original = fixes && (viewChoice.get(key) || rv.view) === 'whisper';
    const head = el('div', 'wwt-head');
    head.append(el('span', 'wwt-icon', '🎙'));
    const lang = (done && rv.language) || st.language;
    const meta = [lang, fmtDuration(st.duration)].filter(Boolean).join(' · ');
    let label;
    // La lingua di Whisper è un menu: un'altra scelta trascrive di nuovo con quella lingua.
    const whisperLang = st.language;
    if (whisperLang) {
      head.append(langSelect('wwt-lang', t('lang_menu_voice'), [[whisperLang, langLabel(whisperLang, key)]], whisperLang,
        (v) => requestTranscription(key, true, v), t('lang_voice_title')));
    }
    const rest = [fmtDuration(st.duration)];
    if (done) {
      // Con la revisione fatta l'etichetta dice chi ha scritto il testo mostrato.
      label = [...rest, original || !rv.revised ? 'Whisper' : rv.provider].filter(Boolean).join(' · ');
      if (!original && !rv.revised && rv.translation && rv.provider) label += ' · ' + rv.provider;
      if (whisperLang) label = '· ' + label;
    } else if (whisperLang) {
      label = '· ' + rest.filter(Boolean).join(' · ');
      if (rstate === 'running') {
        head.append(el('span', 'wwt-spinner'));
        label += ' · ' + (rv.provider ? t('box_reviewing', rv.provider) : t('box_reviewing_ai'));
      }
    } else {
      label = t('box_transcription') + (meta ? ' · ' + meta : '');
      if (rstate === 'running') {
        head.append(el('span', 'wwt-spinner'));
        label += ' · ' + (rv.provider ? t('box_reviewing', rv.provider) : t('box_reviewing_ai'));
      }
    }
    head.append(el('span', 'wwt-label', label));
    const translation = done ? rv.translation : null;
    const shown = done && rv.revised && !original ? rv.text : st.text;
    const actions = el('span', 'wwt-actions');
    if (fixes) {
      actions.append(segmented(
        [['whisper', t('box_seg_transcription'), t('box_seg_transcription_title')], ['revised', t('box_seg_revision'), t('box_seg_revision_title')]],
        original ? 'whisper' : 'revised',
        (view) => {
          viewChoice.set(key, view);
          send({ cmd: 'setView', key, view });
          renderKey(key);
        },
      ));
    }
    actions.append(
      button(t('box_copy'), t('box_copy_title'), (ev) => {
        const text = (shown || '') + (translation ? '\n\n' + translation : '');
        navigator.clipboard.writeText(text).then(() => {
          ev.target.textContent = t('box_copied');
          setTimeout(() => (ev.target.textContent = t('box_copy')), 1200);
        });
      }),
    );
    actions.append(button('↻', t('box_retranscribe_title'), () => requestTranscription(key, true)));
    head.append(actions);
    box.append(head);
    // wwt-final e wwt-final-tr segnano testo e traduzione, che page.js aggiunge al testo copiato.
    if (!st.text) {
      box.append(el('div', 'wwt-text', t('box_no_speech')));
    } else if (done && rv.revised) {
      box.append(original ? originalText(st.text, rv.segments || []) : revisedText(rv.segments || [[rv.text, null]]));
    } else {
      box.append(el('div', 'wwt-text wwt-final', st.text));
    }
    if (translation) {
      const tr = el('div', 'wwt-tr');
      tr.append(el('div', 'wwt-tr-label', t('box_translation') + ' · ' + (rv.targetLang || '')), el('div', 'wwt-final-tr', translation));
      box.append(tr);
    } else if (done && rv.translationFailed) {
      const why = (rv.failed || []).map((e) => (e.name ? e.name + ': ' : '') + aiErrText(e.code)).join('; ');
      const tr = el('div', 'wwt-tr');
      const note = el('div', 'wwt-note');
      note.append(el('span', null, '⚠ ' + t('tr_failed', why || aiErrText('notr'))));
      note.append(button(t('box_review_retry'), null, () => send({ cmd: 'reviewAgain', key })));
      tr.append(note);
      box.append(tr);
    }
    if (rstate === 'error' || rstate === 'stale') {
      const note = el('div', 'wwt-note');
      const why = rstate === 'stale'
        ? t('ai_err_interrupted')
        : (rv.errors || []).map((e) => (e.name ? e.name + ': ' : '') + aiErrText(e.code)).join('; ');
      // Con la correzione spenta la richiesta all'IA era solo una traduzione.
      note.append(el('span', null, '⚠ ' + t(rv.revise === false ? 'tr_failed' : 'box_review_failed', why || t('ai_err_http'))));
      note.append(button(t('box_review_retry'), null, () => send({ cmd: 'reviewAgain', key })));
      box.append(note);
    }
  }

  function renderBox(box, key) {
    const st = states.get(key) || { state: 'none' };
    const sig = JSON.stringify(st) + '|' + viewChoice.get(key) + '|' + reviewState(st) + '|' + chatLangOf(chatOfKey(key));
    if (box.__wwtSig === sig) return;
    box.__wwtSig = sig;
    box.replaceChildren();
    box.dataset.state = st.state;

    const head = el('div', 'wwt-head');
    head.append(el('span', 'wwt-icon', '🎙'));

    if (!st.state || st.state === 'none') {
      head.append(button(t('box_transcribe'), t('box_transcribe_title'), () => requestTranscription(key)));
      box.append(head);
      return;
    }

    if (st.state === 'done') {
      renderDone(box, key, st);
      return;
    }

    if (st.state === 'error') {
      const message = st.hostMissing && /not found/i.test(st.error || '') ? t('err_host_not_installed') : errorText(st.error);
      head.append(el('span', 'wwt-label wwt-error', t('box_error', message)));
      const actions = el('span', 'wwt-actions');
      actions.append(button(t('box_retry'), null, () => requestTranscription(key)));
      if (st.hostMissing) actions.append(button(t('box_configure'), t('box_configure_title'), () => send({ cmd: 'openOptions' })));
      head.append(actions);
      box.append(head);
      return;
    }

    let label = STATE_LABEL[st.state] ? t(STATE_LABEL[st.state]) : st.state;
    if (st.state === 'queued' && st.position) label = t('state_queued_pos', st.position);
    if (st.state === 'transcribing' && st.progress != null) label += ' ' + Math.round(st.progress * 100) + '%';
    head.append(el('span', 'wwt-spinner'), el('span', 'wwt-label', label));
    const actions = el('span', 'wwt-actions');
    actions.append(button(t('box_cancel'), null, () => send({ cmd: 'cancel', key })));
    head.append(actions);
    box.append(head);
    if (st.partial) box.append(el('div', 'wwt-text wwt-partial', st.partial));
  }

  function renderKey(key) {
    document.querySelectorAll('.wwt-box:not(.wwt-trbox)').forEach((box) => {
      if (box.dataset.key === key) renderBox(box, key);
    });
  }

  function placeBox(msgEl, box) {
    const container = msgEl.querySelector('[data-testid="msg-container"]');
    if (!container || !container.parentElement) return false;
    if (box.previousElementSibling !== container) container.insertAdjacentElement('afterend', box);
    // Il riquadro ha la larghezza della bolla e ne riprende il bordo sinistro (in arrivo)
    // o destro (inviati): lo scarto si misura dopo l'inserimento e si somma al margine attuale.
    const fromMe = msgEl.getAttribute('data-wwt-from-me') === '1';
    box.classList.toggle('wwt-out', fromMe);
    const cr = container.getBoundingClientRect();
    if (cr.width <= 0) return true;
    box.style.width = Math.round(cr.width) + 'px';
    const br = box.getBoundingClientRect();
    if (fromMe) {
      const cur = parseFloat(box.style.marginRight) || 0;
      const delta = br.right - cr.right;
      if (Math.abs(delta) > 1) box.style.marginRight = Math.max(0, Math.round(cur + delta)) + 'px';
    } else {
      const cur = parseFloat(box.style.marginLeft) || 0;
      const delta = cr.left - br.left;
      if (Math.abs(delta) > 1) box.style.marginLeft = Math.max(0, Math.round(cur + delta)) + 'px';
    }
    return true;
  }

  function scan() {
    const voices = document.querySelectorAll('#main [data-wwt-voice="1"]');
    const toAsk = [];
    for (const msgEl of voices) {
      const key = msgEl.getAttribute('data-wwt-key');
      if (!key) continue;
      let box = msgEl.querySelector(':scope .wwt-box');
      if (box && box.dataset.key !== key) {
        box.remove();
        box = null;
      }
      if (!box) {
        box = el('div', 'wwt-box');
        box.dataset.key = key;
      }
      if (!placeBox(msgEl, box)) continue;
      if (!asked.has(key)) {
        asked.add(key);
        toAsk.push({ key, fromMe: msgEl.getAttribute('data-wwt-from-me') === '1' });
      }
      renderBox(box, key);
    }
    if (toAsk.length) {
      send({ cmd: 'get', keys: toAsk.map((x) => x.key) }).then((res) => {
        if (!res) return;
        for (const { key, fromMe } of toAsk) {
          if (res[key]) {
            states.set(key, res[key]);
            renderKey(key);
          } else if (settings.autoVisible) {
            send({ cmd: 'autoEnqueue', key, fromMe, visible: true });
          }
        }
      });
    }
  }

  // ---------- traduzione dei messaggi scritti ----------

  // Stati: offer (lingua diversa, si traduce a richiesta), running, done, error, same
  // (nella lingua dell'utente o senza parole da tradurre: nessun riquadro).
  const trStates = new Map();
  const trSeen = new Set(); // chiavi già esaminate
  let trCfg = null;
  let trCfgAt = 0;
  let trBusy = false;
  const TR_CFG_TTL_MS = 60000;
  // Sotto questa percentuale una lingua riconosciuta con poca sicurezza non conta.
  const TR_MIN_PERCENT = 60;

  async function trConfig() {
    if (trCfg && Date.now() - trCfgAt < TR_CFG_TTL_MS) return trCfg;
    const c = await send({ cmd: 'trConfig' });
    if (c) {
      trCfg = c;
      trCfgAt = Date.now();
    }
    return trCfg;
  }

  async function detect(text) {
    try {
      if (chrome.i18n.detectLanguage) return await chrome.i18n.detectLanguage(text);
    } catch (_) { /* si chiede al service worker */ }
    return send({ cmd: 'detectLanguage', text });
  }

  // Lingua da cui tradurre un messaggio in arrivo, o null se non va tradotto; skip: nessuna
  // lettera fuori dai link, niente riquadro e niente 🌐. Con la lingua della chat il messaggio
  // si considera in quella lingua, salvo che il browser lo riconosca con sicurezza nella
  // lingua dell'utente; se la lingua della chat è quella dell'utente non si traduce.
  async function incomingLanguage(key, text, cfg) {
    if (!hasWords(text)) return { skip: true };
    const target = baseLang(cfg.target);
    const chatLang = chatLangOf(chatOfKey(key));
    const res = await detect(text);
    if (chatLang) {
      if (chatLang === target) return null;
      const top = res && res.languages && res.languages[0];
      if (res && res.isReliable && top && baseLang(top.language) === target) return null;
      return { language: chatLang };
    }
    const lang = foreignLanguage(res, cfg.target);
    return lang ? { language: lang } : null;
  }

  function foreignLanguage(res, target) {
    const top = res && res.languages && res.languages[0];
    if (!top || !top.language || top.language === 'und') return null;
    const lang = top.language.split('-')[0];
    if (lang === String(target || '').split('-')[0]) return null;
    if (!res.isReliable && top.percentage < TR_MIN_PERCENT) return null;
    return lang;
  }

  function langName(code) {
    try {
      const ui = chrome.i18n.getUILanguage();
      const n = new Intl.DisplayNames([ui], { type: 'language' }).of(code);
      return n || code;
    } catch (_) {
      return code;
    }
  }

  const capitalized = (s) => (s ? s.charAt(0).toLocaleUpperCase() + s.slice(1) : s);

  // Nome della lingua di un messaggio, con "(chat)" se coincide con la lingua della sua chat.
  function langLabel(code, key) {
    return code && baseLang(code) === chatLangOf(chatOfKey(key)) ? t('lang_from_chat', langName(code)) : langName(code);
  }

  const textEls = () => document.querySelectorAll('#main [data-wwt-text="1"][data-wwt-key]');

  // Messaggi scritti nuovi nel DOM: traduzioni salvate, poi lingua dei rimanenti; quelli
  // in un'altra lingua partono da soli se sono arrivati con WhatsApp Web aperto e il modo
  // è "auto", altrimenti ricevono il pulsante Traduci.
  async function textScan() {
    if (trBusy) return;
    trBusy = true;
    try {
      const els = [...textEls()];
      const cfg = els.length ? await trConfig() : trCfg;
      if (!cfg || !cfg.active) {
        document.querySelectorAll('.wwt-trbox:not(.wwt-compbar):not(.wwt-origbox)').forEach((b) => b.remove());
        return;
      }
      const fresh = els.filter((el) => !trSeen.has(el.getAttribute('data-wwt-key')));
      if (fresh.length) {
        const keys = fresh.map((el) => el.getAttribute('data-wwt-key'));
        keys.forEach((k) => trSeen.add(k));
        const saved = (await send({ cmd: 'trGet', keys })) || {};
        const need = [];
        for (const k of keys) {
          const r = saved[k];
          if (!r) need.push(k);
          else trStates.set(k, r.state === 'done' && !r.translation ? { state: 'same' } : r);
        }
        if (need.length) {
          const texts = await pageRequest('texts', { keys: need });
          const isNew = new Map(fresh.map((el) => [el.getAttribute('data-wwt-key'), el.getAttribute('data-wwt-new') === '1']));
          const toSend = [];
          for (const { key, text } of texts) {
            const found = await incomingLanguage(key, text, cfg);
            const lang = found && found.language;
            if (found && found.skip) {
              trStates.set(key, { state: 'skip' });
            } else if (!lang) {
              trStates.set(key, { state: 'same' });
            } else if (cfg.mode === 'auto' && isNew.get(key)) {
              trStates.set(key, { state: 'running', language: lang, text });
              toSend.push({ key, text, language: lang });
            } else {
              trStates.set(key, { state: 'offer', language: lang, text });
            }
          }
          if (toSend.length) send({ cmd: 'trEnqueue', items: toSend });
        }
      }
      for (const el of textEls()) placeTrBox(el);
    } catch (_) {
      /* il prossimo giro riprova */
    } finally {
      trBusy = false;
    }
  }

  function placeTrBox(msgEl) {
    const key = msgEl.getAttribute('data-wwt-key');
    const st = trStates.get(key);
    let box = msgEl.querySelector(':scope .wwt-trbox');
    if (box && box.dataset.key !== key) {
      box.remove();
      box = null;
    }
    const chip = msgEl.querySelector(':scope .wwt-chipwrap');
    if (st && st.state === 'skip') {
      if (box) box.remove();
      if (chip) chip.remove();
      return;
    }
    if (st && st.state === 'same') {
      if (box) box.remove();
      placeTrChip(msgEl, key);
      return;
    }
    if (chip) chip.remove();
    if (!st) {
      if (box) box.remove();
      return;
    }
    if (!box) {
      box = el('div', 'wwt-box wwt-trbox');
      box.dataset.key = key;
    }
    if (!placeBox(msgEl, box)) return;
    renderTr(box, key);
  }

  function renderTrKey(key) {
    for (const msgEl of textEls()) if (msgEl.getAttribute('data-wwt-key') === key) placeTrBox(msgEl);
  }

  function requestTranslation(key) {
    const st = trStates.get(key);
    if (!st || !st.text) return;
    trStates.set(key, { ...st, state: 'running', errors: null });
    renderTrKey(key);
    send({ cmd: 'trEnqueue', items: [{ key, text: st.text, language: st.language }] });
  }

  // Lingua scelta a mano: quella dell'utente vuol dire "non tradurre"; un'altra traduce di
  // nuovo indicandola all'IA; null lascia che la riconosca l'IA.
  async function chooseLanguage(key, lang) {
    const target = (trCfg && trCfg.target) || 'it';
    const prev = trStates.get(key) || {};
    if (lang === target) {
      trStates.set(key, { state: 'same', manual: true });
      renderTrKey(key);
      send({ cmd: 'trSetSame', key, language: target });
      return;
    }
    let text = prev.text;
    if (!text) {
      const got = await pageRequest('texts', { keys: [key] }).catch(() => []);
      text = got && got[0] && got[0].text;
    }
    if (!text) return;
    trStates.set(key, { state: 'running', language: lang, userLang: !!lang, text });
    renderTrKey(key);
    send({ cmd: 'trEnqueue', items: [lang ? { key, text, language: lang } : { key, text }] });
  }

  function textLangSelect(key, st) {
    const target = (trCfg && trCfg.target) || 'it';
    const lang = st.language || '';
    const first = [];
    if (lang && lang !== target) first.push([lang, langLabel(lang, key)]);
    first.push([target, t('lang_no_translate', langName(target))]);
    return langSelect('wwt-lang', t('lang_menu_text'), first, lang || target, (v) => chooseLanguage(key, v), t('lang_text_title'));
  }

  // Messaggi senza riquadro (giudicati nella lingua dell'utente): un "🌐" al passaggio del
  // mouse permette di tradurli lo stesso.
  function placeTrChip(msgEl, key) {
    let wrap = msgEl.querySelector(':scope .wwt-chipwrap');
    if (wrap && wrap.dataset.key !== key) {
      wrap.remove();
      wrap = null;
    }
    if (!wrap) {
      wrap = el('div', 'wwt-chipwrap');
      wrap.dataset.key = key;
      wrap.append(langSelect('wwt-chip', t('lang_menu_chip'), [['', '🌐', { hidden: true }], ['__ai', t('lang_detect_ai')]], '',
        (v) => chooseLanguage(key, v === '__ai' ? null : v), t('lang_chip_title')));
    }
    placeBox(msgEl, wrap);
  }

  function renderTr(box, key) {
    const st = trStates.get(key);
    const sig = JSON.stringify(st) + '|' + (trCfg && trCfg.provider) + '|' + chatLangOf(chatOfKey(key));
    if (box.__wwtSig === sig) return;
    box.__wwtSig = sig;
    box.replaceChildren();
    box.dataset.state = st.state;
    box.classList.toggle('wwt-slim', st.state === 'offer');
    const head = el('div', 'wwt-head');
    head.append(el('span', 'wwt-icon', '🌐'));
    const actions = el('span', 'wwt-actions');
    if (st.state === 'offer') {
      head.append(textLangSelect(key, st));
      actions.append(button(t('tr_translate'), t('tr_translate_title'), () => requestTranslation(key)));
      head.append(actions);
      box.append(head);
      return;
    }
    if (st.state === 'running') {
      head.append(el('span', 'wwt-spinner'), el('span', 'wwt-label', trCfg && trCfg.provider ? t('tr_running', trCfg.provider) : t('tr_running_ai')));
      box.append(head);
      return;
    }
    if (st.state === 'error') {
      head.append(textLangSelect(key, st));
      actions.append(button(t('box_retry'), null, () => requestTranslation(key)));
      head.append(actions);
      const why = (st.errors || []).map((e) => (e.name ? e.name + ': ' : '') + aiErrText(e.code)).join('; ');
      box.append(head, el('div', 'wwt-note', '⚠ ' + t('tr_failed', why || t('ai_err_http'))));
      return;
    }
    head.append(el('span', 'wwt-label wwt-grow0', t('box_translation') + ' ·'), textLangSelect(key, st),
      el('span', 'wwt-label', (st.target ? '→ ' + st.target : '') + (st.provider ? ' · ' + st.provider : '')));
    actions.append(
      button(t('box_copy'), t('tr_copy_title'), (ev) => {
        navigator.clipboard.writeText(st.translation || '').then(() => {
          ev.target.textContent = t('box_copied');
          setTimeout(() => (ev.target.textContent = t('box_copy')), 1200);
        });
      }),
    );
    head.append(actions);
    // wwt-final-tr segna la traduzione, che page.js aggiunge al testo copiato.
    box.append(head, el('div', 'wwt-text wwt-final-tr', st.translation || ''));
  }

  // Dal popup: traduce i messaggi scritti in un'altra lingua già caricati nella chat aperta.
  async function translateChat() {
    const cfg = await trConfig();
    if (!cfg || !cfg.active) throw new Error(t('tr_off'));
    const { items } = await pageRequest('chatTexts');
    const saved = (await send({ cmd: 'trGet', keys: items.map((i) => i.key) })) || {};
    const toSend = [];
    for (const { key, text } of items) {
      trSeen.add(key);
      if (saved[key] && saved[key].state === 'done') {
        trStates.set(key, saved[key].translation ? saved[key] : { state: 'same' });
        continue;
      }
      const found = await incomingLanguage(key, text, cfg);
      const lang = found && found.language;
      if (!lang) {
        trStates.set(key, { state: found && found.skip ? 'skip' : 'same' });
        continue;
      }
      trStates.set(key, { state: 'running', language: lang, text });
      toSend.push({ key, text, language: lang });
    }
    if (toSend.length) send({ cmd: 'trEnqueue', items: toSend });
    for (const msgEl of textEls()) placeTrBox(msgEl);
    return toSend.length;
  }

  // ---------- etichetta e pannello della lingua della chat ----------

  let chipEl = null;
  let panelEl = null;
  let chatAsking = false;

  function placeChatChip() {
    const header = document.querySelector('#main header');
    if (!header || !currentChat) {
      if (chipEl) chipEl.remove();
      return;
    }
    if (!chipEl) {
      chipEl = el('button', 'wwt-chatlang');
      chipEl.type = 'button';
      for (const ev of ['mousedown', 'pointerdown']) chipEl.addEventListener(ev, (e) => e.stopPropagation());
      chipEl.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (panelEl) closeChatPanel();
        else openChatPanel();
      });
    }
    const lang = chatLangOf(currentChat);
    const label = '🌐 ' + (lang ? capitalized(langName(lang)) : t('chat_lang_auto')) + ' ▾';
    if (chipEl.textContent !== label) chipEl.textContent = label;
    chipEl.classList.toggle('wwt-auto', !lang);
    chipEl.title = t('chat_lang_title');
    const icons = header.lastElementChild;
    if (icons && icons !== chipEl && chipEl.nextElementSibling !== icons) icons.before(chipEl);
  }

  function openChatPanel() {
    closeChatPanel();
    const chat = currentChat;
    if (!chat || !chipEl || !chipEl.isConnected) return;
    const cur = chatLangs[chat] || {};
    const own = baseLang(trCfg && trCfg.target);
    const panel = el('div', 'wwt-chatpanel');
    const header = document.querySelector('#main header');
    if (header) {
      const cs = getComputedStyle(document.querySelector('#main') || header);
      panel.style.color = cs.color;
    }
    panel.append(el('div', 'wwt-cp-title', t('chat_lang_menu')));
    panel.append(langSelect('wwt-cp-select', t('chat_lang_menu'), [['', t('chat_lang_auto')]], cur.lang || '',
      (v) => saveChatLang(chat, v ? { lang: v, typing: true } : null)));
    if (cur.lang) {
      const row = el('label', 'wwt-cp-check');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = cur.typing !== false && cur.lang !== own;
      cb.disabled = cur.lang === own;
      cb.addEventListener('change', () => saveChatLang(chat, { ...cur, typing: cb.checked }));
      row.append(cb, el('span', null, t('chat_lang_typing', langName(cur.lang))));
      panel.append(row);
    }
    panel.append(el('div', 'wwt-cp-hint', cur.lang ? t('chat_lang_hint', langName(cur.lang)) : t('chat_lang_hint_auto')));
    for (const ev of ['mousedown', 'pointerdown', 'click', 'keydown']) panel.addEventListener(ev, (e) => {
      if (ev === 'keydown' && e.key === 'Escape') closeChatPanel();
      e.stopPropagation();
    });
    document.body.append(panel);
    const r = chipEl.getBoundingClientRect();
    panel.style.top = Math.round(r.bottom + 6) + 'px';
    panel.style.left = Math.round(Math.max(8, Math.min(r.right - panel.offsetWidth, window.innerWidth - panel.offsetWidth - 8))) + 'px';
    panelEl = panel;
  }

  function closeChatPanel() {
    if (panelEl) panelEl.remove();
    panelEl = null;
  }

  const onOutsideDown = (e) => {
    if (panelEl && !panelEl.contains(e.target) && !(chipEl && chipEl.contains(e.target))) closeChatPanel();
  };
  document.addEventListener('mousedown', onOutsideDown, true);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.chatLangs && panelEl) openChatPanel();
  });

  // ---------- testo scritto prima di tradurlo, sotto i messaggi inviati ----------

  const origStates = new Map(); // chiave -> {original, at}
  const origAsked = new Set();
  let expectSent = null; // {chat, original, at}: messaggio tradotto appena mandato

  function onSentText(key, chat) {
    const e = expectSent;
    if (!e || e.chat !== chat || Date.now() - e.at > 20000) return;
    expectSent = null;
    const rec = { original: e.original, at: Date.now() };
    origStates.set(key, rec);
    origAsked.add(key);
    chrome.storage.local.set({ ['o:' + key]: rec });
    schedule();
  }

  function origScan() {
    const els = [...document.querySelectorAll('#main [data-wwt-out-text="1"][data-wwt-key]')];
    const ask = els.map((m) => m.getAttribute('data-wwt-key')).filter((k) => !origAsked.has(k));
    if (ask.length) {
      ask.forEach((k) => origAsked.add(k));
      chrome.storage.local.get(ask.map((k) => 'o:' + k)).then((res) => {
        let any = false;
        for (const k of ask) {
          if (res['o:' + k]) {
            origStates.set(k, res['o:' + k]);
            any = true;
          }
        }
        if (any) schedule();
      });
    }
    for (const msgEl of els) {
      const key = msgEl.getAttribute('data-wwt-key');
      const rec = origStates.get(key);
      let box = msgEl.querySelector(':scope .wwt-origbox');
      if (box && box.dataset.key !== key) {
        box.remove();
        box = null;
      }
      if (!rec) {
        if (box) box.remove();
        continue;
      }
      if (!box) {
        box = el('div', 'wwt-box wwt-trbox wwt-origbox');
        box.dataset.key = key;
        box.dataset.state = 'done';
        const head = el('div', 'wwt-head');
        head.append(el('span', 'wwt-icon', '✎'), el('span', 'wwt-label', t('orig_label')));
        // wwt-final-orig segna il testo che page.js aggiunge al testo copiato.
        box.append(head, el('div', 'wwt-text wwt-final-orig', rec.original));
      }
      placeBox(msgEl, box);
    }
  }

  // ---------- traduzione del messaggio in scrittura ----------
  //
  // Dopo COMPOSE_DEBOUNCE_MS senza tasti il testo della casella va all'IA, una richiesta per
  // volta; le traduzioni restano in comp.cache per testo. Invio (o il pulsante di invio)
  // riscrive la casella con la traduzione e la manda; se la traduzione del testo attuale non
  // c'è ancora la aspetta fino a SEND_WAIT_MS, e senza traduzione non manda niente.
  const COMPOSE_DEBOUNCE_MS = 700;
  const SEND_WAIT_MS = 10000;
  const MENTION_TOKEN = /⟦M(\d+)⟧/g;
  const comp = {
    timer: null, at: 0, inflight: null, again: false, cache: new Map(), off: false,
    sending: null, read: null, bar: null, failedSend: false, lastShown: null, hostOld: false,
  };
  let bypass = false;

  // Lingua della chat e lingua dell'utente se la traduzione mentre si scrive vale per la chat aperta.
  function composerTarget() {
    const c = chatLangs[currentChat];
    if (!c || !c.lang || c.typing === false || !trCfg || !(trCfg.accounts > 0)) return null;
    const own = baseLang(trCfg.target);
    return c.lang === own ? null : { lang: c.lang, own };
  }

  // Vero se la chat aperta chiede la traduzione mentre si scrive: finché la configurazione
  // dell'IA non è arrivata dal componente si considera di sì, così Invio non manda l'originale.
  function composerWanted() {
    const c = chatLangs[currentChat];
    if (!c || !c.lang || c.typing === false || comp.hostOld) return false;
    return trCfg ? !!composerTarget() : true;
  }

  async function composerTargetReady() {
    if (!trCfg) await trConfig();
    return composerTarget();
  }

  const composerOf = (node) => (node && node.closest ? node.closest('#main footer [contenteditable="true"]') : null);
  const cacheKey = (lang, text) => lang + '\u0000' + text;
  const translatable = (r) => !!(r && r.ok && r.text.trim() && hasWords(r.text.replace(MENTION_TOKEN, ' ')));
  const nextFrame = () => new Promise((res) => requestAnimationFrame(() => setTimeout(res, 0)));

  function composerReset() {
    clearTimeout(comp.timer);
    comp.timer = null;
    stopSending();
    comp.off = false;
    comp.read = null;
    comp.again = false;
    comp.failedSend = false;
    hideBar();
  }

  async function composerRead() {
    try {
      return await pageRequest('composerRead', {}, 5000);
    } catch (_) {
      return null;
    }
  }

  function onComposerInput() {
    comp.at = Date.now();
    clearTimeout(comp.timer);
    comp.timer = null;
    if (!composerWanted()) {
      hideBar();
      return;
    }
    if (comp.bar) comp.bar.classList.add('wwt-stale');
    comp.timer = setTimeout(composerRefresh, COMPOSE_DEBOUNCE_MS);
  }

  async function composerRefresh() {
    comp.timer = null;
    const target = await composerTargetReady();
    if (!target) {
      hideBar();
      return;
    }
    const r = await composerRead();
    comp.read = r;
    if (!r || !r.ok || !r.text.trim()) {
      comp.off = false;
      hideBar();
      return;
    }
    if (comp.off || !translatable(r)) {
      hideBar();
      return;
    }
    if (comp.hostOld) {
      renderBar({ hostOld: true });
      return;
    }
    const k = cacheKey(target.lang, r.text);
    const hit = comp.cache.get(k);
    if (hit) {
      afterResult(k, hit, r);
      return;
    }
    if (comp.inflight) {
      comp.again = true;
      renderBar({ busy: true });
      return;
    }
    translateDraft(target, r, k);
  }

  async function translateDraft(target, r, k) {
    comp.inflight = k;
    renderBar({ busy: true });
    let entry;
    const plain = r.text.replace(MENTION_TOKEN, ' ');
    const det = await detect(plain);
    const top = det && det.languages && det.languages[0];
    if (det && det.isReliable && top && baseLang(top.language) === target.lang) {
      entry = { same: true };
    } else {
      const res = await send({ cmd: 'trOut', text: r.text, target: target.lang, source: target.own });
      if (res && res.ok) entry = res.translation ? { translation: res.translation, provider: res.provider } : { same: true };
      else entry = { error: true, hostOld: !!(res && res.hostOld), errors: (res && res.errors) || [{ code: 'host' }] };
    }
    comp.inflight = null;
    if (entry.hostOld) comp.hostOld = true;
    comp.cache.set(k, entry);
    if (comp.cache.size > 50) comp.cache.delete(comp.cache.keys().next().value);
    if (comp.timer) return;
    if (comp.again) {
      comp.again = false;
      comp.timer = setTimeout(composerRefresh, Math.max(0, COMPOSE_DEBOUNCE_MS - (Date.now() - comp.at)));
      return;
    }
    composerRefresh();
  }

  function afterResult(k, entry, r) {
    const s = comp.sending;
    if (s && s.k === k) {
      stopSending();
      if (entry.error) {
        comp.failedSend = true;
        renderBar({ entry, r });
      } else if (entry.same) {
        sendNow();
      } else {
        sendTranslated(entry, r);
      }
      return;
    }
    if (entry.same) {
      hideBar();
      return;
    }
    renderBar({ entry, r });
  }

  async function composerSend(original) {
    if (original) {
      sendNow();
      return;
    }
    // L'invio è in attesa da subito: Esc e gli altri tasti restano alla barra anche mentre
    // si leggono configurazione e casella.
    stopSending();
    const token = { k: null, timer: setTimeout(sendTimedOut, SEND_WAIT_MS) };
    comp.sending = token;
    const target = await composerTargetReady();
    const r = await composerRead();
    if (comp.sending !== token) return;
    if (!target || comp.off || comp.hostOld || !translatable(r)) {
      sendNow();
      return;
    }
    comp.read = r;
    const k = cacheKey(target.lang, r.text);
    let hit = comp.cache.get(k);
    if (hit && hit.error) {
      comp.cache.delete(k);
      hit = null;
    }
    if (hit && hit.same) {
      sendNow();
      return;
    }
    if (hit) {
      sendTranslated(hit, r);
      return;
    }
    clearTimeout(comp.timer);
    comp.timer = null;
    comp.failedSend = false;
    token.k = k;
    renderBar({ busy: true });
    if (comp.inflight) comp.again = true;
    else translateDraft(target, r, k);
  }

  function stopSending() {
    if (comp.sending) clearTimeout(comp.sending.timer);
    comp.sending = null;
  }

  function sendTimedOut() {
    if (!comp.sending) return;
    stopSending();
    comp.failedSend = true;
    renderBar({ entry: { error: true, errors: [{ code: 'timeout' }] }, r: comp.read });
  }

  function cancelSend() {
    stopSending();
    composerRefresh();
  }

  function retryDraft() {
    const target = composerTarget();
    if (target && comp.read && comp.read.ok) comp.cache.delete(cacheKey(target.lang, comp.read.text));
    comp.failedSend = false;
    composerRefresh();
  }

  // Ogni segnaposto ⟦1⟧…⟦n⟧ compare una sola volta, e nessun altro.
  function mentionsKept(text, n) {
    const seen = new Map();
    for (const m of String(text).matchAll(MENTION_TOKEN)) seen.set(m[1], (seen.get(m[1]) || 0) + 1);
    if (seen.size !== n) return false;
    for (let i = 1; i <= n; i++) if (seen.get(String(i)) !== 1) return false;
    return true;
  }

  async function sendTranslated(entry, r) {
    stopSending();
    comp.sending = { k: null, timer: null };
    if (!mentionsKept(entry.translation, (r.mentions || []).length)) {
      stopSending();
      comp.failedSend = true;
      renderBar({ entry: { error: true, errors: [{ code: 'mentions' }] }, r });
      return;
    }
    try {
      await pageRequest('composerWrite', { text: entry.translation }, 5000);
    } catch (_) {
      stopSending();
      comp.failedSend = true;
      renderBar({ entry: { error: true, errors: [{ code: 'composer' }] }, r });
      return;
    }
    expectSent = { chat: currentChat, original: r.plain, at: Date.now() };
    await nextFrame();
    sendNow();
  }

  // Pulsante di invio: l'icona si chiama "...send..." nel titolo dell'SVG o in data-icon.
  function sendButton() {
    for (const b of document.querySelectorAll('#main footer button, #main footer [role="button"]')) {
      const title = b.querySelector('svg title');
      const icon = b.querySelector('[data-icon]');
      const name = (title && title.textContent) || (icon && icon.getAttribute('data-icon')) || '';
      if (/(^|-)send(-|$)/.test(name)) return b;
    }
    return null;
  }

  // Invio con il pulsante di WhatsApp, o con un Invio simulato nella casella se il pulsante manca.
  function sendNow() {
    const b = sendButton();
    bypass = true;
    try {
      if (b) {
        b.click();
      } else {
        const ed = document.querySelector('#main footer [contenteditable="true"]');
        if (ed) ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      }
    } finally {
      bypass = false;
    }
    stopSending();
    comp.off = false;
    comp.failedSend = false;
    hideBar();
  }

  function hideBar() {
    if (comp.bar) comp.bar.remove();
    comp.bar = null;
    comp.lastShown = null;
  }

  function compErrText(code) {
    if (code === 'mentions') return t('comp_err_mentions');
    if (code === 'composer') return t('comp_err_composer');
    if (code === 'host') return t('err_host_no_reply');
    return aiErrText(code);
  }

  // Testo della traduzione con i segnaposto ⟦n⟧ mostrati come le menzioni della casella.
  function appendWithMentions(div, text, names) {
    let last = 0;
    for (const m of String(text).matchAll(MENTION_TOKEN)) {
      if (m.index > last) div.append(text.slice(last, m.index));
      div.append(el('span', 'wwt-men', names[Number(m[1]) - 1] || '@'));
      last = m.index + m[0].length;
    }
    if (last < text.length) div.append(text.slice(last));
  }

  // Primo sfondo non trasparente risalendo da node: la barra lo riprende, così il tema
  // chiaro o scuro di WhatsApp vale anche per lei e la chat non si vede attraverso.
  function solidBackground(node) {
    for (let n = node; n && n.nodeType === 1; n = n.parentElement) {
      const bg = getComputedStyle(n).backgroundColor;
      const m = /rgba?\(([^)]+)\)/.exec(bg);
      const alpha = m ? m[1].split(',').map(Number)[3] : 1;
      if (m && (alpha === undefined || alpha > 0.9)) return bg;
    }
    return '';
  }

  function renderBar(view) {
    const footer = document.querySelector('#main footer');
    const target = composerTarget();
    if (!footer || !target) {
      hideBar();
      return;
    }
    let bar = comp.bar;
    if (!bar) {
      bar = el('div', 'wwt-box wwt-trbox wwt-compbar');
      for (const ev of ['mousedown', 'pointerdown', 'click', 'keydown']) bar.addEventListener(ev, (e) => e.stopPropagation());
      comp.bar = bar;
    }
    if (footer.firstElementChild !== bar) footer.prepend(bar);
    bar.style.backgroundColor = solidBackground(document.querySelector('#main footer [contenteditable="true"]') || footer);
    bar.replaceChildren();
    bar.classList.remove('wwt-stale');
    const head = el('div', 'wwt-head');
    head.append(el('span', 'wwt-icon', '🌐'));
    const actions = el('span', 'wwt-actions');
    const off = () => button('✕', t('comp_off_title'), () => {
      comp.off = true;
      hideBar();
    });
    const name = capitalized(langName(target.lang));
    if (view.hostOld) {
      head.append(el('span', 'wwt-label', name));
      actions.append(off());
      head.append(actions);
      bar.append(head, el('div', 'wwt-note', '⚠ ' + t('comp_host_old')));
      return;
    }
    const sending = !!comp.sending;
    const entry = view.entry || null;
    if (sending || view.busy) head.append(el('span', 'wwt-spinner'));
    let label = name;
    if (sending) label = t('comp_waiting');
    else if (view.busy) label = name + ' · ' + t('comp_translating');
    else if (entry && entry.provider) label = name + ' · ' + entry.provider;
    head.append(el('span', 'wwt-label', label));
    if (sending) actions.append(button(t('box_cancel'), null, cancelSend));
    if (entry && entry.error) actions.append(button(t('box_retry'), null, retryDraft));
    actions.append(button(t('comp_original'), t('comp_original_title'), () => sendNow()));
    if (!sending) actions.append(off());
    head.append(actions);
    bar.append(head);
    if (entry && entry.error) {
      const why = (entry.errors || []).map((e) => (e.name ? e.name + ': ' : '') + compErrText(e.code)).join('; ');
      bar.append(el('div', 'wwt-note', '⚠ ' + t('tr_failed', why || t('ai_err_http')) + (comp.failedSend ? ' ' + t('comp_not_sent') : '')));
      return;
    }
    if (entry && entry.translation) comp.lastShown = { translation: entry.translation, mentions: (view.r && view.r.mentions) || [] };
    const shown = comp.lastShown;
    if (shown) {
      const body = el('div', 'wwt-text wwt-comp-text');
      appendWithMentions(body, shown.translation, shown.mentions);
      if (view.busy || sending) body.classList.add('wwt-faded');
      bar.append(body);
    }
  }

  function composerTick() {
    if (!currentChat && !chatAsking) {
      chatAsking = true;
      pageRequest('activeChat', {}, 5000)
        .then((info) => setCurrentChat((info && info.id) || ''))
        .catch(() => {})
        .finally(() => { chatAsking = false; });
    }
    if (chatLangOf(currentChat)) trConfig();
    const footer = document.querySelector('#main footer');
    if (comp.bar) {
      if (!footer || !composerTarget()) hideBar();
      else if (footer.firstElementChild !== comp.bar) footer.prepend(comp.bar);
    }
  }

  const onComposerInputEvent = (e) => {
    if (alive() && composerOf(e.target)) onComposerInput();
  };
  const onComposerKeyDown = (e) => {
    if (bypass || !alive()) return;
    const ed = composerOf(e.target);
    if (!ed) return;
    if (comp.sending) {
      if (e.key === 'Escape') cancelSend();
      if (!['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
      return;
    }
    if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.metaKey || e.isComposing) return;
    if (!composerWanted()) return;
    // Con l'elenco delle menzioni o delle emoji aperto Invio sceglie una voce.
    if (ed.getAttribute('aria-activedescendant') || ed.getAttribute('aria-expanded') === 'true') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    composerSend(e.ctrlKey);
  };
  const onSendClick = (e) => {
    if (bypass || !alive()) return;
    const b = sendButton();
    if (!b || !(e.target instanceof Node) || !b.contains(e.target)) return;
    if (!comp.sending && !composerWanted()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!comp.sending) composerSend(false);
  };
  // Lexical inserisce il testo intercettando beforeinput, quindi input non sempre arriva:
  // ogni evento che può cambiare il testo riavvia l'attesa.
  const COMPOSER_EVENTS = ['beforeinput', 'input', 'keyup', 'paste', 'cut', 'drop'];
  for (const ev of COMPOSER_EVENTS) window.addEventListener(ev, onComposerInputEvent, true);
  window.addEventListener('keydown', onComposerKeyDown, true);
  window.addEventListener('click', onSendClick, true);
  stoppers.push(
    () => COMPOSER_EVENTS.forEach((ev) => window.removeEventListener(ev, onComposerInputEvent, true)),
    () => window.removeEventListener('keydown', onComposerKeyDown, true),
    () => window.removeEventListener('click', onSendClick, true),
    () => document.removeEventListener('mousedown', onOutsideDown, true),
  );

  let scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      if (!alive()) return;
      try { scan(); } catch (_) { /* il prossimo giro riprova */ }
      try { placeChatChip(); } catch (_) { /* il prossimo giro riprova */ }
      try { origScan(); } catch (_) { /* il prossimo giro riprova */ }
      try { composerTick(); } catch (_) { /* il prossimo giro riprova */ }
      textScan();
    }, 150);
  }
  const observer = new MutationObserver(schedule);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-wwt-voice', 'data-wwt-text', 'data-wwt-key'],
  });
  const timer = setInterval(schedule, 2000);

  // I riquadri in uno stato in corso chiedono di nuovo lo stato ogni 15 secondi: la
  // richiesta risveglia il service worker, che riprende i lavori salvati se era stato
  // terminato. Un lavoro che il service worker non conosce più torna a "Trascrivi".
  const BUSY = new Set(['queued', 'downloading', 'waiting', 'waiting_lock', 'loading_model', 'transcribing']);
  const refresher = setInterval(() => {
    if (!alive()) return;
    // Le revisioni in corso si rileggono anche loro; quelle ferme da troppo si ridisegnano.
    for (const [key, st] of states) if (st.state === 'done' && st.review && st.review.state === 'running') renderKey(key);
    const keys = [...states]
      .filter(([, st]) => BUSY.has(st.state) || (st.state === 'done' && st.review && st.review.state === 'running'))
      .map(([key]) => key);
    if (!keys.length) return;
    send({ cmd: 'get', keys }).then((res) => {
      if (!res) return;
      for (const key of keys) {
        const prev = states.get(key);
        if (!prev) continue;
        if (prev.state === 'done') {
          if (res[key] && res[key].state === 'done') states.set(key, res[key]);
          renderKey(key);
          continue;
        }
        if (!BUSY.has(prev.state)) continue;
        states.set(key, res[key] || { state: 'none' });
        renderKey(key);
      }
    });
  }, 15000);
  stoppers.push(() => observer.disconnect(), () => clearInterval(timer), () => clearInterval(refresher));
  schedule();
})();
