/**
 * Panel lateral «Claude · WOL» (chat)
 * ---------------------------------------------------------------------------
 * Selecciona (o pega) un texto de tus apuntes, escribe una pregunta —o deja la
 * pregunta vacía para pedir un informe— y Claude responde usando SOLO lo que
 * encuentra en la Watchtower ONLINE LIBRARY (wol.jw.org/en). Cada respuesta
 * trae sus referencias, con enlace a la WOL.
 *
 * Usa tu cuenta de Claude a través del ayudante local (server.js + Claude Code):
 *   POST {ayudante}/claude-wol/chat     GET {ayudante}/claude-wol/status
 * Archivo independiente: si fallara, el resto de la app sigue igual.
 */
(function () {
  'use strict';

  const DEFAULT_HELPER = 'http://localhost:3005';
  const MAX_HISTORY = 6;

  let editor, panel, btn, lastRange = null;
  let noteBox, askBox, listEl, statusEl, sendBtn, setupEl;
  let history = [];
  let busy = false;

  function el(tag, attrs, text) {
    const n = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => { if (k === 'class') n.className = v; else n.setAttribute(k, v); });
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function helperBase() {
    try {
      const custom = localStorage.getItem('claude_helper_url');
      if (custom) return custom.replace(/\/$/, '');
    } catch (e) { /* sin almacenamiento */ }
    if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) return location.origin;
    return DEFAULT_HELPER;
  }

  // ---------- texto del apunte ----------
  function rememberRange() {
    const sel = window.getSelection();
    if (sel && sel.rangeCount && editor.contains(sel.anchorNode)) lastRange = sel.getRangeAt(0).cloneRange();
  }
  function selectedText() {
    return lastRange && !lastRange.collapsed && editor.contains(lastRange.startContainer) ? lastRange.toString().trim() : '';
  }

  // ---------- pintar mensajes (sin innerHTML: el texto del modelo nunca se interpreta como HTML) ----------
  function renderInline(parent, text, refs) {
    const re = /\*\*([^*]+)\*\*|\[S(\d+)\]|\*([^*\s][^*]*)\*/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      if (m[1] !== undefined) parent.appendChild(el('strong', {}, m[1]));
      else if (m[3] !== undefined) parent.appendChild(el('em', {}, m[3]));
      else {
        const n = Number(m[2]);
        const ref = refs && refs.find(r => r.n === n);
        if (ref) {
          const a = el('a', { class: 'cc-cite', href: ref.url, target: '_blank', rel: 'noopener noreferrer', title: ref.title }, String(refs.indexOf(ref) + 1));
          const sup = el('sup'); sup.appendChild(a); parent.appendChild(sup);
        }
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  function renderMarkdown(container, text, refs) {
    let list = null;
    String(text).split('\n').forEach(raw => {
      const line = raw.replace(/\s+$/, '');
      if (!line.trim()) { list = null; return; }
      const h = /^#{1,4}\s+(.*)$/.exec(line);
      const li = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/.exec(line);
      if (h) { list = null; const n = el('h4', { class: 'cc-h' }); renderInline(n, h[1], refs); container.appendChild(n); }
      else if (li) {
        if (!list) { list = el('ul', { class: 'cc-ul' }); container.appendChild(list); }
        const n = el('li'); renderInline(n, li[1], refs); list.appendChild(n);
      } else { list = null; const n = el('p'); renderInline(n, line, refs); container.appendChild(n); }
    });
  }

  function addMessage(role, text, refs) {
    const wrap = el('div', { class: 'cc-msg cc-' + role });
    const bubble = el('div', { class: 'cc-bubble' });
    if (role === 'assistant') renderMarkdown(bubble, text, refs || []);
    else bubble.textContent = text;
    wrap.appendChild(bubble);

    if (role === 'assistant' && refs && refs.length) {
      const box = el('div', { class: 'cc-refs' });
      box.appendChild(el('div', { class: 'cc-refs-title' }, 'References (WOL · Guía de estudio)'));
      const ol = el('ol');
      refs.forEach(r => {
        const li = el('li');
        const a = el('a', { href: r.url, target: '_blank', rel: 'noopener noreferrer' }, r.title);
        li.appendChild(a);
        if (r.ref) li.appendChild(el('span', { class: 'cc-ref-pub' }, ' — ' + r.ref));
        ol.appendChild(li);
      });
      box.appendChild(ol);
      const copy = el('button', { type: 'button', class: 'cc-copy' }, 'Copy answer');
      copy.addEventListener('click', () => copyAnswer(text, refs, copy));
      box.appendChild(copy);
      wrap.appendChild(box);
    }
    listEl.appendChild(wrap);
    listEl.scrollTop = listEl.scrollHeight;
    return wrap;
  }

  function copyAnswer(text, refs, button) {
    const plain = text.replace(/\[S(\d+)\]/g, (m, n) => { const i = refs.findIndex(r => r.n === Number(n)); return i >= 0 ? `[${i + 1}]` : ''; });
    const lines = refs.map((r, i) => `[${i + 1}] ${r.title}${r.ref ? ' — ' + r.ref : ''} — ${r.url}`);
    const out = `${plain}\n\nReferences:\n${lines.join('\n')}`;
    const done = () => { button.textContent = 'Copied'; setTimeout(() => { button.textContent = 'Copy answer'; }, 1500); };
    if (navigator.clipboard) navigator.clipboard.writeText(out).then(done, () => {});
  }

  function setStatus(msg, kind) { statusEl.textContent = msg || ''; statusEl.className = 'cc-status' + (kind ? ' ' + kind : ''); }

  // ---------- ayudante local ----------
  async function api(path, opts) {
    const res = await fetch(helperBase() + path, opts);
    let data = null;
    try { data = await res.json(); } catch (e) { /* respuesta sin JSON */ }
    if (!data) throw new Error(`El ayudante respondió ${res.status}.`);
    return data;
  }

  function showSetup(html) {
    setupEl.textContent = '';
    if (!html) { setupEl.hidden = true; return; }
    html.forEach(item => {
      if (typeof item === 'string') setupEl.appendChild(el('p', {}, item));
      else { const c = el('code', { class: 'cc-cmd' }, item.cmd); setupEl.appendChild(c); }
    });
    setupEl.hidden = false;
  }

  async function checkHelper() {
    try {
      const s = await api('/claude-wol/status');
      if (!s.success) throw new Error(s.error || 'Error');
      if (!s.installed) {
        showSetup(['Claude Code is not installed on this computer. Open PowerShell and run:', { cmd: 'winget install Anthropic.ClaudeCode' }, 'Then sign in with your Claude account:', { cmd: 'claude auth login' }]);
        return false;
      }
      if (!s.loggedIn) {
        showSetup(['Claude Code is installed but not signed in. Open PowerShell and run this, then log in with your Claude account in the browser:', { cmd: 'claude auth login' }]);
        return false;
      }
      showSetup(null);
      return true;
    } catch (e) {
      showSetup(['The local helper is not running, so Claude can\'t be reached. Start it with start-server.bat (or run "node server.js" in the app folder), then open this panel again.',
        'Using the GitHub Pages version? Make sure the helper is running on this same computer (it starts automatically after you run install-autostart.bat).']);
      return false;
    }
  }

  // ---------- enviar ----------
  async function send(forceReport) {
    if (busy) return;
    const message = forceReport ? '' : askBox.value.trim();
    const noteText = noteBox.value.trim();
    if (!message && !noteText) { setStatus('Select or paste a text from your notes, or type a question.', 'error'); return; }

    busy = true; sendBtn.disabled = true;
    const label = message || 'Report on the selected text';
    addMessage('user', noteText && message ? `${message}\n\n“${noteText.length > 220 ? noteText.slice(0, 220) + '…' : noteText}”` : (message ? message : `${label}:\n“${noteText.length > 220 ? noteText.slice(0, 220) + '…' : noteText}”`));
    askBox.value = '';
    const pending = addMessage('assistant', 'Searching the WOL and reading the entries… this can take up to a minute.');
    pending.classList.add('cc-pending');
    setStatus('');

    try {
      const data = await api('/claude-wol/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, noteText, history: history.slice(-MAX_HISTORY) })
      });
      pending.remove();
      if (!data.success) {
        addMessage('assistant', data.error || 'Something went wrong.').classList.add('cc-error');
        if (data.code === 'NOT_LOGGED_IN' || data.code === 'NO_CLAUDE') checkHelper();
      } else {
        addMessage('assistant', data.answer, data.references);
        history.push({ role: 'user', content: message || `Report about: ${noteText.slice(0, 400)}` });
        history.push({ role: 'assistant', content: data.answer.slice(0, 1500) });
        history = history.slice(-MAX_HISTORY);
        setStatus(`Searched: ${(data.queries || []).join(' · ')}${(data.studyGuide || []).length ? ' · Guía: ' + data.studyGuide.join(', ') : ''} — ${data.sourcesRead || 0} sources read.`, 'ok');
      }
    } catch (e) {
      pending.remove();
      addMessage('assistant', 'Could not reach the local helper. Is it running (start-server.bat)?').classList.add('cc-error');
      checkHelper();
    } finally {
      busy = false; sendBtn.disabled = false; askBox.focus();
    }
  }

  function clearChat() {
    history = [];
    listEl.textContent = '';
    setStatus('');
    addIntro();
  }

  function addIntro() {
    addMessage('assistant', 'Select a text in your notes (or paste it above) and ask a question — or press «Report» for a study report. I only use the Watchtower ONLINE LIBRARY (English) and the jw.org Guía de estudio, and I always show the references.');
  }

  // ---------- panel ----------
  function buildUi() {
    const anchor = document.getElementById('btnRunAiAssist');
    btn = el('button', { type: 'button', id: 'btnClaudeChat', class: 'btn-ai-single claude-open-btn', title: 'Chat con Claude usando solo la WOL', 'aria-expanded': 'false' });
    btn.innerHTML = '<span aria-hidden="true">✨</span><span>Claude</span>';
    btn.addEventListener('mousedown', e => e.preventDefault()); // conservar la selección del apunte
    btn.addEventListener('click', togglePanel);
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(btn, anchor.nextSibling);
    else { const end = document.querySelector('.toolbar-end'); if (end) end.appendChild(btn); }

    panel = el('aside', { id: 'claudePanel', class: 'cc-panel', 'aria-label': 'Chat con Claude (WOL)' });
    panel.innerHTML = `
      <div class="cc-head">
        <div class="cc-title">✨ Claude · WOL <span class="cc-sub">answers only from WOL + Guía de estudio</span></div>
        <div class="cc-head-btns">
          <button type="button" class="cc-icon cc-clear" title="New chat" aria-label="New chat">⟲</button>
          <button type="button" class="cc-icon cc-close" aria-label="Cerrar">✕</button>
        </div>
      </div>
      <div class="cc-setup" hidden></div>
      <div class="cc-note">
        <label class="cc-label" for="ccNote">Text from your notes</label>
        <textarea id="ccNote" class="cc-field" rows="3" placeholder="Select text in a note before opening this panel, or paste it here."></textarea>
        <div class="cc-row">
          <button type="button" class="cc-secondary cc-use-sel">Use my selection</button>
          <button type="button" class="cc-secondary cc-clear-note">Clear</button>
        </div>
      </div>
      <div class="cc-list" role="log" aria-live="polite"></div>
      <div class="cc-status" role="status" aria-live="polite"></div>
      <div class="cc-compose">
        <textarea id="ccAsk" class="cc-field" rows="2" placeholder="Ask a question about the text… (Enter to send)"></textarea>
        <div class="cc-row">
          <button type="button" class="cc-primary cc-send">Ask</button>
          <button type="button" class="cc-secondary cc-report" title="Study report about the text above">Report</button>
        </div>
      </div>`;
    document.body.appendChild(panel);

    noteBox = panel.querySelector('#ccNote');
    askBox = panel.querySelector('#ccAsk');
    listEl = panel.querySelector('.cc-list');
    statusEl = panel.querySelector('.cc-status');
    sendBtn = panel.querySelector('.cc-send');
    setupEl = panel.querySelector('.cc-setup');

    sendBtn.addEventListener('click', () => send(false));
    panel.querySelector('.cc-report').addEventListener('click', () => send(true));
    panel.querySelector('.cc-close').addEventListener('click', togglePanel);
    panel.querySelector('.cc-clear').addEventListener('click', clearChat);
    panel.querySelector('.cc-clear-note').addEventListener('click', () => { noteBox.value = ''; noteBox.focus(); });
    panel.querySelector('.cc-use-sel').addEventListener('click', () => {
      const s = selectedText();
      if (s) { noteBox.value = s.slice(0, 6000); setStatus(''); } else setStatus('No text is selected in your notes. Select some text in a note first.', 'error');
    });
    askBox.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(false); } });
    panel.addEventListener('keydown', e => { if (e.key === 'Escape') togglePanel(); });
    addIntro();
  }

  function togglePanel() {
    const open = !panel.classList.contains('open');
    if (open) {
      rememberRange();
      const sel = selectedText();
      if (sel) noteBox.value = sel.slice(0, 6000);
      setStatus('');
      checkHelper();
    }
    panel.classList.toggle('open', open);
    document.body.classList.toggle('cc-open', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) setTimeout(() => askBox.focus(), 60);
  }

  // ---------- API para los atajos de teclado (shortcuts.js) ----------
  function askAbout(text) {
    if (!panel) return false;
    if (!panel.classList.contains('open')) { if (text) lastRange = null; togglePanel(); }
    if (text) noteBox.value = String(text).slice(0, 6000);
    askBox.focus();
    return true;
  }
  window.ClaudeChat = { askAbout, togglePanel: () => { if (panel) togglePanel(); } };

  // ---------- inicio ----------
  function init() {
    editor = document.getElementById('noteRichEditor');
    if (!editor || document.getElementById('claudePanel')) return;
    buildUi();
    document.addEventListener('selectionchange', rememberRange);
  }
  function safeInit() { try { init(); } catch (e) { console.warn('[Claude] No se pudo iniciar el panel:', e); } }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', safeInit);
  else safeInit();
})();
