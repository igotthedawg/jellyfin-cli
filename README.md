# Jellyfin CLI

Requires Node.js 22+ and mpv. Run from this directory or symlink the jellyfin executable into your PATH. No npm install or build step is needed.
To run `jellybrowse` from anywhere, link both commands into a directory on your PATH such as `~/.local/bin` with `ln -s "$PWD/jellyfin" "$PWD/jellybrowse" ~/.local/bin/`. Skip any links already installed.


Start with `main()` in `jellyfin.js` for commands and Jellyfin requests. See `playback.js` for terminal detection and mpv settings.

```sh
cp -n .env.example .env
chmod 600 .env
# Edit .env and fill in your server URL, username and password.
jellybrowse
# For the separate CLI commands below, save a session first.
./jellyfin login
./jellyfin ls
./jellyfin ls LIBRARY_ID --limit 25 --offset 25
./jellyfin search "The Expanse"
./jellyfin resume --json
./jellyfin info ITEM_ID
./jellyfin play ITEM_ID
./jellyfin play ITEM_ID --restart
./jellyfin watched ITEM_ID
./jellyfin unwatched ITEM_ID
./jellyfin logout
```

Every launch of `jellybrowse` signs in using only `JELLYFIN_SERVER`, `JELLYFIN_USERNAME`, and `JELLYFIN_PASSWORD` from the project’s `.env`. It keeps its token in memory and requests logout on exit. Missing or rejected credentials stop startup, even if the CLI has a saved session.

Run `jellybrowse` to open the full-screen library browser. Press `/` to search the current folder and its subfolders, or search all libraries from the Libraries screen. Library-wide search shows each TV series without listing its seasons or episodes. Open the series to browse them. Type letters in order, skipping any in between (for example, `expns` finds The Expanse). Results update as items load. Use the arrow keys to select a match, Enter to open or play it, Backspace to edit, and Esc to return to your previous selection.

Move with Up and Down or `k` and `j`. Press Enter or Right to open a folder or play a track or video. Quit mpv with `q` to return to your selection. Left, Backspace or Esc goes back one level. Page Up and Page Down skip between groups of 50 items. Press `r` to refresh or retry and `q` to exit the browser.

Use the ID in the first column. Browse a series and then a season with ls to find individual episodes. Press space to pause playback or q to quit.

Use the final HTTPS server URL including any base path. Login reads `.env` beside `jellyfin.js`. Keep the plaintext password quoted, especially if it contains spaces or `#`. Logout leaves this file intact. Use `./jellyfin login SERVER USERNAME` to skip the file and enter a password interactively. Add `--password-stdin` to either form to read the password from standard input. The session token is stored in a mode 0600 file at ~/.config/jellyfin-cli/session.json under the default XDG configuration directory. Logout removes it even if server revocation fails.

Ghostty and Kitty use mpv’s `kitty` graphics output for pixel-based video. Other terminals, tmux, and screen default to lower-resolution text blocks. Override detection with `./jellyfin play ITEM_ID --vo kitty`, `--vo sixel` for Sixel terminals, or `--vo tct` for text blocks. Press Space to pause or resume, Left or Right to seek, and `q` to quit.

In Ghostty and Kitty, `jellybrowse` measures the terminal when video starts and fits the picture without stretching. On a Wayland or X11 desktop, press `f` during video playback or click mpv’s fullscreen button to switch to a fullscreen video window. Press `f` again to return to terminal playback. If the size query fails, mpv handles sizing automatically.

Use `./jellyfin play ITEM_ID --max-quality` to fit video to the terminal’s full pixel dimensions at launch while preserving aspect ratio. Maximize the terminal first. This mode requires Kitty or Sixel graphics and stops if the terminal cannot report its pixel size. Supply the drawable area manually with `--size 1920x1080` if needed. Larger frames can reduce playback speed. Scaling cannot restore detail missing from the original stream.

Playback uses the original stream and a temporary mpv configuration. Use a trusted server. Playback starts from the server's saved position but does not report progress or automatically mark items watched. Server transcoding is unsupported.

Run `node cli.test.js` for offline tests with simulated Jellyfin responses and real mpv.

At 68 columns by 15 rows or larger, highlighting an item shows a cover and a few key details on the right. Kitty and Ghostty display native images. Other terminals use color blocks if ffmpeg is installed. Missing covers leave the text preview available.
