const test = require("node:test");
const assert = require("node:assert/strict");

const { parseEvenHubWidget, widgetLayoutFilename } = require("../.test-build/app/apps/evenhub/widget/widget-manifest.js");
const { bindWidget, buildWidgetRequest, mapWidgetResponse, resolveWidgetConfig, truncateUtf8 } =
  require("../.test-build/app/apps/evenhub/widget/widget-bindings.js");

// A parcel tracker's widget: a summary and a count in both views, a logo in the card.
const text = (id, name, x, y, width, height, content = "") =>
  ({ containerID: id, containerName: name, xPosition: x, yPosition: y, width, height, content });
function layout() {
  return {
    card: {
      containerTotalNum: 3,
      textObject: [text(1, "summary", 16, 16, 320, 84), text(2, "count", 16, 128, 200, 28, "Parcels")],
      imageObject: [{ containerID: 3, containerName: "logo", xPosition: 252, yPosition: 188, width: 100, height: 100 }],
    },
    expanded: {
      containerTotalNum: 2,
      textObject: [text(1, "summary", 24, 16, 528, 196), text(2, "count", 24, 232, 528, 28)],
      imageObject: [],
    },
  };
}
function manifest() {
  return {
    layout: "layout.json",
    config: {
      scope: { type: "string", source: { localStorage: "deliveryScope" }, required: true, enum: ["inTransit", "all"] },
      whole: { type: "boolean", source: { localStorage: "wholeNumbers" } },
    },
    data: {
      interval: 300,
      endpoint: "https://api.example.com/widget",
      request: { method: "GET", query: { scope: { from: "config.scope" } } },
      responseMap: { summary: "$.summary", count: "$.totals.inTransit", first: "$.items[0].name", logo: "$.logo" },
    },
    defaultData: { config: { scope: "all" }, response: { summary: "Loading parcels", totals: { inTransit: 0 } } },
    bindings: {
      summary: { from: "data.summary" },
      count: { template: "{{count}} in transit ({{scope}})", values: { count: { from: "data.count" }, scope: { from: "config.scope" } } },
      logo: { from: "data.logo" },
    },
  };
}
const widget = (editManifest = () => {}, editLayout = () => {}) => {
  const m = manifest(), l = layout();
  editManifest(m);
  editLayout(l);
  return parseEvenHubWidget(m, l);
};
const rejects = (message, editManifest, editLayout) =>
  assert.throws(() => widget(editManifest ?? (() => {}), editLayout), { message });

test("a widget's two files parse into its views, its request and its bindings", () => {
  const parsed = widget();
  assert.deepEqual(parsed.views.card.containers.map((c) => [c.kind, c.name, c.x, c.y, c.width, c.height]), [
    ["text", "summary", 16, 16, 320, 84], ["text", "count", 16, 128, 200, 28], ["image", "logo", 252, 188, 100, 100],
  ]);
  assert.deepEqual(parsed.views.expanded.containers.map((c) => c.name), ["summary", "count"]);
  // A container keeps the content its layout gives it, for when nothing is bound to it.
  assert.equal(parsed.views.card.containers[1].content, "Parcels");
  assert.deepEqual(parsed.request, {
    endpoint: "https://api.example.com/widget", intervalSeconds: 300, method: "GET",
    parameters: { scope: { from: { root: "config", steps: ["scope"] }, join: null } },
  });
  assert.deepEqual(parsed.responseMap, { summary: ["summary"], count: ["totals", "inTransit"], first: ["items", 0, "name"], logo: ["logo"] });
  assert.deepEqual(parsed.defaultResponse, { summary: "Loading parcels", totals: { inTransit: 0 } });
  assert.deepEqual(Object.keys(parsed.bindings), ["summary", "count", "logo"]);
});

