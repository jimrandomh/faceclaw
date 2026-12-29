/**
 * Home Assistant logic with no NativeScript imports, so Node tests can run it:
 * the device snapshot (its template and parser), grouping by room, what a tap
 * does, row labels, URL cleanup, and the assistant's replies. The HTTP calls
 * are in ha-client.ts; the screens are in home-app.ts.
 */

export const HA_DOMAINS = ["light", "switch", "fan", "cover", "scene", "lock"] as const;
export type HaDomain = (typeof HA_DOMAINS)[number];

export type HaDevice = {
  /** The entity id, such as light.couch. */
  id: string;
  name: string;
  domain: HaDomain;
  state: string;
  /** The room (Home Assistant calls it an area); empty when the device has none. */
  area: string;
};

export type HaError = "not-configured" | "unreachable" | "unauthorized" | "server" | "bad-reply";

export type HaRoom = { name: string; devices: HaDevice[] };
export type HaGroups = { rooms: HaRoom[]; scenes: HaDevice[]; other: HaDevice[] };

/** What a tap on a device calls, and whether to ask first. */
export type HaTapAction = { domain: string; service: string; confirm: boolean };

/** How a device's row is drawn. */
export type HaRowKind = "toggle" | "value" | "scene";

/** Home Assistant's answer to a spoken command. */
export type HaReply = { text: string; failed: boolean };

/** HA's REST API sits under this path of the server's URL. */
export const HA_API_PATH = "/api";

/** The spoken-command reply that means HA could not act on the sentence. */
const HA_ERROR_RESPONSE_TYPE = "error";
const HA_LOCKED_STATE = "locked";
/** States in which a device cannot be operated. */
const HA_INACTIVE_STATES = ["unavailable", "unknown"];
const TOGGLE_DOMAINS: readonly string[] = ["light", "switch", "fan"];
/** The most devices home.list returns, so a big home does not flood the model. */
export const HA_LIST_MAX_DEVICES = 150;

const DOMAIN_LIST = HA_DOMAINS.map((domain) => `'${domain}'`).join(", ");

/**
 * Asks Home Assistant for every device of the domains above, with its room,
 * as one JSON array. One request, rather than one per entity.
 */
export const HA_SNAPSHOT_TEMPLATE =
  "{% set ns = namespace(items=[]) %}" +
  `{% for s in states if s.domain in [${DOMAIN_LIST}] %}` +
  "{% set ns.items = ns.items + [{'id': s.entity_id, 'name': s.name, 'domain': s.domain, " +
  "'state': s.state, 'area': area_name(s.entity_id) or ''}] %}" +
  "{% endfor %}{{ ns.items | tojson }}";

function isHaDomain(value: string): value is HaDomain {
  return (HA_DOMAINS as readonly string[]).includes(value);
}

/** The server's address as typed, without stray characters or a trailing slash; https:// when no scheme is given. */
export function normalizeHaUrl(value: string | null | undefined): string {
  const cleaned = (value ?? "").replace(/[\x00-\x1f]+/g, "").trim().replace(/\/+$/, "");
  if (!cleaned) return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
}

/** The error a response's HTTP status means, or null for success. */
export function errorFromStatus(status: number): HaError | null {
  if (status >= 200 && status < 300) return null;
  return status === 401 || status === 403 ? "unauthorized" : "server";
}

/** A short line for a row on the glasses. */
export function errorText(error: HaError): string {
  switch (error) {
    case "not-configured":
      return "Set the URL and token";
    case "unreachable":
      return "Cannot reach Home Assistant";
    case "unauthorized":
      return "Token rejected";
    case "server":
      return "Home Assistant had an error";
    case "bad-reply":
      return "Unexpected reply";
  }
}

/** The device list from the snapshot template's output, or null when it is not a list. */
export function parseSnapshot(text: string): HaDevice[] | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(data)) return null;
  const devices: HaDevice[] = [];
  for (const item of data) {
    if (typeof item !== "object" || item === null) continue;
    const { id, name, domain, state, area } = item as Record<string, unknown>;
    if (typeof id !== "string" || typeof domain !== "string" || !isHaDomain(domain)) continue;
    devices.push({
      id,
      name: typeof name === "string" && name ? name : id,
      domain,
      state: typeof state === "string" ? state : "unknown",
      area: typeof area === "string" ? area.trim() : "",
    });
  }
  return devices;
}

