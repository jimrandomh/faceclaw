/**
 * An EvenHub app's Dashboard widget, as its package declares it: two views
 * of text and image containers (widget/layout.json), and where their
 * contents come from (widget/manifest.json). A widget is data, not code: the
 * host polls an endpoint the manifest names, picks fields out of the JSON
 * answer and puts them into containers by name. The app's WebView takes no
 * part; it only saves the settings the manifest reads back.
 *
 * The spec is Even's `widgets` skill (github.com/even-realities/
 * everything-evenhub, plugins/everything-evenhub/skills/widgets) and the
 * checks `evenhub pack` runs on the two files since CLI 0.3.1. A layout or
 * a binding the packer refuses is refused here, in its words, so a package
 * that shows a card here is one the store would take. Not read: `notify` (an
 * app's own notifications), `icon` and widget/fixture.json.
 *
 * Native-free so it runs under Node.
 */
import { asRecord, parsePage, readOptionalNumber, type EvenHubPage } from "../containers";
import { WIDGET_VIEW_SIZES, type WidgetViewName } from "./view-size";

/** The firmware's container arrays, as for an app's page. */
const MAX_TEXT_CONTAINERS = 8;
const MAX_IMAGE_CONTAINERS = 4;

/** The shortest interval between data requests; a manifest that asks for a shorter one gets this. */
export const MIN_WIDGET_INTERVAL_SECONDS = 60;

/** The layout file a manifest that names none is laid out by. */
const DEFAULT_LAYOUT_FILENAME = "layout.json";

/** One step into a JSON value: an object's field, or an array's index. */
export type PathStep = string | number;

/**
 * A value a manifest refers to: a field of the mapped response (`data.…`) or
 * of the settings (`config.…`). `steps` is null for a path this can't walk,
 * which resolves to nothing, as an unknown path does.
 */
export type WidgetReference = { root: "data" | "config"; steps: PathStep[] | null };

/** What fills a container: one value, or a template with a value for each `{{name}}`. */
export type WidgetBinding = (
  | { from: WidgetReference }
  | { template: string; values: Record<string, WidgetReference> }
) & {
  /** A boolean setting that, while on, rounds the binding's numbers to whole numbers. */
  wholeNumbersFrom: WidgetReference | null;
};

export type WidgetConfigType = "string" | "number" | "boolean" | "array";

/** One setting of the widget. A value that breaks a constraint counts as not set. */
export type WidgetConfigField = {
  type: WidgetConfigType;
  /** The key the app saves it under with the SDK's setLocalStorage, or a value fixed in the manifest. */
  source: { localStorage: string } | { value: unknown };
  /** The widget makes no data request while a required setting has no valid value. */
  required: boolean;
  enum: unknown[] | null;
  pattern: string | null;
  maxLength: number | null;
  minItems: number | null;
  maxItems: number | null;
};

/** One query (GET) or body (POST) parameter of the data request. */
export type WidgetParameter =
  | { from: WidgetReference; /** Separator that makes an array one string. */ join: string | null }
  | { literal: string | number | boolean };

export type WidgetRequestMethod = "GET" | "POST";

export type EvenHubWidget = {
  /** Each view's containers, with the content the layout gives them. */
  views: Record<WidgetViewName, EvenHubPage>;
  config: Record<string, WidgetConfigField>;
  request: {
    endpoint: string;
    intervalSeconds: number;
    method: WidgetRequestMethod;
    parameters: Record<string, WidgetParameter>;
  };
  /** Field name to its place in the response; null for a path this can't walk. */
  responseMap: Record<string, PathStep[] | null>;
  /** Container name to what fills it. A container without one keeps its layout content. */
  bindings: Record<string, WidgetBinding>;
  /** What to show until the first response arrives (defaultData.response), in the response's own shape. */
  defaultResponse: unknown;
};

function fail(file: string, where: string, message: string): never {
  throw new Error(`widget/${file}: ${where}: ${message}`);
}

/**
 * The steps after a path's root: `.name` and `[index]`, in any order. Null
 * for anything else (quoted keys, wildcards, filters), which the docs rule
 * out: "no expressions or calculations".
 */