test("a container must stay inside its view: a Card is 352x288, the Expanded view 576x288", () => {
  // The edges themselves are inside.
  widget(undefined, (l) => Object.assign(l.card.textObject[0], { xPosition: 0, yPosition: 0, width: 352, height: 288 }));
  widget(undefined, (l) => Object.assign(l.expanded.textObject[0], { xPosition: 0, yPosition: 0, width: 576, height: 288 }));
  rejects("widget/layout.json: card.textObject[0].width: outside view", null, (l) => { l.card.textObject[0].width = 337; });
  rejects("widget/layout.json: card.textObject[0].height: outside view", null, (l) => { l.card.textObject[0].height = 273; });
  rejects("widget/layout.json: expanded.textObject[0].width: outside view", null, (l) => { l.expanded.textObject[0].width = 553; });
  rejects("widget/layout.json: card.imageObject[0].width: outside view", null, (l) => { l.card.imageObject[0].width = 0; });
  rejects("widget/layout.json: card.textObject[1].xPosition: outside view", null, (l) => { l.card.textObject[1].xPosition = -1; });
});

test("each view has one to eight text and up to four image containers, with ids and names of its own", () => {
  const many = (count, make) => Array.from({ length: count }, (_, index) => make(index));
  const texts = (count) => many(count, (i) => text(i + 1, i === 0 ? "summary" : `t${i}`, 0, i * 28, 100, 28));
  const images = (count) => many(count, (i) => ({ containerID: 20 + i, containerName: `i${i}`, xPosition: i * 20, yPosition: 260, width: 20, height: 20 }));
  const card = (textObject, imageObject, containerTotalNum = textObject.length + imageObject.length) =>
    (l) => { l.card = { containerTotalNum, textObject, imageObject }; };
  const only = (m) => { m.bindings = { summary: m.bindings.summary }; };
  widget(only, card(texts(8), images(4)));
  const count = "widget/layout.json: card.containerTotalNum: invalid container count";
  rejects(count, only, card(texts(9), []));
  rejects(count, only, card(texts(1), images(5)));
  rejects(count, only, card([], []));
  rejects(count, only, card(texts(2), [], 3));
  // The count may be left out, and so may a view's images.
  widget(only, (l) => { l.card = { textObject: texts(2) }; });
  rejects("widget/layout.json: expanded: missing view", null, (l) => { delete l.expanded; });
  rejects("widget/layout.json: card.textObject[1].containerID: duplicate", null, (l) => { l.card.textObject[1].containerID = 1; });
  rejects("widget/layout.json: card.textObject[1].containerName: empty or duplicate", null, (l) => { l.card.textObject[1].containerName = "summary"; });
  rejects("widget/layout.json: card.imageObject[0].containerName: empty or duplicate", null, (l) => { l.card.imageObject[0].containerName = ""; });
  // The same id and name in the other view is the same binding, not a clash.
  assert.equal(widget().views.expanded.containers[0].id, widget().views.card.containers[0].id);
});

test("a widget has no lists or menu, and the plugin's other container fields are taken as they come", () => {
  const parsed = widget(undefined, (l) => {
    l.card.listObject = [{ containerID: 9, containerName: "list", xPosition: 0, yPosition: 0, width: 100, height: 100 }];
    Object.assign(l.card.textObject[0], { paddingLength: 4, isEventCapture: 1, borderWidth: 1, borderColor: 5, textColor: 2 });
  });
  assert.deepEqual(parsed.views.card.containers.map((c) => c.kind), ["text", "text", "image"]);
  const summary = parsed.views.card.containers[0];
  assert.deepEqual([summary.paddingLength, summary.isEventCapture, summary.borderWidth, summary.textColor], [4, true, 1, 2]);
});

