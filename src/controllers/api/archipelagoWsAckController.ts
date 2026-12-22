import type { RequestHandler } from "express";
import { getAccountForRequest } from "../../services/loginService.ts";
import { archipelagoOverlayConfirmed } from "../../services/archipelago/archipelagoService.ts";

/** GET /api/apcheckack.php?id=N: the overlay script confirms that it received check N over the websocket. */
export const archipelagoWsAckController: RequestHandler = async (req, res): Promise<void> => {
    if (typeof req.query.token != "string" || req.query.ct != "WS" || typeof req.query.id != "string") {
        res.sendStatus(401);
        return;
    }
    await getAccountForRequest(req, "WS");
    archipelagoOverlayConfirmed(Number(req.query.id));
    res.type("text/plain").send("ok");
};
