const { spawn } = require('node:child_process');
const { terminalOutput } = require('./playback');

const native = terminalOutput() === 'kitty';
const clearArt = native ? '\x1b_Ga=d,d=I,i=7123,q=2\x1b\\' : '';

function metadata(item) {
  const minutes = Math.round(item.RunTimeTicks / 600000000);
  const duration = minutes >= 60 ? Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm' : minutes + 'm';
  const facts = [item.ProductionYear, minutes > 0 && duration, item.OfficialRating,
    item.CommunityRating > 0 && '★ ' + Number(item.CommunityRating).toFixed(1)];
  return [item.Name, item.SeriesName || item.Artists?.join(', '),
    facts.filter(Boolean).join(' · '), item.Genres?.slice(0, 2).join(' · ')].filter(Boolean);
}

function artwork(png, width, height, signal) {
  if (png.toString('hex', 0, 8) !== '89504e470d0a1a0a') return;
  const ratio = png.readUInt32BE(16) / png.readUInt32BE(20);
  const cols = Math.max(1, Math.min(width, Math.round(height * 2 * ratio)));
  const rows = Math.max(1, Math.min(height, Math.round(cols / (2 * ratio))));
  if (native) {
    const data = png.toString('base64');
    let text = '';
    for (let i = 0; i < data.length; i += 4096) {
      const header = i ? '' : `a=T,f=100,i=7123,c=${cols},r=${rows},C=1,q=2,`;
      text += '\x1b_G' + header + 'm=' + Number(i + 4096 < data.length) + ';' + data.slice(i, i + 4096) + '\x1b\\';
    }
    return { cols, rows, text };
  }
  // Terminals without native graphics can display two RGB pixels per cell.
  return new Promise(resolve => {
    const proc = spawn('ffmpeg', ['-v', 'error', '-f', 'png_pipe', '-i', 'pipe:0', '-frames:v', '1',
      '-vf', `scale=${cols}:${rows * 2}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
      { signal, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = [];
    proc.on('error', () => resolve());
    proc.stdin.on('error', () => {});
    proc.stdout.on('data', chunk => chunks.push(chunk));
    proc.stdin.end(png);
    proc.on('close', code => {
      const data = Buffer.concat(chunks);
      if (code || data.length !== cols * rows * 6) return resolve();
      const rgb = i => data.subarray(i, i + 3).join(';');
      const lines = [];
      for (let y = 0; y < rows; y++) {
        let line = '';
        for (let x = 0; x < cols; x++) {
          const i = (2 * y * cols + x) * 3;
          line += `\x1b[38;2;${rgb(i)};48;2;${rgb(i + cols * 3)}m▀`;
        }
        lines.push(line + '\x1b[0m');
      }
      resolve({ cols, rows, lines });
    });
  });
}

module.exports = { metadata, artwork, clearArt };
