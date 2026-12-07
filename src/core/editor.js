/*
 * エディタ本体：配置・選択・移動・リサイズ・プロパティ編集・ページ管理・保存・出力
 *
 * データの形（保存ファイルもこの形の JSON）:
 * {
 *   title, size: { w, h }, theme: { primary, palette: [色, ...] },
 *   pages: [ { id, name, items: [ { id, type, x, y, w, h, props, group?, locked?, colorRef? } ] } ]
 * }
 * items の並び順がそのまま重なり順（後ろほど前面）。
 *
 * カラーパレット: theme.palette（最大8色。1番目＝テーマ色＝theme.primary）。
 * パレットから選んだ色は item.colorRef = { プロパティ名: 番号(1〜) } で覚え、
 * props にも実際の色を入れておく（パレットを変えたら props も書き換える）。
 * こうしておくと、古い版のエディタで開いても色が正しく表示される。
 */
(function () {
  'use strict';

  const UI = window.GamenUI;
  const R = window.GamenRender;
  const $ = (s, el) => (el || document).querySelector(s);

  const STORE_KEY = 'gamen-editor:v1';
  const GRID = 8;
  const SIZE_PRESETS = [
    [1280, 720, '1280 × 720（16:9）'],
    [1366, 768, '1366 × 768'],
    [1440, 900, '1440 × 900'],
    [1920, 1080, '1920 × 1080（フルHD）'],
    [1024, 768, '1024 × 768（4:3）'],
    [390, 844, '390 × 844（スマホ縦）'],
  ];
  const PALETTE_MAX = 8;
  const DEFAULT_PALETTE_REST = ['#1F2937', '#64748B', '#DC2626', '#16A34A', '#D97706'];
  const THEME_SWATCHES = ['#2457C5', '#1E3A8A', '#0F766E', '#15803D', '#7C3AED', '#B91C1C', '#C2410C', '#334155'];
  const GUIDE_PX = 6; // この距離（画面上の px）まで近づいたらガイドに吸着する

  // inner: ダブルクリックで「中に入った」グループ。その間はグループ内の部品を1つずつ選べる
  // formatClip: 「書式のコピー」で覚えた書式。openSections: 開いている設定欄のまとまり
  const state = {
    doc: null, page: 0, sel: [], zoom: 1, snap: true, grid: true, guides: true, clipboard: null, drag: null, inner: null,
    formatClip: null, openSections: new Set(),
  };
  const hist = { stack: [], index: -1 };

  const el = {
    stage: $('#stage'), wrap: $('#screenWrap'), screen: $('#screen'), items: $('#items'), overlay: $('#overlay'),
    palette: $('#palette'), search: $('#paletteSearch'), inspector: $('#inspector'), pages: $('#pages'),
    status: $('#status'), toast: $('#toast'), title: $('#docTitle'), zoom: $('#btnZoomFit'),
  };

  // ---------------------------------------------------------------- ユーティリティ
  const uid = () => 'e' + Math.random().toString(36).slice(2, 10);
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const page = () => state.doc.pages[state.page];
  const findItem = (id) => page().items.find((i) => i.id === id);
  const selItems = () => state.sel.map(findItem).filter(Boolean);
  const ctx = () => R.makeCtx(state.doc ? state.doc.theme : null);

  // ---------------------------------------------------------------- グループ
  // 部品の group に同じ ID を持たせたものが1グループ。クリックするとまとめて選ばれる。
  function withGroups(ids) {
    const groups = new Set(ids.map(findItem).filter((i) => i && i.group && i.group !== state.inner).map((i) => i.group));
    if (!groups.size) return ids;
    const extra = page().items.filter((i) => groups.has(i.group)).map((i) => i.id);
    return [...new Set([...ids, ...extra])];
  }
  // 選択がちょうど1つのグループ全体なら、そのグループ ID を返す
  function soleGroup() {
    const items = selItems();
    if (items.length < 2) return null;
    const g = items[0].group;
    if (!g || !items.every((i) => i.group === g)) return null;
    return page().items.filter((i) => i.group === g).length === items.length ? g : null;
  }
  // 1個だけになったグループは解除する
  function tidyGroups() {
    const count = {};
    page().items.forEach((i) => { if (i.group) count[i.group] = (count[i.group] || 0) + 1; });
    page().items.forEach((i) => { if (i.group && count[i.group] < 2) delete i.group; });
  }
  function groupSel() {
    const items = selItems();
    if (items.length < 2) return;
    const gid = 'g' + uid().slice(1);
    const ids = new Set(items.map((i) => i.id));
    items.forEach((i) => { i.group = gid; });
    // 重なり順を連続させる（一番前にある部品の位置にまとめる）
    const all = page().items;
    const top = Math.max(...all.map((i, idx) => (ids.has(i.id) ? idx : -1)));
    const before = all.slice(0, top + 1).filter((i) => !ids.has(i.id));
    const after = all.slice(top + 1);
    page().items = [...before, ...all.filter((i) => ids.has(i.id)), ...after];
    state.inner = null;
    tidyGroups();
    renderItems(); selectionChanged(); commit();
    toast(`${items.length} 個の部品をグループにしました`);
  }
  function ungroupSel() {
    const items = selItems().filter((i) => i.group);
    if (!items.length) return;
    const groups = new Set(items.map((i) => i.group));
    page().items.forEach((i) => { if (groups.has(i.group)) delete i.group; });
    state.inner = null;
    selectionChanged(); commit();
    toast('グループを解除しました');
  }
  const snapV = (v, on) => (on ? Math.round(v / GRID) * GRID : Math.round(v));
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  let toastTimer = null;
  function toast(msg, isError) {
    el.toast.textContent = msg;
    el.toast.classList.toggle('error', !!isError);
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, isError ? 5000 : 2600);
  }

  function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function fileBase() {
    const t = (state.doc.title || '画面イメージ').replace(/[\\/:*?"<>|]/g, '_').trim();
    return t || '画面イメージ';
  }

  // ---------------------------------------------------------------- データの整形
  // 保存ファイルを読み込んだとき、後から追加された部品プロパティにも既定値を補う
  function normalizeDoc(raw) {
    const d = raw && typeof raw === 'object' ? raw : {};
    const out = {
      title: String(d.title || '画面イメージ'),
      size: { w: Math.max(200, Number(d.size && d.size.w) || 1280), h: Math.max(200, Number(d.size && d.size.h) || 720) },
      theme: { primary: (d.theme && d.theme.primary) || '#2457C5', palette: [] },
      pages: [],
    };
    // パレット（古いデータには無いので、テーマ色を先頭にした初期パレットを作る）
    const isHex = (c) => /^#[0-9a-fA-F]{6}$/.test(String(c || ''));
    let pal = d.theme && Array.isArray(d.theme.palette) ? d.theme.palette.filter(isHex).slice(0, PALETTE_MAX) : [];
    if (!pal.length) pal = [out.theme.primary, ...DEFAULT_PALETTE_REST];
    pal[0] = out.theme.primary;
    out.theme.palette = pal.map((c) => c.toUpperCase());
    const pages = Array.isArray(d.pages) && d.pages.length ? d.pages : [{ name: '画面1', items: [] }];
    out.pages = pages.map((p, pi) => ({
      id: p.id || uid(),
      name: String(p.name || `画面${pi + 1}`),
      items: (Array.isArray(p.items) ? p.items : []).map((i) => ({
        id: i.id || uid(),
        type: String(i.type || ''),
        x: Number(i.x) || 0, y: Number(i.y) || 0,
        w: Math.max(4, Number(i.w) || 40), h: Math.max(4, Number(i.h) || 20),
        props: { ...UI.defaults(i.type), ...(i.props || {}) },
        ...(i.group ? { group: String(i.group) } : {}),
        ...(i.locked ? { locked: true } : {}),
        ...(cleanRefs(i.colorRef, pal.length) ? { colorRef: cleanRefs(i.colorRef, pal.length) } : {}),
      })),
    }));
    syncPalette(out);
    return out;
  }
  function cleanRefs(ref, n) {
    if (!ref || typeof ref !== 'object') return null;
    const o = {};
    Object.keys(ref).forEach((k) => { const v = Math.round(Number(ref[k])); if (v >= 1 && v <= n) o[k] = v; });
    return Object.keys(o).length ? o : null;
  }

  // ---------------------------------------------------------------- カラーパレット
  // パレットを参照している部品の色を、パレットの今の色に合わせる
  function syncPalette(doc) {
    const pal = doc.theme.palette;
    doc.theme.primary = pal[0];
    doc.pages.forEach((pg) => pg.items.forEach((i) => {
      if (!i.colorRef) return;
      Object.keys(i.colorRef).forEach((k) => { const c = pal[i.colorRef[k] - 1]; if (c) i.props[k] = c; else delete i.colorRef[k]; });
      if (!Object.keys(i.colorRef).length) delete i.colorRef;
    }));
  }
  function setRef(item, key, slot) {
    if (slot) { item.colorRef = { ...(item.colorRef || {}), [key]: slot }; item.props[key] = state.doc.theme.palette[slot - 1]; }
    else if (item.colorRef) { delete item.colorRef[key]; if (!Object.keys(item.colorRef).length) delete item.colorRef; }
  }
  function paletteChanged(final) {
    syncPalette(state.doc);
    renderItems();
    renderPalette();
    if (final) { commit(); renderInspector(); }
  }
  function setPaletteColor(index, color, final) {
    state.doc.theme.palette[index] = color.toUpperCase();
    paletteChanged(final);
    if (!final) {
      const hx = $(`#pal-hex-${index}`); if (hx && document.activeElement !== hx) hx.value = color.toUpperCase();
      const pk = $(`#pal-pick-${index}`); if (pk && document.activeElement !== pk) pk.value = toHex6(color);
    }
  }
  function addPaletteColor(color) {
    const pal = state.doc.theme.palette;
    if (pal.length >= PALETTE_MAX) { toast(`パレットは ${PALETTE_MAX} 色までです`, true); return 0; }
    pal.push((color || '#64748B').toUpperCase());
    return pal.length;
  }
  // 色を消すと、その色を使っていた部品は「その時点の色」で固定になる
  function removePaletteColor(index) {
    if (index < 1) return;
    const slot = index + 1;
    state.doc.pages.forEach((pg) => pg.items.forEach((i) => {
      if (!i.colorRef) return;
      Object.keys(i.colorRef).forEach((k) => {
        if (i.colorRef[k] === slot) delete i.colorRef[k];
        else if (i.colorRef[k] > slot) i.colorRef[k] -= 1;
      });
      if (!Object.keys(i.colorRef).length) delete i.colorRef;
    }));
    state.doc.theme.palette.splice(index, 1);
    paletteChanged(true);
  }

  // ---------------------------------------------------------------- 履歴・保存
  function commit() {
    const snap = JSON.stringify(state.doc);
    if (hist.stack[hist.index] === snap) return;
    hist.stack = hist.stack.slice(0, hist.index + 1);
    hist.stack.push(snap);
    if (hist.stack.length > 200) hist.stack.shift();
    hist.index = hist.stack.length - 1;
    persist();
    updateToolbar();
  }
  function restore(snap) {
    state.doc = JSON.parse(snap);
    state.page = Math.min(state.page, state.doc.pages.length - 1);
    state.sel = state.sel.filter((id) => findItem(id));
    state.inner = null;
    renderAll();
    persist();
  }
  function undo() { if (hist.index > 0) { hist.index--; restore(hist.stack[hist.index]); } }
  function redo() { if (hist.index < hist.stack.length - 1) { hist.index++; restore(hist.stack[hist.index]); } }

  function persist() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify({ doc: state.doc, page: state.page })); } catch (e) { /* 保存できない環境では何もしない */ }
  }
  function loadStored() {
    try {
      const s = localStorage.getItem(STORE_KEY);
      if (!s) return null;
      const o = JSON.parse(s);
      return o && o.doc ? o : null;
    } catch (e) { return null; }
  }

  function setDoc(doc, pageIndex) {
    state.doc = normalizeDoc(doc);
    state.page = Math.max(0, Math.min(pageIndex || 0, state.doc.pages.length - 1));
    state.sel = [];
    hist.stack = [];
    hist.index = -1;
    commit();
    renderAll();
    zoomFit();
  }

  // ---------------------------------------------------------------- 部品パレット
  function renderPalette() {
    const q = el.search.value.trim().toLowerCase();
    const c = ctx();
    const html = UI.categories().map((cat) => {
      const defs = UI.all().filter((d) => d.category === cat && (!q || d.name.toLowerCase().includes(q) || d.type.includes(q)));
      if (!defs.length) return '';
      return `<section class="cat"><h3>${esc(cat)}</h3><div class="tiles">${defs.map((d) => {
        const w = d.size.w, h = d.size.h;
        // 横長の部品は一部だけを見せる（細くなりすぎないように）
        const vw = Math.min(w, Math.max(h * 3.2, 120));
        const vh = Math.min(h, vw * 0.9);
        const svg = R.itemSVG(d, UI.defaults(d.type), w, h, c);
        return `<div class="tile" draggable="true" data-type="${esc(d.type)}" title="${esc(d.name)}を追加">` +
          `<div class="thumb"><svg viewBox="-4 -4 ${vw + 8} ${vh + 8}" preserveAspectRatio="xMidYMid meet" style="font-family:${esc(R.FONT_STACK)}">${svg}</svg></div>` +
          `<span>${esc(d.name)}</span></div>`;
      }).join('')}</div></section>`;
    }).join('');
    el.palette.innerHTML = html || '<p class="hint" style="padding:12px 4px">該当する部品がありません。</p>';
  }

  // ---------------------------------------------------------------- 画面の描画
  function applyZoom() {
    const { w, h } = state.doc.size;
    el.screen.style.width = w + 'px';
    el.screen.style.height = h + 'px';
    el.screen.style.transform = `scale(${state.zoom})`;
    el.screen.style.setProperty('--z', state.zoom);
    el.wrap.style.width = w * state.zoom + 'px';
    el.wrap.style.height = h * state.zoom + 'px';
    el.zoom.textContent = Math.round(state.zoom * 100) + '%';
  }

  function itemHTML(item, c) {
    const def = UI.get(item.type);
    if (!def) return `<span>未登録の部品：${esc(item.type)}</span>`;
    return `<svg viewBox="0 0 ${item.w} ${item.h}" preserveAspectRatio="none">${R.itemSVG(def, item.props, item.w, item.h, c)}</svg>`;
  }

  function placeEl(node, item) {
    node.style.left = item.x + 'px';
    node.style.top = item.y + 'px';
    node.style.width = item.w + 'px';
    node.style.height = item.h + 'px';
  }

  function renderItems() {
    const c = ctx();
    el.items.innerHTML = '';
    page().items.forEach((item) => {
      const node = document.createElement('div');
      node.className = 'item' + (UI.get(item.type) ? '' : ' missing') + (item.locked ? ' locked' : '');
      node.dataset.id = item.id;
      placeEl(node, item);
      node.innerHTML = itemHTML(item, c);
      markOverflow(node);
      el.items.appendChild(node);
    });
  }

  function renderItem(item, redraw) {
    const node = el.items.querySelector(`[data-id="${item.id}"]`);
    if (!node) return;
    placeEl(node, item);
    if (redraw) { node.innerHTML = itemHTML(item, ctx()); markOverflow(node); }
  }

  // 文字が枠に収まらず省略されたときの目印（画面上だけ。出力には出ない）
  function markOverflow(node) {
    const over = !!R.itemSVG.overflow && !node.classList.contains('missing');
    node.classList.toggle('overflow', over);
    if (over) node.title = '文字が枠に収まっていません（大きさを広げると全部表示されます）';
    else node.removeAttribute('title');
    R.itemSVG.overflow = false;
  }

  function renderOverlay(extra) {
    const items = selItems();
    const bbox = (list) => {
      const x = Math.min(...list.map((i) => i.x)), y = Math.min(...list.map((i) => i.y));
      return { x, y, w: Math.max(...list.map((i) => i.x + i.w)) - x, h: Math.max(...list.map((i) => i.y + i.h)) - y };
    };
    const boxDiv = (cls, b) => `<div class="${cls}" style="left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px"></div>`;
    let html = '';
    // 中に入っているグループの範囲（薄く）
    if (state.inner) {
      const members = page().items.filter((i) => i.group === state.inner);
      if (members.length) html += boxDiv('group-box inner', bbox(members));
    }
    // 選択中のグループは外枠で、個々の部品は細い枠で示す
    const groups = new Set(items.filter((i) => i.group && i.group !== state.inner).map((i) => i.group));
    groups.forEach((g) => { html += boxDiv('group-box', bbox(page().items.filter((i) => i.group === g))); });
    html += items.map((i) => boxDiv((i.group && i.group !== state.inner ? 'sel member' : 'sel') + (i.locked ? ' locked' : ''), i)).join('');
    items.filter((i) => i.locked).forEach((i) => {
      html += `<div class="lock-badge" style="left:${i.x + i.w}px;top:${i.y}px" title="ロック中">${LOCK_ICON}</div>`;
    });
    if (items.length === 1 && !items[0].locked) {
      const i = items[0];
      const pts = { nw: [0, 0], n: [0.5, 0], ne: [1, 0], e: [1, 0.5], se: [1, 1], s: [0.5, 1], sw: [0, 1], w: [0, 0.5] };
      html += Object.keys(pts).map((d) => `<div class="handle" data-dir="${d}" style="left:${i.x + i.w * pts[d][0]}px;top:${i.y + i.h * pts[d][1]}px"></div>`).join('');
      if (state.drag && (state.drag.mode === 'resize' || state.drag.mode === 'move')) {
        const label = state.drag.mode === 'resize' ? `${i.w} × ${i.h}` : `${i.x}, ${i.y}`;
        html += `<div class="size-tip" style="left:${i.x + i.w / 2}px;top:${i.y + i.h + 8 / state.zoom}px">${label}</div>`;
      }
    }
    if (extra) html += extra;
    el.overlay.innerHTML = html;
  }

  const LOCK_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.5" fill="currentColor"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';

  // 整列ガイドの線と間隔の表示
  function guidesHTML(gs) {
    if (!gs || !gs.length) return '';
    return gs.map((g) => {
      if (g.kind === 'line') {
        return g.axis === 'x'
          ? `<div class="guide gv" style="left:${g.v}px;top:${g.a}px;height:${g.b - g.a}px"></div>`
          : `<div class="guide gh" style="top:${g.v}px;left:${g.a}px;width:${g.b - g.a}px"></div>`;
      }
      // 等間隔：区間ごとに両端付きの線と間隔(px)
      return g.segs.map((sg) => (g.axis === 'x'
        ? `<div class="gap gap-x" style="left:${sg.a}px;top:${sg.c}px;width:${sg.b - sg.a}px"><span>${Math.round(sg.b - sg.a)}</span></div>`
        : `<div class="gap gap-y" style="top:${sg.a}px;left:${sg.c}px;height:${sg.b - sg.a}px"><span>${Math.round(sg.b - sg.a)}</span></div>`)).join('');
    }).join('');
  }

  function renderPages() {
    el.pages.innerHTML = state.doc.pages.map((p, i) =>
      `<button class="page-tab" role="tab" aria-selected="${i === state.page}" data-index="${i}"><span class="num">${i + 1}</span>${esc(p.name)}</button>`).join('');
  }

  function updateToolbar() {
    $('#btnUndo').disabled = hist.index <= 0;
    $('#btnRedo').disabled = hist.index >= hist.stack.length - 1;
    if (state.doc) {
      el.status.textContent = `${state.doc.size.w} × ${state.doc.size.h} px ・ 部品 ${page().items.length} 個`;
      if (document.activeElement !== el.title) el.title.value = state.doc.title;
    }
  }

  function renderAll() {
    applyZoom();
    el.screen.classList.toggle('show-grid', state.grid);
    renderItems();
    renderOverlay();
    renderPages();
    renderInspector();
    updateToolbar();
  }

  function selectionChanged() {
    renderOverlay();
    renderInspector();
  }

  // ---------------------------------------------------------------- プロパティ欄
  // 書式として扱うプロパティ（書式のコピー対象）。文字や選択状態などの「中身」は含めない
  const isFormat = (p) => (p.format != null ? p.format : ['color', 'select', 'number', 'bool'].includes(p.type));
  // 「テキスト」の書式と入力欄の「ラベルの書式」を相互にコピーするための対応表
  const LABEL_ALIAS = { size: 'labelSize', bold: 'labelBold', italic: 'labelItalic', underline: 'labelUnderline', strike: 'labelStrike', color: 'labelColor', align: 'labelAlign' };

  // 選んでいる部品（未登録の部品は除く）
  const editTargets = () => selItems().filter((i) => UI.get(i.type));

  // 選んでいる部品すべてにある設定項目と、その値（値がそろっていなければ mixed）
  function commonProps(items) {
    if (!items.length) return [];
    const first = UI.get(items[0].type).props;
    return first.filter((p) => items.every((i) => UI.get(i.type).props.some((q) => q.key === p.key && q.type === p.type)))
      .map((p) => {
        const vals = items.map((i) => i.props[p.key]);
        const refs = items.map((i) => (i.colorRef && i.colorRef[p.key]) || 0);
        const same = vals.every((v) => JSON.stringify(v) === JSON.stringify(vals[0]));
        const sameRef = refs.every((r) => r === refs[0]);
        return { p, value: vals[0], mixed: !same, ref: sameRef ? refs[0] : -1 };
      });
  }

  function fieldHTML(f) {
    const { p, mixed } = f;
    const id = `prop-${p.key}`;
    const v = mixed || f.value == null ? '' : f.value;
    const mixedPh = mixed ? ' placeholder="（複数の値）"' : '';
    switch (p.type) {
      case 'textarea':
        return `<label class="field"><span>${esc(p.label)}</span><textarea id="${id}" data-key="${p.key}" spellcheck="false" wrap="off"${mixedPh}>${esc(v)}</textarea></label>`;
      case 'number': {
        const ph = mixed ? '（複数の値）' : (p.placeholder || '');
        return `<label class="field"><span>${esc(p.label)}</span><input type="number" id="${id}" data-key="${p.key}" value="${esc(v)}"` +
          `${ph ? ` placeholder="${esc(ph)}"` : ''}${p.min != null ? ` min="${p.min}"` : ''}${p.max != null ? ` max="${p.max}"` : ''}${p.step != null ? ` step="${p.step}"` : ''}></label>`;
      }
      case 'bool':
        return `<label class="field bool"><input type="checkbox" id="${id}" data-key="${p.key}"${v ? ' checked' : ''}${mixed ? ' data-mixed="1"' : ''}><span>${esc(p.label)}</span></label>`;
      case 'select':
        return `<label class="field"><span>${esc(p.label)}</span><select id="${id}" data-key="${p.key}">` +
          (mixed ? '<option value="" selected disabled>（複数の値）</option>' : '') +
          (p.options || []).map(([ov, ol]) => `<option value="${esc(ov)}"${!mixed && String(ov) === String(v) ? ' selected' : ''}>${esc(ol)}</option>`).join('') + '</select></label>';
      case 'color': {
        const pal = state.doc.theme.palette;
        const shown = v || pal[0];
        // パレット1番目（テーマ色）は、色が「既定（空）」の部品でも選ばれている扱い
        const pressed = (n) => !mixed && (f.ref === n || (n === 1 && v === '' && f.ref === 0 && p.default === ''));
        const swatches = pal.map((c, i) => `<button type="button" class="swatch small" style="background:${c}" data-pal-key="${p.key}" data-slot="${i + 1}"` +
          ` aria-pressed="${pressed(i + 1)}" title="パレット${i + 1}${i === 0 ? '（テーマ色）' : ''}" aria-label="パレット${i + 1}"></button>`).join('');
        const canAdd = !mixed && f.ref === 0 && /^#[0-9a-fA-F]{6}$/.test(v) && pal.length < PALETTE_MAX && !pal.includes(v.toUpperCase());
        const hexPh = mixed ? '（複数の値）' : 'テーマ色';
        const refNote = !mixed && f.ref > 0 ? `<span class="ref-note">パレット${f.ref}を使用中</span>` : '';
        return `<div class="field color-field"><span>${esc(p.label)}${refNote}</span><div class="swatches">${swatches}</div><div class="color-row">` +
          `<input type="color" id="${id}" data-key="${p.key}" data-color="1" value="${esc(toHex6(shown))}" aria-label="${esc(p.label)}">` +
          `<input type="text" id="${id}-hex" data-key="${p.key}" data-hex="1" value="${esc(v)}" placeholder="${hexPh}" spellcheck="false" aria-label="${esc(p.label)}（16進）">` +
          `<button class="btn small outline" type="button" data-reset="${p.key}">既定</button></div>` +
          (canAdd ? `<button class="btn small ghost add-pal" type="button" data-addpal="${p.key}">＋ この色をパレットに追加</button>` : '') + '</div>';
      }
      default:
        return `<label class="field"><span>${esc(p.label)}</span><input type="text" id="${id}" data-key="${p.key}" value="${esc(v)}" spellcheck="false"${mixedPh}></label>`;
    }
  }

  // 設定項目を、まとまり（section）と横並び（row）ごとに組み立てる
  function propsHTML(fields, heading) {
    const groups = [];
    fields.forEach((f) => {
      const sec = f.p.section || '';
      let g = groups.find((x) => x.sec === sec);
      if (!g) { g = { sec, fields: [] }; groups.push(g); }
      g.fields.push(f);
    });
    return groups.map((g) => {
      let body = '';
      for (let i = 0; i < g.fields.length; i++) {
        const f = g.fields[i];
        if (f.p.type === 'bool' && f.p.row) {
          const row = [f];
          while (g.fields[i + 1] && g.fields[i + 1].p.type === 'bool' && g.fields[i + 1].p.row === f.p.row) row.push(g.fields[++i]);
          body += `<div class="bool-row">${row.map(fieldHTML).join('')}</div>`;
        } else body += fieldHTML(f);
      }
      if (!g.sec) return `<section class="insp-section"><h3>${heading}</h3>${body}</section>`;
      const open = state.openSections.has(g.sec);
      return `<details class="insp-section insp-more" data-sec="${esc(g.sec)}"${open ? ' open' : ''}><summary>${esc(g.sec)}</summary><div class="sec-body">${body}</div></details>`;
    }).join('');
  }

  function toHex6(c) {
    let h = String(c || '').replace('#', '');
    if (h.length === 3) h = h.split('').map((x) => x + x).join('');
    return /^[0-9a-fA-F]{6}$/.test(h) ? '#' + h.toLowerCase() : '#000000';
  }

  function geoHTML(items) {
    const keys = items.length === 1 ? ['x', 'y', 'w', 'h'] : ['w', 'h'];
    return `<div class="geo"${items.length > 1 ? ' style="grid-template-columns:1fr 1fr"' : ''}>${keys.map((k) => {
      const vals = items.map((i) => i[k]);
      const same = vals.every((v) => v === vals[0]);
      return `<label>${{ x: 'X', y: 'Y', w: '幅', h: '高さ' }[k]}<input type="number" id="geo-${k}" data-geo="${k}" value="${same ? vals[0] : ''}"${same ? '' : ' placeholder="複数"'}></label>`;
    }).join('')}</div>`;
  }

  function actionsHTML(items) {
    const allLocked = items.length && items.every((i) => i.locked);
    const clip = state.formatClip;
    return '<section class="insp-section"><h3>操作</h3><div class="actions">' +
      '<button class="btn small outline" data-act="duplicate">複製</button>' +
      '<button class="btn small outline" data-act="front">最前面へ</button>' +
      '<button class="btn small outline" data-act="back">最背面へ</button>' +
      `<button class="btn small outline" data-act="lock">${allLocked ? 'ロック解除' : 'ロック'}</button>` +
      '<button class="btn small outline danger" data-act="delete">削除</button></div>' +
      '<div class="actions">' +
      (items.length === 1 ? '<button class="btn small outline" data-act="copyfmt" title="Ctrl+Shift+C">書式をコピー</button>' : '') +
      (clip ? `<button class="btn small outline" data-act="pastefmt" title="Ctrl+Shift+V">書式を貼り付け（${esc(clip.name)}）</button>` : '') +
      '</div></section>';
  }

  function renderInspector() {
    const items = selItems();
    const targets = editTargets();
    let html = '';
    if (items.length === 1) {
      const i = items[0];
      const def = UI.get(i.type);
      const innerNote = i.group ? '<p class="hint">グループ内の部品を編集中です。Esc でグループに戻ります。</p>' : '';
      const lockNote = i.locked ? '<p class="hint lock-note">ロック中のため、マウスでは動かせません。</p>' : '';
      html += `<section class="insp-section"><div class="insp-kind">${esc(def ? def.category : '不明')}</div><h2>${esc(def ? def.name : i.type)}</h2>${innerNote}${lockNote}${geoHTML([i])}</section>`;
      if (def && def.props.length) html += propsHTML(commonProps([i]), '設定');
      html += actionsHTML(items);
    } else if (items.length > 1) {
      const g = soleGroup();
      const locked = items.filter((i) => i.locked).length;
      html += g
        ? `<section class="insp-section"><div class="insp-kind">グループ</div><h2>${items.length} 個の部品のグループ</h2>` +
          '<p class="hint">クリックでまとめて選択・移動できます。中の部品を1つだけ直すときはダブルクリックしてください。</p>' +
          '<div class="actions"><button class="btn small outline" data-act="ungroup">グループ解除（Ctrl+Shift+G）</button></div>'
        : `<section class="insp-section"><div class="insp-kind">複数選択</div><h2>${items.length} 個の部品</h2>` +
          '<div class="actions"><button class="btn small outline" data-act="group">グループ化（Ctrl+G）</button>' +
          (items.some((i) => i.group) ? '<button class="btn small outline" data-act="ungroup">グループ解除</button>' : '') + '</div>';
      if (locked) html += `<p class="hint lock-note">${locked} 個がロック中です（マウスでは動きません）。</p>`;
      html += geoHTML(targets.length ? targets : items) + '</section>';
      const common = commonProps(targets);
      if (common.length) html += propsHTML(common, `設定（${targets.length} 個まとめて変更）`);
      else html += '<section class="insp-section"><h3>設定</h3><p class="hint">種類の違う部品のため、共通の設定はありません。</p></section>';
      html += '<section class="insp-section"><h3>整列</h3><div class="align-grid">' +
        [['left', '左'], ['hcenter', '左右中央'], ['right', '右'], ['hdist', '横に均等'], ['top', '上'], ['vcenter', '上下中央'], ['bottom', '下'], ['vdist', '縦に均等']]
          .map(([k, l]) => `<button class="btn small outline" data-align="${k}">${l}</button>`).join('') + '</div>' +
        (locked ? '<p class="hint">ロック中の部品は動かさず、位置の基準にします。</p>' : '') + '</section>';
      html += actionsHTML(items);
    } else {
      const d = state.doc;
      const preset = SIZE_PRESETS.find((s) => s[0] === d.size.w && s[1] === d.size.h);
      const lockedCount = page().items.filter((i) => i.locked).length;
      html += `<section class="insp-section"><div class="insp-kind">ページ ${state.page + 1} / ${d.pages.length}</div>` +
        `<label class="field"><span>ページ名（スライド名）</span><input type="text" id="pageName" value="${esc(page().name)}"></label>` +
        '<div class="actions"><button class="btn small outline" data-page="dup">ページを複製</button>' +
        `<button class="btn small outline danger" data-page="del"${d.pages.length < 2 ? ' disabled' : ''}>ページを削除</button>` +
        (lockedCount ? `<button class="btn small outline" data-page="unlockall">ロックをすべて解除（${lockedCount}）</button>` : '') + '</div></section>';
      html += '<section class="insp-section"><h3>画面サイズ（全ページ共通）</h3>' +
        `<label class="field"><select id="sizePreset">${SIZE_PRESETS.map((s) => `<option value="${s[0]}x${s[1]}"${preset === s ? ' selected' : ''}>${s[2]}</option>`).join('')}` +
        `<option value="custom"${preset ? '' : ' selected'}>自由に指定</option></select></label>` +
        `<div class="geo" style="grid-template-columns:1fr 1fr"><label>幅<input type="number" id="sizeW" value="${d.size.w}" min="200"></label>` +
        `<label>高さ<input type="number" id="sizeH" value="${d.size.h}" min="200"></label></div></section>`;
      const pal = d.theme.palette;
      html += `<section class="insp-section"><h3>カラーパレット（${pal.length} / ${PALETTE_MAX}）</h3><div class="pal-list">` +
        pal.map((c, i) => `<div class="pal-item"><span class="pal-num">${i + 1}</span>` +
          `<input type="color" id="pal-pick-${i}" data-pal-index="${i}" value="${toHex6(c)}" aria-label="パレット${i + 1}">` +
          `<input type="text" id="pal-hex-${i}" data-pal-hex="${i}" value="${esc(c)}" spellcheck="false" aria-label="パレット${i + 1}（16進）">` +
          (i === 0 ? '<span class="pal-tag">テーマ色</span>' : `<button type="button" class="icon-btn pal-del" data-pal-del="${i}" title="この色を削除" aria-label="パレット${i + 1}を削除">×</button>`) +
          '</div>').join('') + '</div>' +
        (pal.length < PALETTE_MAX ? '<button type="button" class="btn small outline" data-pal-add="1">＋ 色を追加</button>' : '') +
        '<p class="hint">パレットの色を使っている部品は、ここで色を変えると一緒に変わります。1番目はテーマ色です（色を「既定」にした部品もこの色になります）。</p>' +
        '<div class="swatches" title="テーマ色の候補">' +
        THEME_SWATCHES.map((c) => `<button class="swatch small" style="background:${c}" data-theme-color="${c}" aria-label="テーマ色を ${c} にする" aria-pressed="${c.toLowerCase() === pal[0].toLowerCase()}"></button>`).join('') +
        '</div></section>';
      html += '<section class="insp-section"><h3>操作のヒント</h3><dl class="keys">' +
        '<dt><kbd>Shift</kbd>+クリック</dt><dd>複数選択</dd>' +
        '<dt>空白をドラッグ</dt><dd>範囲で選択</dd>' +
        '<dt><kbd>↑</kbd><kbd>↓</kbd><kbd>←</kbd><kbd>→</kbd></dt><dd>1px 移動（Shift で 8px）</dd>' +
        '<dt><kbd>Alt</kbd>+ドラッグ</dt><dd>吸着・ガイドなしで動かす</dd>' +
        '<dt><kbd>Ctrl</kbd>+<kbd>C</kbd> / <kbd>V</kbd></dt><dd>コピー / 貼り付け</dd>' +
        '<dt><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>C</kbd> / <kbd>V</kbd></dt><dd>書式のコピー / 貼り付け</dd>' +
        '<dt><kbd>Ctrl</kbd>+<kbd>D</kbd></dt><dd>複製</dd>' +
        '<dt><kbd>Ctrl</kbd>+<kbd>G</kbd></dt><dd>グループ化（Shift で解除）</dd>' +
        '<dt><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd></dt><dd>ロック / ロック解除</dd>' +
        '<dt>ダブルクリック</dt><dd>グループ内の1つを選ぶ</dd>' +
        '<dt><kbd>Delete</kbd></dt><dd>削除</dd>' +
        '<dt><kbd>Ctrl</kbd>+<kbd>Z</kbd> / <kbd>Y</kbd></dt><dd>元に戻す / やり直す</dd>' +
        '<dt><kbd>Ctrl</kbd>+ホイール</dt><dd>拡大・縮小</dd></dl>' +
        '<p class="hint">ロックした部品はクリックで選べますが、ドラッグしても動きません（その上から範囲選択できます）。</p>' +
        '<p class="hint">編集内容はこのブラウザに自動で保存されます。別のPCに移すときは「保存」でファイルにしてください。</p></section>';
    }
    el.inspector.innerHTML = html;
    el.inspector.querySelectorAll('input[data-mixed]').forEach((c) => { c.indeterminate = true; });
  }

  function setProp(item, key, value) {
    const def = UI.get(item.type);
    const p = def && def.props.find((x) => x.key === key);
    if (!p) return;
    if (p.type === 'number') {
      if (value === '' && p.default === '') value = ''; // 「自動」に戻す
      else {
        let n = Number(value);
        if (value === '' || !Number.isFinite(n)) return;
        if (p.min != null) n = Math.max(p.min, n);
        if (p.max != null) n = Math.min(p.max, n);
        value = n;
      }
    }
    item.props[key] = value;
    renderItem(item, true);
  }

  function onInspectorInput(e, final) {
    const t = e.target;
    const items = editTargets();
    if (items.length) {
      if (t.dataset.geo) {
        if (t.value === '') return;
        const v = Math.round(Number(t.value));
        if (!Number.isFinite(v)) return;
        const k = t.dataset.geo;
        items.forEach((item) => { item[k] = k === 'w' || k === 'h' ? Math.max(4, v) : v; renderItem(item, true); });
        renderOverlay();
      } else if (t.dataset.key) {
        const key = t.dataset.key;
        let value;
        if (t.type === 'checkbox') { value = t.checked; delete t.dataset.mixed; }
        else if (t.dataset.color) { value = t.value.toUpperCase(); const hx = $(`#prop-${key}-hex`); if (hx) hx.value = value; }
        else if (t.dataset.hex) {
          value = t.value.trim();
          if (value && !/^#?[0-9a-fA-F]{6}$/.test(value)) return; // 入力途中は反映しない
          if (value && value[0] !== '#') value = '#' + value;
          value = value.toUpperCase();
          const pick = $(`#prop-${key}`);
          if (pick) pick.value = toHex6(value || state.doc.theme.palette[0]);
        } else value = t.value;
        if (t.tagName === 'SELECT' && value === '') return;
        if ((t.type === 'text' || t.tagName === 'TEXTAREA') && !t.dataset.hex && value === '' && t.placeholder === '（複数の値）' && !final) return;
        items.forEach((item) => {
          if (!UI.get(item.type).props.some((p) => p.key === key)) return;
          if (t.dataset.color || t.dataset.hex) setRef(item, key, 0); // 直接指定した色はパレットとつながない
          setProp(item, key, value);
        });
        // パレットとのつながりが変わったときは表示を更新する
        if (final && (t.dataset.color || t.dataset.hex)) { commit(); renderInspector(); return; }
      }
      if (final) commit();
      return;
    }
    if (selItems().length) return;
    // ページ・資料の設定
    if (t.id === 'pageName') {
      page().name = t.value || `画面${state.page + 1}`;
      renderPages();
      if (final) commit();
    } else if (t.id === 'sizePreset' && final) {
      if (t.value !== 'custom') {
        const [w, h] = t.value.split('x').map(Number);
        state.doc.size = { w, h };
        commit(); applyZoom(); zoomFit(); renderInspector(); updateToolbar();
      }
    } else if ((t.id === 'sizeW' || t.id === 'sizeH') && final) {
      const w = Math.max(200, Math.min(4000, Number($('#sizeW').value) || 1280));
      const h = Math.max(200, Math.min(4000, Number($('#sizeH').value) || 720));
      state.doc.size = { w, h };
      commit(); applyZoom(); zoomFit(); renderInspector(); updateToolbar();
    } else if (t.dataset.palIndex != null) {
      setPaletteColor(Number(t.dataset.palIndex), t.value, final);
    } else if (t.dataset.palHex != null) {
      let v = t.value.trim();
      if (!/^#?[0-9a-fA-F]{6}$/.test(v)) return;
      if (v[0] !== '#') v = '#' + v;
      setPaletteColor(Number(t.dataset.palHex), v, final);
    }
  }

  function setTheme(color, final) { setPaletteColor(0, color, final); }

  // ---------------------------------------------------------------- 書式のコピー
  function copyFormat() {
    const i = editTargets()[0];
    if (!i) return;
    const def = UI.get(i.type);
    const props = {};
    def.props.filter(isFormat).forEach((p) => { props[p.key] = { type: p.type, value: clone(i.props[p.key]), ref: (i.colorRef && i.colorRef[p.key]) || 0 }; });
    state.formatClip = { name: def.name, type: i.type, props };
    renderInspector();
    toast(`「${def.name}」の書式をコピーしました。貼り付けたい部品を選んで Ctrl+Shift+V`);
  }
  function pasteFormat() {
    const clip = state.formatClip;
    const items = editTargets();
    if (!clip || !items.length) return;
    let changed = 0;
    items.forEach((item) => {
      const def = UI.get(item.type);
      let hit = false;
      // 同じ名前の設定項目へ。なければ「テキスト」⇔「ラベルの書式」の対応で探す
      const viaAlias = clip.type === 'text' || item.type === 'text';
      Object.keys(clip.props).forEach((k) => {
        const src = clip.props[k];
        let key = k;
        if (!def.props.some((p) => p.key === key) && viaAlias) {
          const alt = LABEL_ALIAS[k] || Object.keys(LABEL_ALIAS).find((a) => LABEL_ALIAS[a] === k);
          if (alt) key = alt;
        }
        const p = def.props.find((q) => q.key === key && q.type === src.type && isFormat(q));
        if (!p) return;
        item.props[key] = clone(src.value);
        setRef(item, key, src.ref || 0);
        hit = true;
      });
      if (hit) { changed++; renderItem(item, true); }
    });
    if (!changed) { toast('貼り付けられる書式がありませんでした（種類の違う部品です）', true); return; }
    syncPalette(state.doc);
    commit(); renderInspector();
    toast(`${changed} 個の部品に書式を貼り付けました`);
  }

  // ---------------------------------------------------------------- ロック
  function toggleLock() {
    const items = selItems();
    if (!items.length) return;
    const lock = !items.every((i) => i.locked);
    items.forEach((i) => { if (lock) i.locked = true; else delete i.locked; });
    renderItems(); selectionChanged(); commit();
    toast(lock ? `${items.length} 個の部品をロックしました` : 'ロックを解除しました');
  }
  function unlockAll() {
    page().items.forEach((i) => { delete i.locked; });
    renderItems(); selectionChanged(); commit();
    toast('このページのロックをすべて解除しました');
  }

  // ---------------------------------------------------------------- 編集操作
  function addItem(type, x, y) {
    const def = UI.get(type);
    if (!def) return;
    const { w: sw, h: sh } = state.doc.size;
    const w = Math.min(def.size.w, sw), h = Math.min(def.size.h, sh);
    const item = {
      id: uid(), type,
      x: Math.max(0, Math.min(sw - w, snapV(x, state.snap))),
      y: Math.max(0, Math.min(sh - h, snapV(y, state.snap))),
      w, h, props: UI.defaults(type),
    };
    page().items.push(item);
    state.sel = [item.id];
    renderItems();
    selectionChanged();
    commit();
  }

  function visibleCenter() {
    const r = el.stage.getBoundingClientRect();
    const s = el.screen.getBoundingClientRect();
    return { x: (r.left + r.width / 2 - s.left) / state.zoom, y: (r.top + r.height / 2 - s.top) / state.zoom };
  }

  function deleteSel() {
    if (!state.sel.length) return;
    const locked = selItems().filter((i) => i.locked).map((i) => i.id);
    const del = state.sel.filter((id) => !locked.includes(id));
    if (locked.length) toast(`ロック中の部品 ${locked.length} 個は削除しませんでした`, !del.length);
    if (!del.length) return;
    page().items = page().items.filter((i) => !del.includes(i.id));
    state.sel = [];
    tidyGroups();
    renderItems(); selectionChanged(); commit();
  }

  function pasteItems(src, offset) {
    const gmap = {};
    const copies = src.map((i) => {
      const c = { ...clone(i), id: uid(), x: i.x + offset, y: i.y + offset };
      delete c.locked; // 複製したものは動かせるようにしておく
      if (c.group) c.group = gmap[c.group] || (gmap[c.group] = 'g' + uid().slice(1));
      return c;
    });
    state.inner = null;
    page().items.push(...copies);
    tidyGroups();
    state.sel = copies.map((c) => c.id);
    renderItems(); selectionChanged(); commit();
  }

  function reorder(toFront) {
    const items = page().items;
    const picked = items.filter((i) => state.sel.includes(i.id));
    const rest = items.filter((i) => !state.sel.includes(i.id));
    page().items = toFront ? [...rest, ...picked] : [...picked, ...rest];
    renderItems(); renderOverlay(); commit();
  }

  function align(kind) {
    const items = selItems();
    if (items.length < 2) return;
    const minX = Math.min(...items.map((i) => i.x)), maxX = Math.max(...items.map((i) => i.x + i.w));
    const minY = Math.min(...items.map((i) => i.y)), maxY = Math.max(...items.map((i) => i.y + i.h));
    const distribute = (axis) => {
      const pos = axis === 'x' ? 'x' : 'y', size = axis === 'x' ? 'w' : 'h';
      const sorted = items.filter((i) => !i.locked).sort((a, b) => a[pos] - b[pos]);
      if (sorted.length < 2) return;
      const total = sorted.reduce((a, i) => a + i[size], 0);
      const lo = Math.min(...sorted.map((i) => i[pos])), hi = Math.max(...sorted.map((i) => i[pos] + i[size]));
      const gap = (hi - lo - total) / (sorted.length - 1);
      let cur = lo;
      sorted.forEach((i) => { i[pos] = Math.round(cur); cur += i[size] + gap; });
    };
    // ロック中の部品は動かさず、位置の基準としてだけ使う
    items.filter((i) => !i.locked).forEach((i) => {
      if (kind === 'left') i.x = minX;
      if (kind === 'right') i.x = maxX - i.w;
      if (kind === 'hcenter') i.x = Math.round((minX + maxX) / 2 - i.w / 2);
      if (kind === 'top') i.y = minY;
      if (kind === 'bottom') i.y = maxY - i.h;
      if (kind === 'vcenter') i.y = Math.round((minY + maxY) / 2 - i.h / 2);
    });
    if (kind === 'hdist') distribute('x');
    if (kind === 'vdist') distribute('y');
    items.forEach((i) => renderItem(i, false));
    renderOverlay(); commit();
  }

  function nudge(dx, dy) {
    const items = selItems().filter((i) => !i.locked);
    if (!items.length) return;
    items.forEach((i) => { i.x += dx; i.y += dy; renderItem(i, false); });
    renderOverlay();
    if (items.length === 1) renderInspectorGeo(items[0]);
    clearTimeout(nudge.t);
    nudge.t = setTimeout(commit, 300);
  }

  function renderInspectorGeo(i) {
    ['x', 'y', 'w', 'h'].forEach((k) => { const inp = $(`#geo-${k}`); if (inp && document.activeElement !== inp) inp.value = i[k]; });
  }

  // ---------------------------------------------------------------- ページ
  function gotoPage(i) {
    state.page = Math.max(0, Math.min(i, state.doc.pages.length - 1));
    state.sel = [];
    state.inner = null;
    renderAll();
    persist();
  }
  function addPage(copyFrom) {
    const p = copyFrom
      ? { ...clone(copyFrom), id: uid(), name: copyFrom.name + '（コピー）', items: copyFrom.items.map((i) => ({ ...clone(i), id: uid() })) }
      : { id: uid(), name: `画面${state.doc.pages.length + 1}`, items: [] };
    state.doc.pages.splice(state.page + 1, 0, p);
    state.page += 1;
    state.sel = [];
    commit(); renderAll();
  }
  function deletePage() {
    if (state.doc.pages.length < 2) return;
    if (!window.confirm(`ページ「${page().name}」を削除しますか？`)) return;
    state.doc.pages.splice(state.page, 1);
    state.page = Math.min(state.page, state.doc.pages.length - 1);
    state.sel = [];
    commit(); renderAll();
  }

  // ---------------------------------------------------------------- ズーム
  function setZoom(z, anchor) {
    const old = state.zoom;
    const nz = Math.max(0.1, Math.min(4, z));
    if (Math.abs(nz - old) < 0.001) return;
    const st = el.stage;
    const r = st.getBoundingClientRect();
    const ax = anchor ? anchor.x - r.left : r.width / 2;
    const ay = anchor ? anchor.y - r.top : r.height / 2;
    const contentX = (st.scrollLeft + ax - el.wrap.offsetLeft) / old;
    const contentY = (st.scrollTop + ay - el.wrap.offsetTop) / old;
    state.zoom = nz;
    applyZoom();
    st.scrollLeft = contentX * nz + el.wrap.offsetLeft - ax;
    st.scrollTop = contentY * nz + el.wrap.offsetTop - ay;
  }
  function zoomFit() {
    const st = el.stage;
    const margin = window.innerWidth < 900 ? 32 : 80;
    const z = Math.min((st.clientWidth - margin) / state.doc.size.w, (st.clientHeight - margin) / state.doc.size.h);
    state.zoom = Math.max(0.1, Math.min(2, Math.floor(z * 100) / 100));
    applyZoom();
    st.scrollLeft = 0; st.scrollTop = 0;
  }

  // ---------------------------------------------------------------- 出力
  function pageSVG(p) {
    const c = ctx();
    const { w, h } = state.doc.size;
    const body = p.items.map((i) => {
      const def = UI.get(i.type);
      if (!def) return '';
      return `<svg x="${i.x}" y="${i.y}" width="${i.w}" height="${i.h}" viewBox="0 0 ${i.w} ${i.h}" overflow="visible">${R.itemSVG(def, i.props, i.w, i.h, c)}</svg>`;
    }).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
      `<rect width="${w}" height="${h}" fill="#FFFFFF"/><g font-family="${esc(R.FONT_STACK)}">${body}</g></svg>`;
  }

  function pagePNG(scale) {
    return new Promise((resolve, reject) => {
      const { w, h } = state.doc.size;
      const img = new Image();
      img.onload = () => {
        const cv = document.createElement('canvas');
        cv.width = Math.round(w * scale);
        cv.height = Math.round(h * scale);
        const g = cv.getContext('2d');
        g.scale(scale, scale);
        g.drawImage(img, 0, 0, w, h);
        cv.toBlob((b) => (b ? resolve(b) : reject(new Error('画像を作れませんでした'))), 'image/png');
      };
      img.onerror = () => reject(new Error('画像を作れませんでした'));
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(pageSVG(page()));
    });
  }

  async function exportPNG() {
    try {
      const blob = await pagePNG(2);
      download(blob, `${fileBase()}_${page().name}.png`);
      toast('PNG を書き出しました');
    } catch (e) { toast(e.message, true); }
  }

  async function copyImage() {
    try {
      if (!navigator.clipboard || !window.ClipboardItem) throw new Error('このブラウザは画像のコピーに対応していません。PNG で書き出してください');
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pagePNG(2) })]);
      toast(`「${page().name}」を画像としてコピーしました。Excel に貼り付けできます`);
    } catch (e) {
      toast(e && e.message && /対応/.test(e.message) ? e.message : '画像をコピーできませんでした。PNG で書き出してください', true);
    }
  }

  function exportPPTX() {
    try {
      const blob = window.GamenPptx.build(state.doc);
      download(blob, `${fileBase()}.pptx`);
      toast(`PowerPoint を書き出しました（${state.doc.pages.length} スライド）`);
    } catch (e) {
      console.error(e);
      toast('PowerPoint を書き出せませんでした：' + e.message, true);
    }
  }

  function saveJSON() {
    const blob = new Blob([JSON.stringify({ app: 'gamen-editor', version: 1, ...state.doc }, null, 2)], { type: 'application/json' });
    download(blob, `${fileBase()}.json`);
    toast('編集データを保存しました');
  }

  function openJSON(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(String(reader.result));
        if (!data || !Array.isArray(data.pages)) throw new Error();
        setDoc(data, 0);
        toast(`「${state.doc.title}」を開きました`);
      } catch (e) {
        toast('このファイルは読み込めません。「保存」で作ったファイルを選んでください', true);
      }
    };
    reader.readAsText(file);
  }

  // ---------------------------------------------------------------- 整列ガイド
  // 動かしている部品以外の端・中央と、画面の端・中央に揃える。等間隔の位置にも吸着する。
  function guideTargets(skip) {
    const { w: W, h: H } = state.doc.size;
    const others = page().items.filter((i) => !skip.has(i.id));
    const xs = [{ v: 0, a: 0, b: H }, { v: W / 2, a: 0, b: H }, { v: W, a: 0, b: H }];
    const ys = [{ v: 0, a: 0, b: W }, { v: H / 2, a: 0, b: W }, { v: H, a: 0, b: W }];
    others.forEach((i) => {
      [i.x, i.x + i.w / 2, i.x + i.w].forEach((v) => xs.push({ v, a: i.y, b: i.y + i.h }));
      [i.y, i.y + i.h / 2, i.y + i.h].forEach((v) => ys.push({ v, a: i.x, b: i.x + i.w }));
    });
    return { xs, ys, others };
  }

  // 1つの軸について、等間隔になる位置の候補を作る
  // box: 動かしている範囲、axis: 'x'|'y'
  function spacingCandidates(box, axis, others) {
    const P = axis === 'x' ? 'x' : 'y', S = axis === 'x' ? 'w' : 'h';
    const Q = axis === 'x' ? 'y' : 'x', T = axis === 'x' ? 'h' : 'w';
    // 交差する方向で重なっている部品だけを「同じ列（行）」とみなす
    const row = others.filter((i) => i[Q] < box[Q] + box[T] && i[Q] + i[T] > box[Q]).sort((a, b) => a[P] - b[P]);
    if (!row.length) return [];
    const mid = box[P] + box[S] / 2;
    const before = row.filter((i) => i[P] + i[S] <= mid).sort((a, b) => (b[P] + b[S]) - (a[P] + a[S]))[0];
    const after = row.filter((i) => i[P] >= mid).sort((a, b) => a[P] - b[P])[0];
    // 同じ列にある部品どうしの、隣り合った間隔
    const pairs = [];
    row.forEach((a) => {
      const next = row.filter((b) => b !== a && b[P] >= a[P] + a[S]).sort((x, y) => x[P] - y[P])[0];
      if (next) pairs.push({ a, b: next, g: next[P] - (a[P] + a[S]) });
    });
    const cross = (list) => {
      const lo = Math.max(...list.map((i) => i[Q])), hi = Math.min(...list.map((i) => i[Q] + i[T]));
      return lo <= hi ? (lo + hi) / 2 : list[0][Q] + list[0][T] / 2;
    };
    const seg = (a, b, list) => ({ a, b, c: cross(list) });
    const out = [];
    pairs.forEach((pr) => {
      if (pr.g <= 0) return;
      const ref = seg(pr.a[P] + pr.a[S], pr.b[P], [pr.a, pr.b]);
      if (before) out.push({ edge: 'start', v: before[P] + before[S] + pr.g, segs: (pos) => [ref, seg(before[P] + before[S], pos, [before, box])] });
      if (after) out.push({ edge: 'end', v: after[P] - pr.g, segs: (pos) => [ref, seg(pos + box[S], after[P], [after, box])] });
    });
    if (before && after && after[P] - (before[P] + before[S]) > box[S]) {
      const v = (before[P] + before[S] + after[P] - box[S]) / 2;
      out.push({ edge: 'start', v, segs: (pos) => [seg(before[P] + before[S], pos, [before, box]), seg(pos + box[S], after[P], [after, box])] });
    }
    return out;
  }

  // 動かしている範囲 box の位置を、ガイドに合わせて補正する。{ dx, dy, guides } を返す
  // edges: 揃える辺 { x: ['start','center','end'], y: [...] }（リサイズのときは動かす辺だけ）
  function snapBox(box, skip, edges, grid) {
    const thr = GUIDE_PX / state.zoom;
    const { xs, ys, others } = guideTargets(skip);
    const res = { dx: null, dy: null, guides: [] };
    ['x', 'y'].forEach((axis) => {
      const P = axis, S = axis === 'x' ? 'w' : 'h';
      const at = { start: box[P], center: box[P] + box[S] / 2, end: box[P] + box[S] };
      let best = null;
      (axis === 'x' ? xs : ys).forEach((t) => (edges[axis] || []).forEach((e) => {
        const d = t.v - at[e];
        if (Math.abs(d) <= thr && (!best || Math.abs(d) < Math.abs(best.d) - 0.01)) best = { d, kind: 'line' };
      }));
      if (edges.spacing) {
        spacingCandidates(box, axis, others).forEach((c) => {
          const d = c.edge === 'start' ? c.v - at.start : c.v - at.end;
          if (Math.abs(d) <= thr && (!best || Math.abs(d) < Math.abs(best.d) - 0.5)) best = { d, kind: 'gap', c };
        });
      }
      if (!best) {
        // ガイドが無ければグリッドに吸着（従来どおり）
        if (grid) res['d' + axis] = Math.round(at.start / GRID) * GRID - at.start;
        return;
      }
      res['d' + axis] = best.d;
    });
    // 補正後の位置で、一致しているガイドをすべて描く
    const nb = { x: box.x + (res.dx || 0), y: box.y + (res.dy || 0), w: box.w, h: box.h };
    ['x', 'y'].forEach((axis) => {
      const P = axis, S = axis === 'x' ? 'w' : 'h', Q = axis === 'x' ? 'y' : 'x', T = axis === 'x' ? 'h' : 'w';
      const at = { start: nb[P], center: nb[P] + nb[S] / 2, end: nb[P] + nb[S] };
      const seen = new Set();
      (axis === 'x' ? xs : ys).forEach((t) => (edges[axis] || []).forEach((e) => {
        if (Math.abs(t.v - at[e]) > 0.5) return;
        const key = Math.round(t.v);
        const g = res.guides.find((x) => x.kind === 'line' && x.axis === axis && Math.round(x.v) === key);
        const a = Math.min(t.a, nb[Q]), b = Math.max(t.b, nb[Q] + nb[T]);
        if (g) { g.a = Math.min(g.a, a); g.b = Math.max(g.b, b); } else if (!seen.has(key)) { seen.add(key); res.guides.push({ kind: 'line', axis, v: t.v, a, b }); }
      }));
      if (edges.spacing) {
        const c = spacingCandidates({ ...nb, [P]: box[P] }, axis, others).find((x) =>
          Math.abs((x.edge === 'start' ? x.v - at.start : x.v - at.end)) <= 0.5);
        if (c) res.guides.push({ kind: 'gap', axis, segs: c.segs(nb[P]) });
      }
    });
    return res;
  }

  // ---------------------------------------------------------------- マウス操作
  function screenPoint(e) {
    const r = el.screen.getBoundingClientRect();
    return { x: (e.clientX - r.left) / state.zoom, y: (e.clientY - r.top) / state.zoom };
  }

  el.screen.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    // 入力中のプロパティ欄を確定させてから操作する
    if (document.activeElement && document.activeElement !== document.body && el.inspector.contains(document.activeElement)) document.activeElement.blur();
    const pt = screenPoint(e);
    const handle = e.target.closest('.handle');
    const node = e.target.closest('.item');
    const it = node && findItem(node.dataset.id);
    if (handle) {
      const i = selItems()[0];
      state.drag = { mode: 'resize', dir: handle.dataset.dir, start: pt, orig: { x: i.x, y: i.y, w: i.w, h: i.h }, id: i.id, moved: false };
    } else if (it && !it.locked) {
      const id = it.id;
      if (state.inner && it.group !== state.inner) state.inner = null;
      const unit = withGroups([id]);
      if (e.shiftKey || e.ctrlKey || e.metaKey) {
        const had = unit.every((u) => state.sel.includes(u));
        state.sel = had ? state.sel.filter((s) => !unit.includes(s)) : [...new Set([...state.sel, ...unit])];
        selectionChanged();
        if (had) return;
      } else if (!state.sel.includes(id)) {
        state.sel = unit;
        selectionChanged();
      }
      const movers = selItems().filter((i) => !i.locked);
      state.drag = { mode: 'move', start: pt, orig: movers.map((i) => ({ id: i.id, x: i.x, y: i.y, w: i.w, h: i.h })), moved: false };
    } else {
      // 空白、またはロック中の部品の上：範囲選択。動かさずに離したらロック中の部品を選ぶ
      if (!e.shiftKey) { state.sel = []; state.inner = null; selectionChanged(); }
      state.drag = { mode: 'marquee', start: pt, base: e.shiftKey ? state.sel.slice() : [], moved: false, clickId: it ? it.id : null, shift: e.shiftKey };
    }
    el.screen.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  el.screen.addEventListener('pointermove', (e) => {
    const d = state.drag;
    if (!d) return;
    const pt = screenPoint(e);
    const dx = pt.x - d.start.x, dy = pt.y - d.start.y;
    if (!d.moved && Math.abs(dx) < 2 / state.zoom && Math.abs(dy) < 2 / state.zoom) return;
    d.moved = true;
    const free = e.altKey;
    const grid = state.snap && !free;
    const useGuides = state.guides && !free;
    if (d.mode === 'move') {
      if (!d.orig.length) return;
      const x1 = Math.min(...d.orig.map((o) => o.x)), y1 = Math.min(...d.orig.map((o) => o.y));
      const box = { x: x1 + dx, y: y1 + dy, w: Math.max(...d.orig.map((o) => o.x + o.w)) - x1, h: Math.max(...d.orig.map((o) => o.y + o.h)) - y1 };
      let sdx = dx, sdy = dy, guides = [];
      if (useGuides) {
        const r = snapBox(box, new Set(d.orig.map((o) => o.id)), { x: ['start', 'center', 'end'], y: ['start', 'center', 'end'], spacing: true }, grid);
        sdx += r.dx || 0; sdy += r.dy || 0; guides = r.guides;
      } else if (grid) {
        sdx = snapV(x1 + dx, true) - x1; sdy = snapV(y1 + dy, true) - y1;
      }
      sdx = Math.round(sdx); sdy = Math.round(sdy);
      d.orig.forEach((o) => { const i = findItem(o.id); i.x = o.x + sdx; i.y = o.y + sdy; renderItem(i, false); });
      renderOverlay(guidesHTML(guides));
      if (d.orig.length === 1) renderInspectorGeo(findItem(d.orig[0].id));
    } else if (d.mode === 'resize') {
      const i = findItem(d.id);
      const o = d.orig;
      let x1 = o.x, y1 = o.y, x2 = o.x + o.w, y2 = o.y + o.h;
      if (d.dir.includes('w')) x1 = o.x + dx;
      if (d.dir.includes('e')) x2 = o.x + o.w + dx;
      if (d.dir.includes('n')) y1 = o.y + dy;
      if (d.dir.includes('s')) y2 = o.y + o.h + dy;
      let guides = [];
      if (useGuides) {
        // 動かしている辺だけをガイドに合わせる
        const ex = d.dir.includes('w') ? ['start'] : d.dir.includes('e') ? ['end'] : [];
        const ey = d.dir.includes('n') ? ['start'] : d.dir.includes('s') ? ['end'] : [];
        const r = snapBox({ x: x1, y: y1, w: x2 - x1, h: y2 - y1 }, new Set([i.id]), { x: ex, y: ey }, false);
        if (r.dx != null) { if (ex[0] === 'start') x1 += r.dx; else x2 += r.dx; }
        if (r.dy != null) { if (ey[0] === 'start') y1 += r.dy; else y2 += r.dy; }
        guides = r.guides;
        if (grid) {
          if (r.dx == null) { if (ex[0] === 'start') x1 = snapV(x1, true); else if (ex[0]) x2 = snapV(x2, true); }
          if (r.dy == null) { if (ey[0] === 'start') y1 = snapV(y1, true); else if (ey[0]) y2 = snapV(y2, true); }
        }
      } else if (grid) {
        if (d.dir.includes('w')) x1 = snapV(x1, true);
        if (d.dir.includes('e')) x2 = snapV(x2, true);
        if (d.dir.includes('n')) y1 = snapV(y1, true);
        if (d.dir.includes('s')) y2 = snapV(y2, true);
      }
      x1 = Math.round(x1); x2 = Math.round(x2); y1 = Math.round(y1); y2 = Math.round(y2);
      if (d.dir.includes('w')) x1 = Math.min(x1, x2 - 4);
      if (d.dir.includes('e')) x2 = Math.max(x2, x1 + 4);
      if (d.dir.includes('n')) y1 = Math.min(y1, y2 - 4);
      if (d.dir.includes('s')) y2 = Math.max(y2, y1 + 4);
      Object.assign(i, { x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
      renderItem(i, true);
      renderOverlay(guidesHTML(guides));
      renderInspectorGeo(i);
    } else if (d.mode === 'marquee') {
      const x = Math.min(d.start.x, pt.x), y = Math.min(d.start.y, pt.y);
      const w = Math.abs(dx), h = Math.abs(dy);
      // ロック中の部品は範囲選択では選ばない（背景の枠の上からでも選びやすくするため）
      const hit = page().items.filter((i) => !i.locked && i.x < x + w && i.x + i.w > x && i.y < y + h && i.y + i.h > y).map((i) => i.id);
      state.sel = withGroups([...new Set([...d.base, ...hit])]);
      renderOverlay(`<div class="marquee" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px"></div>`);
    }
  });

  function endDrag() {
    const d = state.drag;
    if (!d) return;
    state.drag = null;
    if (d.mode === 'marquee' && !d.moved && d.clickId) {
      // ロック中の部品をクリックした：選ぶだけ（動かさない）
      const unit = withGroups([d.clickId]);
      state.sel = d.shift ? [...new Set([...d.base, ...unit])] : unit;
      selectionChanged();
      return;
    }
    renderOverlay();
    if (d.mode === 'marquee') renderInspector();
    else if (d.moved) { commit(); renderInspector(); }
  }
  el.screen.addEventListener('pointerup', endDrag);
  // ダブルクリック：グループの中に入り、1つだけ選ぶ
  el.screen.addEventListener('dblclick', (e) => {
    // ドラッグ用にポインターを捕まえているので、イベントの対象ではなく座標から部品を探す
    const node = document.elementsFromPoint(e.clientX, e.clientY).find((n) => n.classList && n.classList.contains('item'));
    const it = node && findItem(node.dataset.id);
    if (!it || !it.group) return;
    state.inner = it.group;
    state.sel = [it.id];
    selectionChanged();
  });
  el.screen.addEventListener('pointercancel', endDrag);

  // パレットから配置
  el.palette.addEventListener('dragstart', (e) => {
    const tile = e.target.closest('.tile');
    if (!tile) return;
    e.dataTransfer.setData('text/plain', 'gamen:' + tile.dataset.type);
    e.dataTransfer.effectAllowed = 'copy';
    state.dragType = tile.dataset.type;
  });
  el.palette.addEventListener('dragend', () => { state.dragType = null; el.stage.classList.remove('drop-ok'); });
  el.palette.addEventListener('click', (e) => {
    const tile = e.target.closest('.tile');
    if (!tile) return;
    const def = UI.get(tile.dataset.type);
    const c = visibleCenter();
    addItem(def.type, c.x - def.size.w / 2, c.y - def.size.h / 2);
  });
  el.stage.addEventListener('dragover', (e) => {
    if (!state.dragType) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    el.stage.classList.add('drop-ok');
  });
  el.stage.addEventListener('dragleave', (e) => { if (e.target === el.stage) el.stage.classList.remove('drop-ok'); });
  el.stage.addEventListener('drop', (e) => {
    el.stage.classList.remove('drop-ok');
    const raw = e.dataTransfer.getData('text/plain') || '';
    const type = raw.startsWith('gamen:') ? raw.slice(6) : state.dragType;
    if (!type || !UI.get(type)) return;
    e.preventDefault();
    const def = UI.get(type);
    const pt = screenPoint(e);
    addItem(type, pt.x - Math.min(def.size.w, 200) / 2, pt.y - def.size.h / 2);
  });

  el.stage.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    setZoom(state.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1), { x: e.clientX, y: e.clientY });
  }, { passive: false });

  // ---------------------------------------------------------------- キーボード
  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === 's') { e.preventDefault(); saveJSON(); return; }
    if (typing) return;
    if (mod && k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
    if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); redo(); return; }
    if (mod && k === 'a') { e.preventDefault(); state.sel = page().items.filter((i) => !i.locked).map((i) => i.id); selectionChanged(); return; }
    if (mod && e.shiftKey && k === 'c') { e.preventDefault(); copyFormat(); return; }
    if (mod && e.shiftKey && k === 'v') { e.preventDefault(); pasteFormat(); return; }
    if (mod && e.shiftKey && k === 'l') { e.preventDefault(); toggleLock(); return; }
    if (mod && k === 'c' && state.sel.length) { state.clipboard = clone(selItems()); toast(`${state.clipboard.length} 個コピーしました`); return; }
    if (mod && k === 'x' && state.sel.length) { state.clipboard = clone(selItems().filter((i) => !i.locked)); deleteSel(); return; }
    if (mod && k === 'v' && state.clipboard) { e.preventDefault(); pasteItems(state.clipboard, GRID * 2); state.clipboard = clone(selItems()); return; }
    if (mod && k === 'd' && state.sel.length) { e.preventDefault(); pasteItems(selItems(), GRID * 2); return; }
    if ((k === 'delete' || k === 'backspace') && state.sel.length) { e.preventDefault(); deleteSel(); return; }
    if (mod && k === 'g') { e.preventDefault(); if (e.shiftKey) ungroupSel(); else groupSel(); return; }
    if (k === 'escape') {
      if (state.inner) { const g = state.inner; state.inner = null; state.sel = page().items.filter((i) => i.group === g).map((i) => i.id); }
      else state.sel = [];
      selectionChanged();
      return;
    }
    const step = e.shiftKey ? GRID : 1;
    const arrows = { arrowleft: [-step, 0], arrowright: [step, 0], arrowup: [0, -step], arrowdown: [0, step] };
    if (arrows[k] && state.sel.length) { e.preventDefault(); nudge(...arrows[k]); }
  });

  // ---------------------------------------------------------------- ボタン類
  el.inspector.addEventListener('input', (e) => onInspectorInput(e, e.target.type === 'checkbox' || e.target.tagName === 'SELECT'));
  el.inspector.addEventListener('change', (e) => onInspectorInput(e, true));
  el.inspector.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.act === 'delete') deleteSel();
    if (b.dataset.act === 'duplicate') pasteItems(selItems(), GRID * 2);
    if (b.dataset.act === 'front') reorder(true);
    if (b.dataset.act === 'back') reorder(false);
    if (b.dataset.act === 'group') groupSel();
    if (b.dataset.act === 'ungroup') ungroupSel();
    if (b.dataset.act === 'lock') toggleLock();
    if (b.dataset.act === 'copyfmt') copyFormat();
    if (b.dataset.act === 'pastefmt') pasteFormat();
    if (b.dataset.page === 'unlockall') unlockAll();
    if (b.dataset.palKey) {
      // パレットの色を部品に使う（パレットとつながる）
      const slot = Number(b.dataset.slot);
      editTargets().forEach((i) => { if (UI.get(i.type).props.some((p) => p.key === b.dataset.palKey)) { setRef(i, b.dataset.palKey, slot); renderItem(i, true); } });
      commit(); renderInspector();
    }
    if (b.dataset.addpal) {
      const i = editTargets()[0];
      const slot = i && addPaletteColor(i.props[b.dataset.addpal]);
      if (slot) { setRef(i, b.dataset.addpal, slot); paletteChanged(true); toast(`パレット${slot}に追加しました`); }
    }
    if (b.dataset.palAdd) { if (addPaletteColor()) paletteChanged(true); }
    if (b.dataset.palDel) removePaletteColor(Number(b.dataset.palDel));
    if (b.dataset.align) align(b.dataset.align);
    if (b.dataset.page === 'dup') addPage(page());
    if (b.dataset.page === 'del') deletePage();
    if (b.dataset.themeColor) setTheme(b.dataset.themeColor, true);
    if (b.dataset.reset) {
      editTargets().forEach((i) => {
        const p = UI.get(i.type).props.find((x) => x.key === b.dataset.reset);
        if (p) { setRef(i, p.key, 0); setProp(i, p.key, p.default || ''); }
      });
      commit(); renderInspector();
    }
  });

  el.inspector.addEventListener('toggle', (e) => {
    const sec = e.target.dataset && e.target.dataset.sec;
    if (!sec) return;
    if (e.target.open) state.openSections.add(sec); else state.openSections.delete(sec);
  }, true);

  el.pages.addEventListener('click', (e) => {
    const t = e.target.closest('.page-tab');
    if (t) gotoPage(Number(t.dataset.index));
  });
  $('#btnAddPage').addEventListener('click', () => addPage(null));
  $('#btnUndo').addEventListener('click', undo);
  $('#btnRedo').addEventListener('click', redo);
  $('#btnZoomIn').addEventListener('click', () => setZoom(state.zoom * 1.2));
  $('#btnZoomOut').addEventListener('click', () => setZoom(state.zoom / 1.2));
  $('#btnZoomFit').addEventListener('click', zoomFit);
  $('#optSnap').addEventListener('change', (e) => { state.snap = e.target.checked; });
  $('#optGuides').addEventListener('change', (e) => { state.guides = e.target.checked; });
  $('#optGrid').addEventListener('change', (e) => { state.grid = e.target.checked; el.screen.classList.toggle('show-grid', state.grid); });
  $('#btnNew').addEventListener('click', () => {
    if (!window.confirm('新しい資料を作ります。今の内容は消えます（必要なら先に「保存」してください）。')) return;
    setDoc({ title: '新しい画面イメージ', size: state.doc.size, theme: clone(state.doc.theme), pages: [{ name: '画面1', items: [] }] }, 0);
  });
  $('#btnOpen').addEventListener('click', () => $('#fileOpen').click());
  $('#fileOpen').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) openJSON(f); e.target.value = ''; });
  $('#btnSave').addEventListener('click', saveJSON);
  $('#btnPng').addEventListener('click', exportPNG);
  $('#btnCopyImg').addEventListener('click', copyImage);
  $('#btnPptx').addEventListener('click', exportPPTX);
  el.search.addEventListener('input', renderPalette);
  el.title.addEventListener('input', () => { state.doc.title = el.title.value; });
  el.title.addEventListener('change', () => { state.doc.title = el.title.value.trim() || '画面イメージ'; commit(); });
  
  // ---------------------------------------------------------------- 起動
  const stored = loadStored();
  renderPalette();
  if (stored) setDoc(stored.doc, stored.page);
  else setDoc(window.GamenSample(), 0);

  // 拡張やテストから触れるように公開しておく
  window.GamenEditor = {
    state, setDoc, exportPPTX, pageSVG, addItem, gotoPage, buildPptx: () => window.GamenPptx.build(state.doc),
    select: (ids) => { state.sel = ids; selectionChanged(); }, copyFormat, pasteFormat, toggleLock,
  };
})();
