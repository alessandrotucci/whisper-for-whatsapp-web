// Service worker: lavori di trascrizione del browser, porta verso il componente locale, archivio dei risultati.
//
// La coda delle trascrizioni sta nel componente locale ed è unica per tutti i browser
// del computer: qui un vocale chiesto da trascrivere aspetta solo il proprio audio, che
// si chiede alla scheda di WhatsApp un vocale per volta e si passa subito al componente.
// Posizione in coda e stato arrivano dal componente, con i messaggi "queue" e "status".
//
// Archivio: chrome.storage.local, chiave "t:<id messaggio>". Con un account di IA collegato
// nel componente, il record ha anche "review": {state: running|done|error, ...}; il testo
// di Whisper resta in "text", quello rivisto e la traduzione stanno in review.
// Traduzioni dei messaggi scritti: chiave "x:<id messaggio>", {translation, language, provider, at};
// translation null vuol dire che il messaggio era già nella lingua dell'utente.
// Testo scritto dall'utente prima di tradurlo, per i messaggi inviati tradotti: "o:<id messaggio>",
// {original, at}. Lingua delle chat: "chatLangs", {<id chat>: {lang, typing}}.
// Lavori aperti: chrome.storage.session, così sopravvivono al riavvio del service worker;
// alla ripartenza tornano tutti in attesa dell'audio e si inviano di nuovo.

const HOST_NAME = 'local.wa_whisper.host';
const WA_URL = 'https://web.whatsapp.com/*';

const DEFAULT_SETTINGS = {
  autoIncoming: true,
  autoOutgoing: false,
  autoVisible: false,
  language: '',
  initialPrompt: '',
  beamSize: 5,
  vadFilter: true,
  idleMinutes: 10,
  aiContext: false,
};

// Un lavoro passa per gli stati: queued (attende l'audio, o il turno nel componente,
// con position), downloading, waiting (inviato), waiting_lock, loading_model, transcribing.
const PORT_RETRIES = 1; // nuovi invii di un lavoro dopo la chiusura del componente
const RUNNING_STATES = ['waiting_lock', 'loading_model', 'transcribing'];

let settings = { ...DEFAULT_SETTINGS };
let jobs = new Map(); // key -> {key, tabId, manual, chat, addedAt, retries, state, hostJobId, position, partial, progress, startedAt}
let toFetch = []; // chiavi in attesa dell'audio: le richieste manuali in testa
let hostQueue = null; // ultimo stato della coda del componente
let restored = null;
let updating = false; // aggiornamento in corso: la coda non avvia lavori nuovi
let updateAvailable = false;
let lastHostError = null;

// ---------- impostazioni e stato persistente ----------

async function loadSettings() {
  const s = await chrome.storage.local.get('settings');
  settings = { ...DEFAULT_SETTINGS, ...(s.settings || {}) };
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) {
    settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
    scheduleIdleDisconnect();
  }
});

function restore() {
  if (!restored) {
    restored = (async () => {
      await loadSettings();
      const s = await chrome.storage.session.get(['jobs']);
      for (const j of s.jobs || []) {
        if (jobs.has(j.key)) continue;
        jobs.set(j.key, { ...j, retries: j.retries || 0, state: 'queued' });
        insertToFetch(j.key, j.manual);
      }
      await persistQueue();
      broadcastQueue();
      pumpFetch();
    })();
  }
  return restored;
}

function persistQueue() {
  const list = [...jobs.values()].map((j) => ({ key: j.key, tabId: j.tabId, manual: j.manual, chat: j.chat, addedAt: j.addedAt, retries: j.retries, language: j.language || null }));
  return chrome.storage.session.set({ jobs: list });
}

function insertToFetch(key, manual) {
  if (manual) {
    let i = 0;
    while (i < toFetch.length && jobs.get(toFetch[i]) && jobs.get(toFetch[i]).manual) i++;
    toFetch.splice(i, 0, key);
  } else {
    toFetch.push(key);
  }
}

// Lavori inviati al componente e non ancora conclusi.
function hostBusy() {
  for (const j of jobs.values()) if (j.hostJobId) return true;
  return false;
}

// Id della chat di un messaggio: la seconda parte dell'id completo ("false_<chat>_<id>[_<partecipante>]").
const chatOfKey = (key) => String(key || '').split('_')[1] || '';

