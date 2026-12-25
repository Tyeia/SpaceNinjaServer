/**
 * The overlay is fed by polling. The game's overlay script asks GET /api/apchecks.php every couple of seconds and
 * shows what is waiting here. (The script cannot be pushed to: the bootstrapper only passes a few documented
 * websocket messages, such as sync_inventory, to the game, and nothing to scripts.)
 */

export interface IOverlayMessage {
    sub: string;
    msg: string;
}

export interface IOverlayNotice {
    id: number;
    accountId: string;
    text: string; // "location\nreward"
    queuedAt: number;
    fallback?: IOverlayMessage; // what to mail if the script never comes for it
}

/** The script is considered gone when it has not polled for this long. */
export const OVERLAY_POLL_TIMEOUT_MS = 10_000;
/** A queued notice that the script has not picked up by now is mailed instead. */
export const OVERLAY_FALLBACK_MS = 20_000;

const queues = new Map<string, IOverlayNotice[]>();
const lastPolls = new Map<string, number>();
let nextNoticeId = 1;

export const isOverlayPolling = (accountId: string, now: number = Date.now()): boolean =>
    now - (lastPolls.get(accountId) ?? -Infinity) <= OVERLAY_POLL_TIMEOUT_MS;

export const queueOverlayNotice = (
    accountId: string,
    text: string,
    fallback?: IOverlayMessage,
    now: number = Date.now()
): IOverlayNotice => {
    const notice = { id: nextNoticeId++, accountId, text, queuedAt: now, fallback };
    const queue = queues.get(accountId) ?? [];
    queue.push(notice);
    queues.set(accountId, queue);
    return notice;
};

/** What the script gets when it polls: everything waiting for the account. Also records that it is polling. */
export const takeOverlayNotices = (accountId: string, now: number = Date.now()): IOverlayNotice[] => {
    lastPolls.set(accountId, now);
    const notices = queues.get(accountId) ?? [];
    queues.delete(accountId);
    return notices;
};

/** Removes and returns the notices that have waited longer than maxAgeMs. */
export const takeExpiredOverlayNotices = (maxAgeMs: number, now: number = Date.now()): IOverlayNotice[] => {
    const expired: IOverlayNotice[] = [];
    for (const [accountId, queue] of queues) {
        const waiting = queue.filter(notice => now - notice.queuedAt <= maxAgeMs);
        expired.push(...queue.filter(notice => now - notice.queuedAt > maxAgeMs));
        if (waiting.length) {
            queues.set(accountId, waiting);
        } else {
            queues.delete(accountId);
        }
    }
    return expired;
};

/** The response body: one notice per line, "id<TAB>URI-encoded text". Empty when nothing is waiting. */
export const formatOverlayResponse = (notices: IOverlayNotice[]): string =>
    notices.map(notice => `${notice.id}\t${encodeURIComponent(notice.text)}`).join("\n");
