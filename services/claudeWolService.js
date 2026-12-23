/**
 * Chat «Claude + WOL»
 * ---------------------------------------------------------------------------
 * Responde preguntas y crea informes sobre un texto de tus apuntes usando SOLO
 * lo que se encuentra en la Watchtower ONLINE LIBRARY (https://wol.jw.org/en/wol/h/r1/lp-e).
 *
 * Cómo funciona (todo en este ordenador, con TU cuenta de Claude):
 *   1. Claude Code (`claude -p`, sesión iniciada con tu cuenta) convierte tu texto en
 *      3-4 búsquedas cortas para la WOL. (Si el texto ya es corto se usa tal cual.)
 *   2. ESTE servidor hace las búsquedas en la WOL y lee los resultados y los pasajes
 *      de los artículos más relevantes. Así la fuente es siempre la WOL.
 *   3. Claude (sin herramientas, sin internet) redacta la respuesta usando únicamente
 *      esas fuentes numeradas [S1], [S2]…
 *   4. Las referencias que se muestran salen de las fuentes realmente leídas
 *      (título, publicación y enlace), nunca inventadas por el modelo.
 *
 * No usa claves de API: usa la sesión de Claude Code (`claude auth login`).
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const WOL_BASE = 'https://wol.jw.org';
const WOL = { home: `${WOL_BASE}/en/wol/h/r1/lp-e`, search: `${WOL_BASE}/en/wol/s/r1/lp-e?q=`, doc: `${WOL_BASE}/en/wol/d/r1/lp-e/` };
const UA = 'Mozilla/5.0 (compatible; EstudioPersonal/2.0; personal study notebook)';

const MAX_QUERIES = 4;
const MAX_SNIPPETS_PER_QUERY = 14;
const MAX_DOCS_TO_READ = 4;
const MAX_EXCERPT_CHARS_PER_DOC = 3000;
const MAX_SOURCES = 18;
const CLAUDE_TIMEOUT_MS = 180000;
const FETCH_TIMEOUT_MS = 25000;

let inFlight = false;

// ---------------------------------------------------------------------------
// Claude Code (cuenta del usuario)
// ---------------------------------------------------------------------------
function findClaude() {
  if (process.env.CLAUDE_PATH && fs.existsSync(process.env.CLAUDE_PATH)) return process.env.CLAUDE_PATH;
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extra = [];
  const home = os.homedir();
  extra.push(path.join(home, '.local', 'bin'));
  if (process.platform === 'win32') {
    const la = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    extra.push(path.join(la, 'Microsoft', 'WindowsApps'));
    try {
      const pk = path.join(la, 'Microsoft', 'WinGet', 'Packages');
      for (const d of fs.readdirSync(pk)) if (/^Anthropic\.ClaudeCode/i.test(d)) extra.push(path.join(pk, d));
    } catch (e) { /* sin WinGet */ }
  }
  for (const d of [...dirs, ...extra]) {
    const p = path.join(d, exe);
    try { if (fs.existsSync(p)) return p; } catch (e) { /* ignorar */ }
  }
  return null;
}

