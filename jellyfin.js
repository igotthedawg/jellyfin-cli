#!/usr/bin/env node
const fs = require('node:fs');
const { join, dirname } = require('node:path');
const { homedir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { parseArgs, parseEnv } = require('node:util');
const { createInterface } = require('node:readline/promises');
const { play } = require('./playback');

const usage = {
  login: '[SERVER USERNAME] [--password-stdin]',
  logout: '',
  browse: '',
  ls: '[ID] [--json] [--limit N] [--offset N]',
  search: 'QUERY [--json] [--limit N] [--offset N]',
  resume: '[--json] [--limit N] [--offset N]',
  info: 'ID',
  play: 'ID [--restart] [--vo kitty|sixel|tct] [--max-quality] [--size WIDTHxHEIGHT]',
  watched: 'ID',
  unwatched: 'ID',
};

function parseCommand(args) {
  const flag = { type: 'boolean' };
  const value = { type: 'string' };
  // Register only flags accepted by this command so parseArgs rejects misplaced flags.
  const options = { help: { ...flag, short: 'h' } };
  const command = args[0];
  if (command === 'login') options['password-stdin'] = flag;
  if (command === 'play') Object.assign(options, { restart: flag, vo: value, 'max-quality': flag, size: value });
  if (['ls', 'search', 'resume'].includes(command)) {
    Object.assign(options, { json: flag, limit: value, offset: value });
  }
  const { positionals, values } = parseArgs({ args, options, allowPositionals: true });
  if (values.help || !command) {
    for (const [name, syntax] of Object.entries(usage)) {
      if (!Object.hasOwn(usage, command) || command === name) console.log('jellyfin', name, syntax);
    }
    return;
  }
  if (!Object.hasOwn(usage, command)) throw Error('Unknown command. See jellyfin --help');
  const params = positionals.slice(1);
  const count = { login: 2, browse: 0, resume: 0, logout: 0 }[command] ?? 1;
  if (params.length !== count && !(['ls', 'login'].includes(command) && !params.length)) {
    throw Error('Usage: jellyfin ' + command + ' ' + usage[command]);
  }
  if (values.vo !== undefined && !['kitty', 'sixel', 'tct'].includes(values.vo)) {
    throw Error('Choose --vo kitty, sixel or tct');
  }
  if (params.length && !['login', 'search'].includes(command) && !/^[\w-]+$/.test(params[0])) {
    throw Error('Invalid item ID');
  }
  return { command, params, options: values };
}

// Login identifies the device. Later requests also include the session token.
function auth(session) {
  const header = 'MediaBrowser Client="Jellyfin CLI", Device="Terminal", DeviceId="' +
    session.device + '", Version="1.0"';
  return session.token ? header + ', Token="' + session.token + '"' : header;
}

async function request(session, path, method = 'GET', body, signal, image = false) {
  const headers = { Authorization: auth(session), Accept: image ? 'image/png' : 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(session.server + '/' + path, {
    method, headers, body: JSON.stringify(body), redirect: 'manual',
    signal: AbortSignal.any([AbortSignal.timeout(20000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok) {
    const hints = { 401: 'Check credentials or log in again', 403: 'Access denied',
                    404: 'Check server base URL and item ID' };
    throw Error('HTTP ' + response.status + ': ' + (hints[response.status] || response.statusText));
  }
  if (image) return Buffer.from(await response.arrayBuffer());
  // Successful updates can return 204 with no JSON body.
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

async function password(fromStdin) {
  if (!fromStdin && !process.stdin.isTTY) throw Error('Use --password-stdin for piped input.');
  // Readline handles editing in raw mode. Omitting output keeps the password hidden.
  const reader = createInterface({ input: process.stdin, terminal: !fromStdin });
  if (!fromStdin) process.stderr.write('Password: ');
  try {
    for await (const line of reader) return line;
    throw Error('No password received');
  } finally {
    reader.close();
    if (!fromStdin) process.stderr.write('\n');
  }
}

function readCredentials(fromStdin = false) {
  const path = join(__dirname, '.env');
  if (!fs.existsSync(path)) throw Error('Copy .env.example to ' + path + ' and fill in your credentials.');
  const credentials = parseEnv(fs.readFileSync(path, 'utf8'));
  const required = ['JELLYFIN_SERVER', 'JELLYFIN_USERNAME'];
  if (!fromStdin) required.push('JELLYFIN_PASSWORD');
  const missing = required.filter(key => !credentials[key]?.trim());
  if (missing.length) throw Error('Fill in ' + missing.join(', ') + ' in ' + path);
  return credentials;
}

async function authenticate(server, username, fromStdin) {
  let savedPassword;
  if (server === undefined) {
    const credentials = readCredentials(fromStdin);
    server = credentials.JELLYFIN_SERVER;
    username = credentials.JELLYFIN_USERNAME;
    if (!fromStdin) savedPassword = credentials.JELLYFIN_PASSWORD;
  }
  const url = new URL(server);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw Error('Use a server URL like https://media.example.org');
  }
  if (url.protocol === 'http:') console.error('Warning: HTTP sends credentials unencrypted.');
  const session = { server: url.href.replace(/\/+$/, ''), device: randomUUID().replaceAll('-', '') };
  const result = await request(session, 'Users/AuthenticateByName', 'POST',
                               { Username: username, Pw: savedPassword ?? await password(fromStdin) });
  session.user = result.User.Id;
  session.token = result.AccessToken;
  if (!session.user || !session.token || /[\r\n"]/.test(session.token)) throw Error('Invalid login response');
  return session;
}

async function login(config, server, username, fromStdin) {
  const session = await authenticate(server, username, fromStdin);
  fs.mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
  // Rename a completed file so concurrent readers never see a partial session.
  const temp = config + '.' + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(session), { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, config);
  console.log('Logged in to', session.server);
}

// Strip control characters and line breaks from server text before terminal display.
function clean(text) {
  return text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ');
}

function titleFor(item) {
  let title = item.Name;
  if (item.SeriesName) {
    title = item.SeriesName + ' S' + (item.ParentIndexNumber ?? '?') + 'E' + (item.IndexNumber ?? '?') + '  ' + title;
  }
  if (item.Artists?.length) title = item.Artists.join(', ') + ' — ' + title;
  if (item.ProductionYear) title += ' (' + item.ProductionYear + ')';
  if (item.UserData?.Played) title += ' [watched]';
  // Jellyfin stores playback positions in 100-nanosecond ticks.
  const seconds = Math.floor((item.UserData?.PlaybackPositionTicks || 0) / 10000000);
  if (seconds) title += ' [resume ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') + ']';
  return title;
}

function show(items, json) {
  if (json) return console.log(JSON.stringify(items, null, 2));
  if (!items.length) return console.log('No results.');
  for (const item of items) {
    console.log(clean(item.Id + '  ' + (item.Type || '').padEnd(12) + ' ' + titleFor(item)));
  }
}

async function main(args) {
  const parsed = parseCommand(args);
  if (!parsed) return;
  const { command, params, options } = parsed;
  const config = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'jellyfin-cli/session.json');
  const [id] = params;
  if (command === 'login') return login(config, params[0], params[1], options['password-stdin']);
  if (command === 'browse') {
    const { browse } = require('./browser');
    const session = await authenticate();
    const user = 'Users/' + session.user;
    try {
      return await browse({
        list: (parent, limit, offset, signal) => list(session, 'ls', parent, limit, offset, signal),
        scan: (parent, limit, offset, signal) => list(session, 'scan', parent, limit, offset, signal),
        details: (id, signal) => request(session, user + '/Items/' + encodeURIComponent(id), 'GET', undefined, signal),
        cover: (id, signal) => request(session, 'Items/' + encodeURIComponent(id) +
          '/Images/Primary?format=Png&maxWidth=440&maxHeight=660', 'GET', undefined, signal, true),
        play: item => play(session.server, auth(session), item, { fit: true }),
        titleFor, clean,
      });
    } finally {
      await request(session, 'Sessions/Logout', 'POST', undefined, AbortSignal.timeout(2000))
        .catch(() => console.error('Could not revoke the browser session on the server.'));
    }
  }
  if (!fs.existsSync(config)) throw Error('Log in first with jellyfin login SERVER USERNAME');
  const session = JSON.parse(fs.readFileSync(config, 'utf8'));
  const user = 'Users/' + session.user;
  if (command === 'logout') {
    try {
      await request(session, 'Sessions/Logout', 'POST');
    } finally {
      // Forget local credentials even if the server was unreachable.
      fs.unlinkSync(config);
    }
    return;
  }
  if (command === 'watched' || command === 'unwatched') {
    await request(session, user + '/PlayedItems/' + id, command === 'watched' ? 'POST' : 'DELETE');
    return console.log('Marked', command);
  }
  if (command === 'info' || command === 'play') {
    const item = await request(session, user + '/Items/' + id);
    if (command === 'info') return show(item, true);
    return play(session.server, auth(session), item, options);
  }
  const limit = Number(options.limit ?? 50);
  const offset = Number(options.offset ?? 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
    throw Error('Use a positive limit and a nonnegative offset');
  }
  const result = await list(session, command, id, limit, offset);
  show(result.Items, options.json);
}

async function list(session, command, id, limit, offset, signal) {
  // Page library views locally. Item queries below send pagination to the server.
  if (command === 'ls' && !id) {
    const result = await request(session, 'Users/' + session.user + '/Views', 'GET', undefined, signal);
    return { Items: result.Items.slice(offset, offset + limit), TotalRecordCount: result.Items.length };
  }
  const query = new URLSearchParams({ userId: session.user, limit, startIndex: offset });
  if (command === 'search') {
    query.set('searchTerm', id);
    query.set('recursive', 'true');
  } else if (command === 'ls' || command === 'scan') {
    if (id) query.set('parentId', id);
    if (command === 'scan') {
      query.set('recursive', 'true');
      if (!id) query.set('excludeItemTypes', 'Season,Episode');
    }
    query.set('sortBy', 'SortName');
  }
  const path = command === 'resume' ? 'Items/Resume' : 'Items';
  return request(session, path + '?' + query, 'GET', undefined, signal);
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => {
    process.exitCode = code ?? 0;
  }).catch(error => {
    console.error('jellyfin:', clean(error.message));
    process.exitCode = 1;
  });
}

module.exports = { main, auth };
