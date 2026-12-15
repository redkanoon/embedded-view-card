// Shared runtime and editor helpers. PR #13 inspired the parser and request deduplication.
// Source: https://github.com/redkanoon/embedded-view-card/pull/13
const panelStrategies = Object.assign(Object.create(null), {
  home: { strategy: { type: "home" } },
  energy: { strategy: { type: "energy" } },
  light: { views: [{ path: "overview", title: "Lights", strategy: { type: "light" } }] },
  security: { views: [{ path: "overview", title: "Security", strategy: { type: "security" } }] },
  climate: { views: [{ path: "overview", title: "Climate", strategy: { type: "climate" } }] },
  maintenance: { views: [{ path: "overview", title: "Maintenance", strategy: { type: "maintenance" } }] },
});

export function getHuiRoot() {
  const main = document.querySelector("home-assistant")?.shadowRoot
    ?.querySelector("home-assistant-main")?.shadowRoot;
  if (!main) return null;
  for (const panel of ["ha-panel-lovelace", "ha-panel-home", "ha-panel-energy"]) {
    const root = main.querySelector(panel)?.shadowRoot?.querySelector("hui-root");
    if (root) return root;
  }
  const resolver = main.querySelector("ha-drawer partial-panel-resolver, partial-panel-resolver");
  const panel = resolver?.querySelector("ha-panel-lovelace, ha-panel-home, ha-panel-energy");
  return panel?.shadowRoot?.querySelector("hui-root") || null;
}

export function parseDashboardView(value, currentDashboard) {
  if (typeof value !== "string") return null;
  const parts = value.trim().split("/").filter(Boolean);
  if (parts.length === 1) return { dashboard: currentDashboard, view: parts[0] };
  if (parts.length === 2) {
    return { dashboard: parts[0] === "current" ? currentDashboard : parts[0], view: parts[1] };
  }
  return null;
}

export function parseKeyedHash(raw) {
  if (typeof raw !== "string" || !raw) return null;
  const parts = raw.split("&").filter(Boolean);
  if (!parts.length) return null;
  const params = new Map();
  for (const part of parts) {
    const separator = part.indexOf("=");
    if (separator <= 0) return null;
    const rawKey = part.slice(0, separator);
    const rawValue = part.slice(separator + 1);
    let key = rawKey;
    let value = rawValue;
    try { key = decodeURIComponent(rawKey); } catch (_) {}
    try { value = decodeURIComponent(rawValue); } catch (_) {}
    key = key.trim();
    if (!key) return null;
    params.set(key, value);
  }
  return params;
}

export function serializeKeyedHash(params) {
  const entries = [...params.entries()].filter(([key, value]) => key && value !== "");
  if (!entries.length) return "";
  return "#" + entries.map(([key, value]) => encodeURIComponent(key) + "=" + encodeURIComponent(value)).join("&");
}

export function isViewVisible(view, hass) {
  const uid = hass?.user?.id;
  if (!uid || !view) return true;
  const rules = [view.visible, view.visibility, view.users]
    .find((value) => Array.isArray(value) && value.length);
  if (!rules) return true;
  return rules.some((rule) => typeof rule === "string" ? rule === uid :
    rule && (rule.user === uid || (Array.isArray(rule.user) && rule.user.includes(uid)) || (Array.isArray(rule.users) && rule.users.includes(uid))));
}

export function normalizeConfig(config = {}) {
  const out = { ...config, type: "custom:embedded-view-card" };
  const entity = config.target_entity || config.view_path_entity;
  const legacyEntity = config.view_path_entity && !config.target_entity;
  const requested = legacyEntity ? "dynamic" : String(config.mode ?? (entity ? "dynamic" : "static")).toLowerCase();
  out.mode = ["static", "dynamic", "hash"].includes(requested) ? requested : "static";
  delete out.view_path;
  delete out.view_path_entity;
  if (out.card_id !== undefined && out.card_id !== null) {
    const trimmed = String(out.card_id).trim();
    if (trimmed) out.card_id = trimmed;
    else delete out.card_id;
  } else {
    delete out.card_id;
  }
  if (Array.isArray(out.exclude_card_types)) {
    const cleaned = out.exclude_card_types.map((item) => String(item).trim()).filter(Boolean);
    if (cleaned.length) out.exclude_card_types = cleaned;
    else delete out.exclude_card_types;
  }
  if (out.show_close === false) delete out.show_close;
  if (out.hide_when_unmatched === false) delete out.hide_when_unmatched;
  if (out.default === undefined || out.default === null || (typeof out.default === "string" && !out.default.trim())) delete out.default;
  if (out.panel_height !== undefined && out.panel_height !== null && out.panel_height !== "") {
    const height = Number(out.panel_height);
    if (Number.isFinite(height) && height > 0) out.panel_height = height;
    else delete out.panel_height;
  } else {
    delete out.panel_height;
  }
  for (const key of ["bleed_inline", "bleed_block"]) {
    if (out[key] !== undefined && out[key] !== null && out[key] !== "") {
      const value = Number(out[key]);
      if (Number.isFinite(value) && value >= 0 && value <= 64) out[key] = value;
      else delete out[key];
    } else {
      delete out[key];
    }
  }
  if (out.mode === "dynamic") {
    if (entity) out.target_entity = entity;
    delete out.dashboard;
    delete out.view;
    delete out.states;
    delete out.default;
    delete out.hide_when_unmatched;
  } else if (out.mode === "hash") {
    const rawStates = config.states && typeof config.states === "object" && !Array.isArray(config.states) ? config.states : {};
    out.states = Object.fromEntries(Object.entries(rawStates).map(([key, value]) => {
      if (!value || typeof value !== "object") return [key, value];
      const next = { ...value };
      if (typeof next.dashboard === "string" && !next.dashboard.trim()) delete next.dashboard;
      return [key, next];
    }));
    delete out.dashboard;
    delete out.view;
    delete out.target_entity;
  } else {
    if (typeof out.dashboard === "string") {
      const trimmed = out.dashboard.trim();
      if (trimmed) out.dashboard = trimmed;
      else delete out.dashboard;
    }
    const view = config.view ?? config.view_path;
    if (view !== undefined && view !== null && view !== "") out.view = view;
    else delete out.view;
    delete out.target_entity;
    delete out.states;
    delete out.default;
    delete out.hide_when_unmatched;
  }
  return out;
}