/** Ejecuta `claude -p` sin herramientas; el prompt va por stdin (sin límite de línea de comandos). */
function runClaude(prompt, systemPrompt) {
  return new Promise((resolve, reject) => {
    const bin = findClaude();
    if (!bin) {
      const e = new Error('No se encontró Claude Code. Instálalo (winget install Anthropic.ClaudeCode) e inicia sesión con «claude auth login».');
      e.code = 'NO_CLAUDE';
      return reject(e);
    }
    const args = [
      '-p', '--output-format', 'json',
      '--tools', '',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--strict-mcp-config',
      '--system-prompt', systemPrompt
    ];
    if (process.env.CLAUDE_WOL_MODEL !== 'default') args.push('--model', process.env.CLAUDE_WOL_MODEL || 'sonnet');

    // cwd neutro: así Claude Code no carga el CLAUDE.md ni los ajustes de ninguna carpeta de proyecto
    const child = spawn(bin, args, { cwd: os.tmpdir(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '', done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch (e) { /* ya terminó */ }
      const e = new Error('Claude tardó demasiado en responder. Inténtalo con un texto más corto.');
      e.code = 'TIMEOUT';
      reject(e);
    }, CLAUDE_TIMEOUT_MS);

    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { if (done) return; done = true; clearTimeout(timer); reject(e); });
    child.on('close', () => {
      if (done) return;
      done = true; clearTimeout(timer);
      let data = null;
      try { data = JSON.parse(out); } catch (e) { /* se trata abajo */ }
      const text = data && typeof data.result === 'string' ? data.result : '';
      if (!data || data.is_error || !text) {
        const raw = (data && data.result) || err || out || '';
        const notLogged = /not logged in|\/login|auth login|authenticat|invalid api key|oauth|401/i.test(raw);
        const e = new Error(notLogged
          ? 'Claude Code no tiene la sesión iniciada. Abre PowerShell y ejecuta: claude auth login'
          : `Claude no pudo responder${raw ? ': ' + String(raw).trim().slice(0, 300) : '.'}`);
        e.code = notLogged ? 'NOT_LOGGED_IN' : 'CLAUDE_FAILED';
        return reject(e);
      }
      resolve(text.trim());
    });
    child.stdin.on('error', () => { /* el proceso pudo cerrarse antes */ });
    child.stdin.end(prompt);
  });
}

/** Estado para la interfaz: ¿está instalado Claude Code y con sesión iniciada? */
function claudeStatus() {
  return new Promise(resolve => {
    const bin = findClaude();
    if (!bin) return resolve({ installed: false, loggedIn: false });
    let out = '';
    const child = spawn(bin, ['auth', 'status'], { cwd: os.tmpdir(), windowsHide: true });
    const timer = setTimeout(() => { try { child.kill(); } catch (e) {} resolve({ installed: true, loggedIn: false, error: 'timeout' }); }, 15000);
    child.stdout.on('data', d => { out += d; });
    child.on('error', () => { clearTimeout(timer); resolve({ installed: false, loggedIn: false }); });
    child.on('close', () => {
      clearTimeout(timer);
      let j = {};
      try { j = JSON.parse(out); } catch (e) { /* no JSON */ }
      resolve({ installed: true, loggedIn: !!j.loggedIn, method: j.authMethod || '' });
    });
  });
}

// ---------------------------------------------------------------------------
// WOL: búsqueda y lectura
// ---------------------------------------------------------------------------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', hellip: '…', lrm: '', rlm: '' };
function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, e.toLowerCase()) ? ENTITIES[e.toLowerCase()] : m;
  });
}
function textOf(html) {
  return decode(String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<sup[^>]*class="[^"]*(footnote|marker)[^"]*"[\s\S]*?<\/sup>/gi, ' ')
    .replace(/<br\s*\/?>|<\/p>|<\/li>|<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t ]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

/** Solo se descargan páginas de wol.jw.org y www.jw.org (nunca otros sitios). */
async function wolGet(url) {
  const host = new URL(url).hostname;
  if (host !== 'wol.jw.org' && host !== 'www.jw.org') throw new Error('Sitio no permitido: ' + host);
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept': 'text/html', 'Accept-Language': host === 'www.jw.org' ? 'es' : 'en' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: 'follow'
  });
  if (!res.ok) throw new Error(`WOL respondió ${res.status}`);
  return res.text();
}

/** Resultados de una búsqueda de la WOL: [{docId, title, ref, snippet}] */
function parseSearch(html) {
  const results = [];
  const re = /<a class="lnk" href="\/en\/wol\/d\/r1\/lp-e\/(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>|<li class="searchResult[^"]*docId-(\d+)[^"]*">([\s\S]*?)<\/li>|<li class="ref">([\s\S]*?)<\/li>/g;
  let curDoc = null, curTitle = '', last = null, m;
  while ((m = re.exec(html))) {
    if (m[1]) { curDoc = m[1]; curTitle = textOf(m[2]); last = null; continue; }
    if (m[3]) {
      const docId = m[3];
      const div = /<div class="document">([\s\S]*?)<\/div>/.exec(m[4]);
      const snippet = textOf(div ? div[1] : m[4]);
      last = { docId, title: (curDoc === docId ? curTitle : ''), ref: '', snippet };
      if (snippet.length > 30) results.push(last);
      continue;
    }
    if (m[5] && last) {
      last.ref = textOf(m[5]);
      if (!last.title) last.title = last.ref.replace(/^[^-]*-\s*/, '');
      last = null;
    }
  }
  return results;
}

