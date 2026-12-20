import type { RequestHandler } from "express";
import { getAccountForRequest } from "../../services/loginService.ts";
import { sendCheckOverlay } from "../../services/archipelago/overlay.ts";
import { logger } from "../../utils/logger.ts";

/**
 * GET /api/apchecktest.php (used by the overlay script's /apchecktest chat command). Sends a test check to the game's
 * overlay the same way a real check is sent, and answers with how many game clients got it. 0 means that no game
 * client is connected to the server's websocket, which is the thing to fix before looking at anything else.
 */
export const archipelagoWsTestController: RequestHandler = async (req, res): Promise<void> => {
    if (typeof req.query.token != "string" || req.query.ct != "WS") {
        res.sendStatus(401);
        return;
    }

    const account = await getAccountForRequest(req, "WS");
    const recipients = sendCheckOverlay(
        account._id.toString(),
        "WebSocket test location\nTest item -> Test player (Test game)"
    );
    logger.info(`Archipelago overlay test for ${account.DisplayName}: sent to ${recipients} game client(s)`);
    res.type("text/plain").send(String(recipients));
};
