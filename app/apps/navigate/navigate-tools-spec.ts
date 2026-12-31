import type { ToolSpec } from "../../assistant/tool-registry";

/** What the assistant can do in the open app; app/assistant/navigate-tools.ts wraps these for when it is closed. */
export const NAVIGATE_TOOLS: ToolSpec[] = [
  {
    name: "start_route",
    description:
      "Start navigation to a destination on foot, by bike, by car or by public transport. Give the destination as free text (a place name, business, or address); it is resolved near the user's current location. The name of one of the user's saved destinations (e.g. 'home', 'work') is used directly. Returns the resolved destination, distance, and estimated time. If the wrong place was picked, call again with a more specific query.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Destination to search for, e.g. 'Golden Gate Park' or '410 Townsend St'." },
        profile: {
          type: "string",
          enum: ["driving", "walking", "cycling", "transit"],
          description: "Travel mode (default: the one used last, else driving).",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    availability: "open",
    // Under the 15 s host backstop; the first GPS fix and two requests can be slow.
    timeoutMs: 14_000,
  },
  {
    name: "stop_route",
    description: "Stop the current navigation session.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    availability: "open",
  },
  {
    name: "route_status",
    description: "Get the current navigation status: next maneuver, distance to it, remaining distance/time, and ETA.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    availability: "open",
  },
];
