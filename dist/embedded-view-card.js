// Keep dependency URLs tied to this release to avoid mixed browser-cached modules.
// Embedded View Card for Home Assistant
// Allows embedding another view into a card

import { VERSION } from "./version.js?v=2.5.3";
import { t as i18n } from "./i18n/index.js?v=2.5.3";
import { DashboardConfigLoader, filterCardTypes, getHuiRoot, isViewVisible, listDashboards, normalizeConfig, parseDashboardView, parseKeyedHash, serializeKeyedHash, withTimeout } from "./helpers.js?v=2.5.3";

// Keep ancestry local to each rendered branch, including across shadow roots.
const embeddedViewContexts = new WeakMap();

const LAYOUT_BLEED_CSS = {
  inline: Object.assign(Object.create(null), {
    "hui-sections-view":
      ".wrapper { padding-inline: 0 !important; max-width: none !important; box-sizing: border-box !important; }",
    "hui-masonry-view":
      "#columns { margin-inline: 0 !important; }\n" +
      ".column { max-width: none !important; }\n" +
      ".column:first-child > :not([hidden]) { margin-inline-start: 0 !important; }\n" +
      ".column:last-child > :not([hidden]) { margin-inline-end: 0 !important; }",
    "hui-sidebar-view":
      ".container { margin-inline: 0 !important; }\n" +
      ".container > #main > :not([hidden]) { margin-inline-start: 0 !important; }\n" +
      ".container > #main:not(:has(~ #sidebar > *)) > :not([hidden]) { margin-inline-end: 0 !important; }\n" +
      ".container > #sidebar > :not([hidden]) { margin-inline-end: 0 !important; }",
  }),
  block: Object.assign(Object.create(null), {
    "hui-sections-view":
      ".wrapper.top-margin { margin-top: 0 !important; }\n" +
      "hui-view-header { padding-top: 0 !important; }\n" +
      ".container { padding-block: 0 !important; }",
    "hui-masonry-view":
      ":host { padding-top: 0 !important; }\n" +
      ".column > :not([hidden]):first-child { margin-top: 0 !important; }\n" +
      ".column > :not([hidden]):last-child { margin-bottom: 0 !important; }",
    "hui-sidebar-view":
      ":host { padding-top: 0 !important; }\n" +
      ".container > div > :not([hidden]):first-child { margin-top: 0 !important; }\n" +
      ".container > div > :not([hidden]):last-child { margin-bottom: 0 !important; }",
  }),
};
const layoutBleedSheets = new Map();
function getLayoutBleedSheet(tag, axis) {
  const css = LAYOUT_BLEED_CSS[axis]?.[tag];
  if (!css || typeof CSSStyleSheet === "undefined") return null;
  const key = axis + ":" + tag;
  if (!layoutBleedSheets.has(key)) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    layoutBleedSheets.set(key, sheet);
  }
  return layoutBleedSheets.get(key);
}

// Coordinate independent keyed URL hash parameters (#card_id=state) across cards on the same view.
const connectedHashCards = new Set();
const hashHistory = { pathname: null, hash: null, params: null, suspendedByPlainHash: false };

function hasNamedHashCard() {
  for (const card of connectedHashCards) {
    if (card.isConnected && card._config?.mode === "hash" && card._getHashParamName()) return true;
  }
  return false;
}

function activeParamsFrom(parsed) {
  if (!parsed) return null;
  const active = new Map([...parsed].filter(([, value]) => value !== ""));
  return active.size ? active : null;
}

function anyHashCardMatchesPlain(plainKey) {
  for (const card of connectedHashCards) {
    if (!card.isConnected || card._config?.mode !== "hash") continue;
    const states = card._config.states;
    if (states && Object.prototype.hasOwnProperty.call(states, plainKey)) return true;
  }
  return false;
}

function syncHashHistory(event = "init") {
  const eventType = typeof event === "string" ? event : (event?.type || "location-changed");
  const pathname = window.location.pathname;
  const hash = window.location.hash;
  const raw = hash.slice(1);
  const incoming = parseKeyedHash(raw);

  if (hashHistory.pathname !== pathname || hashHistory.hash === null) {
    hashHistory.pathname = pathname;
    hashHistory.hash = hash;
    hashHistory.params = activeParamsFrom(incoming);
    hashHistory.suspendedByPlainHash = false;
    return;
  }

  if (eventType === "init") return;

  if (eventType === "popstate") {
    hashHistory.hash = hash;
    hashHistory.params = activeParamsFrom(incoming);
    hashHistory.suspendedByPlainHash = false;
    return;
  }

  if (hash === hashHistory.hash) return;

  if (!hasNamedHashCard()) {
    hashHistory.hash = hash;
    hashHistory.params = activeParamsFrom(incoming);
    hashHistory.suspendedByPlainHash = false;
    return;
  }

  if (!incoming) {
    // Restore preserved keyed params when an external pop-up (e.g. Bubble Card) strips the hash on close.
    if (!raw && hashHistory.suspendedByPlainHash && hashHistory.params?.size) {
      const restored = serializeKeyedHash(hashHistory.params);
      hashHistory.hash = restored;
      hashHistory.suspendedByPlainHash = false;
      window.history.replaceState(window.history.state, "", window.location.href.split("#")[0] + restored);
      return;
    }
    // Preserve active keyed params while an unrelated external plain hash (e.g. #bubble-popup) is active.
    if (raw && hashHistory.params?.size) {
      let decoded = raw;
      try { decoded = decodeURIComponent(raw); } catch (_) {}
      if (!anyHashCardMatchesPlain(decoded)) {
        hashHistory.hash = hash;
        hashHistory.suspendedByPlainHash = true;
        return;
      }
    }
    hashHistory.hash = hash;
    hashHistory.params = null;
    hashHistory.suspendedByPlainHash = false;
    return;
  }

  const merged = new Map(hashHistory.params || []);
  for (const [key, value] of incoming) {
    if (value === "") merged.delete(key);
    else merged.set(key, value);
  }
  const nextHash = serializeKeyedHash(merged);
  hashHistory.hash = nextHash;
  hashHistory.params = merged.size ? merged : null;
  hashHistory.suspendedByPlainHash = false;
  if (nextHash !== hash) {
    window.history.replaceState(window.history.state, "", window.location.href.split("#")[0] + nextHash);
  }
}

class EmbeddedViewCard extends HTMLElement {

  // initializes the card instance, sets up shadow DOM and internal containers
  constructor() {
    super();
    this.attachShadow({ mode: "open" }); // enable shadow DOM
    
    // initialize properties
    this._hass = undefined;
    this._config = {};
    this._activeViewElement = null;
    this._renderGeneration = 0;
    this._pendingRender = null;
    this._renderKey = null;

    // initialize caches
    this._resolved = { view: undefined, dashboard: undefined };
    this._waitingForRoot = false;
    this._failedRender = null;
    this._dashboardLoader = new DashboardConfigLoader((updatedDashboard) => {
      if (this.isConnected && this._hass &&
          (this._resolved.dashboard === updatedDashboard || this._failedRender?.dashboard === updatedDashboard)) {
        this._failedRender = null;
        this._renderKey = null;
        this.hass = this._hass;
      }
    });
    this._waitForTasks = new Set();
    this._dismissedKey = null;
    this._autoBleedInline = false;
    this._autoBleedBlock = false;
    this._layoutObserver = null;
    this._lastObservedWidth = undefined;
    this._resetInnerThemeCache();
    this._onLocationChange = this._onLocationChange.bind(this);
    this._onCardAction = this._onCardAction.bind(this);
    this._resizeObserver = new ResizeObserver((entries) => {
      const width = entries?.[0]?.contentRect?.width;
      if (Number.isFinite(width) && width === this._lastObservedWidth) return;
      this._lastObservedWidth = width;
      this._updateNarrow();
    });

    // initialize DOM elements
    this._container = document.createElement("div");
    this._container.style.display = "contents";
    this._inner = document.createElement("hui-view-container");
    this._inner.style.display = "block";
    this._inner.style.minWidth = "0";
    this._inner.style.margin = "0";
  }



  connectedCallback() {
    connectedHashCards.add(this);
    syncHashHistory("init");
    for (const event of ["hashchange", "popstate", "location-changed"]) window.addEventListener(event, this._onLocationChange);
    window.addEventListener("ll-custom", this._onCardAction);
    this._lastObservedWidth = undefined;
    this._resizeObserver.observe(this._inner);
    this._invalidateRender();
    this._failedRender = null;
    this._detachView(false);
    if (this._hass) this.hass = this._hass;
  }


