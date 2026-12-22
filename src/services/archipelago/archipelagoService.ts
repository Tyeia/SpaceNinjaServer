import type { Types } from "mongoose";
import { config, configPath } from "../configService.ts";
import { logger } from "../../utils/logger.ts";
import { Account } from "../../models/loginModel.ts";
import { addFusionPoints, addMissionComplete, getInventory } from "../inventoryService.ts";
import { addQuestKey } from "../questService.ts";
import { createMessage } from "../inboxService.ts";
import { sendCheckOverlay } from "./overlay.ts";
import { unlockShipFeature } from "../personalRoomsService.ts";
import type { TInventoryDatabaseDocument } from "../../models/inventoryModels/inventoryModel.ts";
import { accountCheatBooleans } from "../../types/inventoryTypes/inventoryTypes.ts";
import type { IMission } from "../../types/inventoryTypes/inventoryTypes.ts";
import { ArchipelagoClient } from "./client.ts";
import type { IApConnected, IApReceivedItem } from "./client.ts";
import { applyPatchToConfigFile, findPatchPath, loadPatch } from "./patchFile.ts";
import type { IApPatch, IApPatchItem, IApPatchLocation, TApGrant } from "./patchFile.ts";
import { loadState, saveState } from "./state.ts";
import type { IArchipelagoState } from "./state.ts";

const SENDER = "Archipelago";
const RECONNECT_DELAYS_MS = [2000, 5000, 15000, 30000, 60000];
const RETRY_DELIVERY_MS = 15000;

// What the filler and bundle items contain. The apworld only says which kind of bundle it is.
const MEDALLIONS_PER_TYPE = 5;
const FILLER_RESOURCES = [
    "/Lotus/Types/Items/MiscItems/Ferrite",
    "/Lotus/Types/Items/MiscItems/AlloyPlate",
    "/Lotus/Types/Items/MiscItems/Nanospores",
    "/Lotus/Types/Items/MiscItems/Polymer",
    "/Lotus/Types/Items/MiscItems/Salvage"
];
const FILLER_AMOUNTS: Record<string, { resources?: number; endo?: number }> = {
    resource_small: { resources: 500 },
    resource_large: { resources: 3000 },
    endo_small: { endo: 1000 },
    endo_large: { endo: 5000 }
};

let patch: IApPatch | undefined;
let state: IArchipelagoState;
let client: ArchipelagoClient | undefined;
let nodeLocations = new Map<string, number>(); // node key -> location id
let junctionTags = new Set<string>();
let slotDataFromServer: Record<string, unknown> = {};
const received: IApReceivedItem[] = [];
let delivering = false;
let reconnectAttempt = 0;
let stopped = false;

export const archipelagoActive = (): boolean => patch !== undefined && !stopped;

/** Runs before the config is loaded: reads the patch file and makes config.json match it. */
export const prepareArchipelago = (patchArg: string | undefined): void => {
    const patchPath = findPatchPath(patchArg);
    if (!patchPath) {
        return;
    }
    try {
        patch = loadPatch(patchPath);
    } catch (e) {
        console.log(`Failed to read Archipelago patch ${patchPath}: ${(e as Error).message}`);
        process.exit(1);
    }
    const result = applyPatchToConfigFile(patch, configPath);
    console.log(`Archipelago patch ${patchPath} loaded for slot ${patch.slot.slot_name}; config.json ${result}.`);
};

/** Runs once the database is up. */
export const startArchipelago = (): void => {
    if (!patch) {
        return;
    }
    if (!config.archipelago?.enabled) {
        logger.info("Archipelago: the patch is loaded but archipelago.enabled is false in the config.");
        patch = undefined;
        return;
    }
    const settings = config.archipelago;
    if (!settings.server) {
        logger.warn(`Archipelago: set archipelago.server in ${configPath} to the room's address, then restart.`);
        patch = undefined;
        return;
    }

    state = loadState(patch.slot.seed_name, patch.slot.slot_name);
    nodeLocations = new Map();
    for (const [id, location] of Object.entries(patch.locations)) {
        if (location.trigger.kind == "node") {
            nodeLocations.set(location.trigger.node, Number(id));
        }
    }
    junctionTags = new Set();
    for (const item of Object.values(patch.items)) {
        if (item.grant.kind == "junction") {
            junctionTags.add(item.grant.node);
        }
    }

    setInterval(() => void deliverPending(), RETRY_DELIVERY_MS).unref();
    if (state.accountId) {
        void applyAccountCheats(state.accountId).catch(logCheatError);
    }
    connect();
};

