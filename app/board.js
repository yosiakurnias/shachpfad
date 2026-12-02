// board.js — chessboard rendering + input only. No chess rules live here.
//
// API
//   const board = new Board(containerEl, { pieceUrl })
//   board.setPosition(fen, {animate})      piece placement (only the first FEN field is used);
//                                          animate:true slides moved pieces (~200 ms)
//   board.setOrientation('white'|'black'), board.getOrientation(), board.flip()
//   board.onMove(cb)                       cb({from,to,promotion}) -> boolean | Promise<boolean>
//                                          false = illegal -> pieces snap back
//   board.setDests({e2:['e3','e4'], ...})  legal destinations (entries: 'sq' or {to, capture})
//   board.setHighlights({lastMove:[from,to], check:'e1', squares:{sq:'className'}})
//   board.setArrows([{from,to,color}])
//   board.setInteractive('white'|'black'|'both'|'none')
//   board.select(sq|null), board.squareEl(sq)

const FILES = 'abcdefgh';
const DRAG_THRESHOLD = 4; // px before a press becomes a drag

const SVG_NS = 'http://www.w3.org/2000/svg';
let boardCount = 0; // makes SVG ids unique per board instance

function parsePlacement(fen) {
  const map = {};
  const rows = String(fen || '').split(' ')[0].split('/');
  if (rows.length !== 8) return map;
  rows.forEach((row, i) => {
    const rank = 8 - i;
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) { f += Number(ch); continue; }
      if (f > 7) break;
      const color = ch === ch.toUpperCase() ? 'w' : 'b';
      map[FILES[f] + rank] = { color, type: ch.toLowerCase() };
      f += 1;
    }
  });
  return map;
}