  disconnectedCallback() {
    connectedHashCards.delete(this);
    if (!connectedHashCards.size) {
      hashHistory.pathname = null;
      hashHistory.hash = null;
      hashHistory.params = null;
      hashHistory.suspendedByPlainHash = false;
    }
    for (const event of ["hashchange", "popstate", "location-changed"]) window.removeEventListener(event, this._onLocationChange);
    window.removeEventListener("ll-custom", this._onCardAction);
    this._resizeObserver.disconnect();
    this._dashboardLoader.disconnect();
    for (const task of [...this._waitForTasks]) task.cancel();
    this._waitingForRoot = false;
    this._contextWait = null;
    this._failedRender = null;
    this._invalidateRender();
    this._detachView(true);
    this._inner.hass = undefined;
    this._resetInnerThemeCache();
    this._lastObservedWidth = undefined;
  }


  _onLocationChange(event) {
    syncHashHistory(event);
    if (this._config.mode === "hash" && this._hass) this.hass = this._hass;
  }

  _onCardAction(event) {
    const command = event.detail?.embedded_view_card;
    if (!command || typeof command !== "object") return;
    const target = command.card_id;
    const closest = event.composedPath().find((node) => node?.localName === "embedded-view-card");
    if (target ? target !== this._config.card_id : closest !== this) return;
    if (command.action === "close") this.close();
    else if (command.action === "open") this.open();
  }

  close() {
    this._dismissedKey = this._requestedKey;
    this._hideView();
    this.dispatchEvent(new CustomEvent("embedded-view-closed", {
      bubbles: true, composed: true,
      detail: { card_id: this._config.card_id, ...this._resolved },
    }));
  }

  open() {
    this._dismissedKey = null;
    this._failedRender = null;
    if (this._hass) this.hass = this._hass;
  }

  _clearLayoutObserver() {
    this._layoutObserver?.disconnect();
    this._layoutObserver = null;
  }

  _detachView(clearDom = true) {
    this._clearLayoutObserver();
    const view = this._activeViewElement;
    this._activeViewElement = null;
    if (view) embeddedViewContexts.delete(view);
    if (clearDom) this._inner.replaceChildren();
  }

  _resetInnerThemeCache() {
    this._innerHassSynced = false;
    this._lastInnerThemeName = undefined;
    this._lastInnerThemes = undefined;
    this._lastInnerSelectedTheme = undefined;
    this._lastInnerDarkMode = undefined;
  }

  _syncInnerTheme(hass, themeName) {
    const themes = hass?.themes;
    const selectedTheme = hass?.selectedTheme;
    const darkMode = themes?.darkMode;
    if (
      this._innerHassSynced &&
      this._lastInnerThemeName === themeName &&
      this._lastInnerThemes === themes &&
      this._lastInnerSelectedTheme === selectedTheme &&
      this._lastInnerDarkMode === darkMode
    ) {
      return;
    }
    this._innerHassSynced = true;
    this._lastInnerThemeName = themeName;
    this._lastInnerThemes = themes;
    this._lastInnerSelectedTheme = selectedTheme;
    this._lastInnerDarkMode = darkMode;
    this._inner.theme = themeName;
    this._inner.hass = hass;
  }

  _applyLayoutBleed() {
    const view = this._activeViewElement;
    const layout = view?._layoutElement ||
      view?.querySelector?.("hui-sections-view, hui-masonry-view, hui-sidebar-view") ||
      view?.shadowRoot?.querySelector?.("hui-sections-view, hui-masonry-view, hui-sidebar-view");
    const root = layout?.shadowRoot;
    if (!root || !Array.isArray(root.adoptedStyleSheets)) return false;
    let sheets = root.adoptedStyleSheets;
    let changed = false;
    for (const [axis, enabled] of [["inline", this._autoBleedInline], ["block", this._autoBleedBlock]]) {
      const sheet = getLayoutBleedSheet(layout.localName, axis);
      if (!sheet) continue;
      const present = sheets.includes(sheet);
      if (enabled && !present) { sheets = [...sheets, sheet]; changed = true; }
      else if (!enabled && present) { sheets = sheets.filter((item) => item !== sheet); changed = true; }
    }
    if (changed) root.adoptedStyleSheets = sheets;
    return true;
  }

  _hideView() {
    this._invalidateRender();
    this._detachView(true);
    if (this._frame) this._frame.style.display = "none";
  }

  _getHashParamName() {
    const id = typeof this._config?.card_id === "string" ? this._config.card_id.trim() : "";
    return id || null;
  }

  _getHashTarget(currentDashboard) {
    const raw = window.location.hash.slice(1);
    const keyed = parseKeyedHash(raw);
    const paramName = this._getHashParamName();
    const states = this._config.states;
    let key;

    if (keyed) {
      if (paramName) {
        key = keyed.has(paramName) ? keyed.get(paramName) : "";
        key = key || String(this._config.default ?? "");
      } else {
        let decoded = raw;
        try { decoded = decodeURIComponent(raw); } catch (_) {}
        if (states && Object.prototype.hasOwnProperty.call(states, decoded)) {
          key = decoded;
        } else {
          key = String(this._config.default ?? "");
        }
      }
    } else {
      let decoded = raw;
      try { decoded = decodeURIComponent(decoded); } catch (_) {}
      if (!decoded) {
        key = String(this._config.default ?? "");
      } else if (states && Object.prototype.hasOwnProperty.call(states, decoded)) {
        key = decoded;
      } else if (paramName && (hashHistory.params?.has(paramName) || (!this._config.hide_when_unmatched && this._config.default !== undefined && this._config.default !== ""))) {
        // Ignore unrelated external plain hashes (e.g. Bubble Card pop-ups) for named hash cards.
        key = hashHistory.params?.get(paramName) || String(this._config.default ?? "");
      } else {
        key = decoded;
      }
    }

    this._hashKey = key;
    if (!states || !Object.prototype.hasOwnProperty.call(states, key)) {
      return { error: this._t("No matching state for hash") + ": " + key };
    }
    const mapping = states[key];
    const target = typeof mapping === "string"
      ? parseDashboardView(mapping, currentDashboard)
      : mapping && { dashboard: mapping.dashboard === "current" ? currentDashboard : mapping.dashboard || currentDashboard, view: mapping.view };
    if (!target?.dashboard || target.view === undefined || target.view === null || target.view === "") {
      return { error: this._t("Missing configuration") + ": no view for hash " + key };
    }
    return target;
  }

  async _prepareViewForEmbedding(view) {
    let generated = view;
    if (view.strategy?.type === "map") {
      const generator = document.createElement("hui-view");
      try {
        generator.hass = this._hass;
        if (typeof generator._generateConfig === "function") {
          generated = { ...view, ...await withTimeout(generator._generateConfig(view), 10000, "Map view strategy generation timed out") };
        } else {
          generated = { ...view, type: "panel", cards: [{ type: "map", show_all: true, auto_fit: true }] };
        }
      } finally {
        try { generator.hass = undefined; } catch (_) {}
      }
    }
    if ((generated.type === "panel" || generated.panel === true) && generated.cards?.some((card) => card.type === "map")) {
      // The fullscreen map overview uses a top-layer drawer that cannot be contained.
      // Keep its native map card and data, but use the regular embedded-card layout.
      const { strategy: _, panel: __, ...config } = generated;
      return { ...config, type: "masonry", cards: generated.cards.map((card) =>
        card.type === "map" ? { ...card, aspect_ratio: card.aspect_ratio || "4:3" } : card) };
    }
    return generated;
  }

  _applyPanelLayout(view) {
    const panel = view?.type === "panel" || view?.panel === true || ["map", "iframe"].includes(view?.strategy?.type);
    const configured = Number(this._config.panel_height);
    const hasConfiguredHeight = Number.isFinite(configured) && configured > 0;
    const isViewportPanel = view?.strategy?.type === "iframe" ||
      (panel && Array.isArray(view?.cards) && view.cards.length === 1 &&
        ["iframe", "webpage"].includes(view.cards[0]?.type));
    const fixedHeight = panel && (hasConfiguredHeight || isViewportPanel);

    this._inner.style.height = fixedHeight ? (hasConfiguredHeight ? configured : 400) + "px" : "";
    this._inner.style.position = panel ? "relative" : "";
    this._inner.style.contain = fixedHeight ? "layout paint" : (panel ? "layout" : "");
    this._inner.style.overflow = fixedHeight ? "hidden" : "";
    for (const side of ["left", "right", "bottom"]) {
      const property = "--view-container-inset-" + side;
      if (panel) this._inner.style.setProperty(property, "0px");
      else this._inner.style.removeProperty(property);
    }
    if (this._activeViewElement) {
      this._activeViewElement.style.display = panel ? "block" : "contents";
      this._activeViewElement.style.height = fixedHeight ? "100%" : "";
    }
    return panel;
  }

