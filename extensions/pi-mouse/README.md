# Pi Mouse

<a href="https://www.npmjs.com/package/@zigai/pi-mouse"><img alt="npm version" src="https://img.shields.io/npm/v/@zigai/pi-mouse.svg?color=blue" style="display:inline-block;border:0" /></a> <a href="https://www.npmjs.com/package/@zigai/pi-mouse"><img alt="npm downloads" src="https://img.shields.io/npm/dm/@zigai/pi-mouse.svg" style="display:inline-block;border:0" /></a> <a href="https://github.com/zigai/pi-tweaks/blob/master/LICENSE"><img alt="license" src="https://img.shields.io/npm/l/@zigai/pi-mouse.svg" style="display:inline-block;border:0" /></a>

Mouse hover highlights, wheel scrolling, and click selection for Pi's built-in menus, plus hover reporting inside tmux, Zellij, and GNU Screen.

## Install

```sh
pi install npm:@zigai/pi-mouse
```

<!-- pi-extension-settings:start -->
## Configuration

Global settings are stored in `~/.pi/agent/extension-settings/pi-mouse.json`.

| Option                      | Type    | Default | Description                                                                                                                                                                                                                               |
| --------------------------- | ------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                   | boolean | `true`  | Enable Pi Mouse patches for multiplexer hover reporting and built-in menu mouse interaction.                                                                                                                                              |
| `multiplexerAllMotionMouse` | boolean | `true`  | Emit DEC mode 1003 all-motion mouse tracking in fullscreen mode inside terminal multiplexers (`tmux`, `zellij`, `screen`) so hover highlights work.                                                                                       |
| `interactiveMenus`          | boolean | `true`  | Enable mouse hover highlights, wheel scrolling, and click selection across Pi's built-in menus and selectors (`/`, `@`, `/model`, `/resume`, `/tree`, `/settings`, `/theme`, `/thinking`, `/login`, `/scoped-models`, `ctx.ui.select()`). |

```json
{
  "$schema": "./schemas/pi-mouse.schema.json",
  "enabled": true,
  "multiplexerAllMotionMouse": true,
  "interactiveMenus": true
}
```
<!-- pi-extension-settings:end -->