async function chatLangForKey(key) {
  const chat = chatOfKey(key);
  if (!chat) return null;
  const s = await chrome.storage.local.get('chatLangs');
  const c = (s.chatLangs || {})[chat];
  return (c && c.lang) || null;
}

async function getCached(keys) {
  const res = await chrome.storage.local.get(keys.map((k) => 't:' + k));
  const out = {};
  for (const k of keys) if (res['t:' + k]) out[k] = res['t:' + k];
  return out;
}

// ---------- host nativo ----------

let port = null;
let pending = new Map(); // id del lavoro di trascrizione -> {resolve, reject, onEvent}
let requests = new Map(); // rid -> {resolve, reject, onEvent, done, timer}
let idleTimer = null;
let jobSeq = 0;
let ridSeq = 0;
let downloading = null; // nome del modello in download
let cudaInstalling = false;
let reviews = new Map(); // id della revisione nel componente -> chiave del vocale
let trPending = new Map(); // chiave del messaggio -> {text, language}, in attesa di partire
let trRunning = 0; // richieste di traduzione aperte nel componente
let trTimer = null;
let aiConfig = null; // {active, mode, target, at}: impostazioni dell'IA lette dal componente
const TR_BATCH_ITEMS = 20;
const TR_BATCH_CHARS = 6000;
const AI_CONFIG_TTL_MS = 60000;
let reviewSeq = 0;

function connect() {
  if (port) return port;
  lastHostError = null;
  port = chrome.runtime.connectNative(HOST_NAME);
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener((p) => {
    // Chrome ed Edge mettono il motivo in runtime.lastError, Firefox in port.error.
    const reason = (p && p.error) || chrome.runtime.lastError;
    const err = reason && reason.message ? reason.message : chrome.i18n.getMessage('err_host_exited');
    lastHostError = err;
    port = null;
    for (const p of pending.values()) {
      const e = new Error(err);
      e.portLost = true;
      p.reject(e);
    }
    pending.clear();
    hostQueue = null;
    for (const r of requests.values()) {
      clearTimeout(r.timer);
      r.reject(new Error(err));
    }
    requests.clear();
    // Le pagine aperte ricontrollano il componente: potrebbe essere stato disinstallato.
    notifyPages({ cmd: 'hostDisconnected' });
  });
  return port;
}

function onHostMessage(msg) {
  if (msg.rid != null) {
    const r = requests.get(msg.rid);
    if (!r) return;
    if (msg.type === 'error') {
      requests.delete(msg.rid);
      clearTimeout(r.timer);
      r.reject(new Error(msg.message));
    } else if (r.done.includes(msg.type)) {
      requests.delete(msg.rid);
      clearTimeout(r.timer);
      r.resolve(msg);
    } else if (r.onEvent) {
      r.onEvent(msg);
    }
    return;
  }
  if (msg.type === 'queue') {
    applyHostQueue(msg);
    return;
  }
  if (msg.type === 'review') {
    onReview(msg);
    return;
  }
  const p = msg.id != null ? pending.get(msg.id) : null;
  if (!p) return;
  if (msg.type === 'result') {
    pending.delete(msg.id);
    p.resolve(msg);
  } else if (msg.type === 'error') {
    pending.delete(msg.id);
    const e = new Error(msg.message);
    e.cancelled = !!msg.cancelled;
    p.reject(e);
  } else {
    p.onEvent(msg);
  }
}

// Richiesta all'host che si chiude con un messaggio dei tipi in "done"; timeoutMs 0 = nessun limite.
function hostRequest(message, done, { timeoutMs = 20000, onEvent } = {}) {
  return new Promise((resolve, reject) => {
    const rid = 'r' + (++ridSeq);
    const r = { resolve, reject, onEvent, done, timer: null };
    if (timeoutMs) {
      r.timer = setTimeout(() => {
        if (requests.delete(rid)) reject(new Error(chrome.i18n.getMessage('err_host_no_reply')));
      }, timeoutMs);
    }
    requests.set(rid, r);
    try {
      connect().postMessage({ ...message, rid });
    } catch (e) {
      requests.delete(rid);
      clearTimeout(r.timer);
      reject(e);
    }
  });
}