export function listDashboards(hass) {
  const seen = new Set();
  return Object.entries(hass?.panels || {}).flatMap(([key, panel]) => {
    const component = panel.component_name || panel.component;
    if (component !== "lovelace" && !panelStrategies[component]) return [];
    const value = panel.url_path || key;
    if (seen.has(value)) return [];
    seen.add(value);
    const title = panel.title || (value === "lovelace" ? "Default dashboard" : value);
    return [{ value, label: title === value ? value : title + " (" + value + ")" }];
  }).sort((left, right) => left.label.localeCompare(right.label, undefined, { sensitivity: "base" }));
}

export function filterCardTypes(view, excludedTypes = []) {
  if (!Array.isArray(excludedTypes) || !excludedTypes.length) return view;
  const excluded = new Set(excludedTypes);
  function visit(value) {
    if (Array.isArray(value)) return value.map(visit).filter((item) => item !== undefined);
    if (!value || typeof value !== "object") return value;
    if (excluded.has(value.type)) return undefined;
    return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
      const next = visit(item);
      return next === undefined ? [] : [[key, next]];
    }));
  }
  return Object.fromEntries(Object.entries(view).map(([key, value]) => [key, visit(value)]));
}

export function withTimeout(promise, timeout, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeout); }),
  ]).finally(() => clearTimeout(timer));
}

const lovelaceUpdateHubs = new WeakMap();

function subscribeLovelaceUpdated(connection, listener) {
  if (typeof connection?.subscribeEvents !== "function") return null;
  let hub = lovelaceUpdateHubs.get(connection);
  if (!hub) {
    const listeners = new Set();
    hub = { listeners, pending: null };
    const pending = connection.subscribeEvents((event) => {
      const urlPath = event?.data?.url_path || "lovelace";
      for (const cb of [...listeners]) {
        try { cb(urlPath); } catch (_) {}
      }
    }, "lovelace_updated");
    hub.pending = pending;
    if (pending?.catch) {
      pending.catch(() => {
        if (lovelaceUpdateHubs.get(connection) === hub) lovelaceUpdateHubs.delete(connection);
      });
    }
    lovelaceUpdateHubs.set(connection, hub);
  }
  hub.listeners.add(listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    hub.listeners.delete(listener);
    if (!hub.listeners.size) {
      if (lovelaceUpdateHubs.get(connection) === hub) lovelaceUpdateHubs.delete(connection);
      const pending = hub.pending;
      hub.pending = null;
      if (typeof pending === "function") {
        try { pending(); } catch (_) {}
      } else if (pending?.then) {
        pending.then((unsub) => { if (typeof unsub === "function") unsub(); }).catch(() => {});
      }
    }
  };
}

export class DashboardConfigLoader {
  constructor(onUpdate = null) {
    this.cache = new Map();
    this._strategyDashboards = new Set();
    this._registryDependencies = null;
    this.revision = 0;
    this._onUpdate = onUpdate;
    this._subscribedConnection = null;
    this._unsubscribe = null;
  }

  _unsubscribeEvents() {
    const unsub = this._unsubscribe;
    this._subscribedConnection = null;
    this._unsubscribe = null;
    if (typeof unsub === "function") unsub();
  }

  disconnect() {
    this._unsubscribeEvents();
    this.hass = null;
  }