  _updateNarrow() {
    if (!this._activeViewElement) return;
    this._applyPanelLayout(this._activeViewElement._config || this._activeViewElement.viewConfig);
    if (this._applyLayoutBleed()) this._clearLayoutObserver();
    const width = this._inner.getBoundingClientRect().width;
    const nextNarrow = width > 0 ? width < 600 : Boolean(getHuiRoot()?.narrow);
    if (this._activeViewElement.narrow !== nextNarrow) {
      this._activeViewElement.narrow = nextNarrow;
    }
  }

  // applies user configuration, sets defaults, and builds the initial DOM structure
  setConfig(config) {
    this._invalidateRender();
    this._config = {
      mode: "static",               // mode: static, dynamic, or hash

      // static mode
      dashboard: undefined,         // dashboard (empty or undefined => current)
      view: undefined,              // view

      // dynamic mode
      target_entity: undefined,     // entity whose state is "dashboard/view"

      // style
      ha_card: true,
      bleed: false,
      ...normalizeConfig(config),
    };

    this._dismissedKey = null;
    this._failedRender = null;
    this._closeButton = null;
    this._inner.theme = undefined;
    this._resetInnerThemeCache();
    this._lastObservedWidth = undefined;

    // initialize DOM elements
    this.shadowRoot.replaceChildren();
    this._frame = document.createElement("div");
    this._frame.style.cssText = "display:block;width:100%;min-width:0;box-sizing:border-box;";
    this.shadowRoot.appendChild(this._frame);
    this._container.replaceChildren();
    this._detachView(true);

    // ha-card wrapper
    if (this._config.ha_card !== false) {
      const card = document.createElement("ha-card");
      card.appendChild(this._container);
      this._frame.appendChild(card);
    } else {
      this._frame.appendChild(this._container);
    }

    // bleed (only without ha-card)
    const bleedOn = this._config.ha_card === false && this._config.bleed === true;
    const hasInline = Number.isFinite(this._config.bleed_inline);
    const hasBlock = Number.isFinite(this._config.bleed_block);
    this._autoBleedInline = bleedOn && !hasInline;
    this._autoBleedBlock = bleedOn && !hasBlock;
    this._inner.style.marginInline = bleedOn && hasInline ? `-${this._config.bleed_inline}px` : "0";
    this._inner.style.marginBlock  = bleedOn && hasBlock ? `-${this._config.bleed_block}px` : "0";

    if (this._config.show_close) {
      const close = document.createElement("button");
      close.type = "button";
      this._closeButton = close;
      close.textContent = this._t("Close embedded view");
      close.style.cssText = "display:block;margin:8px 8px 4px auto;padding:6px 10px;cursor:pointer;border:1px solid var(--divider-color);border-radius:8px;background:var(--card-background-color);color:var(--primary-text-color);";
      close.addEventListener("click", (event) => { event.stopPropagation(); this.close(); });
      this._container.appendChild(close);
    }
    this._container.appendChild(this._inner);
    if (this._hass && this.isConnected) this.hass = this._hass;
  }


  // Resolve targets in the containing view's dashboard and render only the latest request.
  set hass(hass) {
    this._hass = hass;
    if (!this._config || !this.isConnected) return;
    if (this._closeButton) this._closeButton.textContent = this._t("Close embedded view");
    this._syncInnerTheme(hass, this._inner.theme);
    this._dashboardLoader.setHass(hass, { subscribe: true });

    const context = this._getSourceContext();
    const currentDashboard = context.dashboard;

    if (!currentDashboard || !context.lovelace) {
      if (!this._waitingForRoot) {
        this._waitingForRoot = true;
        const pending = this._waitFor(() => {
          const source = this._getSourceContext();
          return source.dashboard && source.lovelace;
        }, 10000, "View context not found");
        this._contextWait = pending;
        pending.then(() => {
          if (this._contextWait === pending) this.hass = this._hass;
        }).catch(() => {}).finally(() => {
          if (this._contextWait === pending) { this._contextWait = null; this._waitingForRoot = false; }
        });
      }
      return;
    }

    let effectiveDashboard;
    let effectiveView;
    if (this._config.mode === "hash") {
      const target = this._getHashTarget(currentDashboard);
      if (target.error) {
        if (this._config.hide_when_unmatched) this._hideView();
        else this._showError(target.error);
        return;
      }
      effectiveDashboard = target.dashboard;
      effectiveView = target.view;
    } else if (this._config.mode === "dynamic") {
      const entity = this._config.target_entity;
      const state = entity ? hass?.states?.[entity]?.state : undefined;
      if (!state || state === "unknown" || state === "unavailable") {
        this._showError(this._t("Missing configuration") + ": no target_entity or empty entity");
        return;
      }

      const parsed = parseDashboardView(state, currentDashboard);
      if (!parsed?.dashboard || !parsed.view) {
        this._showError(this._t("Invalid dynamic target") + ": " + state);
        return;
      }
      effectiveDashboard = parsed.dashboard;
      effectiveView = parsed.view;
    } else {
      effectiveDashboard = this._config.dashboard || currentDashboard;
      effectiveView = this._config.view;
      if (effectiveView === undefined || effectiveView === null || effectiveView === "") {
        this._showError(this._t("Missing configuration") + ": no view");
        return;
      }
    }

    const key = JSON.stringify([
      effectiveDashboard,
      effectiveView,
      this._config.mode === "hash" ? this._hashKey : null,
      this._dashboardLoader.revision,
      context.chain.map(({ dashboard, index }) => [dashboard, index]),
    ]);
    this._requestedKey = JSON.stringify([effectiveDashboard, effectiveView, this._config.mode === "hash" ? this._hashKey : null]);
    if (this._dismissedKey === this._requestedKey) { this._hideView(); return; }
    this._dismissedKey = null;
    this._frame.style.display = "block";
    if (this._activeViewElement && this._renderKey === key && this._renderSourceConfig === context.lovelace.config) {
      // Returning to the active target also cancels a different pending target.
      if (this._pendingRender) {
        this._renderGeneration += 1;
        this._pendingRender = null;
      }
      this._activeViewElement.hass = hass;
      return;
    }
    if (this._pendingRender?.key === key && this._pendingRender.sourceConfig === context.lovelace.config) return;
    if (this._failedRender?.key === key && this._failedRender.sourceConfig === context.lovelace.config) return;
    this._failedRender = null;

    const generation = ++this._renderGeneration;
    this._pendingRender = { key, generation, sourceConfig: context.lovelace.config };
    this._renderTarget(effectiveDashboard, effectiveView, context, generation, key)
      .catch((err) => {
        if (this._isCurrentRender(generation)) {
          if (err?.code === "not_found" || err?.code === "config_not_found" ||
              /not a supported Lovelace dashboard|The dashboard has no views|Invalid dashboard strategy|dashboard not found/i.test(String(err?.message || ""))) {
            this._failedRender = { key, sourceConfig: context.lovelace.config, dashboard: effectiveDashboard };
          }
          this._showError(this._t("Error loading view") + ": " + (err?.message || err));
        }
      })
      .finally(() => {
        if (this._pendingRender?.generation === generation) this._pendingRender = null;
      });
  }