async function searchWol(query) {
  const html = await wolGet(WOL.search + encodeURIComponent(query));
  return parseSearch(html).slice(0, MAX_SNIPPETS_PER_QUERY);
}

/** Párrafos de un artículo de la WOL que contienen alguna de las palabras clave. */
async function readDoc(docId, keywords) {
  const html = await wolGet(WOL.doc + docId);
  const art = /<article id="article"[\s\S]*?<\/article>/.exec(html);
  if (!art) return { title: '', excerpts: [] };
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(art[0]);
  const title = h1 ? textOf(h1[1]) : '';
  const paras = [];
  const pr = /<p [^>]*data-pid="\d+"[^>]*>([\s\S]*?)<\/p>/g;
  let m;
  while ((m = pr.exec(art[0]))) {
    const t = textOf(m[1]);
    if (t.length >= 60) paras.push(t);
  }
  const kws = keywords.map(k => k.toLowerCase());
  const scored = paras.map((t, i) => {
    const low = t.toLowerCase();
    return { t, i, s: kws.reduce((n, k) => n + (low.includes(k) ? 1 : 0), 0) };
  }).filter(p => p.s > 0).sort((a, b) => b.s - a.s || a.i - b.i);
  const picked = [];
  let size = 0;
  for (const p of scored) {
    const t = p.t.slice(0, 700);
    if (size + t.length > MAX_EXCERPT_CHARS_PER_DOC) break;
    picked.push(t); size += t.length;
  }
  return { title, excerpts: picked };
}

