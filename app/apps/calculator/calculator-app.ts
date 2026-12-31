/**
 * Calculator window wiring: the in-process window, its two views (the keypad,
 * and over it Solve / Explain / Graph), the context menu of each, the
 * assistant tools, and the voice/text plumbing into the views.
 *
 * The model and the coordinator are module singletons on purpose: a sum left
 * half entered is still there when the window is closed and opened again, a
 * problem stated through the assistant's calculate tool is still standing
 * when the wearer opens the window, and "graph it" there refers to it.
 */
import {
  createInProcessWindow,
  type InProcessAppOptions,
  type InProcessWindow,
} from "../../ui/shell/in-process-window";
import { type MenuItem } from "../../ui/menu";
import { type LayerContext } from "../../ui/layers";
import { openSettingsSubMenu } from "../../ui/dashboard/settings-panel";
import { enumSettingMenuItem, toggleSettingMenuItem } from "../../ui/dashboard-settings";
import { shell } from "../../ui/shell/shell";
import { toolRegistry } from "../../assistant/tool-registry";
import { type ToolSpec } from "../../assistant/tool-registry";
import { MathCoordinator } from "./math/coordinator";
import { rewriteSpokenProblem } from "./calculator-llm";
import {
  CalculatorLayer,
  calculatorDegreesSetting,
  calculatorListeningSetting,
  calculatorModeSetting,
} from "./calculator";
import { CALCULATOR_MODES, type CalculatorMode, modeCommand, modeLabel } from "./calculator-commands";
import { CalculatorModel } from "./calculator-model";
import { KeypadLayer } from "./keypad";
import { CalculatorMicrophone } from "./microphone";
import { questionAnswerer } from "./questions";

export const CALCULATOR_WINDOW_ID = "calculator";
export const CALCULATOR_SURFACE_ID = "window:calculator";

/** One standing maths session, shared by the window and the assistant tools. */
const coordinator = new MathCoordinator();
coordinator.setAICompletion(rewriteSpokenProblem);
const model = new CalculatorModel(questionAnswerer(rewriteSpokenProblem, () => calculatorDegreesSetting.get()));

/** What the keypad's menu opens the other view for; the answer itself is on the keypad already. */
const KEYPAD_MENU_MODES: readonly CalculatorMode[] = ["explain", "graph"];

const CALCULATOR_TOOLS: ToolSpec[] = [
  {
    name: "calculate",
    description:
      "Solve a maths problem stated in words or notation ('2x + 7 = 19', 'what is 15 percent of 240', " +
      "'is 91 prime', 'where does 11 first appear in pi', 'area of a circle with radius 3'). " +
      "Do NOT work it out yourself first — hand the words over verbatim; the calculator answers " +
      "exactly and shows the result on the glasses. Follow-ups like 'graph it' and 'explain it' " +
      "act on the problem already standing.",
    inputSchema: {
      type: "object",
      properties: {
        problem: { type: "string", description: "The problem or follow-up, exactly as asked." },
      },
      required: ["problem"],
      additionalProperties: false,
    },
    availability: "open",
  },
];

