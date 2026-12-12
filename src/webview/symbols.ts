import katex from 'katex';
import type { Category, SymbolEntry, TemplateEntry } from '../symbols/types';

declare const acquireVsCodeApi: () => { postMessage(msg: unknown): void; getState(): unknown; setState(s: unknown): void };
const vscode = acquireVsCodeApi();

interface Macro {
  name: string;
  args: number;
  optional?: string;
  body: string;
}

interface Item {
  id: string;
  kind: 'symbol' | 'template' | 'macro';
  label: string;
  tex: string; // rendered preview
  code: string; // shown as code
  search: string;
  insert: { tex?: string; snippet?: string; math: boolean; block?: boolean; pkg?: string };
  cat: string;
  pkg?: string;
  uni?: string;
}

const q = document.getElementById('q') as HTMLInputElement;
const chips = document.getElementById('chips') as HTMLDivElement;
const results = document.getElementById('results') as HTMLDivElement;
const fbox = document.getElementById('formula') as HTMLDivElement;
const fbody = document.getElementById('fbody') as HTMLDivElement;
const tip = document.getElementById('tip') as HTMLDivElement;

let categories: Category[] = [];
let items: Item[] = [];
let macroItems: Item[] = [];
let recent: string[] = [];
let katexMacros: Record<string, string> = {};
let colors: Record<string, string> = {};
const saved = (vscode.getState() as { cat?: string; q?: string } | undefined) ?? {};
let activeCat = saved.cat ?? 'all';
q.value = saved.q ?? '';

const renderCache = new Map<string, string | null>();

function applyColors(tex: string): string {
  return tex.replace(/\\(color|textcolor|colorbox)\s*\{([^}]+)\}/g, (m, cmd: string, name: string) => {
    const base = name.split('!')[0];
    const c = colors[base];
    return c ? `\\${cmd}{${c}}` : m;
  });
}

function render(tex: string, display = false, throwOnError = true): string | null {
  const key = `${display ? 'D' : 'I'}${throwOnError ? 1 : 0}${tex}`;
  if (renderCache.has(key)) {
    return renderCache.get(key)!;
  }
  let html: string | null;
  try {
    html = katex.renderToString(applyColors(tex), {
      displayMode: display,
      throwOnError,
      strict: 'ignore',
      trust: false,
      macros: { ...katexMacros },
      maxSize: 50,
      maxExpand: 500,
    });
  } catch {
    html = null;
  }
  renderCache.set(key, html);
  return html;
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

const BLOCK_ENVS =
  /^\\begin\{(equation|align|alignat|gather|multline|flalign|itemize|enumerate|description|tabular|table|figure|minipage|multicols|tikzpicture|tcolorbox|verbatim|lstlisting|definition|theorem|lemma|proof|satz|beweis|center|array)\*?\}/;

function buildItems(symbols: SymbolEntry[], templates: TemplateEntry[]): Item[] {
  const out: Item[] = symbols.map((s) => ({
    id: `s:${s.tex}`,
    kind: 'symbol' as const,
    label: s.tex,
    tex: s.tex,
    code: s.tex,
    search: `${s.kw} ${s.tex} ${s.tex.replace(/\\/g, '')} ${s.uni ?? ''}`.toLowerCase(),
    insert: { tex: s.insert ? undefined : s.tex, snippet: s.insert, math: !s.text, pkg: s.pkg },
    cat: s.cat,
    pkg: s.pkg,
    uni: s.uni,
  }));
  for (const t of templates) {
    const trimmed = t.body.trimStart();
    const block = BLOCK_ENVS.test(trimmed);
    out.push({
      id: `t:${t.label}`,
      kind: 'template',
      label: t.label,
      tex: t.preview ?? '',
      code: trimmed.split('\n')[0].replace(/\$\{\d+:([^}]*)\}/g, '$1').replace(/\$\d/g, ''),
      search: `${t.label} ${t.kw}`.toLowerCase(),
      insert: { snippet: t.body, math: !block && !!t.preview, block, pkg: t.pkg },
      cat: 'vorlagen',
      pkg: t.pkg,
    });
  }
  return out;
}