function byName(a: HaDevice, b: HaDevice): number {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

/** Rooms in name order with their devices, then the scenes, then the devices that are in no room. */
export function groupDevices(devices: readonly HaDevice[]): HaGroups {
  const scenes: HaDevice[] = [];
  const other: HaDevice[] = [];
  const rooms = new Map<string, HaDevice[]>();
  for (const device of devices) {
    if (device.domain === "scene") scenes.push(device);
    else if (!device.area) other.push(device);
    else rooms.set(device.area, [...(rooms.get(device.area) ?? []), device]);
  }
  return {
    rooms: [...rooms.entries()]
      .map(([name, members]) => ({ name, devices: members.sort(byName) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    scenes: scenes.sort(byName),
    other: other.sort(byName),
  };
}

export function rowKind(device: HaDevice): HaRowKind {
  if (device.domain === "scene") return "scene";
  return TOGGLE_DOMAINS.includes(device.domain) ? "toggle" : "value";
}

/** Whether a light, switch or fan is on. */
export function isOn(device: HaDevice): boolean {
  return TOGGLE_DOMAINS.includes(device.domain) && device.state === "on";
}

export function countOn(devices: readonly HaDevice[]): number {
  return devices.filter(isOn).length;
}

/** The state of a cover or lock as a word: "Open", "Locked", "Opening". */
export function stateLabel(device: HaDevice): string {
  const text = device.state.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What a tap does, or null when the device cannot be operated now. */
export function tapAction(device: HaDevice): HaTapAction | null {
  if (HA_INACTIVE_STATES.includes(device.state)) return null;
  switch (device.domain) {
    case "scene":
      return { domain: "scene", service: "turn_on", confirm: false };
    case "lock":
      // Locking is safe to do at once; unlocking asks first.
      return device.state === HA_LOCKED_STATE
        ? { domain: "lock", service: "unlock", confirm: true }
        : { domain: "lock", service: "lock", confirm: false };
    default:
      return { domain: device.domain, service: "toggle", confirm: false };
  }
}

/** HA's spoken answer to a command, from the conversation API's reply; null when it is not one. */
export function parseConversationReply(text: string): HaReply | null {
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const response = data?.response;
  if (typeof response !== "object" || response === null) return null;
  const speech = response.speech?.plain?.speech;
  return {
    text: typeof speech === "string" && speech ? speech : "Done.",
    failed: response.response_type === HA_ERROR_RESPONSE_TYPE,
  };
}

/** The devices as lines for the assistant, optionally for one room. */
export function describeDevices(devices: readonly HaDevice[], room?: string): string {
  const groups = groupDevices(devices);
  const wanted = (room ?? "").trim().toLowerCase();
  const sections: { title: string; devices: HaDevice[] }[] = [
    ...groups.rooms.map((group) => ({ title: group.name, devices: group.devices })),
    { title: "Scenes", devices: groups.scenes },
    { title: "No room", devices: groups.other },
  ].filter((section) => section.devices.length > 0 && (!wanted || section.title.toLowerCase() === wanted));
  if (sections.length === 0) {
    const names = groups.rooms.map((group) => group.name).join(", ");
    return wanted ? `No devices in that room. Rooms: ${names || "none"}.` : "No devices.";
  }
  const lines: string[] = [];
  let shown = 0;
  for (const section of sections) {
    if (shown >= HA_LIST_MAX_DEVICES) break;
    lines.push(`${section.title}:`);
    for (const device of section.devices) {
      if (shown >= HA_LIST_MAX_DEVICES) break;
      lines.push(`- ${device.name} (${device.domain}): ${device.state}`);
      shown++;
    }
  }
  const total = sections.reduce((sum, section) => sum + section.devices.length, 0);
  if (total > shown) lines.push(`(${total - shown} more not shown; ask for one room)`);
  return lines.join("\n");
}

/** What the Glanceboard card shows: how many things are on, and the rooms with something on, busiest first. */
export type HaGlance = { on: number; rooms: { name: string; on: number }[] };

export function summarizeHome(devices: readonly HaDevice[]): HaGlance {
  const rooms = groupDevices(devices)
    .rooms.map((room) => ({ name: room.name, on: countOn(room.devices) }))
    .filter((room) => room.on > 0)
    .sort((a, b) => b.on - a.on || a.name.localeCompare(b.name));
  return { on: countOn(devices), rooms };
}