function keywordsFrom(queries) {
  const stop = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'what', 'how', 'does', 'from', 'about', 'jehovah', 'bible', 'their', 'have', 'are', 'was', 'were', 'who', 'why', 'into', 'his', 'her']);
  const set = new Set();
  for (const q of queries) {
    for (const w of q.toLowerCase().replace(/[^a-z0-9\s'’-]/g, ' ').split(/\s+/)) {
      if (w.length >= 4 && !stop.has(w)) set.add(w);
    }
  }
  return [...set].slice(0, 12);
}

/** Reúne las fuentes numeradas S1..Sn a partir de todas las búsquedas. */
async function gatherSources(queries) {
  const settled = await Promise.allSettled(queries.map(q => searchWol(q)));
  const failed = settled.filter(s => s.status === 'rejected');
  if (failed.length === settled.length) {
    const e = new Error('No se pudo conectar con la WOL (wol.jw.org). Comprueba tu conexión a internet.');
    e.code = 'WOL_UNREACHABLE';
    throw e;
  }

  const byDoc = new Map();
  settled.forEach(s => {
    if (s.status !== 'fulfilled') return;
    s.value.forEach(r => {
      let d = byDoc.get(r.docId);
      if (!d) { d = { docId: r.docId, title: r.title, ref: r.ref, snippets: [], hits: 0 }; byDoc.set(r.docId, d); }
      d.hits++;
      if (!d.title && r.title) d.title = r.title;
      if (!d.ref && r.ref) d.ref = r.ref;
      if (r.snippet && !d.snippets.includes(r.snippet)) d.snippets.push(r.snippet);
    });
  });

  const docs = [...byDoc.values()].sort((a, b) => b.hits - a.hits || b.snippets.length - a.snippets.length).slice(0, MAX_SOURCES);
  const kws = keywordsFrom(queries);
  const toRead = docs.slice(0, MAX_DOCS_TO_READ);
  const read = await Promise.allSettled(toRead.map(d => readDoc(d.docId, kws)));
  read.forEach((r, i) => {
    if (r.status !== 'fulfilled') return;
    const d = toRead[i];
    if (r.value.title && !d.title) d.title = r.value.title;
    d.excerpts = r.value.excerpts;
  });

  return docs.map((d, i) => ({
    n: i + 1,
    docId: d.docId,
    title: (d.title || d.ref || `WOL document ${d.docId}`).slice(0, 200),
    ref: d.ref || '',
    url: WOL.doc + d.docId,
    snippets: d.snippets.slice(0, 3).map(s => s.slice(0, 500)),
    excerpts: d.excerpts || []
  }));
}

// ---------------------------------------------------------------------------
// Guía de estudio de jw.org (https://www.jw.org/es/biblioteca/índices/guía-de-estudio/)
// ---------------------------------------------------------------------------
// Es un índice de ~1 200 temas, personas, lugares y libros bíblicos. Cada tema lista
// las publicaciones donde se trata (con el párrafo exacto). Se usa así:
//   1) Claude propone términos en español → se buscan los temas con ese nombre.
//   2) Se lee la lista del tema (publicación + referencia).
//   3) Se leen los párrafos concretos a los que apunta la guía (en jw.org).
const SG_BASE = 'https://www.jw.org';
const SG_INDEX_PATH = '/es/biblioteca/%C3%ADndices/gu%C3%ADa-de-estudio/';
const SG_MAX_ENTRIES = 3;
const SG_MAX_PUBS = 5;
const SG_MAX_ITEMS_PER_ENTRY = 60;
let sgIndexCache = { at: 0, entries: [] };

function norm(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

async function sgIndex() {
  if (sgIndexCache.entries.length && Date.now() - sgIndexCache.at < 24 * 3600 * 1000) return sgIndexCache.entries;
  const html = await wolGet(SG_BASE + SG_INDEX_PATH);
  const seen = new Set();
  const entries = [];
  const re = /href="\/es\/biblioteca\/%C3%ADndices\/gu%C3%ADa-de-estudio\/([^"#\/]+)\/"/g;
  let m;
  while ((m = re.exec(html))) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    let title;
    try { title = decodeURIComponent(m[1]).replace(/-/g, ' '); } catch (e) { continue; }
    entries.push({ slug: m[1], title, norm: norm(title) });
  }
  if (entries.length) sgIndexCache = { at: Date.now(), entries };
  return entries;
}

/** Temas de la guía que mejor coinciden con los términos (en español). */
function matchEntries(entries, terms) {
  const scored = new Map();
  for (const raw of terms) {
    const t = norm(raw);
    if (t.length < 3) continue;
    const tw = t.split(' ');
    for (const e of entries) {
      let s = 0;
      if (e.norm === t) s = 10;
      else {
        const ew = e.norm.split(' ');
        if (tw.every(w => ew.includes(w))) s = 6 - Math.min(2, (ew.length - tw.length) * 0.3);
        else if (e.norm.length >= 4 && (' ' + t + ' ').includes(' ' + e.norm + ' ')) s = 5;
      }
      if (s >= 5 && s > (scored.get(e.slug) || { s: 0 }).s) scored.set(e.slug, { e, s });
    }
  }
  return [...scored.values()].sort((a, b) => b.s - a.s || a.e.title.length - b.e.title.length).slice(0, SG_MAX_ENTRIES).map(x => x.e);
}

function attr(tag, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:'([^']*)'|"([^"]*)")`, 'i').exec(tag);
  return m ? decode(m[1] !== undefined ? m[1] : m[2]) : '';
}

