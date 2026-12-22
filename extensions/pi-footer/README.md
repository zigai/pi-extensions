# Pi Footer

<a href="https://www.npmjs.com/package/@zigai/pi-footer"><img alt="npm version" src="https://img.shields.io/npm/v/@zigai/pi-footer.svg?color=blue" style="display:inline-block;border:0" /></a> <a href="https://www.npmjs.com/package/@zigai/pi-footer"><img alt="npm downloads" src="https://img.shields.io/npm/dm/@zigai/pi-footer.svg" style="display:inline-block;border:0" /></a> <a href="https://github.com/zigai/pi-tweaks/blob/master/LICENSE"><img alt="license" src="https://img.shields.io/npm/l/@zigai/pi-footer.svg" style="display:inline-block;border:0" /></a>

A minimalistic, single-line replacement for Pi's footer.

![Pi Footer screenshot](assets/footer.png)

Footer contents:

- current working directory
- git branch, with optional upstream ahead/behind counts
- provider and model
- thinking level
- MCP status
- session cost, when the model is billed through an API key
- context usage

Thinking levels use an adaptive square meter sized to the active model's
supported non-`off` levels (for example `■□□□ low` through `■■■■ xhigh` on a
four-level model, or `■□□□□ low` through `■■■■■ max` on a five-level model).
Existing theme colors and footer layout settings still apply.

Set `"thinkingStyle": "text"` in `~/.pi/agent/extension-settings/pi-footer.json`
to restore the original label, e.g. `GPT-6.1 Sol · medium`. The default is `"squares"`.

## Install

```sh
pi install npm:@zigai/pi-footer
```

For hover highlights inside `tmux`, `zellij`, or `screen`, install [`@zigai/pi-mouse`](../pi-mouse), which enables `?1003h` all-motion mouse tracking in multiplexers.

<!-- pi-extension-settings:start -->
## Configuration

Global settings are stored in `~/.pi/agent/extension-settings/pi-footer.json`.

| Option               | Type                           | Default          | Description                                                                                                                            |
| -------------------- | ------------------------------ | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `separator`          | string                         | `"·"`            | Text placed between visible footer slots.                                                                                              |
| `thinkingStyle`      | `squares` \| `text`            | `"squares"`      | Thinking level appearance: adaptive square meter or the original text-only label.                                                      |
| `showGitAheadBehind` | boolean                        | `false`          | Show upstream commit counts (↑ahead ↓behind) beside the branch. Hidden when the branch has no upstream.                                |
| `interactiveMouse`   | boolean                        | `true`           | Enable hover highlights and clickable pickers for path, branch, provider, model, thinking level, and context usage in fullscreen mode. |
| `shortcuts`          | Record<string, string \| null> | *See JSON below* | Optional keyboard shortcuts for built-in or custom namespaced footer slots (null leaves a slot unbound).                               |
| `layout.left`        | string[]                       | *See JSON below* | Footer slot IDs shown on the left in display order.                                                                                    |
| `layout.right`       | string[]                       | *See JSON below* | Footer slot IDs shown on the right in display order.                                                                                   |
| `layout.hidden`      | string[]                       | `[]`             | Footer slot IDs hidden from both sides.                                                                                                |

```json
{
  "$schema": "./schemas/pi-footer.schema.json",
  "separator": "·",
  "thinkingStyle": "squares",
  "showGitAheadBehind": false,
  "interactiveMouse": true,
  "shortcuts": {
    "path": null,
    "branch": null,
    "provider": null,
    "model": null,
    "thinking": null,
    "context": null
  },
  "layout": {
    "left": [
      "path",
      "branch",
      "provider",
      "model",
      "thinking"
    ],
    "right": [
      "cost",
      "context"
    ],
    "hidden": []
  }
}
```
<!-- pi-extension-settings:end -->

## Extension API

Other extensions can register custom footer slots through `@zigai/pi-footer/api`.

```ts
import { registerFooterSlot } from "@zigai/pi-footer/api";

const status = registerFooterSlot({
  id: "my-extension.status",
  defaultSide: "right",
  text: "ready",
});

status.setText("working");
status.clear();
status.dispose();
```

## License

MIT