test("the data request: an absolute http(s) endpoint, an interval of at least a minute, GET or POST", () => {
  assert.equal(widget((m) => { m.data.interval = 30; }).request.intervalSeconds, 60);
  assert.equal(widget((m) => { m.data.interval = 900; }).request.intervalSeconds, 900);
  // The names these fields had before: used where the new ones are absent.
  const legacy = widget((m) => {
    delete m.data.interval;
    delete m.data.endpoint;
    m.interval = { seconds: 120 };
    m.data.request.url = "https://old.example.com/w";
  });
  assert.deepEqual([legacy.request.endpoint, legacy.request.intervalSeconds], ["https://old.example.com/w", 120]);
  // And the new ones win where both are given.
  const both = widget((m) => { m.interval = { seconds: 600 }; m.data.request.url = "https://old.example.com/w"; });
  assert.deepEqual([both.request.endpoint, both.request.intervalSeconds], ["https://api.example.com/widget", 300]);
  const endpoint = "widget/manifest.json: data.endpoint: expected an absolute HTTPS URL (HTTP allowed in preview)";
  rejects(endpoint, (m) => { m.data.endpoint = "/widget"; });
  rejects(endpoint, (m) => { m.data.endpoint = "ftp://api.example.com/widget"; });
  rejects(endpoint, (m) => { delete m.data.endpoint; });
  assert.equal(widget((m) => { m.data.endpoint = "http://192.168.1.20:5173/widget"; }).request.endpoint, "http://192.168.1.20:5173/widget");
  rejects("widget/manifest.json: data.interval: expected a positive whole number of seconds", (m) => { m.data.interval = 0; });
  rejects("widget/manifest.json: data.interval: expected a positive whole number of seconds", (m) => { m.data.interval = "300"; });
  rejects("widget/manifest.json: data.request.method: expected GET or POST", (m) => { m.data.request.method = "PUT"; });
  rejects("widget/manifest.json: data.request.body: not sent with GET", (m) => { m.data.request.body = {}; });
  rejects("widget/manifest.json: data.request.query: not sent with POST", (m) => { m.data.request.method = "POST"; });
  const post = widget((m) => { m.data.request = { method: "POST", body: { scope: { from: "config.scope" }, limit: 5 } }; });
  assert.deepEqual(post.request.parameters.limit, { literal: 5 });
  assert.equal(widget((m) => { delete m.data.request; }).request.method, "GET");
});

test("bindings name containers and refer to data or config; response paths start with $", () => {
  rejects("widget/manifest.json: bindings.nope: unknown container", (m) => { m.bindings.nope = { from: "data.summary" }; });
  rejects("widget/manifest.json: bindings.summary: expected config or data reference", (m) => { m.bindings.summary = { from: "summary" }; });
  rejects("widget/manifest.json: bindings.summary: expected from or template with values", (m) => { m.bindings.summary = { template: "{{a}}" }; });
  rejects("widget/manifest.json: bindings.count.values.count: expected config or data reference", (m) => { m.bindings.count.values.count = { from: "other.count" }; });
  rejects("widget/manifest.json: data.responseMap.summary: expected a path starting with $", (m) => { m.data.responseMap.summary = "summary"; });
  rejects("widget/manifest.json: data.request.query.scope: expected config or data reference", (m) => { m.data.request.query.scope = { from: "scope" }; });
  rejects("widget/manifest.json: config.scope.type: expected string, number, boolean or array", (m) => { m.config.scope.type = "date"; });
  const source = "widget/manifest.json: config.scope.source: expected a storage key or a valid fixed value";
  rejects(source, (m) => { m.config.scope.source = {}; });
  rejects(source, (m) => { m.config.scope.source = { localStorage: "a", value: "b" }; });
  // A path this can't walk is not an error: it resolves to nothing, like an unknown one.
  const odd = widget((m) => { m.data.responseMap.summary = "$..summary"; m.bindings.summary = { from: "data['summary']" }; });
  assert.equal(odd.responseMap.summary, null);
  assert.deepEqual(bindWidget(odd, { summary: "x" }, {}).summary, "");
  // A container bound in one view only is still a known container.
  widget((m) => { m.bindings.logo = { from: "data.logo" }; }, (l) => { l.expanded.imageObject = []; });
});

