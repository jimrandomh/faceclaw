import { renderIcon, type IconName } from "../../graphics/icons";
import type { GrayImage } from "../../graphics/image";

export function renderLauncherEntryIcon(
  icon: IconName,
  size: number,
  renderArtwork?: (size: number) => GrayImage | null,
): GrayImage | null {
  return renderArtwork?.(size) ?? renderIcon(icon, size);
}
