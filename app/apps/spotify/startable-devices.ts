import type { IconName } from "../../graphics/icons";
import { getStringSetting, setStringSetting } from "../../native/settings-store";
import type { SpotifyOpener } from "../../native/spotify-opener";
import { isDeviceType, type SpotifyStartable } from "../../native/spotify-starter";
import { getSshSecret, openSshChannel, type SshChannel, type SshFailure } from "../../native/ssh";
import {
  connectionDisplayName,
  loadConnections,
  type ParsedSshConnection,
  parseSshConnectionString,
  type TerminalConnection,
} from "../terminal/connections";
import { sshPasswordSecretId } from "../terminal/ssh-password";
import { hostCommand } from "../terminal/tmux-client";
import { NON_WORD_RUN } from "../../util/unicode-class";

/** Longest a computer may take to connect and open an app. */
const OPEN_TIMEOUT_MS = 20_000;
/** What Spotify calls each computer, learned when it was started there: {connection id: device name}. */
const DEVICE_NAMES_KEY = "music.spotify.computerNames";

/** What the script below prints. */
const OUTPUT = {
  name: "SPOTIFY-NAME ",
  opened: "SPOTIFY-OPENED",
  missing: "SPOTIFY-MISSING",
  noScreen: "SPOTIFY-NO-SCREEN",
} as const;

const LINUX_SPOTIFY = [
  "/usr/bin/spotify",
  "/snap/bin/spotify",
  "/var/lib/flatpak/exports/bin/com.spotify.Client",
  '"$HOME/.local/share/flatpak/exports/bin/com.spotify.Client"',
];

const OPEN_ON_MAC = [
  `echo "${OUTPUT.name}$(scutil --get ComputerName 2>/dev/null)"`,
  // In the background and hidden: whoever is at the computer goes on undisturbed.
  `if E=$(open -gja Spotify 2>&1); then echo ${OUTPUT.opened}`,
  `else case "$E" in *"Unable to find application"*) echo ${OUTPUT.missing};; *) echo ${OUTPUT.noScreen};; esac`,
  "fi",
].join("; ");

const OPEN_ON_LINUX = [
  `echo "${OUTPUT.name}$(hostname 2>/dev/null)"`,
  'export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"',
  "S=$(command -v spotify 2>/dev/null)",
  `for c in ${LINUX_SPOTIFY.join(" ")}; do [ -x "$S" ] && break; S=$c; done`,
  `if [ ! -x "$S" ]; then echo ${OUTPUT.missing}`,
  `elif pgrep -u "$(id -u)" -x spotify >/dev/null; then echo ${OUTPUT.opened}`,
  // The desktop session's own environment names its screen; an SSH login's doesn't.
  `elif ! systemctl --user show-environment 2>/dev/null | grep -q DISPLAY=; then echo ${OUTPUT.noScreen}`,
  `elif systemd-run --user --collect --quiet "$S" >/dev/null 2>&1; then echo ${OUTPUT.opened}`,
  `else echo ${OUTPUT.noScreen}`,
  "fi",
].join("; ");

/** Opens Spotify on the computer it runs on. Fixed text: nothing typed or received goes in. */
export function openSpotifyCommand(): string {
  return hostCommand(`case "$(uname -s)" in Darwin) ${OPEN_ON_MAC};; Linux) ${OPEN_ON_LINUX};; *) echo ${OUTPUT.missing};; esac`);
}

export type StartableDevice = SpotifyStartable & {
  /** Its name in the list. */
  title: string;
  icon: IconName;
  /** What choosing it does or takes. */
  hint: string;
};

type PhoneOpener = Pick<SpotifyOpener, "open" | "cancel">;

/** The computers the Terminal app reaches over SSH, then this phone, which takes a hand to open Spotify on. */
export function startableDevices(opener: PhoneOpener): StartableDevice[] {
  const computers = loadConnections().flatMap((connection) => {
    const endpoint = parseSshConnectionString(connection.url);
    return endpoint ? [computer(connection, endpoint)] : [];
  });
  return [...computers, phone(opener)];
}

function phone(opener: PhoneOpener): StartableDevice {
  return {
    key: "phone",
    name: "this phone",
    title: "This phone",
    type: "Smartphone",
    icon: "speaker",
    hint: "Open it by hand",
    isDevice: (device) => isDeviceType(device, "Smartphone"),
    open: async (waiting) => {
      const opened = await opener.open(() => waiting("Open Spotify on your phone. The music starts by itself."));
      if (!opened) throw new Error("Spotify isn't installed there.");
    },
    cancel: () => opener.cancel(),
  };
}

function computer(connection: TerminalConnection, endpoint: ParsedSshConnection): StartableDevice {
  const names = new Set([connection.serverName, deviceNames()[connection.id]].map((name) => comparable(name ?? "")));
  names.delete("");
  let channel: SshChannel | null = null;
  let giveUp: (() => void) | null = null;
  return {
    key: connection.id,
    name: connectionDisplayName(connection),
    title: connectionDisplayName(connection),
    type: "Computer",
    icon: "terminal",
    hint: "Opens Spotify",
    isDevice: (device) => isDeviceType(device, "Computer") && names.has(comparable(device.name)),
    open: () => new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        giveUp = null;
        channel?.close();
        channel = null;
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => finish(new Error("It isn't answering.")), OPEN_TIMEOUT_MS);
      giveUp = () => finish(new Error("Stopped."));
      channel = openSshChannel({
        host: endpoint.host,
        port: endpoint.port,
        user: endpoint.user,
        hostKeys: connection.hostKeys,
        password: getSshSecret(sshPasswordSecretId(connection.id)),
        useKey: true,
      }, { type: "exec", command: openSpotifyCommand() }, {
        onOpen: () => {},
        onText: (line) => {
          if (line.startsWith(OUTPUT.name)) names.add(comparable(line.slice(OUTPUT.name.length)));
          else if (line === OUTPUT.opened) finish();
          else if (line === OUTPUT.missing) finish(new Error("Spotify isn't installed there."));
          else if (line === OUTPUT.noScreen) finish(new Error("Nobody is signed in at its screen."));
        },
        onClosed: () => finish(new Error("Spotify didn't open.")),
        onFailure: (failure) => finish(new Error(unreachable(failure))),
      });
    }),
    cancel: () => giveUp?.(),
    onStarted: (device) => {
      setStringSetting(DEVICE_NAMES_KEY, JSON.stringify({ ...deviceNames(), [connection.id]: device.name }));
    },
  };
}

function unreachable(failure: SshFailure): string {
  switch (failure.kind) {
    case "hostkey-unknown":
    case "hostkey-mismatch":
    case "auth":
      return "Connect to it in Terminal first.";
    default:
      return "It can't be reached. Is it on?";
  }
}

function deviceNames(): Record<string, string> {
  try {
    const stored = JSON.parse(getStringSetting(DEVICE_NAMES_KEY, "{}"));
    return stored && typeof stored === "object" ? stored : {};
  } catch {
    return {};
  }
}

/** Names compared by their letters and digits: "Alex's Mac mini" is "Alexs-Mac-mini.local". */
export function comparable(name: string): string {
  return name.trim().toLowerCase().replace(/\.local$/, "").split(NON_WORD_RUN).join("");
}
