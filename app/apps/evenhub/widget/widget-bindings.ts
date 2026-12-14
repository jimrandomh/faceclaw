/**
 * What a widget's manifest does with values: settings read from the app's
 * local storage, the data request built from them, the fields picked out of
 * its answer, and the text (or image) each container ends up with.
 *
 * The rules are from Even's `widgets` skill and its reference.md (see
 * widget-manifest.ts). Where those are silent, the choice made here is
 * marked "unspecified".
 *
 * Native-free so it runs under Node.
 */
import {
  type EvenHubWidget,
  type PathStep,
  type WidgetConfigField,
  type WidgetReference,
  type WidgetRequestMethod,
} from "./widget-manifest";

/** Text a refresh puts into a container is cut to this many UTF-8 bytes. */
const MAX_REFRESHED_TEXT_BYTES = 512;

/** What joins an array into one query value when its parameter names no separator. */
const DEFAULT_QUERY_JOIN = ",";

export type WidgetConfig = {
  /** Every setting with a valid value. */
  values: Record<string, unknown>;
  /** Required settings without one: the widget makes no data request until each has. */
  missing: string[];
};

/** Walk `steps` into a JSON value; undefined where the path leaves it. */
function valueAt(root: unknown, steps: readonly PathStep[] | null): unknown {
  if (!steps) return undefined;
  let value = root;
  for (const step of steps) {
    if (typeof step === "number") {
      if (!Array.isArray(value)) return undefined;
      value = value[step];
    } else {
      if (!value || typeof value !== "object" || Array.isArray(value) || !Object.prototype.hasOwnProperty.call(value, step)) return undefined;
      value = (value as Record<string, unknown>)[step];
    }
  }
  return value;
}

type Scope = { data: Record<string, unknown>; config: Record<string, unknown> };

function resolve(reference: WidgetReference, scope: Scope): unknown {
  return valueAt(scope[reference.root], reference.steps);
}

/**
 * A setting's value in its declared type, or undefined when it has none or
 * breaks a constraint. Local storage holds strings only; how a number, a
 * boolean or an array is written there is unspecified, so the usual spellings
 * are taken: a decimal number, "true"/"false" (or "1"/"0"), and a JSON array
 * or a comma-separated list.
 */
function configValue(field: WidgetConfigField, raw: unknown): unknown {
  switch (field.type) {
    case "string": {
      if (typeof raw !== "string" || raw === "") return undefined;
      if (field.enum && !field.enum.includes(raw)) return undefined;
      if (field.maxLength !== null && Array.from(raw).length > field.maxLength) return undefined;
      if (field.pattern !== null) {
        try {
          if (!new RegExp(field.pattern).test(raw)) return undefined;
        } catch {
          return undefined;
        }
      }
      return raw;
    }
    case "number": {
      const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
      if (!Number.isFinite(value)) return undefined;
      return field.enum && !field.enum.includes(value) ? undefined : value;
    }
    case "boolean": {
      if (typeof raw === "boolean") return raw;
      const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
      return text === "true" || text === "1" ? true : text === "false" || text === "0" ? false : undefined;
    }
    case "array": {
      let value: unknown = raw;
      if (typeof raw === "string") {
        try {
          value = JSON.parse(raw);
        } catch {
          value = undefined;
        }
        if (!Array.isArray(value)) value = raw.split(",").map((item) => item.trim()).filter(Boolean);
      }
      if (!Array.isArray(value)) return undefined;
      if (field.minItems !== null && value.length < field.minItems) return undefined;
      if (field.maxItems !== null && value.length > field.maxItems) return undefined;
      return value;
    }
  }
}

/**
 * The widget's settings as they are now. `readStorage` reads the app's SDK
 * local storage (null for a key it never saved). The manifest's
 * defaultData.config is for previews only and fills in nothing here.
 */
export function resolveWidgetConfig(widget: EvenHubWidget, readStorage: (key: string) => string | null): WidgetConfig {
  const values: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const [name, field] of Object.entries(widget.config)) {
    const raw = "localStorage" in field.source ? readStorage(field.source.localStorage) : field.source.value;
    const value = configValue(field, raw);
    if (value !== undefined) values[name] = value;
    else if (field.required) missing.push(name);
  }
  return { values, missing };
}