function buildMacros(macros: Macro[]): void {
  katexMacros = {};
  for (const m of macros) {
    if (!m.optional) {
      katexMacros[`\\${m.name}`] = m.body;
    }
  }
  renderCache.clear();
  macroItems = macros.map((m) => {
    const args = m.args - (m.optional !== undefined ? 1 : 0);
    const sample = Array.from({ length: Math.max(0, args) }, (_, i) => `{${String.fromCharCode(97 + i)}}`).join('');
    const snippet = `\\\\${m.name}` + Array.from({ length: Math.max(0, args) }, (_, i) => `{$${i + 1}}`).join('');
    return {
      id: `m:${m.name}`,
      kind: 'macro' as const,
      label: `\\${m.name}`,
      tex: m.optional === undefined ? `\\${m.name}${sample}` : '',
      code: `\\${m.name}${'{…}'.repeat(Math.max(0, args))}`,
      search: `${m.name} ${m.body} makro macro eigene`.toLowerCase(),
      insert: { snippet: snippet + (args ? '$0' : ''), math: false },
      cat: 'makros',
    };
  });
}

function score(item: Item, terms: string[]): number {
  let s = 0;
  for (const t of terms) {
    const idx = item.search.indexOf(t);
    if (idx === -1) {
      return -1;
    }
    s += idx === 0 ? 3 : item.search.includes(` ${t}`) ? 2 : 1;
    if (item.uni && item.uni === t) {
      s += 5;
    }
    if (item.code.toLowerCase() === `\\${t}`) {
      s += 6;
    }
  }
  return s;
}

function tileHtml(it: Item): string {
  const html = it.tex ? render(it.tex) : null;
  const inner = html ?? `<span class="code">${esc(it.code)}</span>`;
  return `<div class="tile" tabindex="0" data-id="${esc(it.id)}">${inner}</div>`;
}

function rowHtml(it: Item): string {
  const html = it.tex ? render(it.tex) : null;
  return `<div class="row" tabindex="0" data-id="${esc(it.id)}">
    <span class="name">${esc(it.label)}</span>
    <span class="pv">${html ?? `<span class="code">${esc(it.code)}</span>`}</span></div>`;
}

function section(title: string, list: Item[], asRows = false): string {
  if (!list.length) {
    return '';
  }
  const body = asRows ? `<div class="list">${list.map(rowHtml).join('')}</div>` : `<div class="grid">${list.map(tileHtml).join('')}</div>`;
  return `<h3>${esc(title)}</h3>${body}`;
}

let visible: Item[] = [];

function allItems(): Item[] {
  return [...items, ...macroItems];
}

