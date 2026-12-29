import { getStringSetting, setStringSetting } from "../../native/settings-store";
import { ConfigSettingString } from "../../ui/dashboard-settings";
import type { LayerContext } from "../../ui/layers";
import { normalizeHaUrl } from "./ha-model";

const CONNECTION_KEY = "integrations.homeAssistant.connection";
const OLD_TOKEN_KEY = "integrations.homeAssistant.token";
type Connection = { url: string; token: string };

export function homeConnection(): Connection {
  const saved = getStringSetting(CONNECTION_KEY, "");
  if (!saved) {
    // Older builds saved partial hostnames on every edit. Prefill the URL
    // but require confirmation with a token before sending it any requests.
    return { url: normalizeHaUrl(getStringSetting("integrations.homeAssistant.url", "")), token: "" };
  }
  try {
    const value = JSON.parse(saved);
    if (typeof value?.url === "string" && typeof value.token === "string") return value;
  } catch {
    // A corrupt connection requires a fresh login.
  }
  return { url: "", token: "" };
}

// The phone editor writes every keystroke. Never expose those drafts to the
// polling client, the assistant, or another isolate through the settings store.
class Draft extends ConfigSettingString {
  private value = "";
  override get(): string { return this.value; }
  override set(value: string): string {
    this.value = value;
    return value;
  }
}

export function openHomeSettings(ctx: LayerContext): void {
  const { url: savedUrl, token: savedToken } = homeConnection();
  const url = new Draft({
    id: "home-assistant-url", label: "Home Assistant URL", storageKey: "transient.home.url", defaultValue: "",
    editorTitle: "Home Assistant URL (clear to disconnect)",
  });
  url.set(savedUrl);
  // Always start blank so changing the server cannot carry the saved token across.
  const hasToken = !!savedToken;
  const token = new Draft({
    id: "home-assistant-token", label: "Access token", storageKey: "transient.home.token", defaultValue: "",
    inputKind: "password", editorTitle: "Long-lived token (required for setup or server changes)",
    formatValue: () => "",
    validate: (value) => {
      const nextUrl = normalizeHaUrl(url.get());
      return nextUrl && (nextUrl !== savedUrl || !hasToken) && !value.trim() ? "Enter a token for the new server." : null;
    },
  });
  const clear = () => { token.set(""); };
  void ctx.actions.startTextSettingsEdit([url, token], "Home Assistant", () => {
    const nextUrl = normalizeHaUrl(url.get());
    const nextToken = token.get().trim() || (nextUrl === savedUrl ? savedToken : "");
    clear();
    if (nextUrl && !nextToken) return;
    setStringSetting(CONNECTION_KEY, JSON.stringify({ url: nextUrl, token: nextUrl ? nextToken : "" }));
    if (getStringSetting(OLD_TOKEN_KEY, "")) setStringSetting(OLD_TOKEN_KEY, "");
  }, undefined, clear);
}