function notifyPages(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

function hostTranscribe(audioB64, manual, context, onEvent, language) {
  const id = 'j' + Date.now().toString(36) + '-' + (++jobSeq);
  const promise = new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onEvent });
    try {
      connect().postMessage({
        type: 'transcribe',
        id,
        audio: audioB64,
        language: language || settings.language || null,
        initial_prompt: settings.initialPrompt || null,
        beam_size: Number(settings.beamSize) || 5,
        vad_filter: !!settings.vadFilter,
        manual: !!manual,
        context: context || null,
      });
    } catch (e) {
      pending.delete(id);
      reject(e);
    }
  });
  return { id, promise };
}

// Finché ci sono lavori aperti, una chiamata a un'API dell'estensione ogni 20 secondi
// azzera il timer di inattività del service worker: la porta nativa da sola può restare
// muta a lungo (modello in caricamento, vocale in coda dietro quelli di un altro browser).
let keepAliveTimer = null;
function updateKeepAlive() {
  const busy = jobs.size > 0 || reviews.size > 0 || trRunning > 0 || trPending.size > 0 || !!downloading || cudaInstalling || updating;
  if (busy && !keepAliveTimer) {
    keepAliveTimer = setInterval(() => {
      chrome.runtime.getPlatformInfo().catch(() => {});
    }, 20000);
  } else if (!busy && keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

function scheduleIdleDisconnect() {
  clearTimeout(idleTimer);
  updateKeepAlive();
  if (!port || jobs.size || reviews.size || trRunning || trPending.size || downloading || cudaInstalling) return;
  const minutes = Math.max(1, Number(settings.idleMinutes) || 10);
  idleTimer = setTimeout(() => {
    if (port && !jobs.size && !reviews.size && !trRunning && !trPending.size && !downloading && !cudaInstalling) {
      port.disconnect();
      port = null;
    }
  }, minutes * 60 * 1000);
}

// ---------- comunicazione con le tab ----------

async function waTabs() {
  return chrome.tabs.query({ url: WA_URL });
}

async function broadcast(message) {
  for (const t of await waTabs()) {
    chrome.tabs.sendMessage(t.id, message).catch(() => {});
  }
}

function stateOf(key) {
  const j = jobs.get(key);
  if (!j) return null;
  const out = { state: j.state, partial: j.partial, progress: j.progress };
  if (j.state === 'queued') {
    if (j.position) {
      out.position = j.position;
    } else {
      // In attesa dell'audio: dopo tutto ciò che è già nel componente.
      const i = toFetch.indexOf(key);
      if (i >= 0) out.position = (hostQueue ? hostQueue.length : 0) + i + 1;
    }
  }
  return out;
}

// Il badge mostra i vocali di questo browser ancora da trascrivere; senza, una freccia se c'è un aggiornamento.
function refreshBadge() {
  updateKeepAlive();
  const n = jobs.size;
  chrome.action.setBadgeText({ text: n ? String(n) : updateAvailable ? '↑' : '' });
  chrome.action.setBadgeBackgroundColor({ color: n ? '#128c7e' : '#d97706' });
}

function broadcastQueue() {
  const updates = [...jobs.keys()].map((key) => ({ key, ...stateOf(key) }));
  if (updates.length) broadcast({ cmd: 'update', updates });
  refreshBadge();
}

function applyHostQueue(snap) {
  hostQueue = snap;
  const pos = new Map((snap.jobs || []).map((j) => [j.id, j.position]));
  for (const j of jobs.values()) {
    if (!j.hostJobId) continue;
    if (pos.has(j.hostJobId)) {
      j.state = 'queued';
      j.position = pos.get(j.hostJobId);
    } else if (j.state === 'queued' || j.state === 'waiting') {
      j.position = null;
      if (snap.running && snap.running.mine && snap.running.id === j.hostJobId) j.state = 'loading_model';
    }
  }
  broadcastQueue();
}

async function fetchAudio(job) {
  const tabs = await waTabs();
  const order = [job.tabId, ...tabs.map((t) => t.id).filter((id) => id !== job.tabId)].filter((id) => id != null);
  // L'errore riferito da una scheda (audio scaduto, messaggio non caricato) prevale su
  // quello di una scheda che non risponde, per esempio perché non ha ancora lo script.
  let tabErr = null;
  let connErr = new Error(chrome.i18n.getMessage('err_no_wa_tab'));
  for (const tabId of order) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { cmd: 'fetchAudio', key: job.key, context: !!settings.aiContext });
      if (res && res.ok) return res.result;
      if (!tabErr) tabErr = new Error((res && res.error) || chrome.i18n.getMessage('err_empty_tab_reply'));
    } catch (e) {
      connErr = e;
    }
  }
  throw tabErr || connErr;
}

