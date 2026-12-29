import { homeAssistant } from "../apps/home-assistant/ha-client";
import { describeDevices, errorText } from "../apps/home-assistant/ha-model";
import { toolRegistry, type ToolRegistry, type ToolResult } from "./tool-registry";

/**
 * The always-available smart-home tools: they talk to Home Assistant, so no
 * app window needs to be open. Called once at startup, like registerSystemTools.
 */

/** Room for Home Assistant's assistant, which can be slower than a plain call. */
const COMMAND_TOOL_TIMEOUT_MS = 20_000;

let registered = false;

export function registerHomeTools(registry: ToolRegistry = toolRegistry): void {
  if (registered) return;
  registered = true;

  registry.registerSystemTool(
    {
      name: "home.command",
      description:
        "Control or ask about the user's smart home through Home Assistant: lights, switches, fans, blinds, locks and scenes. " +
        "Pass one short plain sentence in the user's words, such as 'turn off the couch lights' or 'is the garage door closed'. " +
        "Returns Home Assistant's own reply. If it did not understand, call home.list to find the exact device names and try again. " +
        "Never unlock a door or open a garage door unless the user clearly asked for exactly that.",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", description: "The command or question, as one sentence." } },
        required: ["text"],
        additionalProperties: false,
      },
      timeoutMs: COMMAND_TOOL_TIMEOUT_MS,
    },
    async (args) => {
      const text = String(args?.text ?? "").trim();
      if (!text) return err("home.command requires a sentence");
      const result = await homeAssistant.converse(text);
      if (result.error) return err(errorText(result.error));
      return result.value!.failed ? err(`Home Assistant: ${result.value!.text}`) : ok(result.value!.text);
    },
  );

  registry.registerSystemTool(
    {
      name: "home.list",
      description:
        "List the user's smart-home devices (lights, switches, fans, covers, locks, scenes) with their room and current state. " +
        "Use it to answer what is on or open, or to find a device's exact name before home.command.",
      inputSchema: {
        type: "object",
        properties: { room: { type: "string", description: "Only this room (optional)." } },
        additionalProperties: false,
      },
    },
    async (args) => {
      await homeAssistant.refresh();
      const snapshot = homeAssistant.snapshot();
      if (snapshot.error) return err(errorText(snapshot.error));
      if (!snapshot.loaded) return err("Home Assistant changed. Please try again.");
      return ok(describeDevices(snapshot.devices, args?.room));
    },
  );
}

function ok(content: string): ToolResult {
  return { ok: true, content };
}

function err(error: string): ToolResult {
  return { ok: false, error };
}
