import fs from "node:fs";
import path from "node:path";
import { repoDir } from "../../helpers/pathHelper.ts";
import { readZipEntries } from "./zipReader.ts";

/** What to do with an item the multiworld sends. Written by the apworld into items.json of the patch file. */
export type TApGrant =
    | { kind: "junction"; planet: string; node: string }
    | { kind: "quest_access"; quest: string }
    | { kind: "item"; type: string; category?: string }
    | { kind: "ship_feature"; type: string }
    | { kind: "medallion_bundle"; syndicate: string; types: string[] }
    | { kind: "filler"; filler: string };

/** Which game event completes a location. Written into locations.json of the patch file. */
export type TApTrigger =
    | { kind: "node"; node: string; region: string }
    | { kind: "archimedea"; type: "lab" | "hex"; elite: boolean }
    | { kind: "quest_reward"; quest: string; type: string; trigger: string }
    | { kind: "quest_unlock"; target: string; sources: string[] }
    | { kind: "tutorial_gear"; slot: string }
    | { kind: "junction_challenge"; challenge: string };

export interface IApPatchItem {
    name: string;
    grant: TApGrant;
}

export interface IApPatchLocation {
    name: string;
    trigger: TApTrigger;
    item: { name: string; player: string; game: string; classification: number };
    /** The custom item the patch's metadata patch defines for this location. */
    display_type?: string;
    /** item.name and item.player are base64 encoded, so that opening the patch does not show them. */
    hidden?: boolean;
}

const unhide = (locations: Record<string, IApPatchLocation>): Record<string, IApPatchLocation> => {
    for (const location of Object.values(locations)) {
        if (location.hidden) {
            location.item.name = Buffer.from(location.item.name, "base64").toString("utf-8");
            location.item.player = Buffer.from(location.item.player, "base64").toString("utf-8");
            location.hidden = false;
        }
    }
    return locations;
};

export interface IApPatchSlot {
    format: number;
    game: string;
    world_version: string;
    seed_name: string;
    player: number;
    slot_name: string;
    slot_data: {
        goal_quest_key?: string;
        server_config_overrides?: Record<string, unknown>;
        [key: string]: unknown;
    };
}

export interface IApPatch {
    path: string;
    slot: IApPatchSlot;
    config: Record<string, unknown>;
    items: Record<string, IApPatchItem>;
    locations: Record<string, IApPatchLocation>;
}

const PATCH_FORMAT_VERSION = 1;

export const loadPatch = (patchPath: string): IApPatch => {
    const entries = readZipEntries(fs.readFileSync(patchPath));
    const read = <T>(name: string): T => {
        const entry = entries.get(name);
        if (!entry) {
            throw new Error(`${patchPath} has no ${name}`);
        }
        return JSON.parse(entry.toString("utf-8")) as T;
    };
    const manifest = read<{ game?: string }>("archipelago.json");
    if (manifest.game != "OpenWF") {
        throw new Error(`${patchPath} is a patch for ${manifest.game ?? "an unknown game"}, not OpenWF`);
    }
    const slot = read<IApPatchSlot>("slot.json");
    if (slot.format != PATCH_FORMAT_VERSION) {
        throw new Error(
            `${patchPath} has patch format ${slot.format}; this server understands ${PATCH_FORMAT_VERSION}`
        );
    }
    return {
        path: patchPath,
        slot,
        config: read<Record<string, unknown>>("config.json"),
        items: read<Record<string, IApPatchItem>>("items.json"),
        locations: unhide(read<Record<string, IApPatchLocation>>("locations.json"))
    };
};

/** The patch to use: the one named on the command line, otherwise the only .apopenwf file in the server folder. */
export const findPatchPath = (fromArgs: string | undefined): string | undefined => {
    if (fromArgs) {
        return path.resolve(fromArgs);
    }
    const candidates = fs.readdirSync(repoDir).filter(name => name.endsWith(".apopenwf"));
    return candidates.length == 1 ? path.join(repoDir, candidates[0]) : undefined;
};

type TJsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is TJsonObject =>
    typeof value == "object" && value !== null && !Array.isArray(value);

const deepMerge = (target: TJsonObject, source: TJsonObject): TJsonObject => {
    for (const [key, value] of Object.entries(source)) {
        const existing = target[key];
        if (isObject(value) && isObject(existing)) {
            deepMerge(existing, value);
        } else {
            target[key] = structuredClone(value);
        }
    }
    return target;
};

/** Which seed and slot config.json was set up for. Shared with the apworld's launcher (sns_setup.py). */
export interface IApSeedRecord {
    seedName: string;
    slotName: string;
    wipeDatabase: boolean; // set when config.json is replaced, cleared once the server has wiped the database
    previousSeedName?: string;
}

export const SEED_RECORD_NAME = "archipelago-seed.json";

export const readSeedRecord = (folder: string): IApSeedRecord | undefined => {
    const file = path.join(folder, SEED_RECORD_NAME);
    return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf-8")) as IApSeedRecord) : undefined;
};

export const writeSeedRecord = (folder: string, record: IApSeedRecord): void => {
    fs.writeFileSync(path.join(folder, SEED_RECORD_NAME), JSON.stringify(record, null, 2) + "\n");
};

/**
 * Makes config.json match the patch. For a new seed or slot (or when none is recorded) the whole file is replaced by the
 * patch's config and a database wipe is requested. For the same seed, only the
 * changes the player's YAML asked for are applied on top of the existing file, and the room's address and password
 * that the player has filled in are kept.
 */
export const applyPatchToConfigFile = (
    patch: IApPatch,
    configFilePath: string
): "created" | "replaced" | "updated" | "unchanged" => {
    const folder = path.dirname(configFilePath);
    const record = readSeedRecord(folder);
    const newSeed = record?.seedName != patch.slot.seed_name || record.slotName != patch.slot.slot_name;
    const exists = fs.existsSync(configFilePath);
    if (newSeed || !exists) {
        if (exists) {
            fs.copyFileSync(configFilePath, configFilePath + ".bak");
        }
        fs.writeFileSync(configFilePath, JSON.stringify(patch.config, null, 4) + "\n");
        if (newSeed) {
            writeSeedRecord(folder, {
                seedName: patch.slot.seed_name,
                slotName: patch.slot.slot_name,
                wipeDatabase: true,
                previousSeedName: record?.seedName
            });
        }
        return exists ? "replaced" : "created";
    }
    const current = JSON.parse(fs.readFileSync(configFilePath, "utf-8")) as TJsonObject;
    const wanted = structuredClone(current);
    deepMerge(wanted, patch.slot.slot_data.server_config_overrides ?? {});
    const archipelago = isObject(wanted.archipelago) ? wanted.archipelago : {};
    wanted.archipelago = {
        ...archipelago,
        enabled: true,
        slotName: patch.slot.slot_name
    };
    if (JSON.stringify(wanted) == JSON.stringify(current)) {
        return "unchanged";
    }
    if (!fs.existsSync(configFilePath + ".bak")) {
        fs.copyFileSync(configFilePath, configFilePath + ".bak");
    }
    fs.writeFileSync(configFilePath, JSON.stringify(wanted, null, 4) + "\n");
    return "updated";
};
