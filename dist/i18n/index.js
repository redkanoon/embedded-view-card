// Keep dependency URLs tied to this release to avoid mixed browser-cached modules.
// Translation for Embedded View Card for Home Assistant

import EN from "./en.js?v=2.5.1";
import DE from "./de.js?v=2.5.1";
import FR from "./fr.js?v=2.5.1";
import ES from "./es.js?v=2.5.1";
import NL from "./nl.js?v=2.5.1";
import IT from "./it.js?v=2.5.1";
import PL from "./pl.js?v=2.5.1";

const DICTS = Object.assign(Object.create(null), {
  en: EN,
  de: DE,
  fr: FR,
  es: ES,
  nl: NL,
  it: IT,
  pl: PL,
});

function resolveLang(hass) {
  const raw =
    (hass && (hass.locale?.language || hass.language)) ||
    (typeof navigator !== "undefined" ? navigator.language : "en") ||
    "en";
  const base = String(raw).toLowerCase();
  if (DICTS[base]) return base;
  const short = base.split("-")[0];
  return DICTS[short] ? short : "en";
}

function fmt(str, vars) {
  if (!vars) return str;
  return str.replace(/\{(\w+)\}/g, (_, k) =>
    vars[k] != null ? String(vars[k]) : `{${k}}`
  );
}

export function t(hass, key, vars) {
  const lang = resolveLang(hass);
  const dict = DICTS[lang] || DICTS.en;
  const base = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : (Object.prototype.hasOwnProperty.call(DICTS.en, key) ? DICTS.en[key] : key);
  return fmt(base, vars);
}
