/**
 * A widget view as pixels: the layout's containers, filled with what the
 * bindings gave them, through the compositor an app's page goes through, so
 * text is in the firmware's font, wrapped and clipped as the app's author
 * saw it on a stock Dashboard.
 */
import { type GrayImage } from "../../../graphics/image";
import { decodeImageRgba } from "../../../native/image-rgba";
import { decodeBase64 } from "../../../util/base64";
import { compositePage } from "../compositor";
import { type EvenHubPage } from "../containers";
import { decodeEncodedImage, resizeRgbaCover, rgbaToLevels, type RgbaImage } from "../image-pipeline";
import { WIDGET_VIEW_SIZES, type WidgetViewName } from "./view-size";
import { type EvenHubWidget } from "./widget-manifest";

/** The greys of the firmware's 16 levels are this far apart in 8 bits. */
const LEVEL_TO_GREY = 17;

/** A copy with each colour scaled by its alpha: a transparent pixel is an unlit one. */
function unlitWhereTransparent(image: RgbaImage): RgbaImage {
  const rgba = new Uint8Array(image.rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const alpha = image.rgba[i + 3]!;
    rgba[i] = (image.rgba[i]! * alpha + 127) / 255;
    rgba[i + 1] = (image.rgba[i + 1]! * alpha + 127) / 255;
    rgba[i + 2] = (image.rgba[i + 2]! * alpha + 127) / 255;
    rgba[i + 3] = 255;
  }
  return { width: image.width, height: image.height, rgba };
}

/**
 * A bound image as a container's pixels: the file a response carries in
 * base64 (a data: URL's prefix is dropped), scaled to cover the container
 * and cropped about its centre, in the 16 greys. Null when it doesn't decode.
 */
function imagePixels(base64: string, width: number, height: number): Uint8Array | null {
  const bytes = decodeBase64(base64.replace(/^data:[^,]*,/, ""));
  const decoded = bytes.length ? decodeEncodedImage(bytes, decodeImageRgba) : null;
  if (!decoded) return null;
  const sized = decoded.width === width && decoded.height === height ? decoded : resizeRgbaCover(decoded, width, height);
  return rgbaToLevels(unlitWhereTransparent(sized)).map((level) => level * LEVEL_TO_GREY);
}

/**
 * Paints one widget's views, keeping each decoded image until the response
 * sends a different one: a board repaints far more often than its data
 * changes.
 */
export class WidgetPainter {
  /** By container name and size: the base64 the pixels were decoded from. */
  private readonly images = new Map<string, { source: string; pixels: Uint8Array | null }>();

  constructor(private readonly widget: EvenHubWidget) {}

  private image(name: string, source: string, width: number, height: number): Uint8Array | null {
    const key = `${name}:${width}x${height}`;
    const cached = this.images.get(key);
    if (cached?.source === source) return cached.pixels;
    const pixels = imagePixels(source, width, height);
    this.images.set(key, { source, pixels });
    return pixels;
  }

  /**
   * `view` at its own size (view-size.ts). `values` is what the bindings
   * gave each bound container, by name; one without a binding shows its
   * layout content, and an image with no (or no valid) value shows nothing.
   */
  paint(view: WidgetViewName, values: Readonly<Record<string, string>>): GrayImage {
    const page: EvenHubPage = {
      menuItems: [],
      containers: this.widget.views[view].containers.map((container) => {
        const bound = values[container.name];
        if (container.kind === "text") return { ...container, content: bound ?? container.content };
        if (container.kind !== "image") return container;
        const pixels = bound ? this.image(container.name, bound, container.width, container.height) : null;
        return { ...container, pixels, pixelsWidth: pixels ? container.width : 0, pixelsHeight: pixels ? container.height : 0 };
      }),
    };
    return compositePage(page, WIDGET_VIEW_SIZES[view], false);
  }
}
