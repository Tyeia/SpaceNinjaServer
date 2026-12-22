import type { IWsMsgToClientGame } from "../wsService.ts";
import { sendWsBroadcastToGame } from "../wsService.ts";

/** The prefix that scripts/archipelago-mission-check-overlay.pluto registers. A message must START with it. */
export const OVERLAY_MESSAGE_PREFIX = '{"archipelago_check":"';

/**
 * The websocket message the game client's overlay script displays: "location\nreward", URI-encoded. It carries nothing
 * else, because the script only receives messages that start with OVERLAY_MESSAGE_PREFIX.
 */
export const overlayMessage = (text: string, checkId?: number): IWsMsgToClientGame =>
    checkId === undefined
        ? { archipelago_check: encodeURIComponent(text) }
        : { archipelago_check: encodeURIComponent(text), check_id: String(checkId) };

/**
 * Shows the text on the overlay of every game client connected for the account. Returns how many got it. With a
 * checkId, the script confirms receiving it by requesting /api/apcheckack.php.
 */
export const sendCheckOverlay = (accountId: string, text: string, checkId?: number): number =>
    sendWsBroadcastToGame(accountId, overlayMessage(text, checkId));
