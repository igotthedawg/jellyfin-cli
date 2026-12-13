const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { pixelSize, playerArgs, terminalOutput } = require('./playback');

test('terminal detection, pixel query and playback flags', async () => {
  assert.equal(terminalOutput({ TERM_PROGRAM: 'ghostty' }), 'kitty');
  assert.equal(terminalOutput({ TERM: 'xterm-kitty', TMUX: 'yes' }), 'tct');
  const input = Object.assign(new EventEmitter(), {
    isTTY: true, isRaw: false, pause() {}, setRawMode(raw) { this.isRaw = raw; },
  });
  const size = await pixelSize(input, { isTTY: true, write(query) {
    assert.equal(query, '\x1b[14t');
    // Split the reply to simulate a terminal response arriving in multiple reads.
    input.emit('data', '\x1b[4;1080;');
    input.emit('data', '1920t');
  } });
  assert.equal(size, '1920x1080');
  assert.equal(input.isRaw, false);
  const video = { MediaType: 'Video', UserData: { PlaybackPositionTicks: 120000000 } };
  const fit = { vo: 'kitty', fit: true };
  const fitted = await playerArgs(video, fit, async () => size);
  assert.ok(fitted.includes('--vo-kitty-width=1920'));
  assert.ok(fitted.includes('--vo-kitty-height=1080'));
  assert.ok(fitted.includes('--keepaspect=yes'));
  assert.equal(fitted.includes('--script=' + join(__dirname, 'fullscreen.lua')),
    Boolean(process.env.WAYLAND_DISPLAY || process.env.DISPLAY));
  const fallback = await playerArgs(video, fit, async () => undefined);
  assert.ok(fallback.includes('--vo=kitty'));
  assert.ok(!fallback.some(arg => arg.startsWith('--vo-kitty-width')));
  const args = await playerArgs(video, { vo: 'kitty', size });
  for (const arg of ['--vo-kitty-width=1920', '--vo-kitty-height=1080', '--start=12', '--really-quiet']) {
    assert.ok(args.includes(arg));
  }
  assert.ok(!(await playerArgs(video, { restart: true })).includes('--start=12'));
  await assert.rejects(playerArgs(video, { vo: 'tct', 'max-quality': true }), /pixel|kitty/);
  await assert.rejects(playerArgs(video, { vo: 'sixel', size: '0x600' }), /WIDTH/);
});