/** Lista de publicaciones de un tema: [{title, cite, href, range}] */
function parseGuideEntry(html) {
  const art = /<article id="article"[\s\S]*?<\/article>/.exec(html);
  if (!art) return { title: '', items: [] };
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(art[0]);
  const items = [];
  let last = null;
  const pr = /<p id="p\d+"[^>]*>([\s\S]*?)<\/p>/g;
  let m;
  while ((m = pr.exec(art[0]))) {
    const inner = m[1];
    const a = /<a\b([^>]*)>([\s\S]*?)<\/a>/i.exec(inner);
    const em = /<em>([\s\S]*?)<\/em>/i.exec(inner);
    if (a && /\bclass=['"]\s*pub-/i.test(a[1])) {
      let href = attr(a[1], 'href');
      let okHref = /^\/es\/biblioteca\//.test(href) && !href.startsWith('//');
      last = { title: textOf(a[2]), cite: '', href: okHref ? href : '', range: attr(a[1], 'data-highlightrange') };
      items.push(last);
    } else if (/jsReadOnWOLLink/.test(inner)) {
      last = { title: textOf(inner), cite: '', href: '', range: '' };
      items.push(last);
    } else if (em && last && !last.cite) {
      last.cite = textOf(em[1]);
    }
    if (items.length >= SG_MAX_ITEMS_PER_ENTRY) break;
  }
  return { title: h1 ? textOf(h1[1]) : '', items };
}

/** Párrafos p{a}..p{b} de una página de jw.org. */
function paragraphsInRange(html, range) {
  const m = /^p(\d+)(?:-p(\d+))?$/.exec(range || '');
  if (!m) return '';
  const a = Number(m[1]), b = Math.min(Number(m[2] || m[1]), a + 5);
  const out = [];
  const pr = /<p id="p(\d+)"[^>]*>([\s\S]*?)<\/p>/g;
  let x;
  while ((x = pr.exec(html))) {
    const n = Number(x[1]);
    if (n >= a && n <= b) out.push(textOf(x[2]));
  }
  return out.join('\n').slice(0, 1800);
}

/** Fuentes de la Guía de estudio, numeradas desde startN. */
async function gatherGuide(terms, startN, keywords) {
  if (!terms.length) return [];
  const entries = matchEntries(await sgIndex(), terms);
  if (!entries.length) return [];
  const pages = await Promise.allSettled(entries.map(e => wolGet(`${SG_BASE}${SG_INDEX_PATH}${e.slug}/`)));
  const sources = [];
  const candidates = [];
  pages.forEach((p, i) => {
    if (p.status !== 'fulfilled') return;
    const e = entries[i];
    const parsed = parseGuideEntry(p.value);
    if (!parsed.items.length) return;
    const url = `${SG_BASE}${SG_INDEX_PATH}${e.slug}/`;
    sources.push({
      docId: 'sg-' + e.slug,
      title: `Guía de estudio: ${parsed.title || e.title}`,
      ref: 'Guía de estudio (jw.org)',
      url,
      snippets: [],
      excerpts: [`Publications listed for this topic (title — reference):\n` + parsed.items.slice(0, SG_MAX_ITEMS_PER_ENTRY).map(it => `${it.title}${it.cite ? ' — ' + it.cite : ''}`).join('\n')],
      entry: parsed.title || e.title
    });
    parsed.items.forEach((it, idx) => {
      if (it.href && /^p\d+(-p\d+)?$/.test(it.range)) {
        const low = norm(`${it.title} ${it.cite}`);
        const score = keywords.reduce((n, k) => n + (low.includes(norm(k)) ? 1 : 0), 0);
        candidates.push({ it, entry: parsed.title || e.title, score, idx });
      }
    });
  });

  // Párrafos concretos a los que apunta la guía (los más relacionados con la consulta primero)
  const picked = candidates.sort((a, b) => b.score - a.score || a.idx - b.idx).slice(0, SG_MAX_PUBS);
  const cache = new Map();
  const read = await Promise.allSettled(picked.map(async c => {
    const pageUrl = SG_BASE + c.it.href.split('#')[0];
    if (!cache.has(pageUrl)) cache.set(pageUrl, wolGet(pageUrl));
    const text = paragraphsInRange(await cache.get(pageUrl), c.it.range);
    return text.length > 40 ? { c, text } : null;
  }));
  read.forEach(r => {
    if (r.status !== 'fulfilled' || !r.value) return;
    const { c, text } = r.value;
    sources.push({
      docId: 'sg-pub-' + c.it.href,
      title: c.it.title,
      ref: `${c.it.cite ? c.it.cite + ' — ' : ''}vía Guía de estudio: ${c.entry}`,
      url: SG_BASE + c.it.href,
      snippets: [],
      excerpts: [text]
    });
  });
  return sources.map((s, i) => ({ ...s, n: startN + i }));
}

function sourcesToPrompt(sources) {
  return sources.map(s => {
    const parts = [`[S${s.n}] ${s.title}${s.ref ? ` — ${s.ref}` : ''}`];
    s.excerpts.forEach(e => parts.push(`  • ${e}`));
    s.snippets.forEach(e => { if (!s.excerpts.some(x => x.includes(e.slice(0, 40)))) parts.push(`  • (search excerpt) ${e}`); });
    return parts.join('\n');
  }).join('\n\n');
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------
const QUERY_SYSTEM = 'You convert a Bible-study note or question into short keyword searches for the Watchtower ONLINE LIBRARY (wol.jw.org, English) and into topic names for the Spanish Study Guide index of jw.org. Reply with JSON only.';

function historyText(history) {
  const h = (Array.isArray(history) ? history : []).slice(-6)
    .map(m => `${m.role === 'assistant' ? 'Assistant' : 'Student'}: ${String(m.content || '').slice(0, 800)}`);
  return h.length ? `PREVIOUS CONVERSATION:\n${h.join('\n')}\n\n` : '';
}

function queryPrompt({ message, noteText, history }) {
  return `${historyText(history)}Create ${MAX_QUERIES} different English search queries (2-5 words each; Bible references like "Acts 14:22" are allowed) that would find the most relevant entries in the Watchtower ONLINE LIBRARY for what the student wants.
Cover different angles: the main topic, the key scripture or person, and related ideas.
Also list up to 6 "studyGuide" terms: the names, in SPANISH, of the topics, people, places or Bible books most likely to be index headings in the jw.org Study Guide (Guía de estudio) — for example "Zaqueo", "Perseverancia", "Hechos", "Pablo", "Resistencia". Use the exact Spanish heading form (singular noun, Bible-book name as in the Spanish Bible), 1-3 words each.
Output ONLY this JSON, nothing else: {"queries":["..."],"studyGuide":["..."]}

STUDENT'S QUESTION: ${message || '(none — the student wants a report about the selected text)'}

TEXT SELECTED FROM THE STUDENT'S NOTES:
${noteText ? noteText.slice(0, 3000) : '(none)'}`;
}

const ANSWER_SYSTEM = `You are a research assistant inside a personal Bible-study notebook. You answer ONLY from the numbered SOURCES supplied in the message — material from the Watchtower ONLINE LIBRARY (wol.jw.org, English) and from the jw.org Study Guide (Guía de estudio, Spanish) with the publication paragraphs it points to. Sources may be in English or Spanish; answer in the student's language. A source titled "Guía de estudio: …" is an index listing which publications cover a topic: you may tell the student which publications to look at, citing it, but its list is not itself an explanation. You have no other knowledge to rely on for facts, quotes, publications or references.

Rules:
- Every factual statement must come from the sources and end with its citation marker, like [S2] or [S1][S4].
- Never cite a source number that does not exist. Never invent publications, page numbers, quotes or scriptures.
- If the sources do not contain enough to answer, say so plainly and say what is missing. Do not fill the gap from memory.
- Put the sources' ideas in your own words; quote at most a few words at a time.
- Reply in the same language as the student's question or text. Be clear and well organised, with short headings and bullet points where useful.`;

function answerPrompt({ message, noteText, history, sources, queries }) {
  const task = message
    ? `Answer the student's question.`
    : `The student gave no question. Write a short STUDY REPORT about the selected text with these headings: "Summary", "Key points", "Scriptures mentioned in the sources", "Background", "How to apply it". Skip a heading if the sources have nothing for it.`;
  return `${historyText(history)}${task}

STUDENT'S QUESTION: ${message || '(none)'}

TEXT SELECTED FROM THE STUDENT'S NOTES:
${noteText ? noteText.slice(0, 3000) : '(none)'}

SEARCHES RUN ON THE WOL: ${queries.map(q => `"${q}"`).join(', ')}

SOURCES (WOL and Study Guide):
${sourcesToPrompt(sources)}`;
}

/** Términos en español para la Guía de estudio. */
function parseGuideTerms(text) {
  const clean = String(text || '').replace(/```json|```/gi, '');
  const a = clean.indexOf('{'), b = clean.lastIndexOf('}');
  if (a === -1 || b <= a) return [];
  try {
    const arr = JSON.parse(clean.slice(a, b + 1)).studyGuide;
    return (Array.isArray(arr) ? arr : []).map(q => String(q || '').trim().slice(0, 60)).filter(q => q.length >= 3).slice(0, 6);
  } catch (e) { return []; }
}

function parseQueries(text) {
  const clean = String(text || '').replace(/```json|```/gi, '');
  const a = clean.indexOf('{'), b = clean.lastIndexOf('}');
  if (a === -1 || b <= a) return [];
  try {
    const arr = JSON.parse(clean.slice(a, b + 1)).queries;
    return (Array.isArray(arr) ? arr : []).map(q => String(q || '').trim().slice(0, 120)).filter(q => q.length >= 3).slice(0, MAX_QUERIES);
  } catch (e) { return []; }
}

// ---------------------------------------------------------------------------
// Entrada principal
// ---------------------------------------------------------------------------
/**
 * @param {{message?:string, noteText?:string, history?:Array<{role:string,content:string}>}} input
 */
async function chat(input = {}) {
  const message = String(input.message || '').trim().slice(0, 2000);
  const noteText = String(input.noteText || '').trim().slice(0, 6000);
  const history = Array.isArray(input.history) ? input.history : [];
  if (!message && !noteText) {
    const e = new Error('Escribe una pregunta o selecciona un texto de tus apuntes.');
    e.code = 'EMPTY';
    throw e;
  }
  if (inFlight) {
    const e = new Error('Ya hay una consulta en curso. Espera a que termine.');
    e.code = 'BUSY';
    throw e;
  }
  inFlight = true;
  try {
    // 1) Búsquedas
    const queryReply = await runClaude(queryPrompt({ message, noteText, history }), QUERY_SYSTEM);
    let queries = parseQueries(queryReply);
    if (!queries.length) queries = [(message || noteText).slice(0, 100)];
    const terms = parseGuideTerms(queryReply);

    // 2) Fuentes: WOL (inglés) y Guía de estudio de jw.org (español). Si una falla, se sigue con la otra.
    const [wolRes, guideRes] = await Promise.allSettled([
      gatherSources(queries),
      gatherGuide(terms, MAX_SOURCES + 1, keywordsFrom(queries).concat(terms))
    ]);
    const wolSources = wolRes.status === 'fulfilled' ? wolRes.value : [];
    const guideSources = guideRes.status === 'fulfilled' ? guideRes.value : [];
    if (guideRes.status === 'rejected') console.warn('[Claude-WOL] Guía de estudio:', guideRes.reason && guideRes.reason.message);
    if (wolRes.status === 'rejected' && !guideSources.length) throw wolRes.reason;
    // Numeración continua S1..Sn (la guía va después de la WOL)
    const sources = wolSources.concat(guideSources).map((s, i) => ({ ...s, n: i + 1 }));
    if (!sources.length) {
      return {
        answer: 'No encontré entradas en la Biblioteca en línea Watchtower ni en la Guía de estudio de jw.org para esa consulta. Prueba con otras palabras o con una cita bíblica.',
        references: [], queries, studyGuide: terms, sourcesRead: 0
      };
    }

    // 3) Respuesta solo con esas fuentes
    const answer = await runClaude(answerPrompt({ message, noteText, history, sources, queries }), ANSWER_SYSTEM);

    // 4) Referencias reales: solo las fuentes citadas (si no cita ninguna, se muestran todas las leídas)
    const cited = new Set([...answer.matchAll(/\[S(\d+)\]/g)].map(m => Number(m[1])));
    let refs = sources.filter(s => cited.has(s.n));
    if (!refs.length) refs = sources.slice(0, 8);
    return {
      answer,
      references: refs.map(s => ({ n: s.n, title: s.title, ref: s.ref, url: s.url })),
      queries,
      studyGuide: guideSources.filter(s => /^sg-(?!pub)/.test(s.docId)).map(s => s.entry),
      sourcesRead: sources.length
    };
  } finally {
    inFlight = false;
  }
}

module.exports = { chat, gatherSources, gatherGuide, matchEntries, parseGuideEntry, sgIndex, sourcesToPrompt, claudeStatus, parseSearch, parseQueries, parseGuideTerms, findClaude, WOL };
