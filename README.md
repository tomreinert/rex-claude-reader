# rex-claude-reader

Read your Claude Code session in proportional type, in a [Rex](https://superlogical.com) pane next to Claude.

Long replies are hard to read in a terminal: monospace, wide lines, little hierarchy. The reader shows the same session as a typeset page: the system font, about 80 characters per line, real headings, lists, tables and code blocks. It follows the session live and jumps to the start of each new reply.

Terminals can only draw monospace text, so the reader cheats: it lays the conversation out as a web page in headless Chrome, takes a screenshot, and draws that picture into the pane with the [Kitty graphics protocol](https://sw.kovidgoyal.net/kitty/graphics-protocol/).

## Requirements

- Rex on macOS (other terminals with Kitty graphics should work too, but opening the pane from the palette needs Rex)
- Node.js 20 or later
- Google Chrome (used headless through `playwright-core`)

## Install

```bash
git clone https://github.com/tomreinert/rex-claude-reader
cd rex-claude-reader
npm install
```

### Command palette action

Add this to `~/.config/rex/init.lua`, with the paths changed to yours:

```lua
dofile("/path/to/rex-claude-reader/rex/claude_reader.lua").setup{
  node = "/path/to/node",  -- `which node`; Rex starts the pane without your shell's PATH
}
```

Run `rex config reload`. "Open Claude Reader" now opens the reader to the right of the current pane, without taking focus. Add `rex.bind("cmd+shift+r", "claude_reader")` if you want a key.

### Session hook

The reader shows the session of the pane you opened it from. For that, Claude Code has to record which session runs in which pane. Add a SessionStart hook to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [ { "type": "command", "command": "/path/to/rex-claude-reader/hooks/record-session", "timeout": 5 } ] }
    ]
  }
}
```

Sessions started before you add the hook aren't recorded; restart them, or the reader falls back to the session that wrote most recently.

## Usage

Open it from the palette, or run it yourself:

```bash
node reader.mjs                      # follow the newest session
node reader.mjs --block "$REX_BLOCK" # follow the session recorded for a pane
node reader.mjs path/to/session.jsonl
```

| Key | Action |
| --- | --- |
| `j` / `k`, mouse wheel | scroll |
| `space` / `b` | page down / up |
| `n` | start of the newest reply |
| `g` / `G` | top (loads everything) / bottom |
| `t` | light or dark |
| `r` | reload |
| `q` | quit |

Only the last six exchanges are laid out, so long sessions stay quick to redraw. Scrolling past the top loads six more.

## How it works

- Claude Code writes each session to `~/.claude/projects/<project>/<session>.jsonl`. The reader polls the file and reads only the bytes that were appended.
- Your messages and Claude's text blocks are rendered as Markdown. Thinking is hidden, and each run of tool calls becomes one grey line.
- Chrome renders the page at 2x and the PNG is sent to the pane, pinned to its cell grid.
- A new pane reports placeholder cell sizes for about a second, so the reader remembers the last real cell size in `~/.local/state/claude-reader/` and keeps asking the terminal.

## Limits

- It's a picture: you can't select or copy text, or click links.
- Replies appear when each one is finished, not word by word, because that's when Claude Code writes them to the file.
- The Rex iOS app may not show Kitty graphics.

## Debugging

`READER_DEBUG=1` saves the last frame as `last-frame.png` and logs sizes to `debug.log`, both next to `reader.mjs`.

## License

MIT
