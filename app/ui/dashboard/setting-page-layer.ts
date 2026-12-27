import type { OnboardingPage } from "../../apps/onboarding/onboarding-page";
import { GrayImage } from "../../graphics/image";
import { getDefaultSmallFont } from "../../graphics/ui-fonts";
import type { InputEvent } from "../gestures";
import type { Layer, LayerContext } from "../layers";
import { drawRightValueMenuItem, type MenuItem } from "../menu";

/**
 * An onboarding page on its own, over the Settings panel: the same choices,
 * previews and stored value as in the onboarding. Selecting saves as the page
 * does and closes it; back closes it.
 */
export class SettingPageLayer implements Layer {
  readonly acceptsDirectional = true;

  constructor(private readonly page: OnboardingPage) {
    page.enter?.();
    page.selectCurrent?.();
  }

  paint(ctx: LayerContext): GrayImage {
    const { width, height, padding } = ctx.stack.getBaseSize();
    const image = new GrayImage(width, height, 0);
    this.page.paint(image, ctx.stack.isFocused(), padding);
    return image;
  }

  async handleInput(event: InputEvent, ctx: LayerContext): Promise<void> {
    const type = pageGesture(event.type);
    if (type === "double-click") {
      ctx.stack.pop();
      return;
    }
    await this.page.handleInput({ ...event, type } as InputEvent, { next: () => ctx.stack.pop() });
  }
}

/** A watch's directional swipes as the gestures the pages know. */
function pageGesture(type: InputEvent["type"]): InputEvent["type"] {
  switch (type) {
    case "swipe-up":
      return "scroll-up";
    case "swipe-down":
      return "scroll-down";
    case "swipe-right":
      return "click";
    case "swipe-left":
      return "double-click";
    default:
      return type;
  }
}

/** A settings row showing the current value, which opens an onboarding page to change it. */
export function settingPageMenuItem(row: {
  label: string;
  description: string;
  value: () => string;
  page: () => OnboardingPage;
}): MenuItem {
  return {
    label: row.label,
    description: row.description,
    onSelect: (ctx) => ctx.stack.push(new SettingPageLayer(row.page())),
    render: ({ image, x, y, width }) => {
      drawRightValueMenuItem(image, getDefaultSmallFont(), x, y, width, row.label, row.value());
    },
  };
}