test('CLI session, requests and authenticated mpv playback', t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'jf-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'jellyfin-cli/session.json');
  // Preload a fetch stub in each CLI process and log requests to stderr for assertions.
  const fixture = join(dir, 'server.cjs');
  fs.writeFileSync(fixture, `
    const assert = require('node:assert/strict');
    global.fetch = async (url, options) => {
      assert.equal(options.redirect, 'manual');
      assert.ok(url.startsWith('https://example.org/jf/'));
      const path = new URL(url).pathname;
      console.error(options.method, url);
      if (path === '/jf/Users/AuthenticateByName') {
        if (JSON.parse(options.body).Pw === 'wrong') return new Response(null, { status: 401 });
        assert.deepEqual(JSON.parse(options.body), { Username: 'me', Pw: 'pw' });
        return Response.json({ User: { Id: 'u' }, AccessToken: 'secret' });
      }
      assert.match(options.headers.Authorization, /Token="secret"/);
      const item = { Name: 'Song', Id: 'abc', MediaType: 'Audio' };
      if (path === '/jf/Users/u/Items/vid') return Response.json({ Id: 'vid', MediaType: 'Video' });
      if (path === '/jf/Users/u/Items/abc') return Response.json(item);
      if (options.method !== 'GET') return new Response(null, { status: 204 });
      return Response.json({ Items: [item] });
    };
  `);
  // Read the private config with real mpv, using a local silent audio source.
  fs.writeFileSync(join(dir, 'mpv'), `#!/bin/sh
echo "$@"
exec "$REAL_MPV" "$1" --ao=null --vo=null --frames=1 '--term-playing-msg=\${http-header-fields}' av://lavfi:anullsrc
`, { mode: 0o700 });
  const env = { ...process.env, XDG_CONFIG_HOME: dir, PATH: dir + ':' + process.env.PATH,
    REAL_MPV: process.env.PATH.split(":").map(path => join(path, "mpv")).find(path => fs.existsSync(path)) };
  // Keep the login fixture independent of the developer's real credentials.
  for (const file of ['jellyfin.js', 'playback.js', 'fullscreen.lua']) {
    fs.copyFileSync(join(__dirname, file), join(dir, file));
  }
  fs.writeFileSync(join(dir, '.env'), `JELLYFIN_SERVER=https://example.org/jf/
JELLYFIN_USERNAME=me
JELLYFIN_PASSWORD='pw'
`, { mode: 0o600 });
  function run(...args) {
    fs.writeFileSync(join(dir, "input"), "pw\n");
    const stdio = ["input", "output", "errors"].map((name, i) => fs.openSync(join(dir, name), i ? "w" : "r"));
    const result = spawnSync(process.execPath, ['--require', fixture, join(dir, 'jellyfin.js'), ...args],
      { env, stdio, timeout: 10000 });
    stdio.forEach(fd => fs.closeSync(fd));
    assert.ifError(result.error);
    result.stdout = fs.readFileSync(join(dir, "output"), "utf8");
    result.stderr = fs.readFileSync(join(dir, "errors"), "utf8");
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result;
  }
  run('login', 'https://example.org/jf/', 'me', '--password-stdin');
  run('login');
  assert.equal(fs.statSync(config).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(config)).token, 'secret');
  assert.match(run('ls').stdout, /Song/);
  assert.match(run('ls', 'abc').stderr, /parentId=abc/);
  // Exercise the browser's actual request builder without requiring a TTY.
  fs.writeFileSync(join(dir, 'browser.js'), `
    exports.browse = async api => {
      await api.scan(undefined, 500, 0);
      await api.scan('tv', 500, 500);
    };
  `);
  const envPath = join(dir, '.env');
  const credentials = fs.readFileSync(envPath, 'utf8');
  fs.unlinkSync(envPath);
  assert.throws(() => run('browse'), /Copy .env.example/);
  for (const key of ['JELLYFIN_SERVER', 'JELLYFIN_USERNAME', 'JELLYFIN_PASSWORD']) {
    fs.writeFileSync(envPath, credentials.replace(new RegExp(key + '=.*'), key + "='  '"));
    assert.throws(() => run('browse'), new RegExp('Fill in ' + key));
  }
  fs.writeFileSync(envPath, credentials);
  const saved = fs.readFileSync(config, 'utf8');
  fs.writeFileSync(envPath, credentials.replace("'pw'", "'wrong'"));
  assert.throws(() => run('browse'), /HTTP 401/);
  fs.writeFileSync(envPath, credentials);
  const requests = run('browse').stderr.trim().split('\n');
  assert.match(requests.shift(), /^POST .*AuthenticateByName/);
  assert.match(requests.pop(), /^POST .*Sessions\/Logout/);
  assert.equal(fs.readFileSync(config, 'utf8'), saved);
  const [root, folder] = requests.map(line =>
    new URL(line.slice(4)).searchParams);
  assert.equal(root.get('recursive'), 'true');
  assert.equal(root.has('parentId'), false);
  assert.equal(root.get('excludeItemTypes'), 'Season,Episode');
  assert.equal(folder.get('recursive'), 'true');
  assert.equal(folder.get('parentId'), 'tv');
  assert.equal(folder.get('startIndex'), '500');
  assert.equal(folder.has('excludeItemTypes'), false);
  assert.match(run('search', 'a & b').stderr, /searchTerm=a\+%26\+b/);
  assert.equal(JSON.parse(run('resume', '--json').stdout)[0].Id, 'abc');
  assert.equal(JSON.parse(run('info', 'abc').stdout).Name, 'Song');
  const output = run('play', 'abc').stdout;
  assert.match(output, /Token="secret"/);
  // The wrapper prints arguments first. Only the later output from mpv should contain the token.
  assert.doesNotMatch(output.split('\n')[0], /secret/);
  assert.match(output, /Audio\/abc\/stream\?static=true/);
  const video = run("play", "vid", "--vo", "kitty", "--size", "1920x1080").stdout;
  assert.ok(video.includes("/Videos/vid/stream?static=true"));
  assert.ok(video.includes("--vo-kitty-width=1920"));
  assert.match(run('watched', 'abc').stderr, /POST .*PlayedItems\/abc/);
  assert.match(run('unwatched', 'abc').stderr, /DELETE .*PlayedItems\/abc/);
  run('logout');
  assert.equal(fs.existsSync(config), false);
  assert.match(run('browse').stderr, /^POST .*AuthenticateByName/);
  assert.equal(fs.existsSync(config), false);
});