  // Resolve the actual view before checking its canonical identity against this branch.
  async _renderTarget(dashboardPath, viewPath, context, generation, key) {
    this._clearLayoutObserver();
    const external = dashboardPath !== context.dashboard;
    let lovelace = context.lovelace;
    if (external) {
      const config = await this._dashboardLoader.load(dashboardPath);
      if (!this._isCurrentRender(generation)) return;
      lovelace = { config, urlPath: dashboardPath, editMode: false };
    }

    let views = Array.isArray(lovelace?.config?.views) ? lovelace.config.views : [];
    let index = this._resolveViewIndex(views, viewPath);
    if (index < 0 && external) {
      const config = await this._dashboardLoader.load(dashboardPath, { force: true });
      if (!this._isCurrentRender(generation)) return;
      lovelace = { config, urlPath: dashboardPath, editMode: false };
      views = Array.isArray(config?.views) ? config.views : [];
      index = this._resolveViewIndex(views, viewPath);
    }
    if (!this._isCurrentRender(generation)) return;

    if (index < 0) {
      this._failedRender = { key, sourceConfig: context.lovelace.config, dashboard: dashboardPath };
      this._showError(this._t("View not found") + ": " + viewPath);
      return;
    }
    const view = views[index];
    if (!isViewVisible(view, this._hass)) {
      this._failedRender = { key, sourceConfig: context.lovelace.config, dashboard: dashboardPath };
      this._showError(this._t("View not visible for this user"));
      return;
    }

    const target = { dashboard: dashboardPath, index, view: view.path ?? String(index) };
    const chain = [...context.chain, target];
    if (context.chain.some((entry) => entry.dashboard === dashboardPath && entry.index === index)) {
      const path = chain.map((entry) => entry.dashboard + "/" + entry.view).join(" -> ");
      this._failedRender = { key, sourceConfig: context.lovelace.config, dashboard: dashboardPath };
      this._showError(this._t("Recursive embedding blocked") + ": " + path);
      return;
    }

    const excludedCardTypes = [...new Set([...(context.excludedCardTypes || []), ...(Array.isArray(this._config.exclude_card_types) ? this._config.exclude_card_types : [])])];
    const preparedView = await this._prepareViewForEmbedding(view);
    if (!this._isCurrentRender(generation)) return;
    const renderedView = filterCardTypes(preparedView, excludedCardTypes);
    const renderConfig = { ...lovelace.config, views: [...views] };
    renderConfig.views[index] = renderedView;
    const renderLovelace = {
      ...lovelace,
      config: renderConfig,
      editMode: false,
      enableFullEditMode: () => {},
      setEditMode: () => {},
      saveConfig: async () => {},
      deleteConfig: async () => {},
      showToast: () => {},
    };
    this._detachView(false);
    this._lastObservedWidth = undefined;
    this._applyPanelLayout(renderedView);
    this._syncInnerTheme(this._hass, view.theme);
    const huiview = document.createElement("hui-view");
    embeddedViewContexts.set(huiview, { dashboard: dashboardPath, lovelace, chain, excludedCardTypes });
    huiview.setAttribute("style", "margin:0;padding:0;display:contents;");
    huiview.hass = this._hass;
    huiview.narrow = false;
    huiview.lovelace = renderLovelace;
    huiview.index = index;
    huiview.isStrategyView = Boolean(renderedView.strategy);
    if (renderedView.strategy) huiview.strategy = renderedView.strategy;
    huiview.viewConfig = renderedView;

    this._inner.replaceChildren(huiview);
    this._activeViewElement = huiview;
    if ((this._autoBleedInline || this._autoBleedBlock) && !this._applyLayoutBleed()) {
      this._layoutObserver = new MutationObserver(() => {
        if (this._applyLayoutBleed()) this._clearLayoutObserver();
      });
      this._layoutObserver.observe(huiview.shadowRoot || huiview, { childList: true, subtree: true });
    }
    const complete = huiview._initialRenderComplete || huiview.initialRenderComplete;
    if (complete?.then) complete.then(() => {
      if (this.isConnected && this._activeViewElement === huiview) this._updateNarrow();
    }).catch(() => {});
    this._resolved = { view: viewPath, dashboard: dashboardPath };
    this._renderKey = key;
    this._renderSourceConfig = context.lovelace.config;
    this._updateNarrow();
  }


  // Walk the composed DOM so nested cards inherit only their own ancestors.
  _getSourceContext() {
    let hostView;
    for (let node = this.assignedSlot || this.parentNode; node; node = node.assignedSlot || node.parentNode || node.host) {
      const inherited = embeddedViewContexts.get(node);
      if (inherited) return inherited;
      if (!hostView && node.localName === "hui-view") hostView = node;
    }

    const lovelace = hostView?.lovelace || getHuiRoot()?.lovelace;
    const segments = window.location.pathname.split("/").filter(Boolean);
    const dashboard = lovelace?.urlPath ||
      (segments[0] === "lovelace" || (lovelace && !segments.length) ? "lovelace" : null);
    const views = Array.isArray(lovelace?.config?.views) ? lovelace.config.views : [];
    let index = hostView?.viewConfig ? views.indexOf(hostView.viewConfig) : -1;
    if (index < 0 && hostView?.viewConfig?.path !== undefined) {
      index = this._resolveViewIndex(views, hostView.viewConfig.path);
    }
    if (index < 0 && Number.isInteger(hostView?.index) && hostView.index >= 0 && hostView.index < views.length) {
      index = hostView.index;
    }
    if (index < 0 && dashboard) {
      const position = segments.indexOf(dashboard);
      if (position >= 0 || !segments.length) {
        let path = position >= 0 ? segments[position + 1] ?? "0" : "0";
        try { path = decodeURIComponent(path); } catch (_) {}
        index = this._resolveViewIndex(views, path);
      }
    }

    const chain = dashboard && index >= 0
      ? [{ dashboard, index, view: views[index].path ?? String(index) }]
      : [];
    return { dashboard, lovelace, chain };
  }


  // Paths take precedence over numeric aliases; identities use the original array index.
  _resolveViewIndex(views, path) {
    const direct = views.findIndex((view) => view?.path === path);
    if (direct >= 0) return direct;
    const index = this._convertToIndex(typeof path === "number" ? String(path) : path);
    return index !== null && index >= 0 && index < views.length ? index : -1;
  }


  _invalidateRender() {
    this._renderGeneration += 1;
    this._pendingRender = null;
    this._renderKey = null;
  }


  _isCurrentRender(generation) {
    return this.isConnected && this._renderGeneration === generation;
  }


  // accepts "0", "1", ... or "index-0" style and returns a number or null
  _convertToIndex(path) {
    if (typeof path !== "string") return null;
    const m = path.match(/^(?:index-)?(\d+)$/);
    return m ? Number(m[1]) : null;
  }


  // Invalidate pending work and render labels as text, including user-supplied view paths.
  _showError(msg) {
    this._detachView(false);
    this._invalidateRender();
    if (this._frame) this._frame.style.display = "block";
    this._resetInnerThemeCache();
    this._inner.theme = undefined;
    this._applyPanelLayout();
    const warning = document.createElement("hui-warning");
    warning.title = msg;
    const message = document.createElement("div");
    message.textContent = msg;
    message.style.whiteSpace = "normal";
    message.style.overflowWrap = "anywhere";
    warning.appendChild(message);
    this._inner.replaceChildren(warning);
  }


  // Every pending wait has a cancellation path, including detach/reconnect.
  async _waitFor(fn, timeout = 8000, message = "Timeout") {
    const start = performance.now();
    return new Promise((resolve, reject) => {
      const task = { timer: null, cancel: null };
      let settled = false;
      const finish = (value, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(task.timer);
        this._waitForTasks.delete(task);
        if (error) reject(error);
        else resolve(value);
      };
      task.cancel = () => finish(undefined, new Error("Card disconnected"));
      this._waitForTasks.add(task);
      const tick = () => {
        if (!this.isConnected) { task.cancel(); return; }
        try {
          const value = fn();
          if (value) { finish(value); return; }
        } catch (_) {}
        if (performance.now() - start >= timeout) {
          finish(undefined, new Error(message));
          return;
        }
        task.timer = setTimeout(tick, 100);
      };
      tick();
    });
  }


  // returns the custom editor element used in the Lovelace UI
  static getConfigElement() { return document.createElement("embedded-view-card-editor"); }

  // provides a minimal default config when the card is first added
  static getStubConfig() { return { type: "custom:embedded-view-card", view: "" }; }

  // translate
  _t(key, vars) {
    return i18n(this._hass, key, vars);
  }
}
if (!customElements.get("embedded-view-card")) customElements.define("embedded-view-card", EmbeddedViewCard);