function draw(): void {
  vscode.setState({ cat: activeCat, q: q.value });
  chips.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', (c as HTMLElement).dataset.cat === activeCat));
  const terms = q.value.toLowerCase().split(/\s+/).filter(Boolean);
  const pool = allItems().filter((it) => activeCat === 'all' || it.cat === activeCat || (activeCat === 'recent' && recent.includes(it.id)));
  if (terms.length) {
    const ranked = pool
      .map((it) => ({ it, s: score(it, terms) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.it);
    visible = ranked;
    const syms = ranked.filter((i) => i.kind !== 'template');
    const tpls = ranked.filter((i) => i.kind === 'template');
    results.innerHTML =
      (section(`Symbole (${syms.length})`, syms) + section(`Vorlagen (${tpls.length})`, tpls, true)) ||
      `<div class="empty-msg">Nichts gefunden für „${esc(q.value)}“.</div>`;
    return;
  }
  const byId = new Map(allItems().map((i) => [i.id, i]));
  const recentItems = recent.map((id) => byId.get(id)).filter((x): x is Item => !!x);
  let html = '';
  if (activeCat === 'all' || activeCat === 'recent') {
    html += section('Zuletzt benutzt', recentItems.filter((i) => i.kind !== 'template'));
    html += section('Zuletzt benutzte Vorlagen', recentItems.filter((i) => i.kind === 'template'), true);
  }
  if (activeCat === 'all' || activeCat === 'makros') {
    html += section('Eigene Makros (Projekt)', macroItems);
  }
  for (const c of categories) {
    if (activeCat === 'all' || activeCat === c.id) {
      html += section(c.label, items.filter((i) => i.cat === c.id));
    }
  }
  if (activeCat === 'all' || activeCat === 'vorlagen') {
    html += section('Vorlagen & Umgebungen', items.filter((i) => i.cat === 'vorlagen'), true);
  }
  visible = activeCat === 'recent' ? recentItems : pool;
  results.innerHTML = html || '<div class="empty-msg">Noch nichts benutzt.</div>';
}

function drawChips(): void {
  const all = [
    { id: 'all', label: 'Alle' },
    { id: 'recent', label: 'Zuletzt' },
    { id: 'makros', label: 'Makros' },
    ...categories.map((c) => ({ id: c.id, label: c.label.replace(/\s*\(.*\)$/, '') })),
    { id: 'vorlagen', label: 'Vorlagen' },
  ];
  chips.innerHTML = all.map((c) => `<button class="chip" data-cat="${c.id}">${esc(c.label)}</button>`).join('');
}

function insertItem(it: Item): void {
  vscode.postMessage({ type: 'insert', id: it.id, ...it.insert });
}

function itemFor(el: Element | null): Item | undefined {
  const id = (el?.closest('[data-id]') as HTMLElement | null)?.dataset.id;
  return id ? allItems().find((i) => i.id === id) : undefined;
}

chips.addEventListener('click', (e) => {
  const cat = (e.target as HTMLElement).dataset.cat;
  if (cat) {
    activeCat = cat;
    draw();
  }
});
q.addEventListener('input', draw);
q.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && visible[0]) {
    insertItem(visible[0]);
  } else if (e.key === 'ArrowDown') {
    (results.querySelector('[data-id]') as HTMLElement | null)?.focus();
    e.preventDefault();
  } else if (e.key === 'Escape') {
    q.value = '';
    draw();
  }
});
results.addEventListener('click', (e) => {
  const it = itemFor(e.target as Element);
  if (it) {
    insertItem(it);
  }
});
results.addEventListener('keydown', (e) => {
  const it = itemFor(e.target as Element);
  if (it && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    insertItem(it);
  }
});
results.addEventListener('mouseover', (e) => {
  const it = itemFor(e.target as Element);
  if (!it) {
    tip.style.display = 'none';
    return;
  }
  const code = it.kind === 'template' ? it.code : it.insert.snippet?.replace(/\$\{\d+:([^}]*)\}/g, '$1').replace(/\$\d/g, '') ?? it.code;
  tip.innerHTML = `${esc(it.kind === 'template' ? it.label : code.replace(/\\\\/g, '\\'))}${it.pkg ? ` <span class="pkg">· ${esc(it.pkg)}</span>` : ''}`;
  tip.style.display = 'block';
});
results.addEventListener('mouseleave', () => (tip.style.display = 'none'));

function showFormula(tex?: string, display?: boolean, line?: number): void {
  const label = fbox.querySelector('.label') as HTMLDivElement;
  if (!tex || !tex.trim()) {
    fbox.classList.add('empty');
    label.textContent = 'Formel unter dem Cursor';
    fbody.textContent = 'Cursor in eine Formel setzen …';
    return;
  }
  fbox.classList.remove('empty');
  label.textContent = `Formel unter dem Cursor · Zeile ${line ?? '?'}`;
  try {
    fbody.innerHTML = katex.renderToString(applyColors(tex), {
      displayMode: true,
      throwOnError: true,
      strict: 'ignore',
      macros: { ...katexMacros },
      maxExpand: 1000,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message.replace(/^KaTeX parse error: /, '') : String(err);
    const partial = render(tex, true, false);
    fbody.innerHTML = (partial ?? '') + `<div class="err">${esc(msg)}</div>`;
  }
  void display;
}

window.addEventListener('message', (ev) => {
  const m = ev.data;
  switch (m.type) {
    case 'init':
      categories = m.categories;
      items = buildItems(m.symbols, m.templates);
      recent = m.recent ?? [];
      drawChips();
      draw();
      break;
    case 'macros':
      colors = m.colors ?? {};
      buildMacros(m.macros ?? []);
      draw();
      break;
    case 'recent':
      recent = m.recent;
      if (!q.value) {
        draw();
      }
      break;
    case 'formula':
      showFormula(m.tex, m.display, m.line);
      break;
    case 'focusSearch':
      q.focus();
      q.select();
      break;
  }
});

vscode.postMessage({ type: 'ready' });
