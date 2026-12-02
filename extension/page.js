// Gira nel mondo MAIN di web.whatsapp.com: accede ai moduli interni di WhatsApp Web.
//
// Compiti:
//  - marcare nel DOM i messaggi vocali: sull'elemento [data-id] del messaggio
//    imposta data-wwt-key (id completo del messaggio), data-wwt-voice ("1"/"0")
//    e data-wwt-from-me, che content.js usa per costruire l'interfaccia; i messaggi
//    scritti in arrivo hanno data-wwt-text="1", data-wwt-key e data-wwt-new ("1" se
//    arrivati mentre WhatsApp Web era aperto);
//  - scaricare e decifrare in memoria l'audio di un vocale, su richiesta, con i
//    messaggi scritti che lo precedono se la revisione con l'IA usa il contesto;
//  - segnalare i vocali nuovi appena arrivati;
//  - restituire il testo dei messaggi scritti, su richiesta;
//  - segnalare la chat aperta e i messaggi scritti appena inviati, marcare quelli inviati
//    (data-wwt-out-text="1" e data-wwt-key);
//  - leggere e riscrivere la casella di scrittura (editor Lexical) conservando le menzioni;
//  - aggiungere al testo copiato le trascrizioni dei vocali e le traduzioni dei messaggi.
//
// Lo scambio con content.js passa da window.postMessage con il campo __wwt:
// "req" e "res" per richiesta e risposta, "evt" per gli eventi spontanei.
(() => {
  'use strict';
  if (window.__wwtPageLoaded) return;
  window.__wwtPageLoaded = true;

  const VOICE_TYPES = new Set(['ptt', 'audio']);
  const NEW_MSG_WINDOW_S = 15 * 60;
  let WA = null;

  function tryRequire(name) {
    try {
      return window.require(name);
    } catch (_) {
      return null;
    }
  }

  function loadModules() {
    if (typeof window.require !== 'function') return null;
    const collections = tryRequire('WAWebCollections');
    if (!collections || !collections.Msg || !collections.Chat) return null;
    const dl = tryRequire('WAWebDownloadManager');
    return {
      Msg: collections.Msg,
      Chat: collections.Chat,
      downloadManager: dl && dl.downloadManager,
    };
  }

  function msgKey(m) {
    return m.id && (m.id._serialized || m.id.toString());
  }

  function isVoice(m) {
    return !!m && VOICE_TYPES.has(m.type) && !m.isViewOnce;
  }

  function isIncomingText(m) {
    return !!m && m.type === 'chat' && !!m.id && !m.id.fromMe && typeof m.body === 'string' && m.body.trim() !== '';
  }

  function isOutgoingText(m) {
    return !!m && m.type === 'chat' && !!m.id && !!m.id.fromMe;
  }

  function activeChat() {
    return WA.Chat.getModelsArray().find((c) => c.active) || null;
  }

  const serialized = (wid) => (wid ? String(wid._serialized || wid) : '');

  // Chat aperta: si segnala a content.js ogni volta che cambia.
  let lastChatId = null;
  function chatInfo() {
    const chat = activeChat();
    return chat ? { id: serialized(chat.id), title: chat.formattedTitle || '' } : { id: '', title: '' };
  }
  function checkActiveChat() {
    const info = chatInfo();
    if (info.id === lastChatId) return;
    lastChatId = info.id;
    window.postMessage({ __wwt: 'evt', type: 'chat', ...info }, location.origin);
  }

  // ---------- casella di scrittura ----------
  //
  // La casella è un editor Lexical, raggiungibile dall'elemento modificabile. Lo stato non
  // si esporta in JSON (alcuni nodi di WhatsApp non lo prevedono): si legge e si riscrive con
  // i metodi dei nodi dentro read() e update(). Ogni menzione diventa il segnaposto ⟦Mn⟧ e
  // nella riscrittura torna il suo nodo originale, dove la traduzione ha messo il segnaposto.
  // Paragrafi e a capo diventano "\n"; nella riscrittura gli a capo sono nodi linebreak.
  const MENTION_RE = /⟦M(\d+)⟧/g;

  function composerEditor() {
    const el = document.querySelector('#main footer [contenteditable="true"][data-lexical-editor="true"]')
      || document.querySelector('#main footer [contenteditable="true"]');
    const editor = el && el.__lexicalEditor;
    return editor ? { el, editor } : null;
  }

  const isMentionNode = (n) => /mention/i.test(n.getType());

  // Visita i figli di root in ordine: onLeaf(node) per le foglie, "\n" tra un paragrafo e l'altro.
  function visitComposer(root, onLeaf, onBreak) {
    const walk = (node) => {
      for (const n of node.getChildren()) {
        if (!isMentionNode(n) && typeof n.getChildren === 'function') walk(n);
        else onLeaf(n);
      }
    };
    root.getChildren().forEach((p, i) => {
      if (i) onBreak();
      if (typeof p.getChildren === 'function') walk(p);
      else onLeaf(p);
    });
  }

  function readComposer() {
    const c = composerEditor();
    if (!c) return { ok: false };
    const state = c.editor.getEditorState();
    const names = [];
    let text = '';
    let plain = '';
    state.read(() => {
      visitComposer(state._nodeMap.get('root'), (n) => {
        const content = n.getTextContent();
        if (isMentionNode(n)) {
          names.push(content || '@');
          text += '⟦M' + names.length + '⟧';
          plain += content;
        } else {
          text += content;
          plain += content;
        }
      }, () => {
        text += '\n';
        plain += '\n';
      });
    });
    return { ok: true, text, plain, mentions: names };
  }

  // Sostituisce il contenuto della casella con text, in cui i segnaposto ⟦Mn⟧ tornano le
  // menzioni presenti nella casella, nello stesso ordine in cui readComposer le ha numerate.
  function writeComposer(text) {
    const c = composerEditor();
    if (!c) throw new Error('E:composer_missing');
    const { editor } = c;
    let error = null;
    editor.update(() => {
      try {
        const root = editor._pendingEditorState._nodeMap.get('root');
        const mentions = [];
        visitComposer(root, (n) => { if (isMentionNode(n)) mentions.push(n); }, () => {});
        const TextNode = editor._nodes.get('text').klass;
        const LineBreak = editor._nodes.get('linebreak').klass;
        const nodes = [];
        String(text).split('\n').forEach((line, i) => {
          if (i) nodes.push(new LineBreak());
          let last = 0;
          let m;
          MENTION_RE.lastIndex = 0;
          while ((m = MENTION_RE.exec(line))) {
            if (m.index > last) nodes.push(new TextNode(line.slice(last, m.index)));
            const mention = mentions[Number(m[1]) - 1];
            if (!mention) throw new Error('E:composer_mentions');
            nodes.push(mention);
            last = MENTION_RE.lastIndex;
          }
          if (last < line.length) nodes.push(new TextNode(line.slice(last)));
        });
        const paras = root.getChildren();
        const first = paras[0];
        first.clear();
        paras.slice(1).forEach((p) => p.remove());
        if (nodes.length) first.append(...nodes);
        first.selectEnd();
      } catch (e) {
        error = e;
      }
    }, { discrete: true });
    if (error) throw error;
    return { ok: true };
  }

  // Indice id breve (quello in data-id) -> modello, ricostruito quando non trova un id.
  let shortIndex = new Map();
  function rebuildIndex() {
    const idx = new Map();
    const chat = activeChat();
    const lists = [];
    if (chat && chat.msgs) lists.push(chat.msgs.getModelsArray());
    lists.push(WA.Msg.getModelsArray());
    for (const list of lists) {
      for (const m of list) {
        if (m && m.id && m.id.id && !idx.has(m.id.id)) idx.set(m.id.id, m);
      }
    }
    shortIndex = idx;
  }

  // Id brevi senza modello, con l'istante dell'ultimo tentativo: limita le ricostruzioni dell'indice.
  const missing = new Map();

  // Un elemento [data-id] è marcato quando data-wwt-for coincide con il suo data-id:
  // se React riusa il nodo per un altro messaggio, la marcatura si rifà.
  function tagElements() {
    let rebuilt = false;
    const els = document.querySelectorAll('#main [data-id]');
    for (const el of els) {
      const shortId = el.getAttribute('data-id');
      if (!shortId || el.getAttribute('data-wwt-for') === shortId) continue;
      let m = shortIndex.get(shortId);
      const missedAt = missing.get(shortId);
      if (!m && !rebuilt && !(missedAt && Date.now() - missedAt < 10000)) {
        rebuildIndex();
        rebuilt = true;
        m = shortIndex.get(shortId);
      }
      if (!m) {
        if (!missing.has(shortId) || Date.now() - missing.get(shortId) >= 10000) missing.set(shortId, Date.now());
        continue;
      }
      missing.delete(shortId);
      el.setAttribute('data-wwt-for', shortId);
      if (isVoice(m)) {
        el.setAttribute('data-wwt-key', msgKey(m));
        el.setAttribute('data-wwt-from-me', m.id.fromMe ? '1' : '0');
        el.setAttribute('data-wwt-duration', String(m.duration || ''));
        el.setAttribute('data-wwt-voice', '1');
        el.setAttribute('data-wwt-text', '0');
      } else if (isIncomingText(m)) {
        el.setAttribute('data-wwt-key', msgKey(m));
        el.setAttribute('data-wwt-from-me', '0');
        el.setAttribute('data-wwt-new', m.isNewMsg === true ? '1' : '0');
        el.setAttribute('data-wwt-voice', '0');
        el.setAttribute('data-wwt-text', '1');
      } else if (isOutgoingText(m)) {
        el.setAttribute('data-wwt-key', msgKey(m));
        el.setAttribute('data-wwt-from-me', '1');
        el.setAttribute('data-wwt-voice', '0');
        el.setAttribute('data-wwt-text', '0');
        el.setAttribute('data-wwt-out-text', '1');
      } else {
        el.setAttribute('data-wwt-voice', '0');
        el.setAttribute('data-wwt-text', '0');
      }
    }
  }

  // Gli ultimi messaggi scritti prima del vocale, nella sua chat, come "nome: testo" uno per
  // riga, fino a CONTEXT_MSGS messaggi e CONTEXT_CHARS caratteri.
  const CONTEXT_MSGS = 8;
  const CONTEXT_CHARS = 1500;
  function chatContext(m) {
    const chat = WA.Chat.get(m.id.remote);
    if (!chat || !chat.msgs) return null;
    const list = chat.msgs.getModelsArray();
    const i = list.indexOf(m);
    if (i < 0) return null;
    const lines = [];
    let size = 0;
    for (let j = i - 1; j >= 0 && lines.length < CONTEXT_MSGS; j--) {
      const x = list[j];
      if (!x || x.type !== 'chat' || !x.body) continue;
      const pre = prePlainText(x);
      const name = pre ? pre.replace(/^\[[^\]]*\]\s*/, '').replace(/:\s*$/, '') : '';
      const line = (name ? name + ': ' : '') + String(x.body).replace(/\s+/g, ' ').trim();
      if (size + line.length > CONTEXT_CHARS) break;
      lines.unshift(line);
      size += line.length + 1;
    }
    return lines.length ? lines.join('\n') : null;
  }

  function chatTitle(m) {
    try {
      const chat = WA.Chat.get(m.id.remote);
      return (chat && (chat.formattedTitle || (chat.contact && chat.contact.name))) || '';
    } catch (_) {
      return '';
    }
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',', 2)[1] || '');
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  async function downloadAudio(m) {
    const md = m.mediaData;
    if (md && md.mediaBlob) {
      const b = typeof md.mediaBlob.forceToBlob === 'function' ? md.mediaBlob.forceToBlob() : md.mediaBlob;
      if (b instanceof Blob) return b;
    }
    const errors = [];
    if (WA.downloadManager && m.directPath) {
      const qpl = { addAnnotations() { return this; }, addPoint() { return this; } };
      try {
        const buf = await WA.downloadManager.downloadAndMaybeDecrypt({
          directPath: m.directPath,
          encFilehash: m.encFilehash,
          filehash: m.filehash,
          mediaKey: m.mediaKey,
          mediaKeyTimestamp: m.mediaKeyTimestamp,
          type: m.type,
          mimetype: m.mimetype,
          signal: new AbortController().signal,
          downloadQpl: qpl,
        });
        return new Blob([buf], { type: m.mimetype || 'audio/ogg' });
      } catch (e) {
        errors.push('downloadAndMaybeDecrypt: ' + (e && e.message ? e.message : e));
      }
    }
    if (typeof m.downloadMedia === 'function') {
      try {
        await m.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1, isUserInitiated: true });
        const mb = m.mediaData && m.mediaData.mediaBlob;
        const b = mb && (typeof mb.forceToBlob === 'function' ? mb.forceToBlob() : mb);
        if (b instanceof Blob) return b;
        errors.push('downloadMedia: no blob');
      } catch (e) {
        errors.push('downloadMedia: ' + (e && e.message ? e.message : e));
      }
    }
    throw new Error('E:audio_unavailable:' + (errors.join(' | ') || '-'));
  }

  async function handleRequest(req) {
    if (!WA) throw new Error('E:wa_not_ready');
    switch (req.op) {
      case 'fetchAudio': {
        const m = WA.Msg.get(req.key);
        if (!m) throw new Error('E:msg_not_loaded');
        if (!isVoice(m)) throw new Error('E:not_voice');
        const blob = await downloadAudio(m);
        const out = { b64: await blobToBase64(blob), mime: blob.type, size: blob.size, duration: m.duration || null };
        if (req.context) {
          try { out.context = chatContext(m); } catch (_) { /* senza contesto */ }
        }
        return out;
      }
      case 'chatVoices': {
        const chat = activeChat();
        if (!chat) return { keys: [], title: '' };
        const keys = chat.msgs.getModelsArray().filter(isVoice).map(msgKey);
        return { keys, title: chat.formattedTitle || '' };
      }
      case 'texts': {
        const out = [];
        for (const key of req.keys || []) {
          const m = WA.Msg.get(key);
          if (isIncomingText(m)) out.push({ key, text: m.body });
        }
        return out;
      }
      case 'chatTexts': {
        const chat = activeChat();
        if (!chat) return { items: [], title: '' };
        const items = chat.msgs.getModelsArray().filter(isIncomingText).map((m) => ({ key: msgKey(m), text: m.body }));
        return { items, title: chat.formattedTitle || '' };
      }
      case 'activeChat':
        return chatInfo();
      case 'composerRead':
        return readComposer();
      case 'composerWrite':
        return writeComposer(req.text);
      case 'ready':
        return { ready: true };
      default:
        throw new Error('unknown op: ' + req.op);
    }
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data.__wwt !== 'req') return;
    const { reqId } = ev.data;
    handleRequest(ev.data)
      .then((result) => window.postMessage({ __wwt: 'res', reqId, ok: true, result }, location.origin))
      .catch((e) => window.postMessage({ __wwt: 'res', reqId, ok: false, error: String(e && e.message ? e.message : e) }, location.origin));
  });

  function onMsgAdded(m) {
    if (isOutgoingText(m) && m.isNewMsg === true) {
      window.postMessage({ __wwt: 'evt', type: 'sentText', key: msgKey(m), chat: serialized(m.id.remote) }, location.origin);
      return;
    }
    if (!isVoice(m)) return;
    const ageS = Date.now() / 1000 - (m.t || 0);
    if (m.isNewMsg !== true && ageS > NEW_MSG_WINDOW_S) return;
    window.postMessage({
      __wwt: 'evt',
      type: 'newVoice',
      key: msgKey(m),
      fromMe: !!m.id.fromMe,
      chat: chatTitle(m),
      duration: m.duration || null,
    }, location.origin);
  }

  // Copia. Con più messaggi selezionati WhatsApp scrive in text/plain un messaggio per riga
  // logica, ciascuno preceduto dal suo data-pre-plain-text, considera solo i messaggi che lo
  // hanno (i vocali no) e ferma la propagazione dell'evento. Con un solo messaggio scritto
  // selezionato scrive il testo senza prefisso; se nella selezione non c'è nessun messaggio
  // scritto non interviene. Le trascrizioni si inseriscono quindi avvolgendo, in fase di
  // cattura, il setData del DataTransfer dell'evento, e con i soli vocali selezionati si
  // scrive il testo in fase di propagazione. Il prefisso dei vocali è quello che WhatsApp
  // calcola in WAWebMessageBubbleHiddenText.
  const VOICE_MARK = '🎙 ';
  let prefixMods;
  function prefixModules() {
    if (prefixMods !== undefined) return prefixMods;
    const clock = tryRequire('WAWebClock');
    const msgG = tryRequire('WAWebFrontendMsgGetters');
    const contactG = tryRequire('WAWebContactGetters');
    const frontContactG = tryRequire('WAWebFrontendContactGetters');
    const conn = tryRequire('WAWebConnModel');
    prefixMods = clock && clock.Clock && msgG && contactG && frontContactG && conn && conn.Conn
      ? { clock: clock.Clock, msgG, contactG, frontContactG, conn: conn.Conn }
      : null;
    return prefixMods;
  }

  function prePlainText(m) {
    const P = prefixModules();
    if (!P) return null;
    const sender = P.msgG.getSenderObj(m);
    const user = P.frontContactG.getFormattedUser(sender);
    const name = P.contactG.getIsMe(sender) && P.conn.pushname ? P.conn.pushname : user != null ? user : '';
    return '[' + P.clock.timeStr(m.t) + '] ' + name + ': ';
  }

  // Messaggi della selezione in ordine di chat: i messaggi scritti con il loro prefisso, i
  // vocali trascritti con prefisso e testo. I vocali senza trascrizione non compaiono.
  function selectedItems(range) {
    const items = [];
    for (const row of document.querySelectorAll('#main [role="row"]')) {
      if (!range.intersectsNode(row)) continue;
      const msgEl = row.querySelector('[data-id]');
      if (msgEl && msgEl.getAttribute('data-wwt-voice') === '1') {
        const textEl = row.querySelector('.wwt-box[data-state="done"] .wwt-final');
        const trEl = row.querySelector('.wwt-box[data-state="done"] .wwt-final-tr');
        const m = textEl && WA.Msg.get(msgEl.getAttribute('data-wwt-key'));
        const pre = m && prePlainText(m);
        const text = textEl && textEl.textContent.trim();
        const tr = trEl && trEl.textContent.trim();
        if (pre && text) items.push({ voice: true, pre, text, tr });
        continue;
      }
      const copyable = row.querySelector('[data-pre-plain-text]');
      if (copyable) {
        const trEl = row.querySelector('.wwt-trbox[data-state="done"] .wwt-final-tr');
        const tr = trEl && trEl.textContent.trim();
        const origEl = row.querySelector('.wwt-origbox .wwt-final-orig');
        const orig = origEl && origEl.textContent.trim();
        items.push({ voice: false, pre: copyable.getAttribute('data-pre-plain-text'), tr, orig });
      }
    }
    return items;
  }

  const TRANSLATION_MARK = '    🌐 ';
  const ORIGINAL_MARK = '    ✎ ';
  // La traduzione (o il testo scritto prima di tradurlo) va sotto il messaggio, rientrata
  // anche sulle righe successive.
  const trLine = (tr, mark = TRANSLATION_MARK) => '\n' + mark + tr.replace(/\n/g, '\n    ');
  const extraLines = (it) => (it.tr ? trLine(it.tr) : '') + (it.orig ? trLine(it.orig, ORIGINAL_MARK) : '');
  const voiceLine = (it) => it.pre + VOICE_MARK + it.text + (it.tr ? trLine(it.tr) : '');

  // Ricompone il testo copiato da WhatsApp nell'ordine della chat: ogni messaggio scritto
  // con la sua traduzione sotto, i vocali al loro posto tra un messaggio e l'altro. Le
  // righe dei vocali dopo l'ultimo messaggio scritto vanno in coda.
  function mergeCopied(s, items) {
    const texts = items.filter((it) => !it.voice);
    if (texts.length === 1 && !s.startsWith(texts[0].pre)) s = texts[0].pre + s;
    const pos = new Map();
    let from = 0;
    for (const it of texts) {
      const p = s.indexOf(it.pre, from);
      if (p < 0) continue;
      pos.set(it, p);
      from = p + it.pre.length;
    }
    const found = texts.filter((it) => pos.has(it));
    const voiceLines = (list) => list.filter((it) => it.voice).map(voiceLine);
    if (!found.length) {
      const lines = voiceLines(items);
      return lines.length ? (s ? s.replace(/\n+$/, '') + '\n' : '') + lines.join('\n') : s;
    }
    const seg = new Map();
    found.forEach((it, i) => {
      const end = i + 1 < found.length ? pos.get(found[i + 1]) : s.length;
      seg.set(it, s.slice(pos.get(it), end).replace(/\n+$/, ''));
    });
    const lines = [];
    for (const it of items) {
      if (it.voice) lines.push(voiceLine(it));
      else if (seg.has(it)) lines.push(seg.get(it) + extraLines(it));
    }
    return s.slice(0, pos.get(found[0])) + lines.join('\n') + (/\n$/.test(s) ? '\n' : '');
  }

  function copyItems() {
    const sel = window.getSelection();
    if (!WA || !sel || !sel.rangeCount || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    const anchor = range.commonAncestorContainer;
    const anchorEl = anchor.nodeType === 1 ? anchor : anchor.parentElement;
    // Una selezione dentro un solo riquadro di trascrizione resta una copia normale.
    if (anchorEl && anchorEl.closest('.wwt-box')) return null;
    const items = selectedItems(range);
    return items.some((it) => it.voice || it.tr || it.orig) ? items : null;
  }

  const wrapped = new WeakSet();
  window.addEventListener('copy', (e) => {
    const dt = e.clipboardData;
    if (!dt || wrapped.has(dt)) return;
    let items;
    try { items = copyItems(); } catch (_) { return; }
    if (!items) return;
    wrapped.add(dt);
    const setData = dt.setData;
    dt.setData = function (type, value) {
      if (type === 'text/plain' && typeof value === 'string') {
        try { value = mergeCopied(value, items); } catch (_) { /* resta il testo di WhatsApp */ }
      }
      return setData.call(this, type, value);
    };
    e.__wwtItems = items;
  }, true);

  window.addEventListener('copy', (e) => {
    const items = e.__wwtItems;
    if (!items || e.defaultPrevented || !e.clipboardData) return;
    const text = items.filter((it) => it.voice).map(voiceLine).join('\n');
    DataTransfer.prototype.setData.call(e.clipboardData, 'text/plain', text);
    e.preventDefault();
  });

  function start() {
    WA = loadModules();
    if (!WA) {
      setTimeout(start, 1000);
      return;
    }
    WA.Msg.on('add', onMsgAdded);
    let scheduled = false;
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        try { tagElements(); } catch (_) { /* il prossimo giro riprova */ }
        try { checkActiveChat(); } catch (_) { /* il prossimo giro riprova */ }
      });
    };
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    setInterval(schedule, 2000);
    schedule();
    window.postMessage({ __wwt: 'evt', type: 'ready' }, location.origin);
  }

  start();
})();