test("the manifest names its layout file, a bare filename beside it", () => {
  assert.equal(widgetLayoutFilename({ layout: "card-layout.json" }), "card-layout.json");
  assert.equal(widgetLayoutFilename({}), "layout.json");
  for (const name of ["../layout.json", "sub/layout.json", "sub\\layout.json", "", 3]) {
    assert.throws(() => widgetLayoutFilename({ layout: name }), { message: "widget/manifest.json: layout: expected a filename" });
  }
});

const storage = (values) => (key) => (key in values ? values[key] : null);

test("settings come from the app's local storage in their declared types; a missing required one stops requests", () => {
  const parsed = widget((m) => {
    m.config = {
      scope: { type: "string", source: { localStorage: "s" }, required: true, enum: ["inTransit", "all"] },
      code: { type: "string", source: { localStorage: "c" }, pattern: "^[A-Z]{3}$", maxLength: 3 },
      limit: { type: "number", source: { localStorage: "l" } },
      whole: { type: "boolean", source: { localStorage: "w" } },
      tags: { type: "array", source: { localStorage: "t" }, minItems: 1, maxItems: 3 },
      region: { type: "string", source: { value: "eu" } },
    };
  });
  assert.deepEqual(resolveWidgetConfig(parsed, storage({ s: "all", c: "ABC", l: "12.5", w: "true", t: '["a","b"]' })),
    { values: { scope: "all", code: "ABC", limit: 12.5, whole: true, tags: ["a", "b"], region: "eu" }, missing: [] });
  // Nothing saved: only the fixed value, and the required setting is missing.
  assert.deepEqual(resolveWidgetConfig(parsed, storage({})), { values: { region: "eu" }, missing: ["scope"] });
  // A value that breaks a constraint is as good as none; so is an empty string.
  assert.deepEqual(resolveWidgetConfig(parsed, storage({ s: "everything", c: "abcd", l: "many", w: "maybe", t: "[]" })),
    { values: { region: "eu" }, missing: ["scope"] });
  assert.deepEqual(resolveWidgetConfig(parsed, storage({ s: "" })).missing, ["scope"]);
  // The other spellings a boolean and a list are saved in.
  assert.deepEqual(resolveWidgetConfig(parsed, storage({ s: "all", w: "0", t: "a, b ,c" })).values,
    { scope: "all", whole: false, tags: ["a", "b", "c"], region: "eu" });
  assert.deepEqual(resolveWidgetConfig(parsed, storage({ s: "all", t: "a,b,c,d" })).values, { scope: "all", region: "eu" });
});

test("a GET carries its parameters as the query; a POST as JSON that keeps their types", () => {
  const get = widget((m) => {
    m.data.endpoint = "https://api.example.com/widget?v=2";
    m.data.request.query = { scope: { from: "config.scope" }, tags: { from: "config.tags" }, piped: { from: "config.tags", join: "|" },
      tz: { from: "config.tz" }, limit: 5, note: "a b&c" };
  });
  assert.deepEqual(buildWidgetRequest(get, { scope: "in transit", tags: ["a", "b"] }), {
    url: "https://api.example.com/widget?v=2&scope=in%20transit&tags=a%2Cb&piped=a%7Cb&limit=5&note=a%20b%26c",
    method: "GET", body: null,
  });
  // No parameters with a value: the endpoint as it is.
  assert.equal(buildWidgetRequest(widget((m) => { m.data.request.query = { tz: { from: "config.tz" } }; }), {}).url, "https://api.example.com/widget");
  const post = widget((m) => {
    m.data.request = { method: "POST", body: { scope: { from: "config.scope" }, tags: { from: "config.tags" }, joined: { from: "config.tags", join: "," },
      limit: { from: "config.limit" }, whole: { from: "config.whole" }, tz: { from: "config.tz" }, fixed: true } };
  });
  const request = buildWidgetRequest(post, { scope: "all", tags: ["a", "b"], limit: 5, whole: false });
  assert.deepEqual([request.url, request.method], ["https://api.example.com/widget", "POST"]);
  assert.deepEqual(JSON.parse(request.body), { scope: "all", tags: ["a", "b"], joined: "a,b", limit: 5, whole: false, fixed: true });
});