export function createCalculatorAppWindow(options: InProcessAppOptions): InProcessWindow {
  const microphone = new CalculatorMicrophone(options.actions, () => calculatorListeningSetting.get());
  const problems = new CalculatorLayer(coordinator, microphone);
  const keypad = new KeypadLayer(model, microphone, (text) => ask(text));

  const showProblems = async (mode: CalculatorMode): Promise<void> => {
    if (!problems.isOpen) {
      app.stack.push(problems);
      // Nothing to explain about a lone number, and it isn't about the problem before it.
      if (!model.isEmpty && !model.problem) problems.clear();
    }
    await problems.show(mode, model.problem);
  };

  /** Something said or typed at the keypad: "graph it" and "explain it" are for the other view. */
  const ask = (text: string) => {
    const mode = modeCommand(text);
    if (mode && mode !== "solve") void showProblems(mode);
    else void model.say(text);
    app.requestRender();
  };

  const settingsMenuItem: MenuItem = {
    label: "Calculator settings",
    onSelect: (ctx) => {
      ctx.stack.pop();
      const onChange = () => applySettings();
      openSettingsSubMenu(ctx, "Calculator settings", [
        enumSettingMenuItem(calculatorModeSetting, { onChange }),
        enumSettingMenuItem(calculatorListeningSetting, { onChange }),
        toggleSettingMenuItem(calculatorDegreesSetting, { onChange }),
      ]);
    },
  };

  const keypadMenuItems = (): MenuItem[] => [
    ...KEYPAD_MENU_MODES.map(
      (mode): MenuItem => ({
        label: modeLabel(mode),
        onSelect: (ctx) => {
          ctx.stack.pop();
          void showProblems(mode);
        },
      }),
    ),
    ...(model.hasHistory ? [
      {
        label: "Earlier sums",
        onSelect: (ctx: LayerContext) => {
          ctx.stack.pop();
          keypad.showHistory();
        },
      },
      {
        label: "Clear earlier sums",
        onSelect: (ctx: LayerContext) => {
          ctx.stack.pop();
          model.clearHistory();
        },
      },
    ] : []),
    settingsMenuItem,
  ];

  const problemMenuItems = (): MenuItem[] => [
    ...CALCULATOR_MODES.map(
      (mode): MenuItem => ({
        label: `${modeLabel(mode)} it`,
        onSelect: (ctx) => {
          ctx.stack.pop();
          problems.performFollowUp(mode);
        },
      }),
    ),
    {
      label: "Clear",
      onSelect: (ctx) => {
        ctx.stack.pop();
        problems.clear();
      },
    },
    settingsMenuItem,
  ];

  const app = createInProcessWindow({
    appId: "calculator",
    windowId: CALCULATOR_WINDOW_ID,
    title: "Calculator",
    iconLetter: "=",
    icon: "calculator",
    closeable: true,
    menuItems: () => problems.isOpen ? problemMenuItems() : keypadMenuItems(),
    actions: options.actions,
    receiveTextInput: (text) => {
      if (app.stack.receiveTextInput(text)) app.requestRender();
    },
    onFocus: () => keypad.onFocus(),
    baseLayer: keypad,
    submitFrame: options.submitFrame,
    setSurfaceVisible: (visible) => {
      microphone.setForeground(visible);
      options.setSurfaceVisible(visible);
    },
    removeSurface: options.removeSurface,
    onClosed: () => {
      // Otherwise the mic capture outlives the window.
      microphone.close();
      coordinator.onChanged = null;
      model.onChanged = () => {};
      toolRegistry.removeAppTools(CALCULATOR_WINDOW_ID);
      options.onClosed();
    },
  });
  problems.requestRender = app.requestRender;
  model.onChanged = app.requestRender;
  microphone.onChanged = app.requestRender;
  microphone.onHeard = (text, isDictated) => {
    (problems.isOpen ? problems : keypad).hear(text, isDictated);
    app.requestRender();
  };
  /** Degrees go onto the session, and the listening mode acts at once. */
  const applySettings = () => {
    coordinator.setUsesDegrees(calculatorDegreesSetting.get());
    microphone.refresh();
    app.requestRender();
  };
  microphone.setForeground(shell.isWindowVisible(CALCULATOR_WINDOW_ID));
  // Now the window exists: continuous listening if the wearer left it on.
  applySettings();

  toolRegistry.setAppTools({
    windowId: CALCULATOR_WINDOW_ID,
    appId: "calculator",
    specs: CALCULATOR_TOOLS,
    isForeground: () => shell.isWindowFocused(CALCULATOR_WINDOW_ID),
    invoke: async (toolName, args) => {
      if (toolName !== "calculate") {
        return { ok: false, error: `Unknown calculator tool: ${toolName}` };
      }
      const problem = String((args as { problem?: unknown })?.problem ?? "").trim();
      if (!problem) return { ok: false, error: "calculate requires a problem" };
      const mode = modeCommand(problem);
      if (mode) {
        await showProblems(mode);
        const outcome = coordinator.run(mode, "");
        app.requestRender();
        if (outcome.kind === "failure") return { ok: false, error: outcome.reason };
        return { ok: true, content: coordinator.lastResult?.detail || outcome.text };
      }
      app.stack.popIfTop((layer) => layer === problems);
      const answer = await model.say(problem, true);
      app.requestRender();
      return answer.ok ? { ok: true, content: answer.text } : { ok: false, error: answer.text };
    },
  });

  return app;
}