// ---------- lavori ----------

async function enqueue(key, { tabId, manual, chat, force, language }) {
  await restore();
  if (!force) {
    const cached = (await getCached([key]))[key];
    if (cached) return { state: 'done', ...cached };
  } else {
    await chrome.storage.local.remove('t:' + key);
  }
  // Lingua scelta sul vocale, altrimenti quella della chat.
  language = language || (await chatLangForKey(key));
  const existing = jobs.get(key);
  if (existing) {
    // Una richiesta manuale porta in testa un vocale che aspetta ancora l'audio.
    const i = toFetch.indexOf(key);
    if (manual && !existing.manual && i >= 0) {
      existing.manual = true;
      toFetch.splice(i, 1);
      insertToFetch(key, true);
      await persistQueue();
      broadcastQueue();
    }
    return stateOf(key);
  }
  jobs.set(key, { key, tabId, manual: !!manual, chat: chat || '', addedAt: Date.now(), retries: 0, state: 'queued', language: language || null });
  insertToFetch(key, manual);
  await persistQueue();
  broadcastQueue();
  pumpFetch();
  return stateOf(key);
}

async function dropJob(key, update) {
  jobs.delete(key);
  const i = toFetch.indexOf(key);
  if (i >= 0) toFetch.splice(i, 1);
  await persistQueue();
  broadcast({ cmd: 'update', updates: [{ key, ...update }] });
  broadcastQueue();
  scheduleIdleDisconnect();
}

async function cancel(key) {
  const j = jobs.get(key);
  if (!j) return false;
  if (j.hostJobId && port) {
    // Il componente risponde con un errore "annullata", che chiude il lavoro.
    port.postMessage({ type: 'cancel', id: j.hostJobId });
    return true;
  }
  await dropJob(key, { state: 'none' });
  return true;
}

// Audio dei vocali in attesa, uno per volta, e invio al componente.
let fetching = false;
async function pumpFetch() {
  if (fetching || updating) return;
  fetching = true;
  try {
    while (toFetch.length && !updating) {
      const key = toFetch.shift();
      const job = jobs.get(key);
      if (!job) continue;
      clearTimeout(idleTimer);
      job.state = 'downloading';
      job.position = null;
      broadcastQueue();
      try {
        connect(); // la porta aperta tiene vivo il service worker anche durante il download
        const audio = await fetchAudio(job);
        if (jobs.get(key) !== job) continue;
        submit(job, audio.b64, audio.context);
      } catch (e) {
        if (jobs.get(key) === job) await finishError(job, e);
      }
    }
  } finally {
    fetching = false;
    scheduleIdleDisconnect();
  }
}

function submit(job, b64, context) {
  job.state = 'waiting';
  const { id, promise } = hostTranscribe(b64, job.manual, context, (ev) => {
    if (ev.type === 'status') {
      job.state = ev.state;
      job.position = null;
      if (ev.state !== 'waiting_lock' && !job.startedAt) job.startedAt = Date.now();
    }
    if (ev.type === 'partial') {
      job.state = 'transcribing';
      job.partial = ev.text;
      job.progress = ev.progress;
    }
    broadcastQueue();
  }, job.language);
  job.hostJobId = id;
  broadcastQueue();
  promise.then((res) => finishResult(job, res), (e) => finishError(job, e));
}

async function finishResult(job, res) {
  const record = {
    text: res.text,
    language: res.language,
    duration: res.duration,
    elapsed: res.elapsed,
    chat: job.chat,
    at: Date.now(),
  };
  if (res.review) {
    record.review = { ...res.review, since: Date.now() };
    reviews.set(res.id, job.key);
  }
  await chrome.storage.local.set({ ['t:' + job.key]: record });
  await dropJob(job.key, { state: 'done', ...record });
}

