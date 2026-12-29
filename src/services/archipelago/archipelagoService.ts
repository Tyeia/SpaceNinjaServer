import path from "node:path";
import type { Types } from "mongoose";
import { config, configPath } from "../configService.ts";
import { logger } from "../../utils/logger.ts";
import { Account } from "../../models/loginModel.ts";
import { addFusionPoints, addMissionComplete, getInventory } from "../inventoryService.ts";
import { addQuestKey } from "../questService.ts";
import { createMessage } from "../inboxService.ts";
import { unlockShipFeature } from "../personalRoomsService.ts";
import { addString } from "../../helpers/stringHelpers.ts";
import { ExportKeys } from "warframe-public-export-plus";
import type { TInventoryDatabaseDocument } from "../../models/inventoryModels/inventoryModel.ts";
import { accountCheatBooleans } from "../../types/inventoryTypes/inventoryTypes.ts";
import type { IMission } from "../../types/inventoryTypes/inventoryTypes.ts";
import { ArchipelagoClient } from "./client.ts";
import type { IApConnected, IApReceivedItem } from "./client.ts";
import { applyPatchToConfigFile, findPatchPath, loadPatch, readSeedRecord } from "./patchFile.ts";
import type { IApPatch, IApPatchItem, TApGrant } from "./patchFile.ts";
import {
    completionLocations,
    encounterLocations,
    isQuestAccessInPool,
    isWithheldQuestItem,
    keptJunctionRewards,
    stageLocations
} from "./questChecks.ts";
import { deleteState, loadState, saveState } from "./state.ts";
import type { IUnshownCheck } from "./state.ts";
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
    if (readSeedRecord(path.dirname(configPath))?.wipeDatabase) {
        deleteState(); // progress from before the wipe must not count, even if this seed was played before
    }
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
        turnOnAccountCheats(state.accountId);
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
        turnOnAccountCheats(state.accountId);
        return state.accountId;
    }
    return undefined;
};

