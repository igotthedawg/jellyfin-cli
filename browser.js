const { metadata, artwork, clearArt } = require('./preview');
const { emitKeypressEvents } = require('node:readline');

const pageSize = 50;
const reset = '\x1b[0m';

function isFolder(item) {
  return item.IsFolder ?? ['CollectionFolder', 'UserView', 'Folder', 'Series', 'Season',
    'MusicArtist', 'MusicAlbum', 'BoxSet', 'Playlist'].includes(item.Type);
}

// Prefer contiguous matches, then shorter gaps and earlier starts.
function fuzzyScore(title, query) {
  if (!query) return 0;
  const exact = title.indexOf(query);
  if (exact >= 0) return exact / (title.length + 1);
  let pos = 0;
  let gaps = 0;
  for (const char of query) {
    const found = title.indexOf(char, pos);
    if (found < 0) return Infinity;
    if (pos) gaps += found - pos;
    pos = found + char.length;
  }
  return 1 + gaps + pos / (title.length + 1);
}

async function browse(api, input = process.stdin, output = process.stdout) {
  if (!input.isTTY || !output.isTTY) throw Error('jellyfin browse requires an interactive terminal.');
  const controller = new AbortController();
  const { signal } = controller;
  const history = [];
  let view = { name: 'Libraries', items: [], index: 0, offset: 0 };
  let busy = false;
  let message = '';
  const raw = input.isRaw;

  function filter(target) {
    const query = target.query.toLowerCase().trim();
    const matches = [];
    for (const { item, title } of target.catalog) {
      const score = fuzzyScore(title, query);
      if (Number.isFinite(score)) matches.push({ item, score });
    }
    matches.sort((a, b) => a.score - b.score);
    target.items = matches.map(match => match.item);
    target.total = matches.length;
  }

  async function scan(target) {
    const batch = 500;
    const scanSignal = AbortSignal.any([signal, target.cancel.signal]);
    try {
      while (!scanSignal.aborted) {
        const result = await api.scan(target.id, batch, target.catalog.length, scanSignal);
        if (scanSignal.aborted) return;
        const selected = target.items[target.index];
        for (const item of result.Items) {
          target.catalog.push({ item, title: api.titleFor(item).toLowerCase() });
        }
        filter(target);
        if (target.moved) target.index = Math.max(0, target.items.indexOf(selected));
        if (!result.Items.length || (result.TotalRecordCount == null
          ? result.Items.length < batch : target.catalog.length >= result.TotalRecordCount)) break;
        if (view === target && !busy) draw();
      }
    } catch (error) {
      target.error = error.message;
    } finally {
      target.loading = false;
      if (!scanSignal.aborted && view === target && !busy) draw();
    }
  }

  let preview;
  let showingArt = false;
  let active = false;
  function select(item, width, height) {
    if (preview && preview.item === item && preview.width === width && preview.height === height) return;
    preview?.cancel.abort();
    preview = undefined;
    if (!item) return;
    const current = preview = { item, width, height, cancel: new AbortController() };
    const pending = AbortSignal.any([signal, current.cancel.signal]);
    const timer = setTimeout(async () => {
      try {
        current.details = await api.details(item.Id, pending);
      } catch {
        current.details = item;
      }
      if (pending.aborted) return;
      draw();
      const info = current.details;
      const id = info.Type === 'Episode' && info.SeriesId || info.AlbumId || info.Id;
      try {
        const png = await api.cover(id, pending);
        if (pending.aborted) return;
        current.art = await artwork(png, width, height - 5, pending);
        if (!pending.aborted) draw();
      } catch {
        // Missing artwork should leave the metadata visible.
      }
    }, 150);
    pending.addEventListener('abort', () => clearTimeout(timer), { once: true });
  }

  function draw() {
    if (!active || signal.aborted) return;
    const height = output.rows || 24;
    const width = output.columns || 80;
    const selected = view.items[view.index];
    const side = selected && !busy && width >= 68 && height >= 15 ? Math.min(40, Math.floor(width * 0.38)) : 0;
    select(side ? selected : undefined, side, height - 4);
    let limit = width;
    const lines = [];
    function line(text, style = '') {
      // Disable wrapping on the alternate screen so wide glyphs stay on their row.
      const chars = Array.from(api.clean(text));
      const value = chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : chars.join('');
      lines.push(style + value + reset);
    }
    const { items, index, offset, total } = view;
    const count = items.length ? offset + index + 1 : 0;
    line(' JELLYFIN   ' + count + (total == null ? '' : ' / ' + total), '\x1b[1;96m');
    const path = [...history, view].map(v => v.name);
    while (path.length > 1 && path.join(' / ').length > width - 2) path.shift();
    line(' ' + path.join(' / '), '\x1b[1m');
    if (side) limit -= side + 3;
    const rows = Math.max(1, height - 4);
    const start = Math.max(0, Math.min(index - Math.floor(rows / 2), items.length - rows));
    for (let i = start; i < start + rows; i++) {
      const item = items[i];
      if (!item) {
        line(!items.length && !i && !busy && !view.loading ? (view.catalog ? '  No matches' : '  Empty folder') : '');
        continue;
      }
      const prefix = isFolder(item) || (!view.id && !view.catalog) ? ' › ' : '   ';
      const library = item.Type === 'CollectionFolder' || item.Type === 'UserView';
      const type = !library && limit >= 60 ? (item.Type || '').padEnd(16) : '';
      line(prefix + (library ? item.Name : type + api.titleFor(item)), i === index ? '\x1b[7m' : '');
    }
    limit = width;
    if (view.catalog) {
      line((view.loading ? ' Searching… ' : ' ') + '/ ' + view.query + '▏', '\x1b[36m');
      line(busy ? ' Loading…' : message || view.error || ' ↑↓ move   Enter open/play   Esc cancel', '\x1b[1m');
    } else {
      line(busy ? ' Loading…' : message || ' / fuzzy search   PgUp/PgDn pages   r refresh', message && !busy ? '\x1b[93m' : '\x1b[36m');
      line(' ↑↓ move   Enter open/play   ← back   q quit', '\x1b[1m');
    }
    let frame = (showingArt ? clearArt : '') + '\x1b[H\x1b[2J' + lines.slice(0, height).join('\r\n');
    showingArt = false;
    if (preview) {
      const { art, details, item } = preview;
      const left = width - side + 1;
      const at = (row, col) => `\x1b[${row};${col}H`;
      for (let row = 3; row <= height - 2; row++) {
        frame += at(row, left - 2) + '\x1b[2m│' + reset + '\x1b[K';
      }
      if (art) {
        const col = left + Math.floor((side - art.cols) / 2);
        if (art.text) {
          frame += at(3, col) + art.text;
          showingArt = true;
        } else {
          art.lines.forEach((value, i) => { frame += at(3 + i, col) + value; });
        }
      }
      const top = art ? 4 + art.rows : 3;
      limit = side;
      metadata(details || item).forEach((value, i) => {
        line(value, i ? '' : '\x1b[1m');
        frame += at(top + i, left) + lines.pop();
      });
    }
    output.write(frame);
  }

  async function load(target, offset, index, push = false) {
    const result = await api.list(target.id, pageSize, offset, signal);
    if (signal.aborted) return;
    if (offset && !result.Items.length) {
      message = ' Last page';
      return;
    }
    if (push) history.push(view);
    view = { name: target.name, id: target.id, offset, items: result.Items,
      total: result.TotalRecordCount, index: Math.max(0, Math.min(index, result.Items.length - 1)) };
  }

  function enter() {
    active = true;
    output.write('\x1b[?1049h\x1b[?25l\x1b[?7l');
    input.setRawMode(true);
    input.resume();
  }

  function leave() {
    active = false;
    input.pause();
    input.setRawMode(raw);
    if (showingArt) output.write(clearArt);
    showingArt = false;
    output.write(reset + '\x1b[?7h\x1b[?25h\x1b[?1049l');
  }

  async function open(item) {
    if ((!view.id && !view.catalog) || isFolder(item)) {
      return load({ id: item.Id, name: item.Name }, 0, 0, true);
    }
    const details = await api.details(item.Id, signal);
    if (signal.aborted) return;
    if (isFolder(details)) return load({ id: item.Id, name: item.Name }, 0, 0, true);
    leave();
    try {
      const code = await api.play(details);
      if (code) message = ' Playback stopped (exit ' + code + ')';
    } finally {
      if (!signal.aborted) enter();
    }
  }

  function quit() {
    controller.abort();
  }

  async function keypress(char, key) {
    if (!active) return;
    const name = key.name;
    if ((!view.catalog && name === 'q') || (key.ctrl && name === 'c')) return quit();
    if (busy || signal.aborted) return;
    message = '';
    const { index, offset, items, total } = view;
    const next = offset + items.length;
    try {
      let task;
      if (view.catalog) {
        if (name === 'escape') {
          view.cancel.abort();
          view = history.pop();
        } else if (name === 'return' && items[index]) {
          task = open(items[index]);
        } else if (['up', 'down', 'pageup', 'pagedown'].includes(name)) {
          const step = name.startsWith('page') ? pageSize : 1;
          view.moved = true;
          view.index = Math.max(0, Math.min(items.length - 1, index + (name.endsWith('up') ? -step : step)));
        } else if (name === 'backspace' || (char && !key.ctrl && !key.meta && !/\p{Cc}/u.test(char))) {
          view.query = name === 'backspace' ? Array.from(view.query).slice(0, -1).join('') : view.query + char;
          view.index = 0;
          view.moved = false;
          filter(view);
        }
      } else if (char === '/') {
        history.push(view);
        view = { id: view.id, name: 'Search', items: [], index: 0, offset: 0,
          catalog: [], query: '', loading: true, cancel: new AbortController() };
        void scan(view);
      } else if (['backspace', 'left', 'escape', 'h'].includes(name)) {
        view = history.pop() || view;
      } else if (name === 'r') {
        task = load(view, offset, index);
      } else if (['return', 'right', 'l'].includes(name) && items[index]) {
        task = open(items[index]);
      } else if (['down', 'j', 'pagedown'].includes(name)) {
        if (index + 1 < items.length && name !== 'pagedown') view.index++;
        else if (total != null ? next < total : items.length === pageSize) task = load(view, next, 0);
        else view.index = Math.max(0, items.length - 1);
      } else if (['up', 'k', 'pageup'].includes(name)) {
        if (index && name !== 'pageup') view.index--;
        else if (offset) task = load(view, Math.max(0, offset - pageSize), pageSize - 1);
        else view.index = 0;
      }
      if (task) {
        busy = true;
        draw();
        await task;
      }
    } catch (error) {
      message = ' ' + error.message;
    } finally {
      busy = false;
      draw();
    }
  }

  emitKeypressEvents(input);
  try {
    enter();
    input.on('keypress', keypress);
    output.on('resize', draw);
    process.on('SIGTERM', quit);
    process.on('SIGINT', quit);
    const done = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    keypress(null, { name: 'r' });
    await done;
  } finally {
    input.off('keypress', keypress);
    output.off('resize', draw);
    process.off('SIGTERM', quit);
    process.off('SIGINT', quit);
    leave();
  }
}

module.exports = { browse };