const EDITOR_STYLES = `
  .evc-editor {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 4px 8px 8px;
    color: var(--primary-text-color, #111);
    font-family: var(--paper-font-body1_-_font-family, inherit);
  }
  .evc-grid-2 {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
    gap: 12px;
  }
  .evc-field {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
    position: relative;
  }
  .evc-label {
    font-size: 12.5px;
    font-weight: 500;
    color: var(--secondary-text-color, #555);
  }
  .evc-control {
    position: relative;
    display: flex;
    align-items: center;
    width: 100%;
    min-width: 0;
  }
  .evc-input {
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    padding: 9px 11px;
    border: 1px solid var(--divider-color, rgba(127, 127, 127, 0.35));
    border-radius: 10px;
    background: var(--card-background-color, #fff);
    color: var(--primary-text-color, #111);
    font: inherit;
    font-size: 13.5px;
    text-overflow: ellipsis;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
  }
  .evc-input.evc-pad-1 {
    padding-right: 32px;
  }
  .evc-input[type="number"].evc-pad-1::-webkit-inner-spin-button,
  .evc-input[type="number"].evc-pad-1::-webkit-outer-spin-button {
    -webkit-appearance: none;
    margin: 0;
  }
  .evc-input[type="number"].evc-pad-1 {
    -moz-appearance: textfield;
  }
  .evc-input.evc-pad-2 {
    padding-right: 54px;
  }
  .evc-input:focus,
  .evc-select-btn:focus,
  .evc-select-btn[aria-expanded="true"] {
    outline: none;
    border-color: var(--primary-color, #03a9f4);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary-color, #03a9f4) 22%, transparent);
  }
  .evc-select-btn {
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 9px 10px 9px 11px;
    border: 1px solid var(--divider-color, rgba(127, 127, 127, 0.35));
    border-radius: 10px;
    background: var(--card-background-color, #fff);
    color: var(--primary-text-color, #111);
    font: inherit;
    font-size: 13.5px;
    text-align: left;
    cursor: pointer;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
  }
  .evc-select-btn span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .evc-control-actions {
    position: absolute;
    right: 4px;
    display: inline-flex;
    align-items: center;
    gap: 1px;
  }
  .evc-inline-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: none;
    border-radius: 999px;
    background: transparent;
    color: var(--secondary-text-color, #666);
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease, transform 0.15s ease;
  }
  .evc-inline-btn:hover {
    background: var(--secondary-background-color, rgba(127, 127, 127, 0.16));
    color: var(--primary-text-color, #111);
  }
  .evc-inline-btn[hidden] {
    display: none;
  }
  .evc-select-btn[aria-expanded="true"] .evc-caret,
  .evc-inline-btn[aria-expanded="true"] .evc-caret {
    transform: rotate(180deg);
  }
  .evc-caret {
    transition: transform 0.16s ease;
    color: var(--secondary-text-color, #666);
    flex-shrink: 0;
  }
  /* One menu per dropdown. It is a manual popover (top layer), so no dialog can clip it. */
  .evc-menu {
    position: fixed;
    z-index: 1000;
    box-sizing: border-box;
    margin: 0;
    overflow-y: auto;
    padding: 5px;
    border: 1px solid var(--divider-color, rgba(127, 127, 127, 0.3));
    border-radius: 12px;
    background: var(--card-background-color, #fff);
    color: var(--primary-text-color, #111);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.22);
    display: none;
    flex-direction: column;
    gap: 2px;
  }
  .evc-menu.evc-open {
    display: flex;
  }
  .evc-menu-item > span {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .evc-menu-item {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    width: 100%;
    padding: 8px 10px;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: var(--primary-text-color, #111);
    font: inherit;
    font-size: 13px;
    text-align: left;
    cursor: pointer;
    transition: background-color 0.12s ease;
  }
  .evc-menu-item:hover {
    background: var(--secondary-background-color, rgba(127, 127, 127, 0.14));
  }
  .evc-menu-item[aria-selected="true"] {
    background: color-mix(in srgb, var(--primary-color, #03a9f4) 14%, transparent);
    color: var(--primary-color, #03a9f4);
    font-weight: 600;
  }
  .evc-menu-sub {
    font-size: 11.5px;
    color: var(--secondary-text-color, #666);
    font-weight: 400;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 100%;
  }
  .evc-check {
    display: flex;
    align-items: center;
    gap: 9px;
    cursor: pointer;
    font-size: 13.5px;
    user-select: none;
  }
  .evc-check input {
    width: 16px;
    height: 16px;
    margin: 0;
    accent-color: var(--primary-color, #03a9f4);
    cursor: pointer;
  }
  .evc-hint {
    font-size: 12px;
    line-height: 1.45;
    color: var(--secondary-text-color, #666);
  }
  .evc-preview {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    border: 1px solid var(--divider-color, rgba(127, 127, 127, 0.3));
    border-radius: 10px;
    background: var(--secondary-background-color, rgba(127, 127, 127, 0.06));
    font-size: 12.5px;
    overflow-wrap: anywhere;
  }
  .evc-preview code {
    font-family: var(--code-font-family, monospace);
    font-size: 12px;
  }
  .evc-states-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-bottom: 6px;
    border-bottom: 1px solid var(--divider-color, rgba(127, 127, 127, 0.25));
  }
  .evc-states-title {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    font-weight: 600;
    color: var(--primary-text-color, #111);
  }
  .evc-count {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 20px;
    height: 20px;
    padding: 0 6px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    background: var(--secondary-background-color, rgba(127, 127, 127, 0.14));
    color: var(--secondary-text-color, #555);
  }
  .evc-icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 999px;
    background: transparent;
    color: var(--primary-text-color, #111);
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
  }
  .evc-icon-btn:hover {
    background: var(--secondary-background-color, rgba(127, 127, 127, 0.14));
  }
  .evc-icon-btn.evc-add:hover {
    color: var(--primary-color, #03a9f4);
  }
  .evc-icon-btn.evc-remove {
    width: 28px;
    height: 28px;
    color: var(--secondary-text-color, #666);
  }
  .evc-icon-btn.evc-remove:hover {
    color: var(--error-color, #db4437);
    background: color-mix(in srgb, var(--error-color, #db4437) 14%, transparent);
  }
  .evc-states-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .evc-state-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px 12px;
    border: 1px solid var(--divider-color, rgba(127, 127, 127, 0.28));
    border-radius: 12px;
    background: var(--secondary-background-color, rgba(127, 127, 127, 0.05));
  }
  .evc-state-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .evc-state-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: var(--code-font-family, monospace);
    font-size: 11.5px;
    font-weight: 600;
    padding: 3px 9px;
    border-radius: 999px;
    background: var(--card-background-color, #fff);
    border: 1px solid var(--divider-color, rgba(127, 127, 127, 0.25));
    color: var(--primary-color, #03a9f4);
    cursor: pointer;
    max-width: calc(100% - 36px);
    transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease;
  }
  .evc-state-badge:hover {
    border-color: var(--primary-color, #03a9f4);
    background: color-mix(in srgb, var(--primary-color, #03a9f4) 10%, var(--card-background-color, #fff));
  }
  .evc-state-badge.evc-copied {
    color: var(--success-color, #2e7d32);
    border-color: var(--success-color, #2e7d32);
  }
  .evc-state-badge span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .evc-state-badge svg {
    flex-shrink: 0;
    opacity: 0.85;
  }
  .evc-state-fields {
    display: grid;
    grid-template-columns: minmax(80px, 0.7fr) minmax(150px, 1.4fr) minmax(105px, 1fr);
    gap: 8px;
  }
  @media (max-width: 420px) {
    .evc-state-fields {
      grid-template-columns: 1fr;
    }
  }
  .evc-state-fields .evc-input {
    padding-top: 7px;
    padding-bottom: 7px;
    font-size: 13px;
  }
  .evc-details {
    border: 1px solid var(--divider-color, rgba(127, 127, 127, 0.28));
    border-radius: 12px;
    background: var(--card-background-color, transparent);
  }
  .evc-details summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 11px 14px;
    cursor: pointer;
    font-size: 13.5px;
    font-weight: 600;
    list-style: none;
    user-select: none;
    border-radius: 12px;
    background: var(--secondary-background-color, rgba(127, 127, 127, 0.06));
  }
  .evc-details[open] summary {
    border-bottom-left-radius: 0;
    border-bottom-right-radius: 0;
  }
  .evc-details summary::-webkit-details-marker {
    display: none;
  }
  .evc-details .evc-chevron {
    transition: transform 0.18s ease;
    color: var(--secondary-text-color, #666);
  }
  .evc-details[open] .evc-chevron {
    transform: rotate(180deg);
  }
  .evc-details-body {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 14px;
    border-top: 1px solid var(--divider-color, rgba(127, 127, 127, 0.22));
  }
  .evc-bleed-group {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding-left: 12px;
    border-left: 2px solid var(--divider-color, rgba(127, 127, 127, 0.28));
  }
`;

const ICON_PATHS = {
  plus: "M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z",
  trash: "M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z",
  chevron: "M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6z",
  close: "M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z",
  copy: "M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z",
  check: "M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z",
};

let editorSequence = 0;

class EmbeddedViewCardEditor extends HTMLElement {
  constructor() {
    super();
    this._config = {};
    this._configJSON = "";
    this._loader = new DashboardConfigLoader((updatedDashboard) => {
      this._viewOptions.delete(updatedDashboard);
      this._viewLoads.delete(updatedDashboard);
    });
    this._viewOptions = new Map();
    this._viewLoads = new Map();
    this._uid = "embedded-editor-" + (++editorSequence);
    this._controlIndex = 0;
    this._optionsOpen = false;
    this._openMenu = null;
    this._onDocumentPointerDown = (event) => {
      if (this._openMenu && !event.composedPath().includes(this._openMenu.host)) {
        this._closeMenus();
      }
    };
    // Menus are positioned once, so close them when the page scrolls or resizes (except inside the menu).
    this._onViewportChange = (event) => {
      if (!this._openMenu) return;
      if (event.target instanceof Node && this._openMenu.menu.contains(event.target)) return;
      this._closeMenus();
    };
  }

  connectedCallback() {
    document.addEventListener("pointerdown", this._onDocumentPointerDown, true);
    window.addEventListener("scroll", this._onViewportChange, true);
    window.addEventListener("resize", this._onViewportChange);
    if (this._hass) this._loader.setHass(this._hass, { subscribe: true });
    if (!this._rendered) this._render();
  }

