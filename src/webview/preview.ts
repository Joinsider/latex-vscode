import * as pdfjs from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';

declare const acquireVsCodeApi: () => {
  postMessage(msg: unknown): void;
  getState(): unknown;
  setState(s: unknown): void;
};
declare global {
  interface Window {
    TEXPOD: { workerUrl: string };
  }
}

const vscode = acquireVsCodeApi();
const viewer = document.getElementById('viewer') as HTMLDivElement;
const empty = document.getElementById('empty') as HTMLDivElement;
const pageInfo = document.getElementById('pageinfo') as HTMLSpanElement;
const zoomInfo = document.getElementById('zoominfo') as HTMLSpanElement;
const status = document.getElementById('status') as HTMLSpanElement;
const statusText = document.getElementById('statustext') as HTMLSpanElement;

type ZoomMode = 'width' | 'page' | number;
interface State {
  zoom: ZoomMode;
  scrollRatio: number;
}
const state: State = Object.assign({ zoom: 'width', scrollRatio: 0 }, vscode.getState() as Partial<State>);

let doc: PDFDocumentProxy | undefined;
let pages: { el: HTMLDivElement; canvas: HTMLCanvasElement; page: PDFPageProxy; rendered: number }[] = [];
let scale = 1;
let generation = 0;

async function setupWorker(): Promise<void> {
  // Webviews cannot start workers from their resource origin directly → blob URL.
  const src = await (await fetch(window.TEXPOD.workerUrl)).text();
  const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  pdfjs.GlobalWorkerOptions.workerPort = new Worker(url, { type: 'module' });
}
const workerReady = setupWorker();

function saveState(): void {
  const max = viewer.scrollHeight - viewer.clientHeight;
  state.scrollRatio = max > 0 ? viewer.scrollTop / max : 0;
  vscode.setState(state);
}

function computeScale(page: PDFPageProxy): number {
  const vp = page.getViewport({ scale: 1 });
  const availW = viewer.clientWidth - 32;
  const availH = viewer.clientHeight - 24;
  if (state.zoom === 'width') {
    return Math.max(0.1, availW / vp.width);
  }
  if (state.zoom === 'page') {
    return Math.max(0.1, Math.min(availW / vp.width, availH / vp.height));
  }
  return state.zoom;
}

const observer = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (e.isIntersecting) {
        const idx = Number((e.target as HTMLElement).dataset.index);
        void renderPage(idx, generation);
      }
    }
  },
  { root: viewer, rootMargin: '600px 0px' },
);

async function renderPage(idx: number, gen: number): Promise<void> {
  const p = pages[idx];
  if (!p || p.rendered === scale || gen !== generation) {
    return;
  }
  p.rendered = scale;
  const ratio = window.devicePixelRatio || 1;
  const vp = p.page.getViewport({ scale: scale * ratio });
  // Render offscreen first so reloads do not flicker.
  const off = document.createElement('canvas');
  off.width = Math.floor(vp.width);
  off.height = Math.floor(vp.height);
  const ctx = off.getContext('2d')!;
  try {
    await p.page.render({ canvasContext: ctx, viewport: vp }).promise;
  } catch {
    p.rendered = 0;
    return;
  }
  if (gen !== generation) {
    return;
  }
  p.canvas.width = off.width;
  p.canvas.height = off.height;
  p.canvas.getContext('2d')!.drawImage(off, 0, 0);
}

