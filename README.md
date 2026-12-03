[![release](https://img.shields.io/github/v/release/redkanoon/embedded-view-card.svg?style=for-the-badge)](https://github.com/redkanoon/embedded-view-card/releases)
[![last-commit](https://img.shields.io/github/last-commit/redkanoon/embedded-view-card.svg?style=for-the-badge)](https://github.com/redkanoon/embedded-view-card/commits/main)
[![community](https://img.shields.io/badge/Home%20Assistant%20Community-Forum-blue?style=for-the-badge&logo=home-assistant&logoColor=white)](https://community.home-assistant.io/t/new-custom-card-embedded-view-card-embed-any-view-into-another/917306)
[![Ko-fi](https://img.shields.io/badge/Support_me_on-Ko--fi-FF5E5B?logo=ko-fi&logoColor=white&style=for-the-badge)](https://ko-fi.com/redkanoon)

![](https://github.com/redkanoon/embedded-view-card/blob/main/.github/live-switching.gif)

# 🧩 Embedded View Card for Home Assistant

Embed any Lovelace view directly into another dashboard or card – fast, natively themed, and without iframes.

---

## 💡 Why this card?

Instead of duplicating layouts across multiple dashboards, build reusable views once and embed them anywhere. Embedded views render natively inside Home Assistant with full visual editor support.

---

## ⚡ Features

- Embed views from the **current or any other dashboard**, including built-in and strategy dashboards
- **Static mode**: pick a fixed dashboard and view (`path` or numeric index, including `0` and `index-0`)
- **Dynamic mode**: switch targets via an entity (`input_text`) holding `view` or `dashboard/view`
- **URL Hash mode**: switch views with standard `navigate` buttons (`#kitchen`) – no helper entity needed
- **Independent multi-card routing (`card_id`)**: control multiple areas with `#room=kitchen` and `#sidemenu=rooms`, automatic URL merging, Back/Forward support, and clean coexistence with external hash pop-ups (such as Bubble Card)
- **Native view themes**: source view themes and dark mode stay scoped to the embedded view
- **Card exclusions (`exclude_card_types`)**: strip duplicate cards (e.g. `custom:navbar-card`) without touching the source view
- **Local close & reopen**: optional close button (`show_close`) and `fire-dom-event` actions
- **Recursion guard**: blocks direct, multi-level, dynamic, hash, and cross-dashboard loops
- **Visual editor**: localized in EN, DE, FR, ES, IT, NL, PL, plus **Home Assistant Marketplace (formerly HACS)** support

![](https://github.com/redkanoon/embedded-view-card/blob/main/.github/feature-highlights.gif)

---

## 📦 Installation

### Home Assistant Marketplace / HACS (Recommended)

1. Open **Settings → Marketplace** (or **HACS** on older Home Assistant versions) → **⋮ Menu** → **Custom repositories** and add `https://github.com/redkanoon/embedded-view-card` as **Dashboard**.
2. Install **Embedded View Card** and ensure the module resource is registered:

```yaml
url: /hacsfiles/embedded-view-card/embedded-view-card.js
type: module
```

### Manual Installation

1. Copy the **entire `dist/` folder contents** (`embedded-view-card.js`, `helpers.js`, `version.js`, `i18n/`) into `config/www/embedded-view-card/`.
2. Add the resource in Home Assistant (no restart required, reload browser tab):

```yaml
url: /local/embedded-view-card/embedded-view-card.js?v=2.5.2
type: module
```

---

## 🧰 Configuration Examples

![](https://github.com/redkanoon/embedded-view-card/blob/main/.github/live-editing.gif)

### 1. Static Mode

```yaml
type: custom:embedded-view-card
dashboard: dashboard-main # optional, defaults to current dashboard
view: climate
```

### 2. Dynamic Mode (Entity)

```yaml
type: custom:embedded-view-card
mode: dynamic
target_entity: input_text.window_view
ha_card: false
```

Update the helper (`kitchen`, `dashboard-rooms/kitchen`, `current/kitchen`, `0`, or `index-0`) from any button:

```yaml
tap_action:
  action: perform-action
  perform_action: input_text.set_value
  target:
    entity_id: input_text.window_view
  data:
    value: dashboard-rooms/kitchen
```

### 3. URL Hash Mode & Multiple Independent Cards

```yaml
# Main area
type: custom:embedded-view-card
mode: hash
card_id: room
default: living
states:
  living: { view: living }
  kitchen: { dashboard: dashboard-rooms, view: kitchen }

# Independent side menu
type: custom:embedded-view-card
mode: hash
card_id: sidemenu
default: main
states:
  main: { view: menu-main }
  rooms: { view: menu-rooms }
```

Use regular Home Assistant `navigate` buttons anywhere (including inside embedded views):

```yaml
type: button
name: Kitchen
tap_action:
  action: navigate
  navigation_path: "#room=kitchen"
```

- `#room=kitchen` updates only `room`; clicking `#sidemenu=rooms` merges automatically to `#room=kitchen&sidemenu=rooms`
- `#sidemenu=` resets only `sidemenu` to its `default`; `#` resets all cards
- Browser **Back / Forward** and page reloads preserve active states; external plain hashes (`#my-popup`, e.g. Bubble Card) leave named cards intact and restore parameters on close
- Cards **without** `card_id` match plain hashes (`#kitchen`) directly; shorthand strings (`"dashboard-rooms/kitchen"`) and `hide_when_unmatched: true` are also supported

### 4. Local Close & Reopen

```yaml
type: custom:embedded-view-card
card_id: room-details
show_close: true
view: details
```

```yaml
tap_action:
  action: fire-dom-event
  embedded_view_card:
    card_id: room-details # optional; omit to target enclosing card
    action: open          # or "close"
```

### 5. Hide Duplicate Cards (`exclude_card_types`)

```yaml
type: custom:embedded-view-card
dashboard: dashboard-rooms
view: kitchen
exclude_card_types:
  - custom:navbar-card
```

Only the embedded copy is filtered; the host view and source dashboard remain unchanged.

### 6. Built-In & Strategy Dashboards

Built-in dashboards (`home`, `map`, `energy`, `light`, `security`, `climate`, `maintenance`, `lovelace`) and custom dashboard/view strategies are supported (`map` renders as a contained `4:3` map card). Non-Lovelace system panels (e.g. Calendar, Settings) are not supported.

---

## ⚙️ Options

| Option | Type | Description | Default |
|--------|------|-------------|---------|
| `mode` | string | `"static"`, `"dynamic"`, or `"hash"` | `"static"` |
| `card_id` | string | ID for multi-card hash routing (`#<card_id>=<state>`) and `open`/`close` actions | — |
| `dashboard` | string | Target dashboard path (`static` mode) | current |
| `view` | string \| number | Target view path or index (`static` mode) | — |
| `target_entity` | string | Entity holding `view` or `dashboard/view` (`dynamic` mode) | — |
| `states` | object | Map of hash key → `{ dashboard?, view }` or `"dashboard/view"` (`hash` mode) | — |
| `default` | string | Fallback hash key when URL hash is empty (`hash` mode) | — |
| `hide_when_unmatched` | boolean | Hide card instead of showing a warning on unmatched hash | `false` |
| `ha_card` | boolean | Wrap embedded content in `ha-card` | `true` |
| `bleed` | boolean | Remove outer view padding when `ha_card: false` (automatic per layout, responsive across desktop & mobile) | `false` |
| `bleed_inline` | number | Optional manual horizontal negative margin in pixels (`0–64`); leave empty for automatic layout bleed | `auto` |
| `bleed_block` | number | Optional manual vertical negative margin in pixels (`0–64`); leave empty for automatic layout bleed | `auto` |
| `show_close` | boolean | Show local close button above the embedded view | `false` |
| `panel_height` | number | Optional fixed height in pixels for embedded panel views (`iframe` panels default to `400`) | `auto` |
| `exclude_card_types` | list | Card types removed from the embedded copy | — |

---

## 🙏 Credits

Special thanks to [@ziat007](https://github.com/ziat007) ([PR #13](https://github.com/redkanoon/embedded-view-card/pull/13)), [@Gifford47](https://github.com/Gifford47) ([PR #14](https://github.com/redkanoon/embedded-view-card/pull/14)), and everyone who reported issues and ideas for shaping v2.5.0.

---

## 📄 License

MIT License. See [LICENSE](./LICENSE).

---

## ☕ Support

Hey 👋 I love building this little something for Home Assistant!  
Being part of this amazing community is fun 💡  
If you like it, your support means a lot 🙏❤️

<a href="https://ko-fi.com/redkanoon" target="_blank">
  <img src="https://www.buymeacoffee.com/assets/img/custom_images/white_img.png" alt="Buy Me a Coffee" style="height: auto !important;width: auto !important;">
</a>
