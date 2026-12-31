/**
 * Streamed translation against the assistant's configured model (Settings >
 * Assistant). Each call translates one stretch of speech; see
 * TranslationModel for how stretches are batched and given context.
 */
import { streamAnthropicMessage } from "../../native/anthropic";
import { streamLocalModel } from "../../native/local-llm";
import { streamOpenAiResponse } from "../../native/openai";
import { streamOpenAiCompatibleChat } from "../../native/openai-chat";
import { resolveAssistantModel, type AssistantModel, type ResolvedAssistantModel } from "../../assistant/models";
import { type LlmStreamHandle, type LlmStreamOptions } from "../../assistant/llm-protocol";
import {
  anthropicApiKeySetting, assistantModelSetting, assistantOpenAiCompatibleKeySetting,
  assistantOpenAiCompatibleModelSetting, assistantOpenAiCompatibleUrlSetting, openAiApiKeySetting,
} from "../../ui/dashboard-settings";
import { buildTranslateUserMessage, translateSystemPrompt } from "../../prompts";
import { type TranslationTurn } from "./translation-model";

/**
 * The model Translate uses, or null when none is configured. Hermes is an
 * agent with its own tools and memory rather than a translator (every
 * utterance would land in its session), so it falls back to Auto: the model
 * for whichever API key is set, else the on-phone model.
 */
export function resolveTranslationModel(): ResolvedAssistantModel | null {
  const selection = assistantModelSetting.get();
  return resolve(selection === "hermes" ? "auto" : selection);
}

/** The model on the phone itself ("qwen" on every platform, see assistant/models.ts), or null when it isn't ready. */
export function onPhoneModel(): ResolvedAssistantModel | null {
  return resolve("qwen");
}

function resolve(selection: AssistantModel): ResolvedAssistantModel | null {
  return resolveAssistantModel(selection, {
    anthropic: anthropicApiKeySetting.get(),
    openai: openAiApiKeySetting.get(),
    openAiCompatibleUrl: assistantOpenAiCompatibleUrlSetting.get(),
    openAiCompatibleKey: assistantOpenAiCompatibleKeySetting.get(),
    openAiCompatibleModel: assistantOpenAiCompatibleModelSetting.get(),
  });
}

export type TranslationRequest = {
  speech: string;
  context: TranslationTurn[];
  /** English names of the languages: the one spoken ("" when it isn't known), the one to translate into, and `back` (see Route). */
  from: string;
  to: string;
  back: string;
  onProgress: (textSoFar: string) => void;
  onDone: (translation: string) => void;
  /** `declined`: the model works, but won't translate this. */
  onError: (message: string, declined?: boolean) => void;
};

export function streamTranslation(model: ResolvedAssistantModel, request: TranslationRequest): LlmStreamHandle {
  const options: LlmStreamOptions = {
    apiKey: model.apiKey,
    model: model.model,
    system: translateSystemPrompt(request.to, request.back),
    effort: model.effort,
    maxTokens: 1024,
    messages: [{ role: "user", content: buildTranslateUserMessage(request.speech, request.context, request.to, request.from, request.back) }],
    onTextDelta: (_delta, textSoFar) => request.onProgress(cleanTranslation(textSoFar)),
    onDone: (result) => {
      if (result.stopReason === "refusal") request.onError("The model declined to translate this.", true);
      else request.onDone(cleanTranslation(result.text));
    },
    onError: request.onError,
  };
  switch (model.provider) {
    case "openai":
      return streamOpenAiResponse(options);
    case "openai-compatible":
      return streamOpenAiCompatibleChat({ ...options, baseUrl: model.baseUrl ?? "" });
    case "local":
      return streamLocalModel(options);
    default:
      return streamAnthropicMessage(options);
  }
}

/** The context turns are tagged <translation>; a model may echo the tag around its reply. */
function cleanTranslation(text: string): string {
  return text.replace(/^\s*<translation>/i, "").replace(/<\/translation>\s*$/i, "").trim();
}
