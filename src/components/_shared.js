/*
 * 部品どうしで共通に使う描画パーツ。
 * 新しい部品を作るときも、ここの関数を使うと見た目を揃えやすい。
 */
(function () {
  'use strict';

  // ラベルの書式（旧データにない項目は、以前と同じ見た目になる値を使う）
  function labelStyle(p, ctx, top) {
    const size = Number(p.labelSize) > 0 ? Number(p.labelSize) : (top ? 13 : 14);
    return {
      size, bold: p.labelBold !== false, italic: !!p.labelItalic, underline: !!p.labelUnderline, strike: !!p.labelStrike,
      color: p.labelColor || ctx.C.ink,
    };
  }

  // ラベル付き入力欄の外枠。{ prims, box } を返し、box は入力欄部分の位置。
  // opt.labelTop … テキストエリアのように縦に長い部品で、ラベルを1行目の高さに合わせる
  function field(p, w, h, ctx, opt) {
    const C = ctx.C;
    const out = [];
    const label = p.labelPos === 'none' ? '' : String(p.label || '');
    const top = p.labelPos === 'top';
    const align = p.labelAlign || 'left';
    const va = p.labelValign || 'auto';
    let box;
    let badge = null;
    if (label && top) {
      const st = labelStyle(p, ctx, true);
      const lh = Math.max(22, Math.ceil(st.size * 1.35) + 4);
      const tw = Math.min(ctx.measure(label, st.size, st.bold, st.italic), w);
      const textW = p.required && align === 'right' ? w - 40 : w;
      out.push({ t: 'text', x: 0, y: 0, w: textW, h: lh, text: label, ...st, align, valign: 'top', fit: 'ellipsis' });
      if (p.required) {
        const start = align === 'center' ? (w - tw) / 2 : 0;
        const bx = align === 'right' ? w - 32 : Math.min(start + tw, w - 40) + 8;
        badge = { x: bx, y: Math.max(2, (st.size * 1.35) / 2 - 9) };
      }
      box = { x: 0, y: lh + 4, w, h: h - lh - 4 };
    } else if (label && Number(p.labelWidth) > 0) {
      const st = labelStyle(p, ctx, false);
      const lw = Number(p.labelWidth);
      // ラベルを置く高さと縦位置。auto は以前と同じ（テキストエリアは1行目、それ以外は中央）
      let lhh = opt && opt.labelTop ? 38 : h, lva = 'middle';
      if (va === 'top' || va === 'bottom') { lhh = h; lva = va; }
      else if (va === 'middle') { lhh = h; }
      // 必須マークはラベル欄の右端に揃えて置く（ラベルが長くても入力欄に重ならない）
      out.push({ t: 'text', x: 0, y: 0, w: lw - 12 - (p.required ? 40 : 0), h: lhh, text: label, ...st, align, valign: lva, fit: 'wrap' });
      if (p.required) {
        const line = st.size * 1.35;
        const cy = lva === 'top' ? line / 2 : lva === 'bottom' ? h - line / 2 : lhh / 2;
        badge = { x: lw - 12 - 32, y: cy - 9 };
      }
      box = { x: lw, y: 0, w: w - lw, h };
    } else {
      box = { x: 0, y: 0, w, h };
    }
    if (badge) {
      out.push({ t: 'rect', x: badge.x, y: badge.y, w: 32, h: 18, r: 3, fill: C.danger });
      out.push({ t: 'text', x: badge.x, y: badge.y, w: 32, h: 18, text: '必須', size: 11, bold: true, color: '#FFFFFF', align: 'center' });
    }
    out.push({ t: 'rect', ...box, r: 4, fill: p.disabled ? C.soft : C.paper, stroke: C.line });
    return { prims: out, box };
  }

  // 入力欄の中の文字（値があれば値、なければ薄いプレースホルダー）
  function fieldText(p, box, ctx, rightPad, valign) {
    const has = p.value != null && String(p.value) !== '';
    return {
      t: 'text', x: box.x + 12, y: box.y + (valign === 'top' ? 10 : 0), w: box.w - 24 - (rightPad || 0),
      h: valign === 'top' ? box.h - 20 : box.h, valign: valign || 'middle',
      text: has ? p.value : (p.placeholder || ''), size: 14, color: has ? ctx.C.ink : ctx.C.faint, fit: valign === 'top' ? 'wrap' : 'ellipsis',
    };
  }

  // チェックボックス・ラジオの並び
  function choices(p, w, h, ctx, mark) {
    const C = ctx.C;
    const opts = ctx.list(p.options);
    const out = [];
    const vertical = p.direction === 'vertical';
    let x = 0, y = 0;
    const rowH = vertical ? Math.max(24, Math.min(36, h / Math.max(1, opts.length))) : h;
    opts.forEach((o, i) => {
      const cy = vertical ? y + rowH / 2 : h / 2;
      out.push(...mark(x, cy - 9, i));
      const tw = ctx.measure(o, 14, false);
      out.push({ t: 'text', x: x + 26, y: cy - 12, w: tw + 4, h: 24, text: o, size: 14, color: C.ink });
      if (vertical) y += rowH; else x += 26 + tw + 28;
    });
    return out;
  }

  window.GamenParts = { field, fieldText, choices, labelStyle };
})();
