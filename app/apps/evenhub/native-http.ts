/** Android native transport for one hosted EvenHub app page/session. */
declare const com: any;
declare const require: any;

export const NATIVE_HTTP_DEFAULT_TIMEOUT_MS = 30_000;
export const NATIVE_HTTP_DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
export const NATIVE_HTTP_MAX_REQUEST_BYTES = 64 * 1024 * 1024;
export const NATIVE_HTTP_DEFAULT_CHUNK_BYTES = 256 * 1024;
export const NATIVE_HTTP_MAX_CHUNK_BYTES = 1024 * 1024;

export type NativeHttpResponse = {
  requestId: string;
  status: number;
  url: string;
  headers: Array<[string, string]>;
};

export type NativeHttpChunk = { data: string; done: boolean };

export type NativeHttpRequestOptions = {
  requestId?: string;
  url: string;
  method?: "GET" | "HEAD";
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
};

export function boundedNativeHttpInteger(
  value: unknown,
  fallback: number,
  maximum: number,
  name: string,
  allowZero = false,
): number {
  const candidate = value === undefined ? fallback : value;
  if (typeof candidate !== "number" || !Number.isSafeInteger(candidate)
    || candidate < (allowZero ? 0 : 1) || candidate > maximum) {
    throw new TypeError(`${name} must be a safe integer between ${allowZero ? 0 : 1} and ${maximum}`);
  }
  return candidate;
}

/** The ID is also a filename component, so do not accept paths or punctuation. */
export function nativeHttpRequestId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new TypeError("requestId must contain 1-128 letters, digits, underscores, or hyphens");
  }
  return value;
}

export function nativeHttpOptions(value: unknown): NativeHttpRequestOptions {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("nativeHttpRequest options must be an object");
  }
  const options = value as Record<string, unknown>;
  if (typeof options.url !== "string" || options.url.length === 0) {
    throw new TypeError("url must be a non-empty absolute HTTP(S) URL");
  }
  let parsed: URL;
  try { parsed = new URL(options.url); } catch {
    throw new TypeError("url must be a non-empty absolute HTTP(S) URL");
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.host) {
    throw new TypeError("url must be a non-empty absolute HTTP(S) URL");
  }
  if (parsed.username || parsed.password) {
    throw new TypeError("url must not contain credentials");
  }
  const method = options.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") throw new TypeError("method must be GET or HEAD");
  if (options.headers !== undefined
    && (options.headers === null || typeof options.headers !== "object" || Array.isArray(options.headers))) {
    throw new TypeError("headers must be a string-to-string object");
  }
  const headers: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries((options.headers ?? {}) as Record<string, unknown>)) {
    if (!name || typeof headerValue !== "string") throw new TypeError("headers must be a string-to-string object");
    headers[name] = headerValue;
  }
  return {
    requestId: options.requestId === undefined ? undefined : nativeHttpRequestId(options.requestId),
    url: options.url,
    method,
    headers,
    timeoutMs: boundedNativeHttpInteger(
      options.timeoutMs, NATIVE_HTTP_DEFAULT_TIMEOUT_MS, 2_147_483_647, "timeoutMs",
    ),
    maxBytes: boundedNativeHttpInteger(
      options.maxBytes, NATIVE_HTTP_DEFAULT_MAX_BYTES, NATIVE_HTTP_MAX_REQUEST_BYTES, "maxBytes",
    ),
  };
}

const SAFE_START_ERRORS = new Set([
  "Native HTTP session is closed.",
  "requestId is already active in this session.",
  "Too many active native HTTP responses; cancel completed responses before retrying.",
  "Too many concurrent native HTTP requests.",
  "Native HTTP session storage limit reached; cancel completed responses before retrying.",
  "URL is outside the app's network whitelist.",
]);

/** Thin JSON-safe bridge to FaceclawEvenHubHttp, which owns files and calls. */
export class EvenHubNativeHttp {
  private readonly native: any;
  private readonly listener: any;
  private readonly pending = new Map<string, {
    resolve: (response: NativeHttpResponse) => void;
    reject: (error: Error) => void;
  }>();
  private readonly reads = new Map<number, {
    resolve: (chunk: NativeHttpChunk) => void;
    reject: (error: Error) => void;
  }>();
  private nextReadId = 1;
  private closed = false;