export const stopArchipelago = (): void => {
    stopped = true;
    client?.close();
};

const connect = (): void => {
    if (!patch || stopped) {
        return;
    }
    const settings = config.archipelago!;
    const newClient = new ArchipelagoClient(
        {
            server: settings.server!,
            slotName: patch.slot.slot_name,
            password: settings.password ?? "",
            seedName: patch.slot.seed_name
        },
        {
            onConnected: onConnected,
            onReceivedItems: onReceivedItems,
            onRoomUpdate: (checked): void => {
                for (const id of checked) {
                    if (!state.checked.includes(id)) {
                        state.checked.push(id);
                    }
                }
                saveState(state);
            },
            onRefused: (errors): void => {
                logger.error(`Archipelago: connection refused: ${errors.join(", ")}`);
            },
            onText: (text): void => {
                logger.debug(`Archipelago: ${text}`);
            },
            onClose: (): void => {
                if (stopped) {
                    return;
                }
                const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt++, RECONNECT_DELAYS_MS.length - 1)];
                logger.warn(`Archipelago: disconnected; reconnecting in ${delay / 1000}s`);
                setTimeout(connect, delay).unref();
            }
        }
    );
    client = newClient;
    newClient.connect().catch((e: unknown) => {
        const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt++, RECONNECT_DELAYS_MS.length - 1)];
        logger.warn(
            `Archipelago: could not connect to ${settings.server}: ${(e as Error).message}; retrying in ${delay / 1000}s`
        );
        setTimeout(connect, delay).unref();
    });
};

const onConnected = (info: IApConnected): void => {
    reconnectAttempt = 0;
    slotDataFromServer = info.slotData;
    logger.info(`Archipelago: connected as ${patch!.slot.slot_name} (slot ${info.slot})`);
    for (const id of info.checkedLocations) {
        if (!state.checked.includes(id)) {
            state.checked.push(id);
        }
    }
    // Send checks the server does not know about yet (found while offline).
    const known = new Set(info.checkedLocations);
    client?.sendLocationChecks(state.checked.filter(id => !known.has(id)));
    if (state.goalSent) {
        client?.sendGoal();
    }
    saveState(state);
};

const onReceivedItems = (index: number, items: IApReceivedItem[]): void => {
    for (let i = 0; i < items.length; ++i) {
        received[index + i] = items[i];
    }
    void deliverPending();
};

// ---------------------------------------------------------------------------------------------------------------------
// Items

const resolveAccountId = async (): Promise<string | undefined> => {
    if (state.accountId) {
        return state.accountId;
    }
    const wanted = config.archipelago?.account;
    const accounts = await Account.find();
    const matches = wanted
        ? accounts.filter(a => a.email == wanted || a.DisplayName == wanted)
        : accounts.length == 1
          ? accounts
          : [];
    if (matches.length == 1) {
        state.accountId = matches[0]._id.toString();
        saveState(state);
        logger.info(`Archipelago: using account ${matches[0].DisplayName}`);
        void applyAccountCheats(state.accountId).catch(logCheatError);
        return state.accountId;
    }
    return undefined;
};

const bindAccount = (accountId: Types.ObjectId | string): void => {
    if (!state.accountId) {
        state.accountId = accountId.toString();
        saveState(state);
        logger.info(`Archipelago: using account ${state.accountId}`);
        void applyAccountCheats(state.accountId).catch(logCheatError);
    }
};

const logCheatError = (e: unknown): void => {
    logger.error(`Archipelago: failed to turn on account cheats: ${(e as Error).message}`);
};