// Esito della revisione con l'IA di un vocale già trascritto: aggiorna il record e le schede.
async function onReview(msg) {
  const key = reviews.get(msg.id);
  if (!key) return;
  if (msg.state !== 'running') reviews.delete(msg.id);
  const record = (await getCached([key]))[key];
  if (!record) return;
  if (msg.state === 'running') {
    record.review = { state: 'running', provider: msg.provider, since: Date.now() };
  } else if (msg.state === 'done') {
    const r = msg.review;
    record.review = {
      state: 'done',
      text: r.text,
      segments: r.segments,
      revised: r.revised,
      translation: r.translation,
      translationFailed: !!r.translation_failed,
      targetLang: r.target_lang,
      language: r.language,
      provider: r.provider,
      model: r.model,
      failed: (r.errors || []).map((e) => ({ name: e.name, code: e.code })),
    };
  } else if (msg.state === 'error') {
    record.review = { state: 'error', revise: msg.revise !== false, errors: (msg.errors || []).map((e) => ({ name: e.name, code: e.code, detail: e.detail })) };
  } else {
    delete record.review;
  }
  await chrome.storage.local.set({ ['t:' + key]: record });
  broadcast({ cmd: 'update', updates: [{ key, state: 'done', review: null, ...record }] });
  scheduleIdleDisconnect();
}

// Nuova revisione di un vocale già trascritto, dal testo di Whisper salvato.
async function reviewAgain(key) {
  const record = (await getCached([key]))[key];
  if (!record || !record.text) return { ok: false, error: 'no transcription' };
  const id = 'rv' + Date.now().toString(36) + '-' + (++reviewSeq);
  reviews.set(id, key);
  record.review = { state: 'running', provider: '', since: Date.now() };
  await chrome.storage.local.set({ ['t:' + key]: record });
  broadcast({ cmd: 'update', updates: [{ key, state: 'done', ...record }] });
  try {
    connect().postMessage({ type: 'review', id, text: record.text, language: record.language, hint: settings.initialPrompt || null });
  } catch (e) {
    await onReview({ id, state: 'error', errors: [{ code: 'network', detail: e.message }] });
  }
  updateKeepAlive();
  return { ok: true };
}

async function finishError(job, e) {
  const message = e && e.message ? e.message : String(e);
  if (jobs.get(job.key) !== job) return;
  // Il componente si è chiuso, per esempio durante un aggiornamento: il lavoro riparte.
  if (e && e.portLost && job.retries < PORT_RETRIES && !isHostSetupError(message)) {
    job.retries++;
    job.hostJobId = null;
    job.state = 'queued';
    job.partial = '';
    job.progress = null;
    insertToFetch(job.key, true);
    await persistQueue();
    broadcastQueue();
    pumpFetch();
    return;
  }
  await dropJob(job.key, { state: e && e.cancelled ? 'none' : 'error', error: message, hostMissing: isHostSetupError(message) });
}

function isHostSetupError(message) {
  return /native messaging host not found|forbidden|has exited|Error when communicating/i.test(message || '');
}

// Il browser non trova il manifest del componente: non è installato (Chromium e Firefox).
function isHostNotInstalled(message) {
  return /native messaging host not found|No such native application/i.test(message || '');
}

// La versione del componente salvata vale finché il componente esiste: senza manifest si cancella.
async function forgetHostVersionIfMissing(message) {
  if (isHostNotInstalled(message)) await chrome.storage.local.remove('hostVersion');
}

// ---------- traduzione dei messaggi scritti ----------

// Impostazioni dell'IA che servono alle schede: se la traduzione dei messaggi scritti è
// attiva, in che modo, verso quale lingua. Si rileggono dal componente al più ogni minuto.
async function getAiConfig(force) {
  if (!force && aiConfig && Date.now() - aiConfig.at < AI_CONFIG_TTL_MS) return aiConfig;
  try {
    const r = await hostRequest({ type: 'ai_status' }, ['ai_status', 'ai_error']);
    scheduleIdleDisconnect();
    const s = (r && r.settings) || {};
    aiConfig = {
      active: r.type === 'ai_status' && r.accounts.length > 0 && !!s.text_translate,
      mode: s.text_mode || 'auto',
      target: s.target_lang || chrome.i18n.getUILanguage().split('-')[0],
      provider: r.accounts && r.accounts[0] ? r.accounts[0].name : null,
      accounts: r.type === 'ai_status' ? r.accounts.length : 0,
      at: Date.now(),
    };
  } catch (e) {
    aiConfig = { active: false, mode: 'auto', target: 'en', accounts: 0, at: Date.now() };
  }
  return aiConfig;
}

