import type { RequestHandler } from "express";
import { getAccountForRequest } from "../../services/loginService.ts";
import {
    formatOverlayResponse,
    isOverlayPolling,
    takeOverlayNotices
} from "../../services/archipelago/overlayQueue.ts";
import { logger } from "../../utils/logger.ts";

/**
 * GET /api/apchecks.php: the game's overlay script asks for the checks that are waiting to be shown. The answer has one
 * notice per line, "id<TAB>URI-encoded text", and is empty when nothing is waiting.
 */
export const archipelagoOverlayPollController: RequestHandler = async (req, res): Promise<void> => {
    if (typeof req.query.token != "string" || req.query.ct != "WS") {
        res.sendStatus(401);
        return;
    }

    const account = await getAccountForRequest(req, "WS");
    const accountId = account._id.toString();
    if (!isOverlayPolling(accountId)) {
        logger.info(`Archipelago: the overlay script for ${account.DisplayName} started polling`);
    }
    const notices = takeOverlayNotices(accountId);
    if (notices.length) {
        logger.info(`Archipelago: gave ${notices.length} check(s) to the overlay script for ${account.DisplayName}`);
    }
    res.type("text/plain").send(formatOverlayResponse(notices));
};