export type WidgetHttpRequest = { url: string; method: WidgetRequestMethod; /** JSON, for a POST. */ body: string | null };

/** A parameter's value as query text; null for one to leave out (nothing, or an object). */
function queryText(value: unknown, join: string): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (!Array.isArray(value)) return null;
  return value.filter((item) => ["string", "number", "boolean"].includes(typeof item)).map(String).join(join);
}

/**
 * The data request for these settings. A GET carries its parameters as the
 * query, with arrays joined; a POST as a JSON object that keeps numbers,
 * booleans and (unless the parameter names a separator) arrays as they are.
 * A parameter whose setting has no value is left out.
 */
export function buildWidgetRequest(widget: EvenHubWidget, config: Record<string, unknown>): WidgetHttpRequest {
  const { endpoint, method, parameters } = widget.request;
  const scope: Scope = { data: {}, config };
  const entries = Object.entries(parameters).map(([name, parameter]) =>
    "literal" in parameter
      ? { name, value: parameter.literal as unknown, join: null }
      : { name, value: resolve(parameter.from, scope), join: parameter.join });
  if (method === "POST") {
    const body: Record<string, unknown> = {};
    for (const { name, value, join } of entries) {
      if (value === undefined) continue;
      body[name] = join !== null && Array.isArray(value) ? queryText(value, join) : value;
    }
    return { url: endpoint, method, body: JSON.stringify(body) };
  }
  const pairs: string[] = [];
  for (const { name, value, join } of entries) {
    const text = queryText(value, join ?? DEFAULT_QUERY_JOIN);
    if (text !== null) pairs.push(`${encodeURIComponent(name)}=${encodeURIComponent(text)}`);
  }
  const query = pairs.length ? `${endpoint.includes("?") ? "&" : "?"}${pairs.join("&")}` : "";
  return { url: `${endpoint}${query}`, method, body: null };
}

/** The fields the manifest's responseMap names, picked out of a response. */
export function mapWidgetResponse(widget: EvenHubWidget, response: unknown): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const [name, steps] of Object.entries(widget.responseMap)) {
    const value = valueAt(response, steps);
    if (value !== undefined) data[name] = value;
  }
  return data;
}

/** A number with thousands separators; how many decimals it keeps is unspecified, so all of them. */
function formatNumber(value: number, whole: boolean): string {
  if (!Number.isFinite(value)) return "";
  const text = String(whole ? Math.round(value) : value);
  const parts = /^(-?)(\d+)(\.\d+)?$/.exec(text);
  // Exponent notation, which has no place for separators, stays as it is.
  if (!parts) return text;
  return `${parts[1]}${parts[2]!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${parts[3] ?? ""}`;
}

/** A bound value as display text: strings as they are, numbers separated, booleans spelled, the rest empty. */
function displayText(value: unknown, whole: boolean): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return formatNumber(value, whole);
  if (typeof value === "boolean") return value ? "true" : "false";
  return "";
}

/** `text` cut to at most `maxBytes` of UTF-8, at a character boundary. */
export function truncateUtf8(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes > maxBytes) return text.slice(0, end);
    end += char.length;
  }
  return text;
}

/**
 * What each bound container holds, by container name: display text, which
 * for an image container is the image file in base64. Every binding has an
 * entry, empty where its values are missing; text is cut to the length a
 * refresh may carry, an image's base64 is not.
 */
export function bindWidget(
  widget: EvenHubWidget,
  data: Record<string, unknown>,
  config: Record<string, unknown>,
): Record<string, string> {
  const scope: Scope = { data, config };
  const imageNames = new Set<string>();
  for (const page of Object.values(widget.views)) {
    for (const container of page.containers) if (container.kind === "image") imageNames.add(container.name);
  }
  const bound: Record<string, string> = {};
  for (const [name, binding] of Object.entries(widget.bindings)) {
    const whole = binding.wholeNumbersFrom !== null && resolve(binding.wholeNumbersFrom, scope) === true;
    const text = "from" in binding
      ? displayText(resolve(binding.from, scope), whole)
      : binding.template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_placeholder, key: string) => {
        const reference = binding.values[key];
        return reference ? displayText(resolve(reference, scope), whole) : "";
      });
    bound[name] = imageNames.has(name) ? text : truncateUtf8(text, MAX_REFRESHED_TEXT_BYTES);
  }
  return bound;
}