const deliverPending = async (): Promise<void> => {
    if (delivering || !patch) {
        return;
    }
    delivering = true;
    try {
        while (state.itemsApplied < received.length) {
            const entry = received[state.itemsApplied] as IApReceivedItem | undefined;
            if (!entry) {
                break; // a gap: wait for the packet that fills it
            }
            const accountId = await resolveAccountId();
            if (!accountId) {
                logger.debug("Archipelago: waiting for an account to give received items to");
                break;
            }
            await applyItem(accountId, entry);
            ++state.itemsApplied;
            saveState(state);
        }
    } catch (e) {
        logger.error(`Archipelago: failed to give a received item (will retry): ${(e as Error).message}`);
    } finally {
        delivering = false;
    }
};

const applyItem = async (accountId: string, entry: IApReceivedItem): Promise<void> => {
    const spec = patch!.items[String(entry.item)] as IApPatchItem | undefined;
    if (!spec) {
        logger.warn(`Archipelago: received item ${entry.item}, which is not in the patch file; skipping it`);
        return;
    }
    const sender = client?.playerName(entry.player) ?? `Player ${entry.player}`;
    const note = entry.player == (patch!.slot.player as number) ? "Found by you" : `From ${sender}`;
    const inventory = await getInventory(accountId, undefined);
    const messages = await applyGrant(inventory, spec.grant, spec.name, note, state.junctionsGranted);
    await inventory.save();
    if (messages.length) {
        await createMessage(accountId, messages);
    }
    logger.info(`Archipelago: received ${spec.name} (${note.toLowerCase()})`);
};

type TMessage = Parameters<typeof createMessage>[1][number];

const message = (sub: string, msg: string, extra: Partial<TMessage> = {}): TMessage => ({
    sndr: SENDER,
    sub,
    msg,
    ...extra
});

/**
 * Applies a grant that only changes the inventory document in memory. Returns the inbox messages to send once the
 * inventory is saved, or undefined for kinds that need the database (see applyGrant).
 */
export const applyInventoryGrant = (
    inventory: TInventoryDatabaseDocument,
    grant: TApGrant,
    name: string,
    note: string,
    junctionsGranted: string[]
): TMessage[] | undefined => {
    switch (grant.kind) {
        case "junction":
            // SNS records a completed junction as a completed mission with the junction's key as its tag.
            if (!junctionsGranted.includes(grant.node)) {
                junctionsGranted.push(grant.node);
            }
            if (!inventory.Missions.some(m => m.Tag == grant.node && m.Completes > 0)) {
                addMissionComplete(inventory, { Tag: grant.node, Completes: 1 });
            }
            return [message(name, `${note}. ${grant.planet} is unlocked.`)];
        case "quest_access":
            addQuestKey(inventory, { ItemType: grant.quest, unlock: true, Completed: false, Progress: [] }, true);
            return [message(name, `${note}. The quest is now available.`)];
        case "item":
            return [message(name, note, { att: [grant.type] })];
        case "medallion_bundle":
            return [
                message(name, note, {
                    countedAtt: grant.types.map(type => ({ ItemType: type, ItemCount: MEDALLIONS_PER_TYPE }))
                })
            ];
        case "filler": {
            const amounts = FILLER_AMOUNTS[grant.filler] as { resources?: number; endo?: number } | undefined;
            if (amounts?.endo) {
                addFusionPoints(inventory, amounts.endo);
                return [message(name, `${note}. ${amounts.endo} Endo added.`)];
            }
            return [
                message(name, note, {
                    countedAtt: FILLER_RESOURCES.map(type => ({ ItemType: type, ItemCount: amounts?.resources ?? 100 }))
                })
            ];
        }
        case "ship_feature":
            return undefined;
    }
};

/** Applies one grant to the inventory. Returns the inbox messages to send once the inventory is saved. */
const applyGrant = async (
    inventory: TInventoryDatabaseDocument,
    grant: TApGrant,
    name: string,
    note: string,
    junctionsGranted: string[]
): Promise<TMessage[]> => {
    if (grant.kind == "ship_feature") {
        await unlockShipFeature(inventory, grant.type);
        return [message(name, `${note}. This part of the Orbiter is unlocked.`)];
    }
    return applyInventoryGrant(inventory, grant, name, note, junctionsGranted)!;
};