test('browser navigates pages, restores selection after playback and recovers from errors', async () => {
  const { browse } = require('./browser');
  const input = Object.assign(new EventEmitter(), {
    isTTY: true, isRaw: false, pause() {}, resume() {}, setRawMode(raw) { this.isRaw = raw; },
  });
  let frame;
  const output = Object.assign(new EventEmitter(), {
    isTTY: true, rows: 9, columns: 80, write(value) { frame = value; },
  });
  const played = [];
  const done = browse({
    clean: s => s, titleFor: item => item.Name,
    async list(id, limit, offset) {
      if (!id) return { Items: [{ Id: 'a', Name: 'Music', Type: 'CollectionFolder' }, { Id: 'b', Name: 'TV' }] };
      if (id === 'a') throw Error('Unavailable');
      return { TotalRecordCount: 51, Items: Array.from({ length: Math.min(limit, 51 - offset) },
        (_, i) => ({ Id: String(offset + i), Name: 'Episode ' + (offset + i), Type: 'Episode' })) };
    },
    async scan(parent, limit, offset) {
      assert.equal(parent, undefined);
      return { TotalRecordCount: 2, Items: offset
        ? [{ Id: 'best', Name: 'Quiet' }]
        : [{ Id: 'other', Name: 'Quest for hidden treasure' }] };
    },
    async details(id) { return { Id: id }; },
    async play(item) { assert.equal(input.isRaw, false); played.push(item.Id); },
  }, input, output);
  async function press(bytes) {
    if (bytes) input.emit('data', Buffer.from(bytes));
    await new Promise(resolve => setImmediate(resolve));
  }
  try {
    await press();
    assert.match(frame, /Libraries/);
    assert.match(frame, /\x1b\[7m › Music\x1b\[0m/);
    assert.equal(frame.split('\x1b[7m').length, 2);
    await press('\r');
    assert.match(frame, /Unavailable/);
    await press('\x1b[B');
    await press('\r');
    assert.match(frame, /Libraries \/ TV/);
    await press('\x1b[6~');
    assert.match(frame, /51 \/ 51/);
    await press('\r');
    assert.deepEqual(played, ['50']);
    assert.equal(input.isRaw, true);
    await press('k');
    assert.match(frame, /50 \/ 51/);
    await press('\x1b[D');
    assert.match(frame, /JELLYFIN   2/);
    await press('/Qit');
    assert.match(frame, /Quiet/);
    assert.match(frame, /1 \/ 2/);
    await press('z');
    assert.match(frame, /No matches/);
    await press('\x7f');
    await press('\r');
    assert.deepEqual(played, ['50', 'best']);
    input.emit('keypress', '\x1b', { name: 'escape' });
    assert.match(frame, /JELLYFIN   2/);
  } finally {
    await press('\x03');
    await done;
  }
  assert.equal(input.isRaw, false);
  assert.ok(frame.includes('\x1b[?1049l'));
});

test('preview follows selection and hides in narrow terminals', async () => {
  const { browse } = require('./browser');
  const input = Object.assign(new EventEmitter(), {
    isTTY: true, pause() {}, resume() {}, setRawMode() {},
  });
  let frame;
  const output = Object.assign(new EventEmitter(), {
    isTTY: true, rows: 24, columns: 100, write(value) { frame = value; },
  });
  const requested = [];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const done = browse({
    clean: s => s, titleFor: item => item.Name,
    async list() { return { Items: [{ Id: 'a', Name: 'A' }, { Id: 'b', Name: 'B' }] }; },
    async details(id) {
      requested.push(id);
      return { Id: id, Name: 'B', ProductionYear: 2021, RunTimeTicks: 66000000000,
        Genres: ['Drama', 'Comedy', 'Mystery'], Overview: 'Spoiler' };
    },
    async cover(id) { requested.push(id); return png; },
  }, input, output);
  try {
    await new Promise(resolve => setImmediate(resolve));
    input.emit('data', Buffer.from('j'));
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.deepEqual(requested, ['b', 'b']);
    assert.match(frame, /2021 · 1h 50m/);
    assert.match(frame, /Drama · Comedy/);
    assert.doesNotMatch(frame, /Mystery|Spoiler/);
    if (terminalOutput() === 'kitty') assert.match(frame, /Ga=T,f=100/);
    output.columns = 50;
    output.emit('resize');
    assert.doesNotMatch(frame, /Drama/);
  } finally {
    input.emit('data', Buffer.from('q'));
    await done;
  }
});
