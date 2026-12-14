import type { MediaBrowseItem, MediaBrowserApp } from "./media-types";

/**
 * Pure parts of the Navidrome (Subsonic API) music source: request URLs,
 * the salted-token login, and turning replies into browse rows.
 */

/** The library's row in the browse picker; also what a browse request names it by. */
export const NAVIDROME_PACKAGE = "navidrome";
export const NAVIDROME_APP_NAME = "Navidrome";
export const NAVIDROME_APP: MediaBrowserApp = { packageName: NAVIDROME_PACKAGE, serviceClass: "", appName: NAVIDROME_APP_NAME };

/** Subsonic API version asked for (the one Navidrome implements), and the name this client gives itself. */
export const SUBSONIC_API_VERSION = "1.16.1";
export const SUBSONIC_CLIENT_NAME = "faceclaw";
/** Rows in a list of albums: the newest and most recently played, and the most the server returns for one request. */
export const RECENT_ALBUM_COUNT = 50;
export const ALBUM_LIST_MAX = 500;
/** Characters in a login salt. */
const SALT_LENGTH = 12;
const SALT_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Browse ids: the root's rows, and a prefix on the id of what a row opens or plays. */
const ID_RECENT_ADDED = "albums:newest";
const ID_RECENT_PLAYED = "albums:recent";
const ID_ALL_ALBUMS = "albums:alpha";
const ID_ARTISTS = "artists";
const PREFIX_ARTIST = "artist:";
const PREFIX_ALBUM = "album:";
const PREFIX_SONG = "song:";

export const NAVIDROME_ROOT_ROWS: readonly MediaBrowseItem[] = [
  { mediaId: ID_RECENT_ADDED, title: "Recently added", subtitle: "", browsable: true, playable: false },
  { mediaId: ID_RECENT_PLAYED, title: "Recently played", subtitle: "", browsable: true, playable: false },
  { mediaId: ID_ARTISTS, title: "Artists", subtitle: "", browsable: true, playable: false },
  { mediaId: ID_ALL_ALBUMS, title: "Albums", subtitle: "", browsable: true, playable: false },
];

export type NavidromeConfig = { url: string; user: string; password: string };

export type NavidromeError = "not-configured" | "unreachable" | "unauthorized" | "server" | "bad-reply";

const ERROR_TEXT: Record<NavidromeError, string> = {
  "not-configured": "Set the Navidrome URL, user and password",
  unreachable: "Cannot reach Navidrome",
  unauthorized: "Navidrome rejected the user or password",
  server: "Navidrome had an error",
  "bad-reply": "Unexpected reply from Navidrome",
};

export function navidromeErrorText(error: NavidromeError): string {
  return ERROR_TEXT[error];
}

/** Whether all three settings are filled in. */
export function isNavidromeConfigured(config: NavidromeConfig): boolean {
  return config.url !== "" && config.user !== "" && config.password !== "";
}

/** A server address: control characters and trailing slashes dropped, https:// added when no scheme is given. */
export function normalizeNavidromeUrl(value: string | null | undefined): string {
  const url = (value ?? "").replace(/[\x00-\x1f]+/g, "").trim().replace(/\/+$/, "");
  if (!url) return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`;
}

/** A user name or password with control characters (a stray newline from pasting) removed. */
export function normalizeNavidromeCredential(value: string | null | undefined): string {
  return (value ?? "").replace(/[\x00-\x1f]+/g, "");
}

/** A random login salt. Not secret: it only has to differ between requests. */
export function randomSalt(random: () => number = Math.random): string {
  let salt = "";
  for (let i = 0; i < SALT_LENGTH; i++) salt += SALT_ALPHABET[Math.floor(random() * SALT_ALPHABET.length)];
  return salt;
}

/**
 * The URL of a Subsonic call, logged in with the salted token (md5 of the
 * password followed by the salt), so the password itself is never sent.
 */
export function subsonicUrl(
  config: NavidromeConfig,
  endpoint: string,
  salt: string,
  params: Record<string, string | number> = {},
): string {
  const query: Record<string, string | number> = {
    u: config.user,
    t: md5Hex(config.password + salt),
    s: salt,
    v: SUBSONIC_API_VERSION,
    c: SUBSONIC_CLIENT_NAME,
    f: "json",
    ...params,
  };
  const queryString = Object.entries(query).map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`).join("&");
  return `${config.url}/rest/${endpoint}.view?${queryString}`;
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function list(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

/** The `subsonic-response` of a reply, or the error it reports (Subsonic codes 40 and 41 are a bad login). */
export function parseSubsonicReply(body: string): { value: Json; error: null } | { value: null; error: NavidromeError } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { value: null, error: "bad-reply" };
  }
  const reply = isObject(parsed) ? parsed["subsonic-response"] : null;
  if (!isObject(reply)) return { value: null, error: "bad-reply" };
  if (reply.status === "ok") return { value: reply, error: null };
  const code = isObject(reply.error) ? Number(reply.error.code) : NaN;
  return { value: null, error: code === 40 || code === 41 ? "unauthorized" : "server" };
}