const bindAccount = (accountId: Types.ObjectId | string): void => {
    if (!state.accountId) {
        state.accountId = accountId.toString();
        saveState(state);
        logger.info(`Archipelago: using account ${state.accountId}`);
        turnOnAccountCheats(state.accountId);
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
            addQuestKey(inventory, { ItemType: grant.quest, unlock: true, Completed: false, Progress: [] }, true, true);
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

const turnOnAccountCheats = (accountId: string): void => {
    void applyAccountCheats(accountId).catch(() => {
        // A new account is bound while it is still being created, before its inventory is saved.
        setTimeout(() => void applyAccountCheats(accountId).catch(logCheatError), 5000).unref();
    });
};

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

const reportCheck = (locationId: number): void => {
    if (state.checked.includes(locationId)) {
        return;
    }
    state.checked.push(locationId);
    (state.unshown ??= []).push({ id: locationId, at: Date.now() });
    saveState(state);
    client?.sendLocationChecks([locationId]);
    const location = patch!.locations[String(locationId)] as IApPatch["locations"][string] | undefined;
    logger.info(`Archipelago: checked ${location?.name ?? locationId}`);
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
        reportCheck(locationId);
    }
    return true;
};

/** Called when a junction task's reward is claimed. Returns whether it was a check, replacing the vanilla reward. */
export const archipelagoOnJunctionChallenge = (
    inventory: Pick<TInventoryDatabaseDocument, "accountOwnerId">,
    challenge: string
): boolean => {
    if (!archipelagoActive()) {
        return false;
    }
    bindAccount(inventory.accountOwnerId);
    const id = Object.entries(patch!.locations).find(
        ([, { trigger }]) => trigger.kind == "junction_challenge" && trigger.challenge == challenge
    )?.[0];
    if (id === undefined) {
        return false;
    }
    reportCheck(Number(id));
    return true;
};

/** The items completing a junction gives, without those the multiworld replaces. */
export const archipelagoJunctionRewards = (items: readonly string[]): string[] =>
    archipelagoActive() && Object.values(patch!.locations).some(({ trigger }) => trigger.kind == "junction_challenge")
        ? keptJunctionRewards(items)
        : [...items];

/** The location for finishing all three missions of an Archimedea, if this patch has one. */
export const archimedeaLocationId = (
    locations: IApPatch["locations"],
    conquestType: string | undefined,
    conquestCompleted: number,
    hardMode: boolean
): number | undefined => {
    // conquestCompleted is the index of the mission just finished; 2 is the third and last one.
    if (conquestCompleted != 2) {
        return undefined;
    }
    const type = conquestType == "HexConquest" ? "hex" : "lab";
    const found = Object.entries(locations).find(
        ([, { trigger }]) => trigger.kind == "archimedea" && trigger.type == type && trigger.elite == hardMode
    );
    return found ? Number(found[0]) : undefined;
};

/** Called for every Archimedea mission completed. */
export const archipelagoHandleArchimedea = (
    inventory: Pick<TInventoryDatabaseDocument, "accountOwnerId">,
    conquestType: string | undefined,
    conquestCompleted: number,
    hardMode: boolean
): void => {
    if (!archipelagoActive()) {
        return;
    }
    bindAccount(inventory.accountOwnerId);
    const locationId = archimedeaLocationId(patch!.locations, conquestType, conquestCompleted, hardMode);
    if (locationId !== undefined) {
        reportCheck(locationId);
    }
};

/**
 * The items to show on an end-of-mission screen for the given checks, as store item paths. Each is given once: not
 * while the inventory already holds it.
 */
export const checkRewards = (
    locations: IApPatch["locations"],
    locationIds: number[],
    inventory: Pick<TInventoryDatabaseDocument, "MiscItems">
): string[] =>
    locationIds.flatMap(id => {
        const type = (locations[String(id)] as IApPatch["locations"][string] | undefined)?.display_type;
        if (!type || inventory.MiscItems.some(x => x.ItemType == type)) {
            return [];
        }
        return [type.replace("/Lotus/", "/Lotus/StoreItems/")];
    });

// Allows for the time between the client ending the mission and its report being handled.
const MISSION_REPORT_MARGIN_MS = 10_000;

/** The checks made during a mission of the given length that has just ended. */
export const checksDuringMission = (checks: IUnshownCheck[], missionSeconds: number, now: number): number[] => {
    const start = now - missionSeconds * 1000 - MISSION_REPORT_MARGIN_MS;
    return checks.filter(check => check.at >= start).map(check => check.id);
};

/**
 * Takes the items of the checks made during the mission that just ended, including those made mid-mission. Checks made
 * before it started (e.g. from the inbox) are dropped: they were not found in this mission.
 */
export const archipelagoTakeCheckRewards = (
    inventory: Pick<TInventoryDatabaseDocument, "MiscItems">,
    missionSeconds: number = 0
): string[] => {
    if (!archipelagoActive() || !state.unshown?.length) {
        return [];
    }
    const rewards = checkRewards(
        patch!.locations,
        checksDuringMission(state.unshown, missionSeconds, Date.now()),
        inventory
    );
    state.unshown = [];
    saveState(state);
    return rewards;
};

const reportQuestChecks = (locationIds: number[]): void => {
    for (const id of locationIds) {
        reportCheck(id);
    }
};

/** Whether a quest must not give this item, because the multiworld does (see questChecks.ts). */
export const archipelagoWithholdsQuestItem = (questKey: string, itemType: string): boolean => {
    if (!archipelagoActive() || !isWithheldQuestItem(patch!.locations, questKey, itemType)) {
        return false;
    }
    logger.debug(`Archipelago: ${questKey} does not give ${itemType}; it is in the multiworld`);
    return true;
};

/** Called when something in the game tries to give a quest key. */
export const archipelagoOnQuestEncounter = (questKey: string): void => {
    if (archipelagoActive()) {
        reportQuestChecks(encounterLocations(patch!.locations, questKey));
    }
};

/** Whether only the multiworld may give this quest key. The tutorial quests are started by the game itself. */
export const archipelagoWithholdsQuestKey = (questKey: string): boolean => {
    if (!archipelagoActive() || TUTORIAL_QUESTS.includes(questKey) || !isQuestAccessInPool(patch!.items, questKey)) {
        return false;
    }
    logger.debug(`Archipelago: not adding ${questKey}; its access is in the multiworld`);
    return true;
};

/** Called when the items of a quest stage are given out. */
export const archipelagoOnQuestStage = (accountId: Types.ObjectId | string, questKey: string, stage: number): void => {
    if (!archipelagoActive()) {
        return;
    }
    bindAccount(accountId);
    reportQuestChecks(stageLocations(patch!.locations, questKey, stage));
};

/** Called when a quest is completed: sends its checks. Completing the goal quest finishes the game. */
export const archipelagoOnQuestCompleted = (
    inventory: Pick<TInventoryDatabaseDocument, "accountOwnerId" | "QuestKeys">,
    questKey: string
): void => {
    if (!archipelagoActive()) {
        return;
    }
    bindAccount(inventory.accountOwnerId);
    const isCompleted = (key: string): boolean => inventory.QuestKeys.some(q => q.ItemType == key && q.Completed);
    reportQuestChecks(completionLocations(patch!.locations, questKey, isCompleted));
    if (state.goalSent) {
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

const TUTORIAL_QUESTS = [
    "/Lotus/Types/Keys/VorsPrize/VorsPrizeQuestKeyChain",
    "/Lotus/Types/Keys/ModQuest/ModQuestKeyChain"
];

/**
 * Skips Vor's Prize and The Teacher on a new account. Unlike completeQuest, this gives nothing that the quests would:
 * their segments are either in the multiworld or listed by the patch to be given here. Their checks are still sent.
 */
export const archipelagoSkipTutorial = async (inventory: TInventoryDatabaseDocument): Promise<void> => {
    for (const questKey of TUTORIAL_QUESTS) {
        const stages = ExportKeys[questKey].chainStages!;
        const progress = stages.map(() => ({ c: 0, i: true, m: true, b: [] }));
        const existing = inventory.QuestKeys.find(q => q.ItemType == questKey);
        if (existing) {
            existing.Progress = progress;
            existing.unlock = true;
            existing.Completed = true;
            existing.CompletionDate = new Date();
        } else {
            addQuestKey(inventory, {
                ItemType: questKey,
                unlock: true,
                Completed: true,
                CompletionDate: new Date(),
                Progress: progress
            });
        }
        archipelagoOnQuestCompleted(inventory, questKey);
    }
    inventory.ActiveQuest = "";
    // The client would set this at the end of The Teacher.
    addString(inventory.NodeIntrosCompleted, "ModQuestTeshinAccess");

    for (const feature of (patch?.slot.slot_data.start_ship_features ?? []) as string[]) {
        await unlockShipFeature(inventory, feature);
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
            reportCheck(Number(id));
        }
    }
    return true;
};
