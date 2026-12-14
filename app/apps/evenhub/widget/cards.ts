/**
 * The dashboard cards of installed EvenHub apps, as things to choose and to
 * launch. A card's id is both the choice a Glanceboard slot stores for it
 * and the app id of the window that shows its Expanded view, apart from the
 * id that launches the app itself.
 */
import { getInstalledEvenHubApp, getInstalledEvenHubApps, type InstalledEvenHubApp } from "../installed-apps";

const CARD_ID_PREFIX = "evenhub-card:";

export type EvenCardId = `evenhub-card:${string}`;

export function evenCardId(packageId: string): EvenCardId {
  return `${CARD_ID_PREFIX}${encodeURIComponent(packageId)}`;
}

/** The package a card id names; null for any other id. */
export function evenCardPackageId(id: string): string | null {
  if (!id.startsWith(CARD_ID_PREFIX)) return null;
  try {
    return decodeURIComponent(id.slice(CARD_ID_PREFIX.length)) || null;
  } catch {
    return null;
  }
}

/** The installed app whose card `id` names; null if it is gone or has no card. */
export function installedEvenCardApp(id: string): InstalledEvenHubApp | null {
  const packageId = evenCardPackageId(id);
  const app = packageId ? getInstalledEvenHubApp(packageId) : null;
  return app?.widget ? app : null;
}

/** Every installed app with a card, by name. */
export function installedEvenCards(): { id: EvenCardId; name: string }[] {
  return getInstalledEvenHubApps()
    .filter((app) => app.widget)
    .map((app) => ({ id: evenCardId(app.packageId), name: app.name }));
}