  constructor(allowedOrigins: string[] = []) {
    if (!global.isAndroid) throw new Error("nativeHttpRequest is only available on Android.");
    this.listener = new com.faceclaw.app.FaceclawEvenHubHttpListener({
      onResponse: (requestId: string, status: number, url: string, headersJson: string) => {
        const request = this.pending.get(String(requestId));
        if (!request) return;
        this.pending.delete(String(requestId));
        try {
          const headers: unknown = JSON.parse(String(headersJson));
          if (!Number.isInteger(status) || status < 0 || typeof url !== "string" || url.length === 0
            || !isNativeHttpHeaders(headers)) {
            throw new Error("Invalid native response metadata.");
          }
          request.resolve({ requestId: String(requestId), status, url, headers });
        } catch {
          this.native.cancel(requestId);
          request.reject(new Error("Native HTTP returned malformed response metadata."));
        }
      },
      onFailure: (requestId: string, message: string | null) => {
        const request = this.pending.get(String(requestId));
        if (!request) return;
        this.pending.delete(String(requestId));
        request.reject(new Error(String(message || "Native HTTP request failed.")));
      },
      onReadResult: (readId: number, result: string | null, error: string | null) => {
        const read = this.reads.get(Number(readId));
        if (!read) return;
        this.reads.delete(Number(readId));
        if (error) {
          // Native diagnostics are not public error categories and may contain
          // response paths or upstream details. Never forward them verbatim.
          read.reject(new Error("Native HTTP response could not be read."));
          return;
        }
        try {
          const parsed: unknown = JSON.parse(String(result));
          if (!isNativeHttpChunk(parsed)) throw new Error("Native HTTP returned malformed response chunk.");
          read.resolve({ data: parsed[0], done: parsed[1] });
        } catch (error) {
          read.reject(error instanceof Error ? error : new Error("Native HTTP returned malformed response chunk."));
        }
      },
    });
    // Required lazily: file-access.ios.ts has no Android cache path, and this
    // module is bundled for iOS even though constructing it is Android-only.
    const { appCacheDirPath } = require("../../native/file-access") as { appCacheDirPath: () => string };
    const nativeOrigins = Array.create("java.lang.String", allowedOrigins.length);
    allowedOrigins.forEach((origin, index) => { nativeOrigins[index] = origin; });
    this.native = new com.faceclaw.app.FaceclawEvenHubHttp(appCacheDirPath(), this.listener, nativeOrigins);
  }

  request(options: NativeHttpRequestOptions, requestId: string): Promise<NativeHttpResponse> {
    if (this.closed) return Promise.reject(new Error("The app session is closed."));
    const method = options.method ?? "GET";
    const timeoutMs = options.timeoutMs ?? NATIVE_HTTP_DEFAULT_TIMEOUT_MS;
    const maxBytes = options.maxBytes ?? NATIVE_HTTP_DEFAULT_MAX_BYTES;
    const entries = Object.entries(options.headers ?? {});
    const nativeHeaders = Array.create("java.lang.String", entries.length * 2);
    entries.forEach(([name, value], index) => {
      nativeHeaders[index * 2] = name;
      nativeHeaders[index * 2 + 1] = value;
    });
    try {
      requestId = String(this.native.request(requestId, options.url, method, nativeHeaders, timeoutMs, maxBytes));
    } catch (error) {
      // NativeScript/Java and cross-realm test errors do not reliably preserve
      // instanceof. Return only our fixed, non-sensitive classifications.
      const diagnostic = error instanceof Error ? error.message : String(error);
      const safeMessage = [...SAFE_START_ERRORS].find((message) => diagnostic.includes(message));
      return Promise.reject(new Error(safeMessage ?? "Native HTTP request could not be started."));
    }
    return new Promise<NativeHttpResponse>((resolve, reject) => {
      if (this.closed) {
        this.native.cancel(requestId);
        reject(new Error("The app session is closed."));
      } else {
        this.pending.set(requestId, { resolve, reject });
      }
    });
  }

  read(requestId: string, offset = 0, maxBytes = NATIVE_HTTP_DEFAULT_CHUNK_BYTES): Promise<NativeHttpChunk> {
    if (this.closed) return Promise.reject(new Error("The app session is closed."));
    return new Promise<NativeHttpChunk>((resolve, reject) => {
      const readId = this.nextReadId++;
      this.reads.set(readId, { resolve, reject });
      try {
        this.native.read(requestId, offset, maxBytes, readId);
      } catch {
        this.reads.delete(readId);
        reject(new Error("Native HTTP response could not be read."));
      }
    });
  }

  cancel(requestId: string): void {
    if (this.closed) return;
    this.pending.get(requestId)?.reject(new Error("Native HTTP request cancelled."));
    this.pending.delete(requestId);
    this.native.cancel(requestId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const request of this.pending.values()) request.reject(new Error("The app session is closed."));
    this.pending.clear();
    for (const read of this.reads.values()) read.reject(new Error("The app session is closed."));
    this.reads.clear();
    this.native.close();
  }
}

function isNativeHttpHeaders(value: unknown): value is Array<[string, string]> {
  return Array.isArray(value) && value.every((entry) => Array.isArray(entry) && entry.length === 2
    && typeof entry[0] === "string" && typeof entry[1] === "string");
}

function isNativeHttpChunk(value: unknown): value is [string, boolean] {
  return Array.isArray(value) && value.length === 2
    && typeof value[0] === "string" && isCanonicalBase64(value[0]) && typeof value[1] === "boolean";
}

/** Android Base64.NO_WRAP, including canonical padding bits for non-empty data. */
function isCanonicalBase64(value: string): boolean {
  if (value.length === 0) return true;
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  if (padding === 0) return true;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const penultimate = alphabet.indexOf(value[value.length - padding - 1]);
  return padding === 2 ? (penultimate & 15) === 0 : (penultimate & 3) === 0;
}
