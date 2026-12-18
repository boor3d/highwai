// @ts-check
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const log = $('log');
  const input = /** @type {HTMLTextAreaElement} */ ($('input'));
  const routeSel = /** @type {HTMLSelectElement} */ ($('route'));
  const effortSel = /** @type {HTMLSelectElement} */ ($('effort'));
  /** The pick sent to the extension: "auto", "visual", "codex:gpt-6.3-astra", plus "@high" when an effort is set. */
  const pick = () => (effortSel.value === 'auto' ? routeSel.value : `${routeSel.value}@${effortSel.value}`);
  const sendBtn = /** @type {HTMLButtonElement} */ ($('send'));
  const preview = $('preview');
  const empty = $('empty');

  const saved = vscode.getState() || {};
  let busy = false;
  /** @type {Record<string, {root: HTMLElement, body: HTMLElement, blocks: Map<string, any>, working?: HTMLElement, start?: number}>} */
  const turns = {};

  // ---------- markdown (small, escape-first) ----------

  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  function inline(s) {
    const codes = [];
    s = s.replace(/`([^`\n]+)`/g, (_, c) => {
      codes.push(c);
      return `\u0000${codes.length - 1}\u0000`;
    });
    s = esc(s)
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => `<a href="${u}">${t}</a>`)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/(^|\W)_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => {
      const c = codes[+i];
      const looksLikeFile = /^[\w./-]+\.[a-z0-9]{1,6}(:\d+)?$/i.test(c) && c.includes('/');
      return looksLikeFile ? `<code class="file" data-path="${esc(c.replace(/:\d+$/, ''))}">${esc(c)}</code>` : `<code>${esc(c)}</code>`;
    });
  }

  function table(rows) {
    const cells = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    const head = cells(rows[0]);
    const body = rows.slice(2).map(cells);
    return `<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${body
      .map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`)
      .join('')}</tbody></table>`;
  }

  function blocks(src) {
    const lines = src.split('\n');
    let html = '';
    let para = [];
    const flush = () => {
      if (para.length) html += `<p>${inline(para.join('\n')).replace(/\n/g, '<br>')}</p>`;
      para = [];
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let m;
      if (!line.trim()) { flush(); continue; }
      if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) { flush(); html += `<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`; continue; }
      if (/^(\s*[-*_]){3,}\s*$/.test(line)) { flush(); html += '<hr>'; continue; }
      if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '')) {
        flush();
        const rows = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
        i--;
        html += table(rows);
        continue;
      }
      if (/^\s*>/.test(line)) {
        flush();
        const q = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
        i--;
        html += `<blockquote>${blocks(q.join('\n'))}</blockquote>`;
        continue;
      }
      if ((m = /^(\s*)([-*+]|\d+[.)])\s+/.exec(line))) {
        flush();
        const ordered = /\d/.test(m[2]);
        const items = [];
        while (i < lines.length) {
          const l = lines[i];
          const mm = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(l);
          if (mm) items.push(mm[3]);
          else if (/^\s{2,}\S/.test(l) && items.length) items[items.length - 1] += '\n' + l.trim();
          else break;
          i++;
        }
        i--;
        const tag = ordered ? 'ol' : 'ul';
        html += `<${tag}>${items.map((t) => `<li>${inline(t).replace(/\n/g, '<br>')}</li>`).join('')}</${tag}>`;
        continue;
      }
      para.push(line);
    }
    flush();
    return html;
  }

  // ---------- code: comments step back, keywords step forward ----------

  const KEYWORDS =
    /^(?:abstract|as|async|await|break|case|catch|class|const|continue|def|default|del|do|elif|else|end|enum|except|export|extends|finally|fn|for|from|func|function|go|if|impl|implements|import|in|interface|is|lambda|let|match|mod|mut|new|not|of|or|and|package|pass|private|protected|pub|public|raise|return|select|static|struct|super|switch|this|throw|throws|trait|try|type|use|using|var|void|where|while|with|yield|create|table|insert|into|update|delete|join|order|group|by|limit|values|set|alter|drop|then|fi|done|echo)$/;
  const HASH = /^(py|python|sh|bash|zsh|shell|console|rb|ruby|yaml|yml|toml|dockerfile|make|makefile|r|perl|ini|conf)$/;

  function highlight(code, lang) {
    if (lang === 'diff' || lang === 'patch') {
      return code
        .split('\n')
        .map((l) => (/^\+(?!\+\+)/.test(l) ? `<span class="hl-add">${esc(l)}</span>` : /^-(?!--)/.test(l) ? `<span class="hl-del">${esc(l)}</span>` : esc(l)))
        .join('\n');
    }
    if (!lang || /^(text|txt|plain|plaintext|md|markdown|output|log|csv)$/.test(lang)) return esc(code);
    const comment = HASH.test(lang) ? '(?<![^\\s])#.*' : lang === 'sql' ? '--.*' : /^(html|xml|svg|vue)$/.test(lang) ? '<!--[\\s\\S]*?-->' : /^(css|json)$/.test(lang) ? '\\/\\*[\\s\\S]*?\\*\\/' : '\\/\\/.*|\\/\\*[\\s\\S]*?\\*\\/';
    // Strings come first, so a "//" inside a URL is not taken for a comment.
    const re = new RegExp(`("(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*'|\`(?:[^\`\\\\]|\\\\.)*\`)|(${comment})|([A-Za-z_][\\w]*)`, 'g');
    let out = '';
    let last = 0;
    const words = !/^(html|xml|svg|css|json|yaml|yml|toml)$/.test(lang);
    for (let m; (m = re.exec(code)); ) {
      const cls = m[1] ? 'hl-s' : m[2] ? 'hl-c' : words && KEYWORDS.test(lang === 'sql' ? m[3].toLowerCase() : m[3]) ? 'hl-k' : '';
      out += esc(code.slice(last, m.index)) + (cls ? `<span class="${cls}">${esc(m[0])}</span>` : esc(m[0]));
      last = m.index + m[0].length;
    }
    return out + esc(code.slice(last));
  }

  function markdown(src) {
    let html = '';
    const re = /^```([\w+-]*)[^\n]*\n([\s\S]*?)(?:^```\s*$|(?![\s\S]))/gm;
    let last = 0;
    let m;
    while ((m = re.exec(src))) {
      html += blocks(src.slice(last, m.index));
      const lang = m[1] ? `<span class="lang">${esc(m[1])}</span>` : '';
      html += `<div class="codeblock"><div class="top">${lang || '<span class="lang">code</span>'}<span class="fill"></span><button class="copy">copy</button></div><pre><code>${highlight(m[2].replace(/\n$/, ''), m[1].toLowerCase())}</code></pre></div>`;
      last = re.lastIndex;
      if (m[0].length === 0) break;
    }
    html += blocks(src.slice(last));
    return html;
  }

  // ---------- helpers ----------

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };

  const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  let stick = true;
  log.addEventListener('scroll', () => (stick = nearBottom()));
  const scroll = () => stick && (log.scrollTop = log.scrollHeight);

  const glyph = (harness) => (harness === 'claude' ? '◆' : '◇');
  /** The lane sign, as in the terminal: ◆ CLAUDE · opus · high */
  const laneName = (r) => `${glyph(r.harness)} ${String(r.harness).toUpperCase()}${r.model ? ' · ' + r.model : ''}${r.effort ? ' · ' + r.effort : ''}`;
  /** 77299 in · 234 out → 77.3k in · 234 out */
  const compact = (s) =>
    s.replace(/\d{1,3}(?:,\d{3})+|\d{4,}/g, (m) => {
      const n = Number(m.replace(/,/g, ''));
      return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : (n / 1e3).toFixed(1) + 'k';
    });
  const mmss = (ms) => {
    const s = Math.floor(ms / 1000);
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };

  // ---------- the scanner: █▓▒░····· LABEL 00:03 esc to abort ----------

  const SCAN = 14;
  let scanTick = 0;
  function scannerHtml(i) {
    const period = 2 * SCAN - 2;
    const p = i % period;
    const pos = p < SCAN ? p : period - p;
    const dir = p < SCAN ? 1 : -1;
    let s = '';
    for (let j = 0; j < SCAN; j++) {
      const behind = (pos - j) * dir;
      if (j === pos) s += '<i style="color:var(--ink-max)">█</i>';
      else if (behind > 0 && behind <= 4) s += `<i style="color:var(--ink-max);opacity:${(0.85 - behind * 0.16).toFixed(2)}">${['▓', '▒', '░', '░'][behind - 1]}</i>`;
      else s += '<i style="color:var(--line-strong)">·</i>';
    }
    return s;
  }
  function makeWorking(label) {
    const w = el('div', 'working');
    w.append(el('span', 'scanner'), el('span', 'label', label), el('span', 'time', '00:00'), el('span', 'abort', 'esc to abort'));
    w.dataset.start = String(Date.now());
    return w;
  }
  const setWorking = (t, label) => {
    const l = t?.working?.querySelector('.label');
    if (l) l.textContent = label;
  };
  setInterval(() => {
    const live = log.querySelectorAll('.working');
    if (!live.length) return;
    const html = scannerHtml(scanTick++);
    live.forEach((w) => {
      /** @type {HTMLElement} */ (w.querySelector('.scanner')).innerHTML = html;
      /** @type {HTMLElement} */ (w.querySelector('.time')).textContent = mmss(Date.now() - Number(/** @type {HTMLElement} */ (w).dataset.start));
    });
  }, 60);

  // ---------- the logo: HIGHW fades dark to light, AI in white ----------

  const LOGO = ['█ █ █ █▀▀ █ █ █   █ ▄▀▄ █', '█▀█ █ █ ▄ █▀█ █ █ █ █▀█ █', '█ █ █ █▄█ █ █ ▀▄▀▄▀ █ █ █'];
  const AI_COLUMN = 20;
  function drawLogo() {
    const box = document.getElementById('logo');
    if (!box) return;
    box.innerHTML = LOGO.map((row) =>
      [...row]
        .map((ch, i) => {
          const cell = ch + ch;
          if (ch === ' ') return cell;
          if (i >= AI_COLUMN) return `<span style="color:var(--ink-max);font-weight:700">${cell}</span>`;
          return `<span style="color:var(--ink-max);opacity:${(0.28 + (i / AI_COLUMN) * 0.5).toFixed(2)}">${cell}</span>`;
        })
        .join(''),
    ).join('\n');
  }
  drawLogo();

  let renderQueued = new Set();
  function queueRender(block) {
    renderQueued.add(block);
    if (renderQueued.size === 1) {
      requestAnimationFrame(() => {
        for (const b of renderQueued) b.el.innerHTML = markdown(b.raw);
        renderQueued = new Set();
        scroll();
      });
    }
  }

  /** Fold a finished run of five or more steps to "12 steps · 6 reads, 3 edits, 3 commands". Errors stay in view. */
  function foldSteps(rail) {
    if (!rail || rail.querySelector(':scope > .fold') || rail.querySelector('.running')) return;
    const tools = [...rail.querySelectorAll(':scope > .tool')];
    if (tools.length < 5 || rail.querySelector('details[open]')) return;
    const count = {};
    for (const t of tools) {
      const title = t.querySelector('.title').title;
      const verb = title.split(' ')[0];
      const kind = verb === '$' ? 'command' : /^(Edit|Write|MultiEdit|Update|Create|Patch)/.test(verb) ? 'edit' : verb === 'Read' ? 'read' : /^(Grep|Glob|Search|Find)/.test(verb) ? 'search' : 'other';
      count[kind] = (count[kind] || 0) + 1;
    }
    const bits = Object.entries(count).map(([k, n]) => (k === 'other' ? `${n} other` : `${n} ${k}${n === 1 ? '' : k === 'search' ? 'es' : 's'}`));
    const b = el('button', 'fold', `${tools.length} steps · ${bits.join(', ')}`);
    b.setAttribute('aria-expanded', 'false');
    rail.prepend(b);
    rail.classList.add('folded');
  }

  const num = (x, d = 1) => (x < 10 ? x.toFixed(d).replace(/\.0$/, '') : String(Math.round(x)));

  /** The decision, opened under the answer it belongs to. */
  function whyBox(w) {
    const box = el('div', 'whybox');
    const head = el('h4', '', 'How the task was read');
    head.append(el('span', '', w.readBy));
    box.append(head);
    if (w.task) box.append(el('div', '', w.task[0].toUpperCase() + w.task.slice(1)));
    const needs = el('div', 'needs');
    needs.style.marginTop = '6px';
    for (const n of w.needs) {
      const row = el('div', n.level ? 'need' : 'need off', n.label[0].toUpperCase() + n.label.slice(1));
      const pips = el('span', 'pips');
      for (let i = 1; i <= 3; i++) pips.append(el('i', i <= n.level ? 'on' : ''));
      row.append(pips);
      row.title = `${n.level} of 3`;
      row.setAttribute('aria-label', `${n.label}: ${n.level} of 3`);
      needs.append(row);
    }
    box.append(needs);
    const h2 = el('h4', '', 'The closest options');
    h2.append(el('span', '', 'fit out of 100'));
    box.append(h2);
    const table = el('table');
    const tr = (cells, tag, cls) => {
      const r = el('tr', cls);
      for (const c of cells) r.append(el(tag, '', c));
      table.append(r);
    };
    // The feedback column only when there is some.
    const taught = w.options.some((o) => Math.abs(o.learned) >= 0.1);
    const cut = (cells) => cells.filter((_, i) => taught || i !== 2);
    tr(cut(['Model', 'Fit', 'Feedback', 'Wait', 'Usage']), 'th');
    const tips = cut(['', 'How well its strengths cover this task', 'Points your own ratings and redos add or take away', 'Seconds to the first answer, from benchmarks', 'Plan usage compared with the pick, from benchmark costs']);
    table.querySelectorAll('th').forEach((h, i) => (h.title = tips[i]));
    for (const o of w.options) {
      tr(
        cut([
          `${glyph(o.harness)} ${o.short} ${o.effort}`,
          o.fit.toFixed(0),
          Math.abs(o.learned) < 0.1 ? '–' : `${o.learned > 0 ? '+' : '−'}${num(Math.abs(o.learned))}`,
          o.wait == null ? '–' : `${num(o.wait)}s`,
          o.usage == null ? '–' : `${num(o.usage)}×`,
        ]),
        'td',
        o.chosen ? 'chosen' : '',
      );
    }
    const scroller = el('div', 'scroll');
    scroller.append(table);
    box.append(scroller);
    for (const n of w.notes) box.append(el('p', '', n));
    return box;
  }

  // ---------- event rendering ----------

  function onEvent(turnId, ev) {
    const t = turns[turnId];
    if (!t) return;
    const get = (id, make, step = false) => {
      let b = t.blocks.get(id);
      if (!b) {
        b = make();
        t.blocks.set(id, b);
        if (step) {
          // Consecutive tool and thinking rows share one rail.
          const prev = t.working ? t.working.previousElementSibling : t.body.lastElementChild;
          let rail = prev && prev.classList.contains('steps') ? prev : null;
          if (!rail) {
            rail = el('div', 'steps');
            t.body.insertBefore(rail, t.working || null);
          }
          rail.append(b.root);
        } else {
          const prev = t.working ? t.working.previousElementSibling : t.body.lastElementChild;
          if (prev && prev.classList.contains('steps')) foldSteps(prev);
          t.body.insertBefore(b.root, t.working || null);
        }
      }
      return b;
    };

    switch (ev.kind) {
      case 'text': {
        const b = get(ev.id, () => {
          const root = el('div', 'text');
          return { root, el: root, raw: '' };
        });
        b.raw = ev.append ? b.raw + ev.text : ev.text;
        queueRender(b);
        break;
      }
      case 'thinking': {
        const b = get('th:' + ev.id, () => {
          const root = el('details', 'thinking');
          root.append(el('summary', '', '◌ thinking'));
          const body = el('div', 'body');
          root.append(body);
          return { root, body, raw: '' };
        }, true);
        b.raw = ev.append ? b.raw + ev.text : ev.text;
        b.body.textContent = b.raw;
        break;
      }
      case 'tool': {
        const b = get('tool:' + ev.id, () => {
          const root = el('details', 'tool');
          const sum = el('summary');
          const title = el('span', 'title');
          const more = el('span', 'more');
          sum.append(el('span', 'mark', '○'), title, more);
          const out = el('pre');
          root.append(sum, out);
          return { root, mark: sum.firstChild, title, more, out };
        }, true);
        b.root.className = `tool ${ev.status}`;
        b.mark.textContent = ev.status === 'error' ? '✕' : ev.status === 'done' ? '●' : '○';
        if (ev.title) {
          // "Read src/app.ts": the verb in white; "$ npm test": a dim prompt sign.
          const first = ev.title.split('\n')[0] + (ev.title.includes('\n') ? ' …' : '');
          b.title.textContent = '';
          if (first.startsWith('$ ')) b.title.append(el('span', 'sh', '$'), ' ' + first.slice(2));
          else {
            const sp = first.indexOf(' ');
            if (sp > 0) b.title.append(el('b', '', first.slice(0, sp)), first.slice(sp));
            else b.title.append(el('b', '', first));
          }
          b.title.title = ev.title;
        }
        if (ev.output != null) {
          b.out.textContent = ev.output.replace(/\s+$/, '') || (ev.status === 'error' ? 'failed' : '');
          const n = b.out.textContent ? b.out.textContent.split('\n').length : 0;
          b.more.textContent = n ? `${n} line${n === 1 ? '' : 's'}` : '';
        }
        b.out.style.display = b.out.textContent ? '' : 'none';
        break;
      }
      case 'error': {
        if (ev.text === 'Stopped.') {
          const s = el('div', 'stopped');
          s.append(el('span', 'chip', '■ STOPPED'));
          t.body.insertBefore(s, t.working || null);
          break;
        }
        const e = el('div', 'error');
        e.append(el('span', 'badge', '✕ ERROR'), ev.text);
        t.body.insertBefore(e, t.working || null);
        break;
      }
      case 'notice':
        t.body.insertBefore(el('div', 'notice', ev.text), t.working || null);
        break;
      case 'done':
        t.done = { ms: t.start ? Date.now() - t.start : 0, usage: ev.usage ? compact(ev.usage) : '' };
        break;
    }
    scroll();
  }

  // ---------- messages from the extension ----------

  window.addEventListener('message', ({ data: m }) => {
    switch (m.type) {
      case 'init': {
        const current = saved.routeId || 'auto';
        routeSel.innerHTML = '';
        routeSel.append(new Option('Auto', 'auto'));
        // Lanes are what Auto chooses between; below them, every model either harness offers.
        const group = (label, items) => {
          const g = document.createElement('optgroup');
          g.label = label;
          for (const [text, value, title] of items) {
            const o = new Option(text, value);
            if (title) o.title = title;
            g.append(o);
          }
          if (items.length) routeSel.append(g);
        };
        group('Lanes', m.routes.map((r) => [`${r.label} · @${r.id}`, r.id, r.description]));
        for (const [h, name] of [['claude', 'Claude Code models'], ['codex', 'Codex models']]) {
          group(name, (m.models || []).filter((x) => x.harness === h).map((x) => [x.label, x.pick, x.description]));
        }
        routeSel.value = [...routeSel.options].some((o) => o.value === current) ? current : 'auto';
        effortSel.innerHTML = '';
        effortSel.append(new Option('Effort: auto', 'auto'));
        for (const e of m.efforts || ['low', 'medium', 'high', 'xhigh', 'max']) effortSel.append(new Option(e, e));
        effortSel.value = [...effortSel.options].some((o) => o.value === saved.effort) ? saved.effort : 'auto';
        effortSel.classList.toggle('set', effortSel.value !== 'auto');
        fitChips();
        effortSel.title = `Reasoning effort. Auto picks the level per prompt, up to ${m.maxEffort || 'xhigh'}; a higher effort has to earn its wait. In a prompt: !high, @opus:max, or "think harder".`;
        const list = $('routeList');
        list.innerHTML = '';
        for (const r of m.routes) {
          const li = el('li');
          const name = el('span');
          name.append(r.label + '  ', el('span', 'lane', `${glyph(r.harness)} ${r.model || r.harness}`));
          li.append(el('kbd', '', '@' + r.id), name);
          li.title = r.description || r.label;
          list.append(li);
        }
        $('ws').textContent = m.workspace;
        const mode = m.mode === 'ai' ? 'ai' : m.mode === 'rules' ? 'rules' : 'adaptive';
        $('mode').textContent = mode.toUpperCase();
        const modeRow = $('modeRow');
        modeRow.innerHTML = '';
        modeRow.append(el('b', '', mode[0].toUpperCase() + mode.slice(1)));
        if (mode === 'adaptive') modeRow.append(` · ${(m.models || []).length} models · rubric by ${m.rubric || 'keywords'}`);
        $('benchRow').textContent = m.bench ? m.bench.replace(/^Benchmarks: /, '') : 'keyword lanes';
        $('learned').textContent = m.learned || '';
        // Attribution for Artificial Analysis data is required wherever it is used.
        const bench = $('bench');
        bench.textContent = m.bench || '';
        bench.title = m.bench ? 'artificialanalysis.ai' : '';
        break;
      }
      case 'preview':
        preview.innerHTML = '';
        if (m.label) {
          preview.append('→', el('span', 'to', `${glyph(m.harness)} ${m.model || m.label}${m.effort ? ' · ' + m.effort : ''}`), el('span', 'reason', m.reason || ''));
          preview.title = `${laneName(m)} · ${m.reason || ''}`;
        }
        break;
      case 'learned':
        $('learned').textContent = m.text || '';
        break;
      case 'userTurn': {
        empty.style.display = 'none';
        const root = el('div', 'turn');
        const user = el('div', 'user');
        user.append(el('span', 'caret', '❯'), el('div', 'prompt', m.text));
        root.append(user);
        const body = el('div', 'assistant');
        const working = makeWorking('ROUTING');
        body.append(working);
        root.append(body);
        log.append(root);
        turns[m.turnId] = { root, body, blocks: new Map(), working };
        stick = true;
        scroll();
        break;
      }
      case 'sideTurn': {
        // The second answer of a /compare: no user bubble of its own.
        const root = el('div', 'turn side');
        const body = el('div', 'assistant');
        const working = makeWorking('IN TRANSIT');
        body.append(working);
        root.append(body);
        log.append(root);
        turns[m.turnId] = { root, body, blocks: new Map(), working, start: Date.now() };
        scroll();
        break;
      }
      case 'comparePicked': {
        log.querySelectorAll(`.feedback[data-compare="${m.id}"]`).forEach((row) => {
          const r = /** @type {HTMLElement} */ (row);
          r.querySelectorAll('button.pick').forEach((b) => {
            const btn = /** @type {HTMLButtonElement} */ (b);
            btn.disabled = true;
            if (btn.dataset.which === m.which) btn.classList.add('chosen');
          });
          const acts = r.querySelector('.actions') || r;
          if (r.dataset.which === m.which) acts.append(el('span', 'thanks', 'picked · the chat continues here'));
          if (m.which === 'tie' && r.dataset.which === 'b') acts.append(el('span', 'thanks', 'a tie · nothing learned'));
        });
        break;
      }
      case 'routing': {
        const t = turns[m.turnId];
        setWorking(t, 'READING THE TASK');
        break;
      }
      case 'turnStart': {
        const t = turns[m.turnId];
        if (!t) break;
        const row = el('div', 'route');
        const sign = el('div', 'sign');
        sign.append(el('span', 'harness', `${glyph(m.route.harness)} ${String(m.route.harness).toUpperCase()}`), el('span', 'model', m.route.model || m.route.label));
        if (m.route.effort) sign.append(el('span', 'effort', m.route.effort));
        sign.title = m.route.label || '';
        row.append(sign);
        if (m.reason) row.append(el('div', 'reason', m.reason));
        t.root.insertBefore(row, t.body);
        setWorking(t, 'IN TRANSIT');
        t.start = Date.now();
        break;
      }
      case 'event':
        onEvent(m.turnId, m.event);
        break;
      case 'turnEnd': {
        const t = turns[m.turnId];
        t?.working?.remove();
        if (t) {
          t.working = undefined;
          t.body.querySelectorAll('.steps').forEach(foldSteps);
        }
        /** ▸ arrived 4.1s │ 38.0k in · 101 out │ … */
        const footer = () => {
          const row = el('div', 'feedback');
          if (t?.done) {
            const meta = el('span', 'meta');
            meta.append(el('b', '', (t.done.ms / 1000).toFixed(1) + 's'));
            if (t.done.usage) meta.append(` · ${t.done.usage}`);
            meta.title = 'Time to finish, then tokens: newly read, reused from the cache (cheap), and written';
            row.append(meta);
          }
          const actions = el('span', 'actions');
          row.append(actions);
          return { row, actions };
        };
        if (t && m.compare) {
          const { row, actions } = footer();
          row.dataset.turn = m.turnId;
          row.dataset.compare = m.compare;
          row.dataset.which = m.which;
          const pick = el('button', 'pick');
          pick.append(el('b', '', m.which === 'a' ? '1' : '2'), 'is better');
          pick.dataset.which = m.which;
          pick.title = 'The chat continues on this answer (neither changed any files; ask it to apply them). highwAI learns from your pick.';
          actions.append(pick);
          if (m.which === 'b') {
            const tie = el('button', 'pick');
            tie.append(el('b', '', '='), 'Tie');
            tie.dataset.which = 'tie';
            actions.append(tie);
          }
          if (m.which === 'a') actions.append(el('button', 'why', 'Why?'));
          t.body.append(row);
          scroll();
        } else if (t && m.canRate) {
          // Feedback teaches the router which lane works for which kind of task.
          const { row, actions } = footer();
          row.dataset.turn = m.turnId;
          const up = el('button', 'rate');
          up.append(el('b', '', '+'), 'Good');
          up.dataset.good = '1';
          up.title = 'This model did well. highwAI learns from it.';
          const down = el('button', 'rate');
          down.append(el('b', '', '−'), 'Bad');
          down.dataset.good = '0';
          down.title = 'This model did badly. highwAI learns from it.';
          const why = el('button', 'why', 'Why?');
          why.title = 'Why this model and effort';
          actions.append(up, down, why);
          t.body.append(row);
          scroll();
        } else if (t?.done) {
          t.body.append(footer().row);
          scroll();
        }
        break;
      }
      case 'whyData': {
        const t = turns[m.turnId];
        const row = log.querySelector(`.feedback[data-turn="${m.turnId}"]`);
        if (!t || !row || t.why) break;
        t.why = whyBox(m.why);
        row.after(t.why);
        row.querySelector('button.why')?.setAttribute('aria-expanded', 'true');
        t.why.scrollIntoView({ block: 'nearest' });
        break;
      }
      case 'rated': {
        const row = log.querySelector(`.feedback[data-turn="${m.turnId}"]`);
        if (row) {
          row.querySelectorAll('button.rate').forEach((b) => {
            const btn = /** @type {HTMLButtonElement} */ (b);
            btn.disabled = true;
            if ((btn.dataset.good === '1') === m.good) btn.classList.add('chosen');
          });
          row.querySelector('.actions')?.append(el('span', 'thanks', 'noted'));
        }
        break;
      }
      case 'busy':
        busy = m.busy;
        sendBtn.textContent = busy ? '■ stop' : '⏎';
        sendBtn.title = busy ? 'Stop' : 'Send (Enter)';
        sendBtn.classList.toggle('stop', busy);
        updateSend();
        break;
      case 'clear':
        for (const k of Object.keys(turns)) delete turns[k];
        log.querySelectorAll('.turn').forEach((n) => n.remove());
        empty.style.display = '';
        break;
      case 'insert':
        input.value = (input.value ? input.value + '\n' : '') + m.text;
        autosize();
        input.focus();
        requestPreview();
        break;
    }
  });

  // ---------- composer ----------

  /** A select is as wide as its longest option; size the chip to the one shown instead. */
  function fitChips() {
    for (const s of [routeSel, effortSel]) {
      const text = s.selectedOptions[0]?.textContent || '';
      s.style.width = `calc(${Math.min(text.length, 24) * 1.05}ch + 34px)`;
    }
  }

  function autosize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 240) + 'px';
  }
  function updateSend() {
    sendBtn.disabled = !busy && !input.value.trim();
  }
  let previewTimer;
  function requestPreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => vscode.postMessage({ type: 'preview', text: input.value, routeId: pick() }), 120);
  }
  function send() {
    if (busy) return vscode.postMessage({ type: 'stop' });
    const text = input.value;
    if (!text.trim()) return;
    vscode.postMessage({ type: 'send', text, routeId: pick() });
    input.value = '';
    autosize();
    updateSend();
    preview.innerHTML = '';
  }

  input.addEventListener('input', () => {
    autosize();
    updateSend();
    requestPreview();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!busy) send();
    } else if (e.key === 'Escape' && busy) {
      vscode.postMessage({ type: 'stop' });
    }
  });
  sendBtn.addEventListener('click', send);
  routeSel.addEventListener('change', () => {
    vscode.setState({ ...saved, routeId: routeSel.value });
    saved.routeId = routeSel.value;
    fitChips();
    requestPreview();
  });
  effortSel.addEventListener('change', () => {
    saved.effort = effortSel.value;
    vscode.setState({ ...saved });
    effortSel.classList.toggle('set', effortSel.value !== 'auto');
    fitChips();
    requestPreview();
  });

  $('bench').addEventListener('click', () => {
    if (/Artificial Analysis \(/.test($('bench').textContent || '')) vscode.postMessage({ type: 'openUrl', url: 'https://artificialanalysis.ai/' });
  });

  log.addEventListener('click', (e) => {
    const hit = /** @type {HTMLElement} */ (e.target);
    // Buttons hold a <b> key mark: act on the button, wherever in it the click landed.
    const target = /** @type {HTMLElement} */ (hit.closest('button') || hit);
    const fb = /** @type {HTMLElement|null} */ (target.closest('.feedback'));
    if (fb && target.classList.contains('pick')) {
      vscode.postMessage({ type: 'comparePick', id: fb.dataset.compare, which: target.dataset.which });
      return;
    }
    if (fb && target.classList.contains('rate')) {
      vscode.postMessage({ type: 'rate', turnId: fb.dataset.turn, good: target.dataset.good === '1' });
      return;
    }
    if (target.classList.contains('fold')) {
      const folded = target.parentElement.classList.toggle('folded');
      target.setAttribute('aria-expanded', String(!folded));
      return;
    }
    if (fb && target.classList.contains('why')) {
      const t = turns[fb.dataset.turn];
      if (t?.why) {
        t.why.hidden = !t.why.hidden;
        target.setAttribute('aria-expanded', String(!t.why.hidden));
        return;
      }
      vscode.postMessage({ type: 'why', turnId: fb.dataset.turn });
      return;
    }
    if (target.classList.contains('copy')) {
      const code = target.closest('.codeblock')?.querySelector('pre code')?.textContent ?? '';
      navigator.clipboard.writeText(code);
      target.textContent = 'copied';
      setTimeout(() => (target.textContent = 'copy'), 1200);
    } else if (target.matches('code.file')) {
      vscode.postMessage({ type: 'openFile', path: target.dataset.path });
    }
  });

  updateSend();
  input.focus();
  vscode.postMessage({ type: 'ready' });
})();
