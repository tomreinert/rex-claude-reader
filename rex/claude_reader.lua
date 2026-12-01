-- Adds "Open Claude Reader" to the Rex command palette.
--
--   dofile("/path/to/rex-claude-reader/rex/claude_reader.lua").setup{
--     node  = "/path/to/node",   -- Rex starts the pane without your shell's PATH
--     ratio = 0.5,               -- share of the width the current pane keeps
--   }
--   rex.bind("cmd+shift+r", "claude_reader")  -- optional

local M = {}

local here = debug.getinfo(1, "S").source:gsub("^@", ""):match("(.*/)rex/") or "./"

function M.setup(opts)
  opts = opts or {}
  local node = opts.node or "node"
  local script = here .. "reader.mjs"

  rex.action{
    name        = "claude_reader",
    title       = "Open Claude Reader",
    description = "Show this pane's Claude session in proportional type in a pane on the right",
    keywords    = "claude read markdown prose transcript",
    run         = function(ctx)
      local _, err = rex.session.new_split{
        session_id = ctx.session_id,
        anchor_id  = ctx.block_id,
        direction  = "horizontal",
        side       = "after",
        ratio      = opts.ratio or 0.5,
        focus      = false,
        layout     = rex.layout.block{
          flavor  = "com.superlogical.terminal.shell",
          label   = "reader",
          options = { command = { node, script, "--block", ctx.block_id } },
        },
      }
      if err ~= nil then error(err, 0) end
    end,
  }
end

return M