export class Board {
  constructor(container, { pieceUrl } = {}) {
    this.container = container;
    this.uid = `cb${++boardCount}`;
    this.pieceUrl = pieceUrl || ((p) => `pieces/cburnett/${p.color}${p.type.toUpperCase()}.svg`);
    this.orientation = 'white';
    this.pieces = {};
    this.dests = {};
    this.highlights = {};
    this.arrows = [];
    this.interactive = 'both';
    this.selected = null;
    this.moveCb = null;
    this.pending = false;
    this.press = null; // active pointer interaction

    this.el = document.createElement('div');
    this.el.className = 'cb-board';
    this.el.setAttribute('role', 'grid');
    this.el.setAttribute('aria-label', 'Chess board');
    this.grid = document.createElement('div');
    this.grid.className = 'cb-grid';
    this.svg = document.createElementNS(SVG_NS, 'svg');
    this.svg.setAttribute('class', 'cb-arrows');
    this.svg.setAttribute('viewBox', '0 0 8 8');
    this.svg.setAttribute('aria-hidden', 'true');
    this.el.append(this.grid, this.svg);
    container.appendChild(this.el);

    this.squares = {};
    for (let i = 0; i < 64; i++) {
      const sq = document.createElement('div');
      sq.className = 'cb-sq';
      this.grid.appendChild(sq);
    }

    this._onDown = this._onDown.bind(this);
    this._onMoveEvt = this._onMoveEvt.bind(this);
    this._onUp = this._onUp.bind(this);
    this._onCancel = this._onCancel.bind(this);
    this.el.addEventListener('pointerdown', this._onDown);
    this.el.addEventListener('pointermove', this._onMoveEvt);
    this.el.addEventListener('pointerup', this._onUp);
    this.el.addEventListener('pointercancel', this._onCancel);
    this.el.addEventListener('lostpointercapture', this._onCancel);
    // Belt and braces against scroll / zoom / context menu while handling pieces.
    this.el.addEventListener('touchstart', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });
    this.el.addEventListener('touchmove', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });
    this.el.addEventListener('contextmenu', (e) => e.preventDefault());

    this._layoutSquares();
    this._render();
  }

  // ---------- public API ----------
  setPosition(fen, { animate = false } = {}) {
    const before = this.pieces;
    this.pieces = parsePlacement(fen);
    this.pending = false;
    if (this.selected && !this.pieces[this.selected]) this.selected = null;
    this._render();
    if (animate) this._animate(before, this.pieces);
  }

  /** Slide pieces that moved between two placements (handles castling, en passant, undo). */
  _animate(before, after) {
    const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) return;
    const same = (a, b) => a && b && a.color === b.color && a.type === b.type;
    const vacated = Object.keys(before).filter((sq) => !same(before[sq], after[sq]));
    const arrived = Object.keys(after).filter((sq) => !same(before[sq], after[sq]));
    const used = new Set();
    for (const to of arrived) {
      const p = after[to];
      let best = null; let bestD = Infinity;
      for (const from of vacated) {
        if (used.has(from) || !same(before[from], p)) continue;
        const d = Math.hypot(FILES.indexOf(from[0]) - FILES.indexOf(to[0]), Number(from[1]) - Number(to[1]));
        if (d < bestD) { bestD = d; best = from; }
      }
      // promotion: the pawn turned into another piece on the last rank
      if (!best && /[18]$/.test(to)) {
        for (const from of vacated) {
          const b = before[from];
          if (!used.has(from) && b && b.type === 'p' && b.color === p.color && Math.abs(Number(from[1]) - Number(to[1])) === 1) { best = from; break; }
        }
      }
      if (!best) continue;
      used.add(best);
      const img = this.squares[to] && this.squares[to].querySelector('img.cb-piece');
      if (!img || typeof img.animate !== 'function') continue;
      const a = this._center(best); const b = this._center(to);
      const dx = (a.x - b.x) * 100; const dy = (a.y - b.y) * 100;
      img.style.zIndex = '5';
      const anim = img.animate(
        [{ transform: `translate(${dx}%, ${dy}%)` }, { transform: 'translate(0, 0)' }],
        { duration: 200, easing: 'cubic-bezier(.3,.7,.4,1)' },
      );
      const done = () => { img.style.zIndex = ''; };
      anim.onfinish = done; anim.oncancel = done;
    }
  }

  setOrientation(color) {
    this.orientation = color === 'black' ? 'black' : 'white';
    this._layoutSquares();
    this._render();
  }

  getOrientation() { return this.orientation; }

  flip() { this.setOrientation(this.orientation === 'white' ? 'black' : 'white'); }

  onMove(cb) { this.moveCb = cb; }

  setDests(dests) {
    this.dests = {};
    for (const [from, list] of Object.entries(dests || {})) {
      this.dests[from] = list.map((d) => (typeof d === 'string' ? { to: d } : { to: d.to, capture: !!d.capture }));
    }
    this._render();
  }

  setHighlights(h) { this.highlights = h || {}; this._render(); }

  setArrows(arrows) { this.arrows = Array.isArray(arrows) ? arrows : []; this._renderArrows(); }

  setInteractive(mode) {
    this.interactive = ['white', 'black', 'both', 'none'].includes(mode) ? mode : 'none';
    if (!this._canMove(this.selected)) this.selected = null;
    this._render();
  }

  select(sq) { this.selected = sq && this._canMove(sq) ? sq : null; this._render(); }

  squareEl(sq) { return this.squares[sq]; }

  // ---------- geometry ----------
  _layoutSquares() {
    const cells = this.grid.children;
    this.squares = {};
    for (let i = 0; i < 64; i++) {
      const row = Math.floor(i / 8);
      const col = i % 8;
      const file = this.orientation === 'white' ? col : 7 - col;
      const rank = this.orientation === 'white' ? 8 - row : row + 1;
      const name = FILES[file] + rank;
      const cell = cells[i];
      cell.dataset.square = name;
      // a1 (file 0, rank 1) is dark: odd sum = dark, "light on the right".
      cell.className = 'cb-sq ' + ((file + rank) % 2 === 1 ? 'dark' : 'light');
      cell.innerHTML = '';
      if (col === 0) {
        const r = document.createElement('span');
        r.className = 'cb-coord cb-rank';
        r.textContent = String(rank);
        cell.appendChild(r);
      }
      if (row === 7) {
        const f = document.createElement('span');
        f.className = 'cb-coord cb-file';
        f.textContent = FILES[file];
        cell.appendChild(f);
      }
      this.squares[name] = cell;
    }
  }

  _squareAt(clientX, clientY) {
    const r = this.grid.getBoundingClientRect();
    const x = clientX - r.left;
    const y = clientY - r.top;
    if (x < 0 || y < 0 || x >= r.width || y >= r.height) return null;
    const col = Math.floor((x / r.width) * 8);
    const row = Math.floor((y / r.height) * 8);
    const file = this.orientation === 'white' ? col : 7 - col;
    const rank = this.orientation === 'white' ? 8 - row : row + 1;
    return FILES[file] + rank;
  }

  _center(sq) {
    const f = FILES.indexOf(sq[0]);
    const r = Number(sq[1]);
    const col = this.orientation === 'white' ? f : 7 - f;
    const row = this.orientation === 'white' ? 8 - r : r - 1;
    return { x: col + 0.5, y: row + 0.5 };
  }

  // ---------- rendering ----------
  _render() {
    const h = this.highlights;
    const destList = (this.selected && this.dests[this.selected]) || [];
    const destMap = {};
    destList.forEach((d) => { destMap[d.to] = d; });
    const last = Array.isArray(h.lastMove) ? h.lastMove : [];
    const custom = h.squares || {};

    for (const [name, cell] of Object.entries(this.squares)) {
      const p = this.pieces[name];
      cell.classList.toggle('last-move', last.includes(name));
      cell.classList.toggle('selected', this.selected === name);
      cell.classList.toggle('check', h.check === name);
      const d = destMap[name];
      const isCapture = d && (d.capture || !!p);
      cell.classList.toggle('dest', !!d && !isCapture);
      cell.classList.toggle('dest-capture', !!d && !!isCapture);
      cell.classList.toggle('movable', !!p && this._canMove(name));
      // custom highlight classes (prefixed to avoid collisions)
      [...cell.classList].filter((c) => c.startsWith('hl-')).forEach((c) => cell.classList.remove(c));
      if (custom[name]) cell.classList.add('hl-' + custom[name]);

      let img = cell.querySelector('img.cb-piece');
      if (p) {
        const src = this.pieceUrl(p);
        if (!img) {
          img = document.createElement('img');
          img.className = 'cb-piece';
          img.draggable = false;
          img.decoding = 'async';
          cell.appendChild(img);
        }
        if (img.getAttribute('src') !== src) img.setAttribute('src', src);
        img.alt = (p.color === 'w' ? 'white ' : 'black ') + ({ p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' })[p.type];
        cell.dataset.piece = p.color + p.type;
        img.classList.toggle('dragging-src', !!(this.press && this.press.dragging && this.press.from === name));
      } else {
        if (img) img.remove();
        delete cell.dataset.piece;
      }
    }
    this._renderArrows();
  }

  _renderArrows() {
    const svg = this.svg;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    if (!this.arrows.length) return;
    const defs = document.createElementNS(SVG_NS, 'defs');
    svg.appendChild(defs);
    this.arrows.forEach((a, i) => {
      if (!a || !/^[a-h][1-8]$/.test(a.from) || !/^[a-h][1-8]$/.test(a.to) || a.from === a.to) return;
      const color = a.color || 'rgba(21, 120, 27, 0.8)';
      const id = `${this.uid}-ah-${i}`;
      const marker = document.createElementNS(SVG_NS, 'marker');
      marker.setAttribute('id', id);
      marker.setAttribute('viewBox', '0 0 4 4');
      marker.setAttribute('refX', '2');
      marker.setAttribute('refY', '2');
      marker.setAttribute('markerWidth', '4');
      marker.setAttribute('markerHeight', '4');
      marker.setAttribute('orient', 'auto');
      const head = document.createElementNS(SVG_NS, 'path');
      head.setAttribute('d', 'M0,0 L4,2 L0,4 Z');
      head.setAttribute('fill', color);
      marker.appendChild(head);
      defs.appendChild(marker);
      const s = this._center(a.from);
      const e = this._center(a.to);
      const dx = e.x - s.x; const dy = e.y - s.y;
      const len = Math.hypot(dx, dy);
      const shorten = 0.3; // leave room for the head
      const line = document.createElementNS(SVG_NS, 'line');
      line.setAttribute('x1', s.x);
      line.setAttribute('y1', s.y);
      line.setAttribute('x2', e.x - (dx / len) * shorten);
      line.setAttribute('y2', e.y - (dy / len) * shorten);
      line.setAttribute('stroke', color);
      line.setAttribute('stroke-width', '0.15');
      line.setAttribute('stroke-linecap', 'round');
      line.setAttribute('marker-end', `url(#${id})`);
      line.setAttribute('class', 'cb-arrow');
      line.dataset.from = a.from;
      line.dataset.to = a.to;
      svg.appendChild(line);
    });
  }

  // ---------- input ----------
  _canMove(sq) {
    if (!sq || this.pending) return false;
    const p = this.pieces[sq];
    if (!p || this.interactive === 'none') return false;
    if (this.interactive === 'both') return true;
    return p.color === this.interactive[0];
  }

  _isDest(from, to) {
    return !!(this.dests[from] || []).find((d) => d.to === to);
  }

  _onDown(e) {
    if (e.button !== undefined && e.button !== 0) return;
    if (this.press || this.pending) return;
    const sq = this._squareAt(e.clientX, e.clientY);
    if (!sq) return;
    e.preventDefault();

    // 1) A legal destination of the current selection always wins, even if it holds a piece we could
    //    also select (setInteractive('both') in review / analysis modes).
    if (this.selected && sq !== this.selected && this._isDest(this.selected, sq)) {
      const from = this.selected;
      this.selected = null;
      this._attempt(from, sq);
      return;
    }
    // 2) Some other square that is not a movable piece: deselect.
    if (this.selected && sq !== this.selected && !this._canMove(sq)) {
      this.selected = null;
      this._render();
      return;
    }

    if (this._canMove(sq)) {
      try { this.el.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      this.press = {
        id: e.pointerId,
        from: sq,
        startX: e.clientX,
        startY: e.clientY,
        wasSelected: this.selected === sq,
        dragging: false,
        ghost: null,
      };
      this.selected = sq;
      this._render();
      return;
    }

    if (this.selected) { this.selected = null; this._render(); }
  }

  _onMoveEvt(e) {
    const p = this.press;
    if (!p || e.pointerId !== p.id) return;
    e.preventDefault();
    if (!p.dragging) {
      if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) < DRAG_THRESHOLD) return;
      p.dragging = true;
      const cellRect = this.squares[p.from].getBoundingClientRect();
      const ghost = document.createElement('img');
      ghost.className = 'cb-ghost';
      ghost.draggable = false;
      ghost.src = this.pieceUrl(this.pieces[p.from]);
      ghost.style.width = `${cellRect.width}px`;
      ghost.style.height = `${cellRect.height}px`;
      document.body.appendChild(ghost);
      p.ghost = ghost;
      p.size = cellRect.width;
      this.el.classList.add('is-dragging');
      this._render();
    }
    p.ghost.style.transform = `translate(${e.clientX - p.size / 2}px, ${e.clientY - p.size / 2}px)`;
    const over = this._squareAt(e.clientX, e.clientY);
    for (const cell of Object.values(this.squares)) cell.classList.toggle('drag-over', cell.dataset.square === over);
  }

  _endPress() {
    const p = this.press;
    if (!p) return;
    if (p.ghost) p.ghost.remove();
    this.press = null;
    this.el.classList.remove('is-dragging');
    for (const cell of Object.values(this.squares)) cell.classList.remove('drag-over');
    try { this.el.releasePointerCapture(p.id); } catch (_) { /* ignore */ }
  }

  _onUp(e) {
    const p = this.press;
    if (!p || e.pointerId !== p.id) return;
    e.preventDefault();
    const to = this._squareAt(e.clientX, e.clientY);
    const wasDrag = p.dragging;
    this._endPress();
    if (wasDrag) {
      if (to && to !== p.from) {
        this.selected = null;
        this._attempt(p.from, to);
      } else {
        this._render(); // dropped on itself / off-board: piece returns, stays selected
      }
      return;
    }
    // Plain tap on own piece: tapping an already-selected piece deselects it.
    if (p.wasSelected && to === p.from) this.selected = null;
    this._render();
  }

  _onCancel(e) {
    const p = this.press;
    if (!p || (e.pointerId !== undefined && e.pointerId !== p.id)) return;
    if (e.type === 'lostpointercapture' && !p.dragging) return; // harmless for taps
    this._endPress();
    this._render();
  }

  async _attempt(from, to) {
    if (!this.moveCb) { this._render(); return; }
    // Show the piece on its target while the app decides (e.g. promotion picker open).
    const snapshot = { ...this.pieces };
    const moving = this.pieces[from];
    this.pieces = { ...this.pieces };
    delete this.pieces[from];
    this.pieces[to] = moving;
    this.pending = true;
    this._render();
    let ok = false;
    try {
      ok = await this.moveCb({ from, to, promotion: undefined });
    } catch (_) {
      ok = false;
    }
    if (this.pending) {
      // App did not call setPosition: restore what we had (snap back on illegal).
      this.pending = false;
      if (!ok) this.pieces = snapshot;
      this._render();
    }
  }
}