// ---------------------------------------------------------------------------------------------------------------------
// Account cheats

/** Turns on the cheats the patch asks for (for example no daily standing limits) for the account that plays the slot. */
const applyAccountCheats = async (accountId: string): Promise<void> => {
    const wanted = (patch?.slot.slot_data.account_cheats ?? []) as string[];
    const known = new Set<string>(accountCheatBooleans);
    const cheats = wanted.filter(name => known.has(name));
    for (const name of wanted) {
        if (!known.has(name)) {
            logger.warn(`Archipelago: the patch asks for cheat ${name}, which this server does not have`);
        }
    }
    if (!cheats.length) {
        return;
    }
    const inventory = await getInventory(accountId, undefined);
    const record = inventory as unknown as Record<string, unknown>;
    const missing = cheats.filter(name => record[name] !== true);
    if (missing.length) {
        for (const name of missing) {
            record[name] = true;
        }
        await inventory.save();
        logger.info(`Archipelago: turned on ${missing.join(", ")} for the account`);
    }
};

// ---------------------------------------------------------------------------------------------------------------------
// Checks

// What the player is told when a check is found. It is shown on the game's overlay (see overlay.ts) and only falls
// back to an inbox message when no game client is connected to the server, so a check is never silent.
const OVERLAY_SPACING_MS = 5000; // the overlay shows one check at a time
const DEFAULT_NOTICE_DELAY_MS = 1500; // lets the end-of-mission screen come up first, and gathers a mission's checks
const ACK_WARNING_MS = 8000; // how long to wait for the overlay script to confirm a check before saying so
const SLOW_ACK_MS = 4000; // a confirmation later than this means the script only got the message late

interface ICheckNotice {
    accountId: string;
    locationId: number;
}

let pendingNotices: ICheckNotice[] = [];
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

export const formatCheckNotice = (location: IApPatchLocation): string =>
    `${location.name}\n${location.item.name} -> ${location.item.player} (${location.item.game})`;

/**
 * Tells the player about one found check: on the overlay, or, when no game client is connected to receive it, with
 * the inbox message that is returned for the caller to send.
 */
export const showCheckNotice = (
    accountId: string,
    location: IApPatchLocation,
    showOverlay: (accountId: string, text: string) => number
): { via: "overlay" } | { via: "inbox"; messages: TMessage[] } => {
    if (showOverlay(accountId, formatCheckNotice(location)) > 0) {
        return { via: "overlay" };
    }
    const { item } = location;
    return {
        via: "inbox",
        messages: [message(location.name, `You found ${item.name}${item.player ? ` for ${item.player}` : ""}.`)]
    };
};

const awaitingConfirmation = new Map<number, { sentAt: number; name: string; timer: ReturnType<typeof setTimeout> }>();
let nextCheckId = 1;

/** Called when the overlay script confirms it received check `id` (GET /api/apcheckack.php). */
export const archipelagoOverlayConfirmed = (id: number): void => {
    const waiting = awaitingConfirmation.get(id);
    if (!waiting) {
        return;
    }
    clearTimeout(waiting.timer);
    awaitingConfirmation.delete(id);
    const took = Date.now() - waiting.sentAt;
    if (took > SLOW_ACK_MS) {
        logger.warn(
            `Archipelago: the overlay script confirmed "${waiting.name}" only after ${took} ms, so it got the message late (the game is probably loading and does not run the script meanwhile)`
        );
    } else {
        logger.info(`Archipelago: the overlay script confirmed "${waiting.name}" after ${took} ms`);
    }
};