async function layout(newDoc: PDFDocumentProxy, keepScroll: boolean): Promise<void> {
  const gen = ++generation;
  const first = await newDoc.getPage(1);
  scale = computeScale(first);
  const container = document.createElement('div');
  container.className = 'pages';
  const newPages: typeof pages = [];
  for (let i = 1; i <= newDoc.numPages; i++) {
    const page = i === 1 ? first : await newDoc.getPage(i);
    const vp = page.getViewport({ scale });
    const el = document.createElement('div');
    el.className = 'page';
    el.dataset.index = String(i - 1);
    el.dataset.page = String(i);
    el.style.width = `${Math.floor(vp.width)}px`;
    el.style.height = `${Math.floor(vp.height)}px`;
    const canvas = document.createElement('canvas');
    el.appendChild(canvas);
    container.appendChild(el);
    newPages.push({ el, canvas, page, rendered: 0 });
  }
  if (gen !== generation) {
    return;
  }
  const ratio = state.scrollRatio;
  const oldScroll = viewer.scrollTop;
  const oldPages = pages;
  const visible = oldPages.length === newPages.length ? visiblePageIndices() : [0];
  pages = newPages;
  // Pre-render the pages that will be visible before swapping, to avoid a white flash.
  const tmpHolder = document.createElement('div');
  tmpHolder.style.cssText = 'position:absolute;visibility:hidden;left:-99999px;';
  viewer.appendChild(tmpHolder);
  tmpHolder.appendChild(container);
  await Promise.all(visible.map((i) => renderPage(i, gen)));
  if (gen !== generation) {
    tmpHolder.remove();
    return;
  }
  observer.disconnect();
  viewer.replaceChildren(container);
  for (const p of pages) {
    observer.observe(p.el);
  }
  if (keepScroll) {
    viewer.scrollTop = oldPages.length ? oldScroll : ratio * (viewer.scrollHeight - viewer.clientHeight);
  }
  for (const p of oldPages) {
    p.page.cleanup();
  }
  updateInfo();
}

function visiblePageIndices(): number[] {
  const top = viewer.scrollTop;
  const bottom = top + viewer.clientHeight;
  const out: number[] = [];
  pages.forEach((p, i) => {
    const t = p.el.offsetTop;
    if (t + p.el.offsetHeight >= top - 200 && t <= bottom + 200) {
      out.push(i);
    }
  });
  return out.length ? out : [0];
}

function updateInfo(): void {
  zoomInfo.textContent = `${Math.round(scale * 100)} %`;
  if (!pages.length) {
    pageInfo.textContent = '– / –';
    return;
  }
  const mid = viewer.scrollTop + viewer.clientHeight / 3;
  let current = 1;
  for (const p of pages) {
    if (p.el.offsetTop <= mid) {
      current = Number(p.el.dataset.page);
    }
  }
  pageInfo.textContent = `${current} / ${pages.length}`;
}

async function loadPdf(data: Uint8Array): Promise<void> {
  await workerReady;
  const task = pdfjs.getDocument({ data, isEvalSupported: false });
  const newDoc = await task.promise;
  const old = doc;
  doc = newDoc;
  empty.style.display = 'none';
  await layout(newDoc, true);
  if (old && old !== newDoc) {
    void old.destroy();
  }
}

async function rezoom(zoom: ZoomMode, anchor?: { x: number; y: number }): Promise<void> {
  state.zoom = zoom;
  if (!doc) {
    return;
  }
  const before = scale;
  const ax = anchor?.x ?? viewer.clientWidth / 2;
  const ay = anchor?.y ?? 0;
  const contentX = viewer.scrollLeft + ax;
  const contentY = viewer.scrollTop + ay;
  await layout(doc, false);
  const f = scale / before;
  viewer.scrollLeft = contentX * f - ax;
  viewer.scrollTop = contentY * f - ay;
  saveState();
}

function zoomBy(factor: number, anchor?: { x: number; y: number }): void {
  const next = Math.min(6, Math.max(0.2, scale * factor));
  void rezoom(Math.round(next * 100) / 100, anchor);
}

// ── Toolbar ──────────────────────────────────────────────────────────────
const btn = (id: string, fn: () => void) => document.getElementById(id)!.addEventListener('click', fn);
btn('zoomIn', () => zoomBy(1.15));
btn('zoomOut', () => zoomBy(1 / 1.15));
btn('fitWidth', () => void rezoom('width'));
btn('fitPage', () => void rezoom('page'));
btn('rebuild', () => vscode.postMessage({ type: 'build' }));
btn('full', () => vscode.postMessage({ type: 'toggleFullscreen' }));
btn('external', () => vscode.postMessage({ type: 'openExternal' }));
btn('dark', () => vscode.postMessage({ type: 'darkMode', on: !document.body.classList.contains('dark') }));