function albumRow(album: Json): MediaBrowseItem {
  return { mediaId: PREFIX_ALBUM + text(album.id), title: text(album.name) || text(album.title), subtitle: text(album.artist), browsable: true, playable: false };
}

function albumOffset(mediaId: string): number | null {
  if (mediaId === ID_ALL_ALBUMS) return 0;
  const prefix = ID_ALL_ALBUMS + ":";
  if (!mediaId.startsWith(prefix)) return null;
  const offset = Number(mediaId.slice(prefix.length));
  return Number.isSafeInteger(offset) && offset > 0 ? offset : null;
}

/** The Subsonic call, with its parameters, that fills the browse row `mediaId`; null for a row that is not a list. */
export function listRequest(mediaId: string): { endpoint: string; params: Record<string, string | number> } | null {
  switch (mediaId) {
    case ID_RECENT_ADDED: return { endpoint: "getAlbumList2", params: { type: "newest", size: RECENT_ALBUM_COUNT } };
    case ID_RECENT_PLAYED: return { endpoint: "getAlbumList2", params: { type: "recent", size: RECENT_ALBUM_COUNT } };
    case ID_ARTISTS: return { endpoint: "getArtists", params: {} };
  }
  const offset = albumOffset(mediaId);
  if (offset !== null) return { endpoint: "getAlbumList2", params: { type: "alphabeticalByName", size: ALBUM_LIST_MAX, offset } };
  if (mediaId.startsWith(PREFIX_ARTIST)) return { endpoint: "getArtist", params: { id: mediaId.slice(PREFIX_ARTIST.length) } };
  if (mediaId.startsWith(PREFIX_ALBUM)) return { endpoint: "getAlbum", params: { id: mediaId.slice(PREFIX_ALBUM.length) } };
  return null;
}

/** The browse rows in a reply to `listRequest(mediaId)`: albums, artists or songs. */
export function parseListing(mediaId: string, reply: Json): MediaBrowseItem[] {
  if (mediaId === ID_ARTISTS) {
    const indexes = list(isObject(reply.artists) ? reply.artists.index : null);
    return indexes.flatMap((index) => list(index.artist)).map((artist) => ({
      mediaId: PREFIX_ARTIST + text(artist.id),
      title: text(artist.name),
      subtitle: artist.albumCount === undefined ? "" : `${text(artist.albumCount)} albums`,
      browsable: true,
      playable: false,
    }));
  }
  if (mediaId.startsWith(PREFIX_ARTIST)) return list(isObject(reply.artist) ? reply.artist.album : null).map(albumRow);
  if (mediaId.startsWith(PREFIX_ALBUM)) {
    return list(isObject(reply.album) ? reply.album.song : null).map((song) => ({
      mediaId: PREFIX_SONG + text(song.id),
      title: text(song.title),
      subtitle: text(song.artist),
      browsable: false,
      playable: true,
    }));
  }
  const albums = list(isObject(reply.albumList2) ? reply.albumList2.album : null).map(albumRow);
  const offset = albumOffset(mediaId);
  if (offset !== null && albums.length === ALBUM_LIST_MAX) {
    // Reserve the last result as a lookahead. Fetch it again as the first
    // album on the next page so the final page is never empty.
    albums.pop();
    albums.push({
      mediaId: `${ID_ALL_ALBUMS}:${offset + albums.length}`,
      title: "More albums", subtitle: "", browsable: true, playable: false,
    });
  }
  return albums;
}

/** The song id a playable row carries, or null for any other row. */
export function songId(mediaId: string): string | null {
  return mediaId.startsWith(PREFIX_SONG) ? mediaId.slice(PREFIX_SONG.length) : null;
}

/** Hex md5 of a string's UTF-8 bytes (RFC 1321), for the Subsonic login token. */
export function md5Hex(input: string): string {
  const bytes = utf8Bytes(input);
  const bitLength = bytes.length * 8;
  const padded = new Uint8Array((((bytes.length + 8) >> 6) + 1) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, bitLength >>> 0, true);
  view.setUint32(padded.length - 4, Math.floor(bitLength / 0x100000000), true);

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words = new Uint32Array(16);
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4, true);
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number, g: number;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
      else { f = c ^ (b | ~d); g = (7 * i) % 16; }
      const next = d;
      d = c;
      c = b;
      const sum = (a + f + MD5_K[i]! + words[g]!) | 0;
      b = (b + ((sum << MD5_SHIFTS[i]!) | (sum >>> (32 - MD5_SHIFTS[i]!)))) | 0;
      a = next;
    }
    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }
  const out = new DataView(new ArrayBuffer(16));
  [a0, b0, c0, d0].forEach((word, i) => out.setUint32(i * 4, word >>> 0, true));
  return Array.from(new Uint8Array(out.buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function utf8Bytes(input: string): Uint8Array {
  const bytes: number[] = [];
  for (const char of input) {
    const code = char.codePointAt(0)!;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return Uint8Array.from(bytes);
}

/** Per-round left-rotation amounts, and the sine-derived constants floor(2^32 * |sin(i + 1)|). */
const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) | 0);
