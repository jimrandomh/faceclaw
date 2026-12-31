import type { LlmStreamHandle } from "../../assistant/llm-protocol";
import { isLocalModelSupported } from "../../native/local-llm";
import { phoneTranslationStatus, translateOnPhone } from "../../native/phone-languages";
import { SPOKEN_LANGUAGES, type SpokenLanguage } from "../../speech/languages";
import { onPhoneModel, resolveTranslationModel, streamTranslation, type TranslationRequest } from "./translate-llm";
import type { Route } from "./translation-model";

/** What the view asks for; which languages it is between is the translator's. */
type SpeechRequest = Omit<TranslationRequest, "from" | "to" | "back">;

/** A way to translate one route. `live` ones also take speech still going on; the others have a budget of requests. */
export type Translator = {
  id: string;
  live: boolean;
  translate: (request: SpeechRequest) => LlmStreamHandle;
};

/** One that failed is passed over this long where there is another. */
const COOL_DOWN_MS = 30_000;
const failedAt = new Map<string, number>();

export function translatorFailed(translator: Translator): void {
  failedAt.set(translator.id, Date.now());
}

const nameOf = (language: SpokenLanguage | "" | undefined): string => (language ? SPOKEN_LANGUAGES[language].name : "");

/**
 * What can translate a route, best first: the language model chosen in
 * Settings > Assistant, then the phone's own translation, where it has both
 * languages, then the phone's own language model (which iOS allows only so
 * many requests in the background; Android's only where nothing else is set
 * up, or it is the one chosen). `onChange` is called when the phone turns
 * out to know more or less than it was last known to.
 */
export function translatorsFor({ from, to, back }: Route, onChange: () => void): Translator[] {
  const found: Translator[] = [];
  const model = resolveTranslationModel();
  const names = { from: nameOf(from), to: nameOf(to), back: nameOf(back) };
  if (model && model.provider !== "local") {
    found.push({ id: model.provider, live: true, translate: (request) => streamTranslation(model, { ...request, ...names }) });
  }
  if (from && phoneTranslationStatus(from, to, onChange) === "installed") {
    found.push({ id: `phone ${from} ${to}`, live: true, translate: ({ speech, onDone, onError }) => translateOnPhone({ text: speech, from, to, onDone, onError }) });
  }
  // Android's is a download of about 3 GB to load: not for one failed request.
  const local = global.isIOS || !found.length ? onPhoneModel() : null;
  if (local) found.push({ id: "local", live: !global.isIOS, translate: (request) => streamTranslation(local, { ...request, ...names }) });
  const rested = found.filter(({ id }) => Date.now() - (failedAt.get(id) ?? -Infinity) >= COOL_DOWN_MS);
  return [...rested, ...found.filter((translator) => !rested.includes(translator))];
}

/** Why nothing translates a route, and what would change that. */
export function cannotTranslate({ from, to }: Route, onChange: () => void): string {
  const ways = ["Set up a language model in Settings > Assistant"];
  if (isLocalModelSupported()) ways.push(global.isIOS ? "turn on Apple Intelligence in iPhone Settings" : "download the on-phone model there");
  if (from && phoneTranslationStatus(from, to, onChange) === "supported") ways.push("choose Download in the app menu");
  const last = ways.pop()!;
  return `Nothing here can translate ${from ? `${nameOf(from)} ` : ""}into ${nameOf(to)} yet.\n\n${ways.length ? `${ways.join(", ")} or ${last}` : last}.`;
}
