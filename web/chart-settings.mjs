import { chartDefaults, PERCENT_PRESETS, validateChartSettings } from "./price-grid.mjs";

export const EVENT_TYPES = ["renko", "point-figure"];
export const CHART_TYPES = ["candlestick", "heikin-ashi", "line", "bar", ...EVENT_TYPES];

export function loadChartSettings(type, saved) {
  const defaults = chartDefaults(type);
  try {
    const settings = { ...defaults, ...JSON.parse(saved) };
    return validateChartSettings(type, settings) ? defaults : settings;
  } catch { return defaults; }
}

export function initChartSettings({ frames, current, apply }) {
  const get = (id) => document.getElementById(id);
  const dialog = get("chartSettings");
  const form = get("chartSettingsForm");
  const fields = form.elements;
  const error = get("chartSettingsError");
  const numbers = ["percent", "fixed", "atr", "reversal", "maxBars", "maxUnits"];
  const text = ["mode", "method", "up", "down"];
  const flags = ["provisional", "grid"];
  let opened;
  for (const percent of PERCENT_PRESETS) {
    fields.preset.add(new Option(percent.toFixed(percent < 1 ? 2 : Number.isInteger(percent) ? 0 : 1) + "%", percent));
  }
  fields.preset.add(new Option("Custom", ""));
  for (const frame of frames) fields.frame.add(new Option(frame, frame));

  function showRelevantFields() {
    const { value: mode } = fields.mode;
    for (const [id, visible] of [
      ["percentPresets", mode === "percent"], ["percentSize", mode === "percent"],
      ["fixedSize", mode === "fixed"], ["atrMultiplier", mode === "atr"],
      ["provisionalOption", opened.type === "renko"], ["gridOption", opened.type === "point-figure"],
    ]) {
      const label = get(id);
      label.hidden = !visible;
      label.querySelector("input, select").disabled = !visible;
    }
  }

  function reflectPreset() {
    const size = Number(fields.percent.value);
    fields.preset.value = PERCENT_PRESETS.includes(size) ? String(size) : "";
  }

  function populate(settings, frame) {
    for (const key of [...numbers, ...text]) fields.namedItem(key).value = settings[key];
    for (const key of flags) fields.namedItem(key).checked = settings[key];
    fields.frame.value = frame;
    error.textContent = "";
    showRelevantFields();
    reflectPreset();
  }

  get("chartSettingsButton").addEventListener("click", () => {
    opened = current();
    const renko = opened.type === "renko";
    get("chartSettingsTitle").textContent = renko ? "Renko settings" : "Point & Figure settings";
    get("atrMode").hidden = get("atrMode").disabled = !renko;
    get("upColorLabel").textContent = renko ? "Bullish color" : "X color";
    get("downColorLabel").textContent = renko ? "Bearish color" : "O color";
    get("unitLimitLabel").textContent = renko ? "Brick limit" : "Box limit";
    populate(opened.settings, opened.frame);
    dialog.showModal();
  });
  get("cancelChartSettings").addEventListener("click", () => dialog.close());
  get("resetChartSettings").addEventListener("click", () => populate(chartDefaults(opened.type), opened.frame));
  fields.mode.addEventListener("change", showRelevantFields);
  fields.percent.addEventListener("input", reflectPreset);
  fields.preset.addEventListener("change", () => {
    if (fields.preset.value) fields.percent.value = fields.preset.value;
    else fields.percent.focus();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const settings = {};
    for (const key of text) settings[key] = fields.namedItem(key).value;
    for (const key of numbers) settings[key] = Number(fields.namedItem(key).value);
    for (const key of flags) settings[key] = fields.namedItem(key).checked;

    error.textContent = validateChartSettings(opened.type, settings, current().tick);
    if (error.textContent) return;
    dialog.close();
    apply(settings, fields.frame.value);
  });
}