  disconnectedCallback() {
    document.removeEventListener("pointerdown", this._onDocumentPointerDown, true);
    window.removeEventListener("scroll", this._onViewportChange, true);
    window.removeEventListener("resize", this._onViewportChange);
    this._closeMenus();
    this._loader.disconnect();
    this._viewLists = new Map();
  }

  setConfig(config) {
    const normalized = normalizeConfig(config);
    const serialized = JSON.stringify(normalized);
    if (serialized === this._configJSON) return;
    this._config = normalized;
    this._configJSON = serialized;
    this._render();
    if (serialized !== JSON.stringify(config || {})) this._updateConfig();
  }

  set hass(hass) {
    const previous = this._hass;
    this._hass = hass;
    const revision = this._loader.revision;
    this._loader.setHass(hass, { subscribe: this.isConnected });
    if (revision !== this._loader.revision) { this._viewOptions.clear(); this._viewLoads.clear(); }
    if (!this._rendered || previous?.panels !== hass?.panels ||
        previous?.locale?.language !== hass?.locale?.language || revision !== this._loader.revision) {
      this._render();
    } else {
      this._updatePreview();
      this._updateEntityList();
    }
  }

  _commit(values, rebuild = false) {
    this._config = normalizeConfig({ ...this._config, ...values });
    this._configJSON = JSON.stringify(this._config);
    this._updateConfig();
    if (rebuild) this._render();
    else this._updatePreview();
  }

  _updateConfig() {
    this.dispatchEvent(new CustomEvent("config-changed", {
      bubbles: true, composed: true,
      detail: { config: structuredClone(this._config) },
    }));
  }

  _closeMenus(except = null) {
    if (this._openMenu && this._openMenu !== except) {
      this._openMenu.close();
      this._openMenu = null;
    }
  }

  _isMenuOpen(menu) {
    return menu.classList.contains("evc-open");
  }

  // Show a menu in the browser's top layer (Popover API) so dialogs can never clip it.
  _showMenu(menu, anchor, minWidth = 0) {
    menu.classList.add("evc-open");
    try { menu.showPopover?.(); } catch (_) {}
    const rect = anchor.getBoundingClientRect();
    const margin = 8;
    const width = Math.min(Math.max(rect.width, minWidth), window.innerWidth - margin * 2);
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
    const below = window.innerHeight - rect.bottom - margin;
    const above = rect.top - margin;
    const openUp = below < 200 && above > below;
    const maxHeight = Math.max(120, Math.min(320, (openUp ? above : below) - 4));
    Object.assign(menu.style, {
      inset: "auto",
      width: width + "px",
      left: left + "px",
      maxHeight: maxHeight + "px",
      top: openUp ? "auto" : rect.bottom + 4 + "px",
      bottom: openUp ? window.innerHeight - rect.top + 4 + "px" : "auto",
    });
  }

  _hideMenu(menu) {
    menu.classList.remove("evc-open");
    try { if (menu.matches(":popover-open")) menu.hidePopover(); } catch (_) {}
  }

  async _copyText(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {}
    let area;
    try {
      area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;";
      document.body.append(area);
      area.select();
      return document.execCommand("copy");
    } catch (_) {
      return false;
    } finally {
      area?.remove();
    }
  }