test("the response's mapped fields fill the containers bound to them, as display text", () => {
  const parsed = widget((m) => {
    m.data.responseMap = { summary: "$.summary", count: "$.totals.inTransit", first: "$.items[0].name", flag: "$.late", list: "$.items", weight: "$.weight" };
    m.bindings = {
      summary: { from: "data.summary" },
      count: { template: "{{n}} parcels, {{ first }} first, late: {{late}}, {{missing}}|{{list}}|{{scope}}",
        values: { n: { from: "data.count" }, first: { from: "data.first" }, late: { from: "data.flag" }, list: { from: "data.list" }, scope: { from: "config.scope" } } },
    };
  });
  const data = mapWidgetResponse(parsed, { summary: "3 in transit", totals: { inTransit: 1234567 }, items: [{ name: "Shoes" }], late: false, weight: 1234.5, extra: 1 });
  assert.deepEqual(data, { summary: "3 in transit", count: 1234567, first: "Shoes", flag: false, list: [{ name: "Shoes" }], weight: 1234.5 });
  // Strings as they are, numbers with separators, booleans spelled out; a list, an unknown value and an unknown placeholder are empty.
  assert.deepEqual(bindWidget(parsed, data, { scope: "all" }),
    { summary: "3 in transit", count: "1,234,567 parcels, Shoes first, late: false, ||all" });
  // A response missing what the map names: every binding still has an entry, empty.
  assert.deepEqual(bindWidget(parsed, mapWidgetResponse(parsed, {}), {}), { summary: "", count: " parcels,  first, late: , ||" });
  assert.deepEqual(mapWidgetResponse(parsed, null), {});
  // A field name does not index a list, nor an index an object.
  assert.deepEqual(mapWidgetResponse(parsed, { totals: [1], items: { 0: { name: "x" } } }), { list: { 0: { name: "x" } } });
});

test("numbers keep their decimals unless a setting asks for whole numbers", () => {
  const parsed = widget((m) => {
    m.data.responseMap = { weight: "$.weight" };
    m.bindings = { summary: { from: "data.weight", format: { wholeNumbersFrom: "config.whole" } }, count: { from: "data.weight" } };
  });
  const bound = (weight, whole) => bindWidget(parsed, { weight }, { whole });
  assert.deepEqual(bound(1234.56, false), { summary: "1,234.56", count: "1,234.56" });
  assert.deepEqual(bound(1234.56, true), { summary: "1,235", count: "1,234.56" });
  assert.deepEqual(bound(-1234567, undefined), { summary: "-1,234,567", count: "-1,234,567" });
  assert.deepEqual(bound(999, true), { summary: "999", count: "999" });
  assert.deepEqual(bound(1e21, false).summary, "1e+21");
});

test("refreshed text is cut to 512 bytes at a character boundary; an image's base64 is not", () => {
  assert.equal(truncateUtf8("héllo", 3), "hé");
  assert.equal(truncateUtf8("héllo", 2), "h");
  assert.equal(truncateUtf8("a😀b", 4), "a");
  assert.equal(truncateUtf8("a😀b", 5), "a😀");
  assert.equal(truncateUtf8("abc", 3), "abc");
  const parsed = widget();
  const long = "é".repeat(400);
  const bound = bindWidget(parsed, { summary: long, logo: "A".repeat(4000), count: 2 }, { scope: "all" });
  assert.equal(bound.summary, "é".repeat(256));
  assert.equal(bound.logo.length, 4000);
});