function parsePathSteps(text: string): PathStep[] | null {
  const steps: PathStep[] = [];
  let rest = text;
  while (rest) {
    const field = /^\.([^.[\]]+)/.exec(rest);
    const index = field ? null : /^\[(\d+)\]/.exec(rest);
    const match = field ?? index;
    if (!match) return null;
    steps.push(field ? field[1]! : Number(index![1]));
    rest = rest.slice(match[0].length);
  }
  return steps;
}

/** `data.…` or `config.…`; null when the text is neither. */
function parseReference(text: unknown): WidgetReference | null {
  const match = typeof text === "string" ? /^(data|config)(?=$|[.[])/.exec(text) : null;
  if (!match) return null;
  return { root: match[1] as WidgetReference["root"], steps: parsePathSteps((text as string).slice(match[0].length)) };
}

/** The `{ from }` of a binding, a template value or a parameter. */
function readFrom(file: string, where: string, json: unknown): WidgetReference {
  return parseReference(asRecord(json).from) ?? fail(file, where, "expected config or data reference");
}

/** The layout file a manifest names: a bare filename beside the manifest. */
export function widgetLayoutFilename(manifest: unknown): string {
  const name = asRecord(manifest).layout;
  if (name === undefined) return DEFAULT_LAYOUT_FILENAME;
  if (typeof name !== "string" || !name || /[/\\]/.test(name) || name.includes("..")) {
    fail("manifest.json", "layout", "expected a filename");
  }
  return name;
}

function parseView(name: WidgetViewName, json: unknown): EvenHubPage {
  const file = "layout.json";
  if (!json || typeof json !== "object" || Array.isArray(json)) fail(file, name, "missing view");
  const view = json as Record<string, unknown>;
  const list = (key: string): unknown[] => {
    const value = view[key];
    if (value === undefined) return [];
    return Array.isArray(value) ? value : fail(file, `${name}.${key}`, "expected a list of containers");
  };
  const texts = list("textObject");
  const images = list("imageObject");
  const total = texts.length + images.length;
  const declared = readOptionalNumber(view, "containerTotalNum");
  if (total < 1 || texts.length > MAX_TEXT_CONTAINERS || images.length > MAX_IMAGE_CONTAINERS ||
      (declared !== undefined && declared !== total)) {
    fail(file, `${name}.containerTotalNum`, "invalid container count");
  }
  // A widget has no lists and no contextual menu: only the text and image
  // containers reach the page.
  const page = parsePage({ textObject: texts, imageObject: images });
  const size = WIDGET_VIEW_SIZES[name];
  const ids = new Set<number>();
  const names = new Set<string>();
  const counters = { text: 0, image: 0, list: 0 };
  for (const container of page.containers) {
    const where = `${name}.${container.kind}Object[${counters[container.kind]++}]`;
    const { x, y, width, height } = container;
    if (![x, y, width, height].every(Number.isInteger) || x < 0 || y < 0) fail(file, `${where}.xPosition`, "outside view");
    if (width < 1 || x + width > size.width) fail(file, `${where}.width`, "outside view");
    if (height < 1 || y + height > size.height) fail(file, `${where}.height`, "outside view");
    if (ids.has(container.id)) fail(file, `${where}.containerID`, "duplicate");
    ids.add(container.id);
    if (!container.name || names.has(container.name)) fail(file, `${where}.containerName`, "empty or duplicate");
    names.add(container.name);
  }
  return page;
}

function parseConfigField(where: string, json: unknown): WidgetConfigField {
  const file = "manifest.json";
  const field = asRecord(json);
  const type = field.type;
  if (type !== "string" && type !== "number" && type !== "boolean" && type !== "array") {
    fail(file, `${where}.type`, "expected string, number, boolean or array");
  }
  const source = asRecord(field.source);
  const fromStorage = typeof source.localStorage === "string" && source.localStorage !== "";
  // Exactly one of the two.
  if (fromStorage === ("value" in source)) fail(file, `${where}.source`, "expected a storage key or a valid fixed value");
  const count = (key: string): number | null => (typeof field[key] === "number" ? (field[key] as number) : null);
  return {
    type,
    source: fromStorage ? { localStorage: source.localStorage as string } : { value: source.value },
    required: field.required === true,
    enum: Array.isArray(field.enum) ? field.enum : null,
    pattern: typeof field.pattern === "string" ? field.pattern : null,
    maxLength: count("maxLength"),
    minItems: count("minItems"),
    maxItems: count("maxItems"),
  };
}

function parseParameter(where: string, json: unknown): WidgetParameter {
  if (typeof json === "string" || typeof json === "number" || typeof json === "boolean") return { literal: json };
  const join = asRecord(json).join;
  return { from: readFrom("manifest.json", where, json), join: typeof join === "string" ? join : null };
}

function parseBinding(where: string, json: unknown): WidgetBinding {
  const file = "manifest.json";
  const binding = asRecord(json);
  const whole = asRecord(binding.format).wholeNumbersFrom;
  const wholeNumbersFrom = whole === undefined ? null : parseReference(whole);
  if ("from" in binding) return { from: readFrom(file, where, binding), wholeNumbersFrom };
  if (typeof binding.template !== "string" || !binding.values || typeof binding.values !== "object") {
    fail(file, where, "expected from or template with values");
  }
  const values: Record<string, WidgetReference> = {};
  for (const [name, value] of Object.entries(asRecord(binding.values))) {
    values[name] = readFrom(file, `${where}.values.${name}`, value);
  }
  return { template: binding.template, values, wholeNumbersFrom };
}

/**
 * Parse and check a widget's two files (already JSON-decoded). Throws with
 * the reason, worded as the packer words it, for a declaration it would not
 * have packed.
 */
export function parseEvenHubWidget(manifestJson: unknown, layoutJson: unknown): EvenHubWidget {
  const file = "manifest.json";
  const layout = asRecord(layoutJson);
  const views: Record<WidgetViewName, EvenHubPage> = {
    card: parseView("card", layout.card),
    expanded: parseView("expanded", layout.expanded),
  };

  const manifest = asRecord(manifestJson);
  const data = asRecord(manifest.data);
  const request = asRecord(data.request);

  // `data.endpoint` and `data.interval` are the current names; `request.url`
  // and `interval.seconds` are the ones they replaced.
  const endpoint = typeof data.endpoint === "string" ? data.endpoint : request.url;
  if (typeof endpoint !== "string" || !/^https?:\/\/[^\s/?#]+/i.test(endpoint)) {
    fail(file, "data.endpoint", "expected an absolute HTTPS URL (HTTP allowed in preview)");
  }
  const interval = data.interval ?? asRecord(manifest.interval).seconds;
  if (typeof interval !== "number" || !Number.isInteger(interval) || interval < 1) {
    fail(file, "data.interval", "expected a positive whole number of seconds");
  }
  const method = request.method === undefined ? "GET" : request.method;
  if (method !== "GET" && method !== "POST") fail(file, "data.request.method", "expected GET or POST");
  // A GET sends its parameters as the query, a POST as its JSON body; the
  // other of the two is not allowed with it.
  const [own, other] = method === "GET" ? ["query", "body"] : ["body", "query"];
  if (request[other] !== undefined) fail(file, `data.request.${other}`, `not sent with ${method}`);
  const parameters: Record<string, WidgetParameter> = {};
  for (const [name, value] of Object.entries(asRecord(request[own]))) {
    parameters[name] = parseParameter(`data.request.${own}.${name}`, value);
  }

  const responseMap: Record<string, PathStep[] | null> = {};
  for (const [name, path] of Object.entries(asRecord(data.responseMap))) {
    if (typeof path !== "string" || !path.startsWith("$")) fail(file, `data.responseMap.${name}`, "expected a path starting with $");
    responseMap[name] = parsePathSteps(path.slice(1));
  }

  const config: Record<string, WidgetConfigField> = {};
  for (const [name, field] of Object.entries(asRecord(manifest.config))) {
    config[name] = parseConfigField(`config.${name}`, field);
  }

  const containerNames = new Set<string>();
  for (const page of Object.values(views)) for (const container of page.containers) containerNames.add(container.name);
  const bindings: Record<string, WidgetBinding> = {};
  for (const [name, binding] of Object.entries(asRecord(manifest.bindings))) {
    if (!containerNames.has(name)) fail(file, `bindings.${name}`, "unknown container");
    bindings[name] = parseBinding(`bindings.${name}`, binding);
  }

  return {
    views,
    config,
    request: { endpoint, intervalSeconds: Math.max(MIN_WIDGET_INTERVAL_SECONDS, interval), method, parameters },
    responseMap,
    bindings,
    defaultResponse: asRecord(manifest.defaultData).response,
  };
}
