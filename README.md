# pi-tmux-keys

A tmux cheatsheet for the [pi coding agent](https://github.com/earendil-works/pi), shown as an overlay panel.

- Shows your live `tmux list-keys`, grouped per key table and per function.
- Uses your own prefix; bindings you added or changed are marked with `●`.
- When tmux is not running, it shows a built-in list of the default bindings.
- Lays out 1 to 3 columns depending on terminal width, at most 228 characters wide.

## Install

```bash
pi install git:github.com/dimitritholen/pi-tmux-keys
```

## Use

| Key | Action |
|---|---|
| `Alt+/` or `Alt+?` | Open / close the panel |
| `/tmux-keys` | Open / close the panel |
| `←` / `→`, `Tab` / `Shift+Tab` | Switch key table |
| `↑` / `↓`, `PgUp` / `PgDn`, `Home` / `End` | Scroll |
| `Esc` / `q` | Close |

Both `Alt+/` and `Alt+?` are registered because some terminals (e.g. Windows Terminal through tmux) deliver `Alt+?` as `Alt+/`.

## tmux tip

Inside tmux, Alt shortcuts and modified keys only reach pi reliably with extended keys enabled. In `~/.tmux.conf` (tmux 3.5+):

```tmux
set -g extended-keys on
set -g extended-keys-format csi-u
```

On tmux 3.2–3.4 use only `set -g extended-keys on`. Restart the tmux server afterwards. See pi's [tmux docs](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/tmux.md).

## License

MIT