viewer.addEventListener(
  'wheel',
  (e) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const rect = viewer.getBoundingClientRect();
      zoomBy(Math.exp(-e.deltaY * 0.01), { x: e.clientX - rect.left, y: e.clientY - rect.top });
    }
  },
  { passive: false },
);

let scrollTimer: number | undefined;
viewer.addEventListener('scroll', () => {
  updateInfo();
  clearTimeout(scrollTimer);
  scrollTimer = window.setTimeout(saveState, 150);
});

let resizeTimer: number | undefined;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    if (doc && typeof state.zoom !== 'number') {
      void layout(doc, true);
    }
  }, 120);
}).observe(viewer);

document.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  if (mod && (e.key === '+' || e.key === '=')) {
    e.preventDefault();
    zoomBy(1.15);
  } else if (mod && e.key === '-') {
    e.preventDefault();
    zoomBy(1 / 1.15);
  } else if (mod && e.key === '0') {
    e.preventDefault();
    void rezoom('width');
  }
});

// SyncTeX backward search: Cmd/Ctrl + click (or double click) on a page.
function syncFromEvent(e: MouseEvent): void {
  const el = (e.target as HTMLElement).closest('.page') as HTMLDivElement | null;
  if (!el) {
    return;
  }
  const rect = el.getBoundingClientRect();
  vscode.postMessage({
    type: 'synctex',
    page: Number(el.dataset.page),
    x: (e.clientX - rect.left) / scale,
    y: (e.clientY - rect.top) / scale,
  });
}
viewer.addEventListener('click', (e) => {
  if (e.metaKey || e.ctrlKey) {
    e.preventDefault();
    syncFromEvent(e);
  }
});
viewer.addEventListener('dblclick', syncFromEvent);

// ── Messages from the extension ──────────────────────────────────────────
interface Loc {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

function highlight(locs: Loc[]): void {
  if (!locs.length) {
    return;
  }
  let firstEl: HTMLElement | undefined;
  for (const l of locs) {
    const p = pages[l.page - 1];
    if (!p) {
      continue;
    }
    const hl = document.createElement('div');
    hl.className = 'hl';
    const w = Math.max(l.width, 20);
    const h = Math.max(l.height, 8);
    hl.style.left = `${l.x * scale - 2}px`;
    hl.style.top = `${l.y * scale - 2}px`;
    hl.style.width = `${w * scale + 4}px`;
    hl.style.height = `${h * scale + 4}px`;
    p.el.appendChild(hl);
    setTimeout(() => hl.remove(), 2500);
    if (!firstEl) {
      firstEl = hl;
    }
  }
  if (firstEl) {
    const p = firstEl.parentElement as HTMLElement;
    const target = p.offsetTop + firstEl.offsetTop - viewer.clientHeight / 3;
    viewer.scrollTo({ top: target, behavior: 'smooth' });
  }
}

window.addEventListener('message', (ev) => {
  const m = ev.data;
  switch (m.type) {
    case 'pdf':
      document.body.classList.toggle('dark', !!m.dark);
      void loadPdf(m.data);
      break;
    case 'theme':
      document.body.classList.toggle('dark', !!m.dark);
      document.getElementById('dark')!.classList.toggle('on', !!m.dark);
      break;
    case 'status':
      status.className = m.state === 'building' ? 'building' : m.state === 'error' ? 'error' : '';
      statusText.textContent =
        m.state === 'building' ? 'baut…' : m.state === 'error' ? `${m.errors ?? ''} Fehler` : 'aktuell';
      break;
    case 'highlight':
      highlight(m.locations);
      break;
    case 'fullscreen':
      document.getElementById('full')!.classList.toggle('on', !!m.on);
      break;
  }
});

vscode.postMessage({ type: 'ready' });
