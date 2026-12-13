const { spawnSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

function terminalOutput(env = process.env) {
  // Use text output when a multiplexer may intercept graphics commands.
  if (env.TMUX || env.STY) return 'tct';
  if (['xterm-ghostty', 'xterm-kitty'].includes(env.TERM) ||
      ['ghostty', 'kitty'].includes(env.TERM_PROGRAM?.toLowerCase())) return 'kitty';
  return 'tct';
}

// Ask the terminal for its drawable area. The reply gives height before width.
function pixelSize(input = process.stdin, output = process.stdout) {
  if (!input.isTTY || !output.isTTY) return;
  return new Promise(resolve => {
    const raw = input.isRaw;
    let reply = '';
    // Restore the original terminal mode on a reply, Ctrl+C, or timeout.
    function finish(size) {
      clearTimeout(timer);
      input.off('data', read);
      input.pause();
      input.setRawMode(raw);
      resolve(size);
    }
    function read(chunk) {
      reply += chunk;
      const match = reply.match(/\x1b\[4;(\d+);(\d+)t/);
      if (match) finish(match[2] + 'x' + match[1]);
      else if (reply.includes('\x03')) finish();
    }
    input.setRawMode(true);
    const timer = setTimeout(finish, 750);
    input.on('data', read);
    input.resume?.();
    output.write('\x1b[14t');
  });
}

async function playerArgs(item, options, measure = pixelSize) {
  const output = options.vo || terminalOutput();
  // Disable mpv’s saved position so Jellyfin and --restart control where playback begins.
  const args = ['--no-resume-playback', '--vo=' + output];
  if (item.MediaType === 'Video') {
    const explicit = options['max-quality'] || options.size !== undefined;
    if (explicit || (options.fit && output === 'kitty')) {
      if (output === 'tct') throw Error('Maximum quality requires --vo kitty or --vo sixel.');
      const size = options.size ?? await measure();
      if (!/^[1-9]\d{0,4}x[1-9]\d{0,4}$/.test(size)) {
        if (explicit) throw Error('Missing or invalid terminal size. Use --size WIDTHxHEIGHT, for example 1920x1080.');
      } else {
        const [width, height] = size.split('x');
        args.push('--vo-' + output + '-width=' + width, '--vo-' + output + '-height=' + height,
                  '--keepaspect=yes', '--video-unscaled=no');
      }
    }
    if (process.env.WAYLAND_DISPLAY || process.env.DISPLAY) {
      args.push('--script=' + join(__dirname, 'fullscreen.lua'));
    }
    args.push('--really-quiet');
  }
  // Convert Jellyfin’s 100-nanosecond ticks to seconds for mpv.
  const ticks = item.UserData?.PlaybackPositionTicks;
  if (ticks && !options.restart) args.push('--start=' + ticks / 10000000);
  return args;
}

async function play(server, header, item, options) {
  if (item.IsFolder || !['Audio', 'Video'].includes(item.MediaType)) {
    throw Error('Choose an individual video or audio track. Use ls ID to browse folders.');
  }
  const kind = item.MediaType === 'Video' ? 'Videos' : 'Audio';
  const url = server + '/' + kind + '/' + encodeURIComponent(item.Id) + '/stream?static=true';
  const args = await playerArgs(item, options);
  // Keep the access token out of both the URL and process arguments.
  const dir = mkdtempSync(join(tmpdir(), 'jellyfin-'));
  try {
    writeFileSync(join(dir, 'mpv.conf'), 'http-header-fields-append=Authorization: ' + header + '\n',
                  { mode: 0o600 });
    const result = spawnSync('mpv', ['--config-dir=' + dir, ...args, '--', url], { stdio: 'inherit' });
    if (result.error?.code === 'ENOENT') throw Error('Install mpv to play media.');
    if (result.error) throw result.error;
    return result.status ?? 130;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { play, terminalOutput, pixelSize, playerArgs };