async function getTranslations(keys) {
  const res = await chrome.storage.local.get(keys.map((k) => 'x:' + k));
  const out = {};
  for (const k of keys) if (res['x:' + k]) out[k] = res['x:' + k];
  return out;
}

function trEnqueue(items) {
  for (const { key, text, language } of items) if (key && text && !trPending.has(key)) trPending.set(key, { text, language });
  updateKeepAlive();
  clearTimeout(trTimer);
  trTimer = setTimeout(trFlush, 400);
}

// Manda al componente i messaggi in attesa, a gruppi entro TR_BATCH_ITEMS e TR_BATCH_CHARS.
function trFlush() {
  trTimer = null;
  while (trPending.size) {
    const batch = [];
    let chars = 0;
    for (const [key, { text, language }] of trPending) {
      if (batch.length && (batch.length >= TR_BATCH_ITEMS || chars + text.length > TR_BATCH_CHARS)) break;
      batch.push(language ? { id: key, text, language } : { id: key, text });
      chars += text.length;
    }
    for (const it of batch) trPending.delete(it.id);
    trSend(batch);
  }
}

async function trSend(batch) {
  trRunning++;
  updateKeepAlive();
  let updates;
  try {
    const r = await hostRequest(
      { type: 'translate', items: batch, hint: settings.initialPrompt || null },
      ['translate_result', 'ai_error'],
      { timeoutMs: 180000 },
    );
    if (r.type === 'ai_error') {
      const errors = (r.errors || [{ code: r.code, detail: r.detail }]).map((e) => ({ name: e.name, code: e.code }));
      updates = batch.map((it) => ({ key: it.id, state: 'error', errors }));
    } else {
      const got = new Map((r.items || []).map((it) => [it.id, it]));
      const toSave = {};
      updates = batch.map((it) => {
        const t = got.get(it.id);
        if (!t) return { key: it.id, state: 'error', errors: [{ name: r.provider, code: 'format' }] };
        // Lingua straniera ma nessuna traduzione: si mostra l'errore e non si salva, così si può riprovare.
        if (t.failed) return { key: it.id, state: 'error', language: t.language, errors: [{ name: r.provider, code: 'notr' }] };
        const record = { translation: t.translation, language: t.language, target: r.target_lang, provider: r.provider, at: Date.now() };
        toSave['x:' + it.id] = record;
        return { key: it.id, state: 'done', ...record };
      });
      await chrome.storage.local.set(toSave);
    }
  } catch (e) {
    updates = batch.map((it) => ({ key: it.id, state: 'error', errors: [{ code: 'host', detail: e.message }] }));
  } finally {
    trRunning--;
    scheduleIdleDisconnect();
  }
  broadcast({ cmd: 'trUpdate', updates });
}

// Traduzione del messaggio che l'utente sta scrivendo verso la lingua della chat (target);
// source è la lingua dell'utente. translation null: il testo è già nella lingua della chat.
// Un componente che non conosce il campo target traduce verso la lingua dell'utente: hostOld.
async function translateOutgoing({ text, target, source }) {
  const item = { id: 'out', text };
  if (source) item.language = source;
  try {
    const r = await hostRequest(
      { type: 'translate', items: [item], target, hint: settings.initialPrompt || null },
      ['translate_result', 'ai_error'],
      { timeoutMs: 60000 },
    );
    if (r.type === 'ai_error') {
      return { ok: false, errors: (r.errors || [{ code: r.code }]).map((e) => ({ name: e.name, code: e.code })) };
    }
    if (String(r.target_lang || '').split('-')[0] !== String(target).split('-')[0]) return { ok: false, hostOld: true };
    const it = (r.items || [])[0] || {};
    if (it.failed) return { ok: false, errors: [{ name: r.provider, code: 'notr' }] };
    return { ok: true, translation: it.translation || null, language: it.language || null, provider: r.provider };
  } catch (e) {
    return { ok: false, errors: [{ code: 'host', detail: e.message }] };
  } finally {
    scheduleIdleDisconnect();
  }
}

// ---------- messaggi da content script, popup e opzioni ----------

