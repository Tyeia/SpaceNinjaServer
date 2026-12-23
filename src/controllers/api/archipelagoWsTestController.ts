import type { RequestHandler } from "express";
import { getAccountForRequest } from "../../services/loginService.ts";
import { queueOverlayNotice } from "../../services/archipelago/overlayQueue.ts";
import { logger } from "../../utils/logger.ts";

/**
 * GET /api/apchecktest.php (used by the overlay script's /apchecktest chat command). Queues a test check for the
 * overlay, which then reaches it the same way a real check does: the script picks it up on its next poll.
 */
export const archipelagoWsTestController: RequestHandler = async (req, res): Promise<void> => {
    if (typeof req.query.token != "string" || req.query.ct != "WS") {
        res.sendStatus(401);
        return;
    }

    const account = await getAccountForRequest(req, "WS");
    const notice = queueOverlayNotice(
        account._id.toString(),
        "Overlay test location\nTest item -> Test player (Test game)",
        { sub: "Overlay test", msg: "The overlay did not pick up the test notice." }
    );
    logger.info(`Archipelago overlay test for ${account.DisplayName}: queued notice #${notice.id}`);
    res.type("text/plain").send(String(notice.id));
};
