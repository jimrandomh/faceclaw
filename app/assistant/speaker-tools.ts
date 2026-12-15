import { speakerWho, type SpeakerTimeline, type SpeakerWho } from "../native/speaker-timeline";
import { voiceControlBridge } from "../native/voice-control";
import { toolRegistry, type ToolRegistry, type ToolResult } from "./tool-registry";

/**
 * The assistant's speakers.* tools: who is talking near the glasses, from the speaker tracker. They answer
 * with "you", "another person (2)" or "an unknown voice", never with a saved name. The tracker runs while
 * a continuous capture does (Transcribe, Translate, Teleprompter) and the speaker voice model is downloaded.
 */

const DEFAULT_MINUTES = 5;
const MAX_MINUTES = 30;
const MAX_TURNS = 30;
const MS_PER_MINUTE = 60 * 1000;
const NOT_TRACKING =
  "Speaker tracking is not running. It runs while Transcribe, Translate or Teleprompter is listening, once the speaker voice model is downloaded (Settings > Voice > My voice).";

let registered = false;

/** How the tools name a speaker. */
export function describeSpeaker(who: SpeakerWho, id: number): string {
  if (who === "wearer") return "you (the wearer)";
  if (who === "other") return `another person (${id})`;
  return "an unknown voice";
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

export function registerSpeakerTools(
  registry: ToolRegistry = toolRegistry,
  timeline: () => SpeakerTimeline | null = () => voiceControlBridge.speakers,
  now: () => number = Date.now,
): void {
  if (registered) return;
  registered = true;

  registry.registerSystemTool(
    {
      name: "speakers.who_is_speaking",
      description:
        "Say who is talking right now near the glasses: the wearer, another person (numbered in the order they were first heard) or an unknown voice. Works only while a live transcript (Transcribe, Translate, Teleprompter) is listening.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    (): ToolResult => {
      const line = timeline();
      if (!line) return { ok: false, error: NOT_TRACKING };
      const slot = line.current(now());
      if (!slot) return { ok: true, content: "Nobody is speaking right now." };
      return { ok: true, content: `${describeSpeaker(speakerWho(slot.kind) ?? "unknown", slot.id)} is speaking.` };
    },
  );

  registry.registerSystemTool(
    {
      name: "speakers.recent_turns",
      description:
        "List who spoke in the last few minutes, oldest first, as turns: the speaker, how long ago the turn started and how many seconds of speech it had. Only counts while a live transcript is listening.",
      inputSchema: {
        type: "object",
        properties: {
          minutes: { type: "number", description: `How far back to look (default ${DEFAULT_MINUTES}, at most ${MAX_MINUTES}).` },
        },
        additionalProperties: false,
      },
    },
    (args): ToolResult => {
      const line = timeline();
      if (!line) return { ok: false, error: NOT_TRACKING };
      const minutes = clamp(args?.minutes, 1, MAX_MINUTES, DEFAULT_MINUTES);
      const nowMs = now();
      const all = line.turns(nowMs - minutes * MS_PER_MINUTE);
      const turns = all.slice(-MAX_TURNS);
      if (turns.length === 0) return { ok: true, content: `Nobody spoke in the last ${minutes} minutes.` };
      const lines = turns.map((turn) => {
        const agoSeconds = Math.max(0, Math.round((nowMs - turn.startMs) / 1000));
        return `${describeSpeaker(turn.who, turn.id)}: started ${agoSeconds} s ago, ${Math.round(turn.speechMs / 1000)} s of speech`;
      });
      const note = all.length > turns.length ? `\n(Only the latest ${MAX_TURNS} of ${all.length} turns are shown.)` : "";
      return { ok: true, content: lines.join("\n") + note };
    },
  );
}