  setHass(hass, { subscribe = true } = {}) {
    const dependencies = [hass?.panels, hass?.user?.id, hass?.connection];
    if (this.dependencies && dependencies.some((value, index) => value !== this.dependencies[index])) {
      this.cache.clear();
      this._strategyDashboards.clear();
      this.revision += 1;
    }
    this.dependencies = dependencies;

    const registryDependencies = [hass?.entities, hass?.devices, hass?.areas, hass?.floors];
    if (this._registryDependencies && registryDependencies.some((value, index) => value !== this._registryDependencies[index])) {
      for (const urlPath of this._strategyDashboards) this.cache.delete(urlPath);
      this._strategyDashboards.clear();
    }
    this._registryDependencies = registryDependencies;

    this.hass = hass;
    const connection = subscribe ? (hass?.connection || null) : null;
    if (connection !== this._subscribedConnection) {
      this._unsubscribeEvents();
      if (connection) {
        const unsub = subscribeLovelaceUpdated(connection, (urlPath) => {
          this.cache.delete(urlPath);
          this._strategyDashboards.delete(urlPath);
          this._onUpdate?.(urlPath);
        });
        if (unsub) {
          this._subscribedConnection = connection;
          this._unsubscribe = unsub;
        }
      }
    }
  }

  async load(urlPath, { force = false } = {}) {
    if (!force && this.cache.has(urlPath)) return this.cache.get(urlPath);
    const hass = this.hass;
    const promise = this._load(hass, urlPath).catch((error) => {
      // A failed old request must not delete a newer forced request.
      if (this.cache.get(urlPath) === promise) this.cache.delete(urlPath);
      const wrapped = new Error('Could not load dashboard "' + urlPath + '": ' + (error?.message || error));
      if (error?.code) wrapped.code = error.code;
      throw wrapped;
    });
    this.cache.set(urlPath, promise);
    return promise;
  }

  async _load(hass, urlPath) {
    const panels = hass?.panels;
    const panel = panels && Object.prototype.hasOwnProperty.call(panels, urlPath) ? panels[urlPath] : undefined;
    const component = panel?.component_name || panel?.component;
    let config;
    if (component && component !== "lovelace") {
      if (!panelStrategies[component]) {
        throw new Error('The system panel "' + urlPath + '" is not a supported Lovelace dashboard');
      }
      config = panelStrategies[component];
    } else {
      try {
        config = await hass.callWS({ type: "lovelace/config", ...(urlPath === "lovelace" ? {} : { url_path: urlPath }) });
      } catch (error) {
        if (urlPath !== "lovelace") throw error;
        let finalError = error;
        if (error?.code !== "config_not_found") {
          try {
            config = await hass.callWS({ type: "lovelace/config", url_path: null });
          } catch (fallbackError) {
            finalError = fallbackError;
          }
        }
        if (!config) {
          if (finalError?.code !== "config_not_found") throw finalError;
          config = { strategy: { type: "original-states" } };
        }
      }
    }
    if (config?.strategy) {
      this._strategyDashboards.add(urlPath);
      config = await this._generate(config, hass, urlPath);
    }
    if (!Array.isArray(config?.views)) throw new Error("The dashboard has no views");
    return config;
  }

  async _generate(rawConfig, hass, urlPath) {
    // Reuse the installed frontend's own strategy loader without mounting another panel.
    // This internal bridge is feature-detected; unsupported frontends get a bounded error.
    const bridge = document.createElement("ha-panel-lovelace");
    if (typeof bridge._regenerateStrategyConfig === "function") {
      try {
        bridge.panel = { url_path: urlPath, component_name: "lovelace", config: { mode: "storage" } };
        bridge.hass = hass;
        bridge.lovelace = { rawConfig, editMode: false };
        await withTimeout(bridge._regenerateStrategyConfig(), 10000, "Dashboard strategy generation timed out");
        if (Array.isArray(bridge.lovelace?.config?.views)) return bridge.lovelace.config;
        throw new Error("The installed frontend could not generate this dashboard strategy");
      } finally {
        bridge.hass = undefined;
        bridge.lovelace = undefined;
        bridge.panel = undefined;
      }
    }

    const type = rawConfig.strategy?.type;
    if (typeof type !== "string" || !type) {
      throw new Error("Invalid dashboard strategy configuration");
    }
    const name = type.startsWith("custom:") ? type.slice(7) : null;
    const strategy = name
      ? customElements.get("ll-strategy-dashboard-" + name) || customElements.get("ll-strategy-" + name)
      : customElements.get(type + "-dashboard-strategy");
    if (strategy?.generate) {
      const generated = await withTimeout(Promise.resolve(strategy.generate(rawConfig.strategy, hass)), 10000, "Dashboard strategy generation timed out");
      const { strategy: _, ...base } = rawConfig;
      return { ...base, ...generated };
    }
    if (strategy?.generateDashboard) {
      return withTimeout(Promise.resolve(strategy.generateDashboard({ config: rawConfig, hass })), 10000, "Dashboard strategy generation timed out");
    }
    throw new Error("This frontend does not expose the required dashboard strategy generator");
  }
}