  _svgIcon(pathData, size = 18) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(ns, "path");
    path.setAttribute("fill", "currentColor");
    path.setAttribute("d", pathData);
    svg.append(path);
    return svg;
  }

  _selectField(parent, label, value, options, change) {
    const wrap = document.createElement("div");
    wrap.className = "evc-field";
    const caption = document.createElement("span");
    caption.className = "evc-label";
    caption.textContent = this._t(label);
    wrap.append(caption);

    const control = document.createElement("div");
    control.className = "evc-control";
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "evc-select-btn";
    trigger.setAttribute("role", "combobox");
    trigger.setAttribute("aria-label", this._t(label));
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    const current = options.find(([itemValue]) => itemValue === value) || options[0];
    const text = document.createElement("span");
    text.textContent = this._t(current[1]);
    const caret = this._svgIcon(ICON_PATHS.chevron, 18);
    caret.classList.add("evc-caret");
    trigger.append(text, caret);
    control.append(trigger);

    const menu = document.createElement("div");
    menu.className = "evc-menu";
    menu.setAttribute("role", "listbox");
    menu.setAttribute("popover", "manual");
    const handle = {
      host: wrap,
      menu,
      close: () => {
        this._hideMenu(menu);
        trigger.setAttribute("aria-expanded", "false");
      },
    };
    const open = () => {
      this._closeMenus(handle);
      this._showMenu(menu, control);
      trigger.setAttribute("aria-expanded", "true");
      this._openMenu = handle;
    };
    for (const [itemValue, itemLabel] of options) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "evc-menu-item";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(itemValue === value));
      btn.textContent = this._t(itemLabel);
      btn.addEventListener("click", () => {
        handle.close();
        this._openMenu = null;
        if (itemValue !== value) change(itemValue);
      });
      menu.append(btn);
    }
    trigger.addEventListener("click", () => {
      if (!this._isMenuOpen(menu)) open();
      else { handle.close(); this._openMenu = null; }
    });
    const onEscape = (event) => {
      if (event.key === "Escape" && this._isMenuOpen(menu)) {
        event.preventDefault();
        event.stopPropagation();
        handle.close();
        this._openMenu = null;
        trigger.focus();
      }
    };
    trigger.addEventListener("keydown", (event) => {
      if (event.key === "Escape") onEscape(event);
      else if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
      }
    });
    menu.addEventListener("keydown", onEscape);
    wrap.append(control, menu);
    parent.append(wrap);
    return { trigger, menu };
  }

  _field(parent, label, value, change, { type = "text", list, placeholder, min, max, clearable = false } = {}) {
    const wrap = document.createElement("div");
    wrap.className = "evc-field";
    const caption = document.createElement("label");
    caption.className = "evc-label";
    const inputId = this._uid + "-input-" + (++this._controlIndex);
    caption.setAttribute("for", inputId);
    caption.textContent = this._t(label);
    wrap.append(caption);

    const control = document.createElement("div");
    control.className = "evc-control";
    const input = document.createElement("input");
    input.id = inputId;
    input.className = "evc-input";
    input.type = type;
    input.value = value ?? "";
    input.setAttribute("aria-label", this._t(label));
    if (placeholder) input.placeholder = placeholder;
    if (min !== undefined) input.min = String(min);
    if (max !== undefined) input.max = String(max);
    input.addEventListener("change", () => change(input.value, input));
    control.append(input);

    const actions = document.createElement("div");
    actions.className = "evc-control-actions";
    let clearBtn = null;
    let onClear = null;
    const syncClear = () => {
      const hasValue = Boolean(input.value);
      if (clearBtn) clearBtn.hidden = !hasValue;
      // Reserve room for the caret (and the clear button only when it is visible).
      if (list) {
        input.classList.toggle("evc-pad-2", hasValue);
        input.classList.toggle("evc-pad-1", !hasValue);
      } else if (clearable) {
        input.classList.toggle("evc-pad-1", hasValue);
      }
    };
    if (clearable || list) {
      clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "evc-inline-btn";
      clearBtn.setAttribute("aria-label", this._t("Clear") + " " + this._t(label));
      clearBtn.title = this._t("Clear");
      clearBtn.append(this._svgIcon(ICON_PATHS.close, 14));
      clearBtn.addEventListener("pointerdown", (event) => event.preventDefault());
      clearBtn.addEventListener("click", () => {
        input.value = "";
        syncClear();
        change("", input);
        input.focus();
        onClear?.();
      });
      actions.append(clearBtn);
      input.addEventListener("input", syncClear);
      syncClear();
    }

    if (list) {
      // No native <datalist>: the custom menu below is the only suggestion popup.
      input.setAttribute("autocomplete", "off");
      input.setAttribute("aria-haspopup", "listbox");

      const menu = document.createElement("div");
      menu.className = "evc-menu";
      menu.setAttribute("role", "listbox");
      menu.setAttribute("popover", "manual");

      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "evc-inline-btn";
      toggleBtn.setAttribute("aria-label", this._t(label));
      toggleBtn.setAttribute("aria-expanded", "false");
      const caret = this._svgIcon(ICON_PATHS.chevron, 16);
      caret.classList.add("evc-caret");
      toggleBtn.append(caret);
      actions.append(toggleBtn);
      control.append(actions);
      wrap.append(control, menu);
      parent.append(wrap);

      const state = { options: [], filter: false };
      const handle = {
        host: wrap,
        menu,
        close: () => {
          this._hideMenu(menu);
          toggleBtn.setAttribute("aria-expanded", "false");
        },
      };
      const renderMenu = () => {
        const query = state.filter ? input.value.trim().toLowerCase() : "";
        const items = query
          ? state.options.filter((item) => item.value.toLowerCase().includes(query) || item.label.toLowerCase().includes(query))
          : state.options;
        menu.replaceChildren();
        for (const item of items.slice(0, 100)) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "evc-menu-item";
          btn.setAttribute("role", "option");
          btn.setAttribute("aria-selected", String(item.value === input.value));
          const main = document.createElement("span");
          main.textContent = item.value;
          btn.append(main);
          if (item.label && item.label !== item.value) {
            const sub = document.createElement("span");
            sub.className = "evc-menu-sub";
            sub.textContent = item.label;
            btn.append(sub);
          }
          btn.addEventListener("pointerdown", (event) => event.preventDefault());
          btn.addEventListener("click", () => {
            input.value = item.value;
            syncClear();
            handle.close();
            this._openMenu = null;
            change(item.value, input);
          });
          menu.append(btn);
        }
        return items.length > 0;
      };
      const openMenu = (filtered) => {
        state.filter = filtered;
        if (!renderMenu()) { handle.close(); return; }
        this._closeMenus(handle);
        this._showMenu(menu, control, 300);
        toggleBtn.setAttribute("aria-expanded", "true");
        this._openMenu = handle;
      };

      // Opening the dropdown always shows all options unfiltered; typing filters live.
      onClear = () => { if (this._isMenuOpen(menu)) openMenu(false); };
      const onEscape = (event) => {
        if (event.key === "Escape" && this._isMenuOpen(menu)) {
          event.preventDefault();
          event.stopPropagation();
          handle.close();
          this._openMenu = null;
          input.focus();
        }
      };
      input.addEventListener("focus", () => openMenu(false));
      input.addEventListener("click", () => { if (!this._isMenuOpen(menu)) openMenu(false); });
      input.addEventListener("input", () => openMenu(Boolean(input.value.trim())));
      input.addEventListener("keydown", onEscape);
      menu.addEventListener("keydown", onEscape);
      toggleBtn.addEventListener("pointerdown", (event) => event.preventDefault());
      toggleBtn.addEventListener("click", () => {
        if (!this._isMenuOpen(menu)) { input.focus(); openMenu(false); }
        else { handle.close(); this._openMenu = null; }
      });

      const setOptions = (options) => {
        state.options = options;
        if (this._isMenuOpen(menu)) renderMenu();
      };
      setOptions(list);
      return { input, setOptions };
    }

    if (clearBtn) control.append(actions);
    wrap.append(control);
    parent.append(wrap);
    return { input };
  }

  _checkbox(parent, label, checked, change) {
    const wrap = document.createElement("label");
    wrap.className = "evc-check";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = checked;
    input.setAttribute("aria-label", this._t(label));
    input.addEventListener("change", () => change(input.checked));
    wrap.append(input, document.createTextNode(this._t(label)));
    parent.append(wrap);
  }

  _currentDashboard() {
    return getHuiRoot()?.lovelace?.urlPath || "lovelace";
  }

  _dashboardField(parent, value, change) {
    return this._field(parent, "Choose a dashboard", value, change, {
      placeholder: this._t("(current dashboard)"),
      list: listDashboards(this._hass),
    });
  }

  _viewField(parent, dashboard, value, change) {
    const key = dashboard || this._currentDashboard();
    const field = this._field(parent, "Choose a view", value, change, {
      list: this._viewOptions.get(key) || [],
    });
    if (!this._viewLists.has(key)) this._viewLists.set(key, []);
    this._viewLists.get(key).push(field.setOptions);
    this._ensureViews(key);
    return field;
  }

  _ensureViews(key) {
    if (this._viewOptions.has(key) || this._viewLoads.has(key)) return;
    const revision = this._loader.revision;
    const request = this._loadViewsFor(key).then((options) => {
      if (revision !== this._loader.revision) return;
      this._viewOptions.set(key, options.map((item) => ({ value: item.path, label: item.title + " (" + item.path + ")" })));
      for (const updateList of this._viewLists.get(key) || []) updateList(this._viewOptions.get(key));
    }).catch((error) => {
      if (this._loadStatus) this._loadStatus.textContent = this._t("Error loading view") + ": " + (error?.message || error);
    }).finally(() => {
      if (this._viewLoads.get(key) === request) this._viewLoads.delete(key);
    });
    this._viewLoads.set(key, request);
  }

  async _loadViewsFor(urlPath) {
    const current = getHuiRoot()?.lovelace;
    const config = current && (current.urlPath || "lovelace") === urlPath
      ? current.config : await this._loader.load(urlPath);
    return (config?.views || []).map((view, index) => ({ view, index }))
      .filter(({ view }) => isViewVisible(view, this._hass))
      .map(({ view, index }) => ({ path: String(view.path ?? index), title: view.title || view.name || view.path || "Index " + index }));
  }

  _updateEntityList() {
    if (!this._setEntityOptions) return;
    const entities = Object.keys(this._hass?.states || {});
    if (entities.length === this._entityCount) return;
    this._entityCount = entities.length;
    this._setEntityOptions(entities.sort().map((value) => ({ value, label: value })));
  }

  _updatePreview() {
    if (!this._previewState) return;
    const state = this._hass?.states?.[this._config.target_entity]?.state;
    const parsed = parseDashboardView(state, this._currentDashboard());
    this._previewState.textContent = state ?? "-";
    this._previewParsed.textContent = parsed
      ? parsed.dashboard + "/" + parsed.view : this._t("invalid or empty");
  }

  _hashRows(parent) {
    const states = this._config.states || {};
    const entries = Object.entries(states);
    const cardId = typeof this._config.card_id === "string" ? this._config.card_id.trim() : "";

    // Header bar with "+" button similar to Home Assistant's Horizontal Stack editor.
    const head = document.createElement("div");
    head.className = "evc-states-head";
    const title = document.createElement("div");
    title.className = "evc-states-title";
    title.append(document.createTextNode(this._t("States")));
    const count = document.createElement("span");
    count.className = "evc-count";
    count.textContent = String(entries.length);
    title.append(count);

    const add = document.createElement("button");
    add.type = "button";
    add.className = "evc-icon-btn evc-add";
    add.setAttribute("aria-label", this._t("Add state"));
    add.title = this._t("Add state");
    add.append(this._svgIcon(ICON_PATHS.plus, 20));
    add.addEventListener("click", () => {
      let number = 1;
      while (Object.prototype.hasOwnProperty.call(this._config.states, "state" + number)) number += 1;
      this._commit({ states: { ...this._config.states, ["state" + number]: { view: "" } } }, true);
    });
    head.append(title, add);
    parent.append(head);

    const rows = document.createElement("div");
    rows.className = "evc-states-list";
    parent.append(rows);

    for (const [key, original] of entries) {
      const state = typeof original === "string" ? parseDashboardView(original, this._currentDashboard()) || {} : original || {};
      const row = document.createElement("div");
      row.className = "evc-state-card";

      const top = document.createElement("div");
      top.className = "evc-state-top";
      const hashText = cardId ? "#" + encodeURIComponent(cardId) + "=" + encodeURIComponent(key) : "#" + encodeURIComponent(key);
      const badge = document.createElement("button");
      badge.type = "button";
      badge.className = "evc-state-badge";
      badge.setAttribute("aria-label", this._t("Copy hash") + " " + hashText);
      badge.title = this._t("Copy hash");
      const badgeLabel = document.createElement("span");
      badgeLabel.textContent = hashText;
      let copyIcon = this._svgIcon(ICON_PATHS.copy, 13);
      badge.append(badgeLabel, copyIcon);
      let copyTimer = null;
      badge.addEventListener("click", async () => {
        const copied = await this._copyText(hashText);
        if (!copied) return;
        clearTimeout(copyTimer);
        badge.classList.add("evc-copied");
        badge.title = this._t("Copied");
        const checkIcon = this._svgIcon(ICON_PATHS.check, 13);
        copyIcon.replaceWith(checkIcon);
        copyIcon = checkIcon;
        copyTimer = setTimeout(() => {
          badge.classList.remove("evc-copied");
          badge.title = this._t("Copy hash");
          const nextIcon = this._svgIcon(ICON_PATHS.copy, 13);
          copyIcon.replaceWith(nextIcon);
          copyIcon = nextIcon;
        }, 1500);
      });

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "evc-icon-btn evc-remove";
      remove.setAttribute("aria-label", this._t("Remove"));
      remove.title = this._t("Remove");
      remove.append(this._svgIcon(ICON_PATHS.trash, 17));
      remove.addEventListener("click", () => {
        this._commit({
          states: Object.fromEntries(Object.entries(this._config.states).filter(([name]) => name !== key)),
          ...(this._config.default === key ? { default: undefined } : {}),
        }, true);
      });
      top.append(badge, remove);
      row.append(top);

      const fields = document.createElement("div");
      fields.className = "evc-state-fields";
      const update = (change) => {
        this._commit({ states: { ...this._config.states, [key]: { ...state, ...change } } }, true);
      };
      this._field(fields, "Hash key", key, (next, input) => {
        if (!next || (next !== key && Object.prototype.hasOwnProperty.call(states, next))) {
          input.setCustomValidity(this._t("Hash keys must be unique and non-empty"));
          input.reportValidity();
          return;
        }
        input.setCustomValidity("");
        const updated = Object.entries(this._config.states).map(([name, value]) => [name === key ? next : name, value]);
        this._commit({ states: Object.fromEntries(updated), ...(this._config.default === key ? { default: next } : {}) }, true);
      });
      this._dashboardField(fields, state.dashboard || "", (dashboard) => update({ dashboard }));
      this._viewField(fields, state.dashboard, state.view, (view) => update({ view }));
      row.append(fields);
      rows.append(row);
    }
  }

  _render() {
    if (!this._hass) { this._rendered = false; return; }
    this._closeMenus();
    this._viewLists = new Map();
    this._controlIndex = 0;
    this._setEntityOptions = null;
    this._previewState = null;
    this._previewParsed = null;

    const style = document.createElement("style");
    style.textContent = EDITOR_STYLES;

    const wrap = document.createElement("div");
    wrap.className = "evc-editor";

    // Top row: unified Mode dropdown & optional Card ID side-by-side.
    const topGrid = document.createElement("div");
    topGrid.className = "evc-grid-2";
    const currentMode = this._config.mode || "static";
    this._selectField(topGrid, "Mode", currentMode, [
      ["static", "Static"],
      ["dynamic", "Dynamic (entity)"],
      ["hash", "Hash (URL hash)"],
    ], (nextMode) => this._commit({ mode: nextMode }, true));

    this._field(topGrid, "Card ID (optional)", this._config.card_id, (card_id) => {
      const trimmed = card_id.trim();
      this._commit({ card_id: trimmed || undefined }, currentMode === "hash");
    }, { placeholder: currentMode === "hash" ? "room" : undefined, clearable: true });
    wrap.append(topGrid);

    if (currentMode === "static") {
      const targetGrid = document.createElement("div");
      targetGrid.className = "evc-grid-2";
      this._dashboardField(targetGrid, this._config.dashboard || "", (dashboard) => this._commit({ dashboard }, true));
      this._viewField(targetGrid, this._config.dashboard, this._config.view, (view) => this._commit({ view }));
      wrap.append(targetGrid);
    } else if (currentMode === "dynamic") {
      const field = this._field(wrap, 'Target entity (state: "dashboard/view")', this._config.target_entity,
        (target_entity) => this._commit({ target_entity }), { list: [] });
      this._setEntityOptions = field.setOptions;
      this._entityCount = undefined;
      this._updateEntityList();
      const preview = document.createElement("div");
      preview.className = "evc-preview";
      const current = document.createElement("div");
      current.append(document.createTextNode(this._t("Current value") + ": "));
      this._previewState = document.createElement("code");
      current.append(this._previewState);
      const parsed = document.createElement("div");
      parsed.append(document.createTextNode(this._t("Parsed to") + ": "));
      this._previewParsed = document.createElement("code");
      parsed.append(this._previewParsed);
      preview.append(current, parsed);
      wrap.append(preview);
      this._updatePreview();
    } else {
      const hashHint = document.createElement("div");
      hashHint.className = "evc-hint";
      hashHint.textContent = this._t("With a Card ID, use #card_id=state in navigation buttons to control multiple cards independently.");
      wrap.append(hashHint);
      const stateOptions = Object.keys(this._config.states || {}).map((key) => ({ value: key, label: key }));
      this._field(wrap, "Default hash value (fallback)", this._config.default, (value) => this._commit({ default: value }), { list: stateOptions });
      this._checkbox(wrap, "Hide when no URL state matches", this._config.hide_when_unmatched === true,
        (hide_when_unmatched) => this._commit({ hide_when_unmatched }));
      this._hashRows(wrap);
    }

    // Collapsible Embedding options panel (Wrap in ha-card, bleed, close button, stacked height & exclusions).
    const details = document.createElement("details");
    details.className = "evc-details";
    details.open = Boolean(this._optionsOpen);
    details.addEventListener("toggle", () => { this._optionsOpen = details.open; });

    const summary = document.createElement("summary");
    summary.append(document.createTextNode(this._t("Embedding options")));
    const chevron = this._svgIcon(ICON_PATHS.chevron, 18);
    chevron.classList.add("evc-chevron");
    summary.append(chevron);
    details.append(summary);

    const options = document.createElement("div");
    options.className = "evc-details-body";
    this._checkbox(options, "Wrap in ha-card", this._config.ha_card !== false, (ha_card) => this._commit({ ha_card }, true));
    if (this._config.ha_card === false) {
      const bleedGroup = document.createElement("div");
      bleedGroup.className = "evc-bleed-group";
      this._checkbox(bleedGroup, "Remove outer padding (bleed)", this._config.bleed === true, (bleed) => this._commit({ bleed }, true));
      if (this._config.bleed) {
        const bleedGrid = document.createElement("div");
        bleedGrid.className = "evc-grid-2";
        for (const [key, label] of [
          ["bleed_inline", "Bleed inline (px, left/right)"], ["bleed_block", "Bleed block (px, top/bottom)"],
        ]) {
          const commitBleed = (value) => {
            const trimmed = String(value).trim();
            if (!trimmed) { this._commit({ [key]: undefined }); return; }
            const number = Number(trimmed);
            if (Number.isFinite(number) && number >= 0 && number <= 64) this._commit({ [key]: number });
          };
          const bleedField = this._field(bleedGrid, label, this._config[key] ?? "", commitBleed,
            { type: "number", min: 0, max: 64, placeholder: "auto", clearable: true });
          bleedField.input.addEventListener("input", () => commitBleed(bleedField.input.value));
        }
        bleedGroup.append(bleedGrid);
      }
      options.append(bleedGroup);
    }

    this._checkbox(options, "Show close button", this._config.show_close === true, (show_close) => this._commit({ show_close }));
    const commitPanelHeight = (value) => {
      const trimmed = String(value).trim();
      if (!trimmed) { this._commit({ panel_height: undefined }); return; }
      const height = Number(trimmed);
      if (Number.isFinite(height) && height > 0) this._commit({ panel_height: height });
      else if (Number.isFinite(height) && height <= 0) this._commit({ panel_height: undefined });
    };
    const panelHeightField = this._field(options, "Panel height (px)", this._config.panel_height ?? "",
      commitPanelHeight, { type: "number", min: 0, max: 4000, placeholder: "auto", clearable: true });
    panelHeightField.input.addEventListener("input", () => commitPanelHeight(panelHeightField.input.value));
    this._field(options, "Exclude card types", (Array.isArray(this._config.exclude_card_types) ? this._config.exclude_card_types : []).join(", "),
      (value) => this._commit({ exclude_card_types: value.split(",").map((item) => item.trim()).filter(Boolean) }),
      { placeholder: "custom:navbar-card", clearable: true });
    details.append(options);
    wrap.append(details);

    const note = document.createElement("div");
    note.className = "evc-hint";
    note.textContent = this._t("Recursive embeddings are blocked, including chains across dashboards.");
    wrap.append(note);
    this._loadStatus = document.createElement("div");
    this._loadStatus.className = "evc-hint";
    this._loadStatus.setAttribute("role", "status");
    wrap.append(this._loadStatus);

    this.replaceChildren(style, wrap);
    this._rendered = true;
  }

  _t(key, vars) { return i18n(this._hass, key, vars); }
}
if (!customElements.get("embedded-view-card-editor")) customElements.define("embedded-view-card-editor", EmbeddedViewCardEditor);

// register this custom card (shows up in HA's card picker)
window.customCards = window.customCards || [];
if (!window.customCards.some((card) => card.type === "embedded-view-card")) window.customCards.push({
  type: "embedded-view-card",
  name: "Embedded View Card",
  description: "Allows embedding another view into a card.",
  documentationURL: "https://github.com/redkanoon/embedded-view-card",
});


// console info
console.info(
  `%c🧩 EMBEDDED VIEW CARD %c v${VERSION} `,
  "background:#fafafa;color:#17c711;font-weight:bold;padding:2px 6px;",
  "background:#17c711;color:#fafafa;font-weight:bold;padding:2px 4px;"
);
