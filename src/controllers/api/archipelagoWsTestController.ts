import type { RequestHandler } from "express";
import { getAccountForRequest } from "../../services/loginService.ts";
import { sendWsBroadcastToGame } from "../../services/wsService.ts";
import { logger } from "../../utils/logger.ts";

export const archipelagoWsTestController: RequestHandler = async (req, res): Promise<void> => {
    if (typeof req.query.token != "string" || req.query.ct != "WS") {
        res.sendStatus(401);
        return;
    }

    const account = await getAccountForRequest(req, "WS");
    const recipients = sendWsBroadcastToGame(account._id.toString(), {
        sync_inventory: true,
        archipelago_check: encodeURIComponent("WebSocket test location\nTest item -> Test player (Test game)")
    });
    logger.info(
        `Archipelago WebSocket test for ${account.DisplayName}: sent test check and sync_inventory to ${recipients} game client(s)`
    );
    res.type("text/plain").send(String(recipients));
};
