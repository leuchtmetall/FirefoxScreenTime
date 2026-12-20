import { allowedExtensions, remainingMinutes } from "./daily.ts";
import { isStrict } from "./modes.ts";
import type { OverlayMode, StatusSnapshot } from "./types.ts";

/**
 * Block-everything mode covers every tab; block-tracked mode covers every tracked tab; otherwise
 * only tracked tabs past the daily limit or at a checkpoint are covered.
 *
 * Only imports modules the content script bundles anyway, since it bundles this one into every page.
 */
export function overlayMode(
  status: Pick<StatusSnapshot, "blockAll" | "blockTracked" | "blocked" | "checkpointReached">,
  tracked: boolean,
): OverlayMode | undefined {
  if (status.blockAll) return "block-all";
  if (!tracked) return undefined;
  if (status.blockTracked) return "block-tracked";
  if (status.blocked) return "limit";
  return status.checkpointReached ? "checkpoint" : undefined;
}

/**
 * Identifies what an overlay shows, so it is rebuilt exactly when its content would change. The
 * time-up view differs between limit modes and by which extensions remain today.
 */
export function overlayViewKey(
  overlay: OverlayMode | undefined,
  status: Pick<StatusSnapshot, "settings" | "usage" | "effectiveLimitMs">,
): string | undefined {
  if (overlay === "checkpoint") {
    const left = status.usage.blockingDisabled ? "open" : remainingMinutes(status);
    return `checkpoint:${left}:${status.settings.checkpointMinutes}`;
  }
  if (overlay !== "limit") return overlay;
  const mode = status.settings.limitMode;
  const allowed = allowedExtensions(isStrict(mode), status.usage);
  return `limit:${mode}:${allowed.join(",")}`;
}

/**
 * Reload shortcuts (F5, Ctrl/Cmd+R, each optionally with Shift) keep their browser default while
 * the overlay swallows keys, since reloading cannot operate the covered page.
 */
export function isReloadShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey">,
): boolean {
  if (event.altKey) return false;
  if (event.key === "F5") return true;
  return (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "r";
}
