import { getDefaultSmallFont } from "../graphics/ui-fonts";
import type { LayerContext } from "../ui/layers";
import { drawRightValueMenuItem, openModalMenu, type MenuItem } from "../ui/menu";
import { READABLE_LANGUAGE_CODES, SPOKEN_LANGUAGES, type SpokenLanguage } from "./languages";

/**
 * A menu row that shows a language and opens the list to change it: the one in
 * use and English first, then every one the glasses can write, by the name its speakers give it, dim
 * where nothing here understands it (picking it says what would).
 */
export function languageMenuItem<T extends string>(options: {
  label: string;
  current: () => SpokenLanguage | T;
  /** A choice besides the languages, listed first. */
  other?: { value: T; label: string };
  understood: (language: SpokenLanguage) => boolean;
  onPick: (language: SpokenLanguage | T) => void;
}): MenuItem {
  const { label, current, other } = options;
  const currentLanguage = () => READABLE_LANGUAGE_CODES.find((code) => code === current());
  return {
    label,
    onSelect: (ctx) => openLanguages(ctx),
    render: ({ image, x, y, width }) => {
      const language = currentLanguage();
      drawRightValueMenuItem(image, getDefaultSmallFont(), x, y, width, label, language ? SPOKEN_LANGUAGES[language].name : other?.label ?? "");
    },
  };

  function openLanguages(ctx: LayerContext): void {
    const row = (value: SpokenLanguage | T, own: string, name: string, understood: boolean): MenuItem => ({
      label: own,
      onSelect: (menu) => {
        menu.stack.pop();
        options.onPick(value);
      },
      render: ({ image, x, y, width }) =>
        drawRightValueMenuItem(image, getDefaultSmallFont(), x, y, width, own, name === own ? "" : name, !understood),
    });
    const first = new Set<SpokenLanguage>([currentLanguage() ?? "en", "en"]);
    const codes = [...first, ...READABLE_LANGUAGE_CODES.filter((code) => !first.has(code))];
    const items = [
      ...(other ? [row(other.value, other.label, other.label, true)] : []),
      ...codes.map((code) => row(code, SPOKEN_LANGUAGES[code].own, SPOKEN_LANGUAGES[code].name, options.understood(code))),
    ];
    openModalMenu(ctx, label, items, other && currentLanguage() ? 1 : 0);
  }
}