const showNotice = async (notice: ICheckNotice): Promise<void> => {
    const location = patch?.locations[String(notice.locationId)] as IApPatchLocation | undefined;
    if (!location) {
        return;
    }
    const checkId = nextCheckId++;
    const result = showCheckNotice(notice.accountId, location, (accountId, text) =>
        sendCheckOverlay(accountId, text, checkId)
    );
    if (result.via == "overlay") {
        logger.info(`Archipelago: sent "${location.name}" to the game overlay (#${checkId})`);
        const timer = setTimeout(() => {
            awaitingConfirmation.delete(checkId);
            logger.warn(
                `Archipelago: the overlay script did not confirm "${location.name}" (#${checkId}) within ${ACK_WARNING_MS / 1000} s: it is not running, not receiving websocket messages, or has not been updated to confirm them`
            );
        }, ACK_WARNING_MS);
        timer.unref();
        awaitingConfirmation.set(checkId, { sentAt: Date.now(), name: location.name, timer });
        const repeat = config.archipelago?.overlayRepeatMs;
        if (repeat && repeat > 0) {
            setTimeout(() => sendCheckOverlay(notice.accountId, formatCheckNotice(location)), repeat).unref();
        }
    } else {
        logger.warn(
            `Archipelago: no game client is connected to the server for the overlay, so "${location.name}" is sent as an inbox message instead`
        );
        await createMessage(notice.accountId, result.messages);
    }
};

const flushCheckNotices = (): void => {
    noticeTimer = undefined;
    const notices = pendingNotices;
    pendingNotices = [];
    notices.forEach((notice, index) => {
        setTimeout(() => {
            showNotice(notice).catch((e: unknown) =>
                logger.error(`Archipelago: failed to tell the player about a check: ${(e as Error).message}`)
            );
        }, index * OVERLAY_SPACING_MS).unref();
    });
};

const queueCheckNotice = (accountId: Types.ObjectId | string, locationId: number): void => {
    if (config.archipelago?.locationMessages === false) {
        return;
    }
    pendingNotices.push({ accountId: accountId.toString(), locationId });
    noticeTimer ??= setTimeout(flushCheckNotices, config.archipelago?.overlayDelayMs ?? DEFAULT_NOTICE_DELAY_MS);
    noticeTimer.unref();
};

const reportCheck = (accountId: Types.ObjectId | string, locationId: number): void => {
    if (state.checked.includes(locationId)) {
        return;
    }
    state.checked.push(locationId);
    saveState(state);
    client?.sendLocationChecks([locationId]);
    queueCheckNotice(accountId, locationId);
    logger.info(`Archipelago: checked ${patch?.locations[String(locationId)]?.name ?? locationId}`);
};

/**
 * Called for every mission completion the server is about to record. Returns whether the server should record it.
 * Cleared nodes are checks. Junctions can only be completed by receiving their item.
 */
export const archipelagoHandleMission = (
    inventory: Pick<TInventoryDatabaseDocument, "accountOwnerId">,
    mission: IMission
): boolean => {
    if (!archipelagoActive()) {
        return true;
    }
    bindAccount(inventory.accountOwnerId);
    if (junctionTags.has(mission.Tag)) {
        return state.junctionsGranted.includes(mission.Tag);
    }
    const locationId = nodeLocations.get(mission.Tag);
    if (locationId !== undefined && mission.Completes > 0 && !mission.Tier) {
        reportCheck(inventory.accountOwnerId, locationId);
    }
    return true;
};

/** Called when a quest is completed. Completing the goal quest finishes the game. */
export const archipelagoOnQuestCompleted = (questKey: string): void => {
    if (!archipelagoActive() || state.goalSent) {
        return;
    }
    const goal = (slotDataFromServer.goal_quest_key ?? patch!.slot.slot_data.goal_quest_key) as string | undefined;
    if (goal && goal == questKey) {
        state.goalSent = true;
        saveState(state);
        client?.sendGoal();
        logger.info("Archipelago: goal reached");
    }
};

/**
 * Called when the tutorial's starting gear would be handed out (or when the tutorial is skipped). The weapons are not
 * given, because the multiworld gives the starting loadout; picking them up is a check instead. Returns whether the
 * gear should be withheld.
 */
export const archipelagoOnTutorialGear = (accountId: Types.ObjectId | string): boolean => {
    if (!archipelagoActive()) {
        return false;
    }
    bindAccount(accountId);
    for (const [id, location] of Object.entries(patch!.locations)) {
        if (location.trigger.kind == "tutorial_gear") {
            reportCheck(accountId, Number(id));
        }
    }
    return true;
};
