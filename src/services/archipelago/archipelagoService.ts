import type { Types } from "mongoose";
import { config, configPath } from "../configService.ts";
import { logger } from "../../utils/logger.ts";
import { Account } from "../../models/loginModel.ts";
import { addFusionPoints, addItems, addMissionComplete, getInventory } from "../inventoryService.ts";
import { sendWsBroadcastTo } from "../wsService.ts";
import { addQuestKey } from "../questService.ts";
import { createMessage } from "../inboxService.ts";
import {
    isOverlayPolling,
    OVERLAY_FALLBACK_MS,
    queueOverlayNotice,
    takeExpiredOverlayNotices
} from "./overlayQueue.ts";
import { unlockShipFeature } from "../personalRoomsService.ts";
import type { TInventoryDatabaseDocument } from "../../models/inventoryModels/inventoryModel.ts";
import { accountCheatBooleans } from "../../types/inventoryTypes/inventoryTypes.ts";
import type { IMission } from "../../types/inventoryTypes/inventoryTypes.ts";
import { ArchipelagoClient } from "./client.ts";
import type { IApConnected, IApReceivedItem } from "./client.ts";
import { applyPatchToConfigFile, findPatchPath, loadPatch } from "./patchFile.ts";
import type { IApPatch, IApPatchItem, IApPatchLocation, TApGrant } from "./patchFile.ts";
import type { IOverlayMessage } from "./overlayQueue.ts";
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
    setInterval(mailExpiredNotices, 5000).unref();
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
    const notices = await applyGrant(inventory, spec.grant, spec.name, note, state.junctionsGranted);
    const unclaimed = await addNoticeItems(inventory, notices);
    await inventory.save();
    sendWsBroadcastTo(accountId, { sync_inventory: true, update_inventory: true });
    if (unclaimed.length) {
        await createMessage(accountId, unclaimed);
    }
    showReceivedNotices(accountId, notices);
    logger.info(`Archipelago: received ${spec.name} (${note.toLowerCase()})`);
};

type TMessage = Parameters<typeof createMessage>[1][number];

/**
 * Puts the items of the notices straight into the inventory. Returns the notices whose items could not be added that
 * way; those are mailed with their attachments, so nothing is lost.
 */
const addNoticeItems = async (inventory: TInventoryDatabaseDocument, notices: TMessage[]): Promise<TMessage[]> => {
    const failed: TMessage[] = [];
    for (const notice of notices) {
        try {
            if (notice.att) {
                await addItems(inventory, notice.att);
            }
            if (notice.countedAtt) {
                await addItems(inventory, notice.countedAtt);
            }
        } catch (e) {
            logger.warn(`Archipelago: could not add ${notice.sub} directly, mailing it: ${(e as Error).message}`);
            failed.push(notice);
        }
    }
    return failed;
};

/** Shows received items on the game's overlay. Without the overlay script they arrive quietly. */
const showReceivedNotices = (accountId: string, notices: TMessage[]): void => {
    if (config.archipelago?.locationMessages === false || !isOverlayPolling(accountId)) {
        return;
    }
    for (const notice of notices) {
        queueOverlayNotice(accountId, `${notice.sub}\n${notice.msg}`);
    }
};

const message = (sub: string, msg: string, extra: Partial<TMessage> = {}): TMessage => ({
    sndr: SENDER,
    sub,
    msg,
    ...extra
});

/**
 * Applies a grant that only changes the inventory document in memory. Returns the notices to show the player, with
 * any items still to be added as their attachments, or undefined for kinds that need the database (see applyGrant).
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

/** Applies one grant to the inventory. Returns the notices for it (see applyInventoryGrant). */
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

// What the player is told when a check is found: on the game's overlay (the overlay script polls for it, see
// overlayQueue.ts), or by inbox message when the script is not running or never picks it up, so a check is never
// silent.

export const formatCheckNotice = (location: IApPatchLocation): string =>
    `${location.name}\n${location.item.name} -> ${location.item.player} (${location.item.game})`;

/** How a found check reaches the player. */
export const planCheckNotice = (
    location: IApPatchLocation,
    overlayPolling: boolean
): { via: "overlay" | "inbox"; text: string; fallback: IOverlayMessage } => {
    const { item } = location;
    return {
        via: overlayPolling ? "overlay" : "inbox",
        text: formatCheckNotice(location),
        fallback: { sub: location.name, msg: `You found ${item.name}${item.player ? ` for ${item.player}` : ""}.` }
    };
};

const showCheckNotice = async (accountId: string, locationId: number): Promise<void> => {
    const location = patch?.locations[String(locationId)] as IApPatchLocation | undefined;
    if (!location || config.archipelago?.locationMessages === false) {
        return;
    }
    const plan = planCheckNotice(location, isOverlayPolling(accountId));
    if (plan.via == "overlay") {
        const notice = queueOverlayNotice(accountId, plan.text, plan.fallback);
        logger.info(`Archipelago: queued "${location.name}" for the game overlay (#${notice.id})`);
    } else {
        logger.warn(
            `Archipelago: the game's overlay script is not polling the server, so "${location.name}" is sent as an inbox message instead`
        );
        await createMessage(accountId, [message(plan.fallback.sub, plan.fallback.msg)]);
    }
};

/** Mails the notices that the overlay script did not pick up in time. */
const mailExpiredNotices = (): void => {
    for (const notice of takeExpiredOverlayNotices(OVERLAY_FALLBACK_MS)) {
        const { fallback } = notice;
        if (!fallback) {
            continue; // a received item: it is in the inventory already
        }
        logger.warn(
            `Archipelago: the overlay script never picked up notice #${notice.id}; sending it as an inbox message`
        );
        createMessage(notice.accountId, [message(fallback.sub, fallback.msg)]).catch((e: unknown) =>
            logger.error(`Archipelago: failed to mail an overlay notice: ${(e as Error).message}`)
        );
    }
};

const reportCheck = (accountId: Types.ObjectId | string, locationId: number): void => {
    if (state.checked.includes(locationId)) {
        return;
    }
    state.checked.push(locationId);
    saveState(state);
    client?.sendLocationChecks([locationId]);
    showCheckNotice(accountId.toString(), locationId).catch((e: unknown) =>
        logger.error(`Archipelago: failed to tell the player about a check: ${(e as Error).message}`)
    );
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