const handlers = {
  async get({ keys }) {
    await restore();
    const cached = await getCached(keys);
    const out = {};
    for (const k of keys) out[k] = cached[k] ? { state: 'done', ...cached[k] } : stateOf(k);
    return out;
  },
  enqueue({ key, manual, force, chat, language }, sender) {
    return enqueue(key, { tabId: sender.tab && sender.tab.id, manual, force, chat, language });
  },
  async autoEnqueue({ key, fromMe, chat, visible }, sender) {
    await restore();
    const wanted = visible ? settings.autoVisible : fromMe ? settings.autoOutgoing : settings.autoIncoming;
    if (!wanted) return null;
    if (visible && fromMe && !settings.autoOutgoing) return null;
    return enqueue(key, { tabId: sender.tab && sender.tab.id, manual: false, chat });
  },
  enqueueFromPopup({ key, tabId, chat }) {
    return enqueue(key, { tabId, manual: false, chat });
  },
  async cancel({ key }) {
    await restore();
    return cancel(key);
  },
  async status() {
    await restore();
    const list = [...jobs.values()];
    const running = list.find((j) => RUNNING_STATES.includes(j.state));
    const waiting = list
      .filter((j) => j !== running)
      .map((j) => ({ key: j.key, chat: j.chat, manual: j.manual, state: j.state, position: stateOf(j.key).position || null }))
      .sort((a, b) => (a.position || 1e9) - (b.position || 1e9));
    return {
      queue: waiting,
      current: running && { key: running.key, chat: running.chat, state: running.state, progress: running.progress, startedAt: running.startedAt },
      host: hostQueue && { length: hostQueue.length, others: hostQueue.others, othersRunning: !!(hostQueue.running && !hostQueue.running.mine) },
      hostConnected: !!port,
      lastHostError,
      settings,
    };
  },
  async hostQueue() {
    try {
      const snap = await hostRequest({ type: 'queue' }, ['queue']);
      applyHostQueue(snap);
      scheduleIdleDisconnect();
      return { ok: true, queue: snap };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  },
  async ping() {
    try {
      const pong = await hostRequest({ type: 'ping' }, ['pong']);
      scheduleIdleDisconnect();
      await chrome.storage.local.set({ hostVersion: pong.host_version });
      return { ok: true, pong, downloading };
    } catch (e) {
      await forgetHostVersionIfMissing(e.message);
      return { ok: false, error: e.message, extensionId: chrome.runtime.id };
    }
  },
  async models() {
    try {
      const r = await hostRequest({ type: 'models' }, ['models']);
      scheduleIdleDisconnect();
      return { ok: true, models: r.models, config: r.config, downloading };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  },
  async setHostConfig({ config }) {
    if (hostBusy()) return { ok: false, error: chrome.i18n.getMessage('err_busy_transcribing') };
    try {
      const pong = await hostRequest({ type: 'set_config', config }, ['pong']);
      return { ok: true, pong };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  },
  downloadModel({ name }) {
    if (downloading) return { ok: false, error: chrome.i18n.getMessage('err_download_running', [downloading]) };
    downloading = name;
    scheduleIdleDisconnect();
    hostRequest({ type: 'download_model', name }, ['download_done'], {
      timeoutMs: 0,
      onEvent: (ev) => notifyPages({ cmd: 'hostEvent', event: ev }),
    })
      .then((done) => notifyPages({ cmd: 'hostEvent', event: done }))
      .catch((e) => notifyPages({ cmd: 'hostEvent', event: { type: 'download_error', name, message: e.message } }))
      .finally(() => {
        downloading = null;
        scheduleIdleDisconnect();
      });
    return { ok: true };
  },
  cudaInstall() {
    if (cudaInstalling) return { ok: false, error: chrome.i18n.getMessage('err_cuda_running') };
    cudaInstalling = true;
    scheduleIdleDisconnect();
    hostRequest({ type: 'cuda_install' }, ['cuda_done'], {
      timeoutMs: 0,
      onEvent: (ev) => notifyPages({ cmd: 'hostEvent', event: ev }),
    })
      .then((done) => notifyPages({ cmd: 'hostEvent', event: done }))
      .catch((e) => notifyPages({ cmd: 'hostEvent', event: { type: 'cuda_error', message: e.message } }))
      .finally(() => {
        cudaInstalling = false;
        scheduleIdleDisconnect();
      });
    return { ok: true };
  },
  async pickFolder() {
    try {
      const r = await hostRequest({ type: 'pick_folder' }, ['folder_picked'], { timeoutMs: 0 });
      return { ok: true, path: r.path, valid: r.valid, unavailable: !!r.unavailable };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  },
  async cacheStats() {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith('t:'));
    return { count: keys.length, bytes: await chrome.storage.local.getBytesInUse(keys) };
  },
  async clearCache() {
    const all = await chrome.storage.local.get(null);
    await chrome.storage.local.remove(Object.keys(all).filter((k) => k.startsWith('t:') || k.startsWith('x:') || k.startsWith('o:')));
    broadcast({ cmd: 'reset' });
    return true;
  },
  async clearQueue() {
    await restore();
    // Si tolgono i vocali in attesa; quello in trascrizione arriva in fondo.
    for (const j of [...jobs.values()]) {
      if (RUNNING_STATES.includes(j.state)) continue;
      await cancel(j.key);
    }
    return true;
  },
  openOptions() {
    chrome.runtime.openOptionsPage();
    return true;
  },
  reviewAgain({ key }) {
    return reviewAgain(key);
  },
  // Testo scelto con l'interruttore del riquadro, salvato con la revisione del vocale.
  async setView({ key, view }) {
    const record = (await getCached([key]))[key];
    if (!record || !record.review || (view !== 'whisper' && view !== 'revised')) return false;
    record.review.view = view;
    await chrome.storage.local.set({ ['t:' + key]: record });
    return true;
  },
  trConfig({ force }) {
    return getAiConfig(!!force);
  },
  async trGet({ keys }) {
    const saved = await getTranslations(keys);
    const out = {};
    for (const k of keys) out[k] = saved[k] ? { state: 'done', ...saved[k] } : trPending.has(k) ? { state: 'running' } : null;
    return out;
  },
  trOut(msg) {
    return translateOutgoing(msg);
  },
  trEnqueue({ items }) {
    trEnqueue(items || []);
    return { ok: true };
  },
  // L'utente ha detto che il messaggio è già nella sua lingua: niente traduzione, salvato.
  async trSetSame({ key, language }) {
    trPending.delete(key);
    await chrome.storage.local.set({ ['x:' + key]: { translation: null, language, manual: true, at: Date.now() } });
    return true;
  },
  detectLanguage({ text }) {
    return chrome.i18n.detectLanguage(text);
  },
  // Richieste di configurazione dell'IA dalle pagine dell'estensione; la risposta
  // ai_error diventa {ok: false, code, detail}.
  async ai({ message, done, timeoutMs }) {
    // Una modifica delle impostazioni dell'IA vale subito anche per la traduzione dei messaggi.
    if (message && message.type !== 'ai_status') aiConfig = null;
    try {
      const r = await hostRequest(message, [...done, 'ai_error'], { timeoutMs: timeoutMs == null ? 60000 : timeoutMs });
      scheduleIdleDisconnect();
      if (r.type === 'ai_error') return { ok: false, code: r.code, detail: r.detail };
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, code: 'host', detail: e.message };
    }
  },
  async aiOauth({ targetLang }) {
    try {
      const r = await hostRequest({ type: 'ai_oauth', provider: 'openrouter', target_lang: targetLang }, ['ai_added', 'ai_error'], {
        timeoutMs: 0,
        onEvent: (ev) => {
          if (ev.type === 'ai_oauth_url') chrome.tabs.create({ url: ev.url });
        },
      });
      if (r.type === 'ai_error') return { ok: false, code: r.code, detail: r.detail };
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, code: 'host', detail: e.message };
    }
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const h = msg && handlers[msg.cmd];
  if (!h) return false;
  Promise.resolve(h(msg, sender))
    .then((r) => sendResponse(r))
    .catch((e) => sendResponse({ ok: false, error: e.message }));
  return true;
});

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
  if (details.reason !== 'update') return;
  // Dopo una ricarica gli script delle schede già aperte restano scollegati: le schede
  // di WhatsApp Web si ricaricano, così content.js e page.js ripartono nella versione nuova.
  for (const t of await waTabs()) chrome.tabs.reload(t.id).catch(() => {});
});

// In Chrome ed Edge lo sfondo è un service worker e carica qui gli altri script; in
// Firefox è una pagina di eventi e il manifest li elenca già in background.scripts.
if (typeof importScripts === 'function') importScripts('channel.js', 'update.js');

restore();
