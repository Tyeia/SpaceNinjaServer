import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TInventoryDatabaseDocument } from "../../models/inventoryModels/inventoryModel.ts";
import { applyInventoryGrant, archimedeaLocationId, checkRewards, checksDuringMission } from "./archipelagoService.ts";
import { applyPatchToConfigFile, readSeedRecord } from "./patchFile.ts";
import type { IApPatch } from "./patchFile.ts";
import {
    completionLocations,
    encounterLocations,
    isQuestAccessInPool,
    keptJunctionRewards,
    isWithheldQuestItem,
    stageLocations
} from "./questChecks.ts";
import { readZipEntries } from "./zipReader.ts";

// A zip made by Python's zipfile: archipelago.json and slot.json deflated, stored.txt stored.
const ZIP_FIXTURE =
    "UEsDBBQAAAAIAEijiV390g2qFAAAABIAAAAQAAAAYXJjaGlwZWxhZ28uanNvbqtWSk/MTVWyUlDyL0jNC3dTqgUAUEsDBBQAAAAIAEijiV2A6noiFwAAAP0AAAAJAAAAc2xvdC5qc29uq1bKSM3JyVeyUlAqzy/KSVEYOaRSLQBQSwMEFAAAAAAAAAAhAM9iIBkFAAAABQAAAAoAAABzdG9yZWQudHh0cGxhaW5QSwECFAMUAAAACABIo4ld/dINqhQAAAASAAAAEAAAAAAAAAAAAAAAgAEAAAAAYXJjaGlwZWxhZ28uanNvblBLAQIUAxQAAAAIAEijiV2A6noiFwAAAP0AAAAJAAAAAAAAAAAAAACAAUIAAABzbG90Lmpzb25QSwECFAMUAAAAAAAAACEAz2IgGQUAAAAFAAAACgAAAAAAAAAAAAAAgAGAAAAAc3RvcmVkLnR4dFBLBQYAAAAAAwADAK0AAACtAAAAAAA=";

// Mongoose document arrays give their elements a toJSON(); a plain array does not.
const fakeDocumentArray = <T extends object>(): T[] => {
    const array: T[] = [];
    array.push = (...items: T[]): number =>
        Array.prototype.push.call(array, ...items.map(item => ({ ...item, toJSON: () => item })));
    return array;
};

const fail = (what: string): boolean => {
    console.log(`Archipelago self-test failed: ${what}`);
    return false;
};

export const selfTestArchipelago = (): boolean => {
    // zip reader
    const entries = readZipEntries(Buffer.from(ZIP_FIXTURE, "base64"));
    if (entries.size != 3) {
        return fail(`zip reader found ${entries.size} entries instead of 3`);
    }
    if (entries.get("archipelago.json")?.toString() != '{"game": "OpenWF"}') {
        return fail("zip reader: deflated entry differs");
    }
    if (entries.get("stored.txt")?.toString() != "plain") {
        return fail("zip reader: stored entry differs");
    }

    // config merge: keeps what the player set, applies what the YAML asked for
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "openwf-ap-"));
    try {
        const patch = {
            config: { archipelago: { enabled: true, server: "", slotName: "Slot", password: "" }, skipTutorial: true },
            slot: {
                seed_name: "1",
                slot_name: "Slot",
                slot_data: { server_config_overrides: { skipTutorial: true, tunables: { prohibitTeleport: true } } }
            }
        } as unknown as IApPatch;
        const file = path.join(folder, "config.json");
        if (applyPatchToConfigFile(patch, file) != "created") {
            return fail("config.json was not created");
        }
        fs.writeFileSync(
            file,
            JSON.stringify({
                httpPort: 8080,
                tunables: { prohibitFreecam: true },
                archipelago: { enabled: false, server: "localhost:38281", password: "pw" }
            })
        );
        if (applyPatchToConfigFile(patch, file) != "updated") {
            return fail("config.json was not updated");
        }
        const merged = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, Record<string, unknown>>;
        if (
            merged.httpPort !== (8080 as unknown) ||
            merged.tunables.prohibitFreecam !== true ||
            merged.tunables.prohibitTeleport !== true ||
            merged.archipelago.server != "localhost:38281" ||
            merged.archipelago.password != "pw" ||
            merged.archipelago.enabled !== true ||
            merged.archipelago.slotName != "Slot"
        ) {
            return fail("config merge lost or missed a setting");
        }
        if (applyPatchToConfigFile(patch, file) != "unchanged") {
            return fail("applying the same patch twice changed config.json");
        }
        if (!fs.existsSync(file + ".bak")) {
            return fail("no config.json.bak was made");
        }

        // a new seed replaces the whole file and asks for a wipe
        patch.slot.seed_name = "2";
        if (applyPatchToConfigFile(patch, file) != "replaced") {
            return fail("a new seed did not replace config.json");
        }
        if (fs.readFileSync(file, "utf-8").includes("localhost:38281") || !readSeedRecord(folder)?.wipeDatabase) {
            return fail("a new seed kept old settings or did not ask for a wipe");
        }
    } finally {
        fs.rmSync(folder, { recursive: true, force: true });
    }

    // grants that only touch the inventory document
    const inventory = {
        Missions: [],
        QuestKeys: fakeDocumentArray(),
        FusionPoints: 0
    } as unknown as TInventoryDatabaseDocument;
    const granted: string[] = [];
    const junction = applyInventoryGrant(
        inventory,
        { kind: "junction", planet: "Mars", node: "EarthToMarsJunction" },
        "Mars Junction Activation",
        "Found by you",
        granted
    );
    if (
        !junction?.length ||
        inventory.Missions[0]?.Tag != "EarthToMarsJunction" ||
        granted[0] != "EarthToMarsJunction"
    ) {
        return fail("junction grant did not complete the junction");
    }
    applyInventoryGrant(
        inventory,
        { kind: "junction", planet: "Mars", node: "EarthToMarsJunction" },
        "x",
        "y",
        granted
    );
    if (inventory.Missions.length != 1) {
        return fail("junction grant was applied twice");
    }
    applyInventoryGrant(
        inventory,
        { kind: "quest_access", quest: "/Lotus/Types/Keys/Foo/FooQuestKeyChain" },
        "x",
        "y",
        granted
    );
    if (inventory.QuestKeys[0].ItemType != "/Lotus/Types/Keys/Foo/FooQuestKeyChain") {
        return fail("quest access grant did not add the quest key");
    }
    const endo = applyInventoryGrant(
        inventory,
        { kind: "filler", filler: "endo_small" },
        "Small Endo Bundle",
        "y",
        granted
    );
    if (inventory.FusionPoints != 1000 || endo?.[0].att) {
        return fail("endo filler did not add Endo");
    }
    const item = applyInventoryGrant(inventory, { kind: "item", type: "/Lotus/Powersuits/Foo" }, "Foo", "y", granted);
    if (item?.[0].att?.[0] != "/Lotus/Powersuits/Foo") {
        return fail("item grant did not attach the item to the message");
    }
    const junctionItems = ["/Lotus/StoreItems/Types/Recipes/Weapons/A", "/Lotus/StoreItems/Types/Keys/B"];
    if (keptJunctionRewards(junctionItems).join() != junctionItems[1]) {
        return fail("junction rewards are filtered wrongly");
    }

    const pool = { "1": { name: "Foo", grant: { kind: "quest_access" as const, quest: "/Lotus/Foo" } } };
    if (!isQuestAccessInPool(pool, "/Lotus/Foo") || isQuestAccessInPool(pool, "/Lotus/Bar")) {
        return fail("quest access in the pool is detected wrongly");
    }

    // quest checks: stage and completion rewards, unlocks, and what the quest no longer gives
    const quest = "/Lotus/Types/Keys/A/AQuestKeyChain";
    const other = "/Lotus/Types/Keys/B/BQuestKeyChain";
    const next = "/Lotus/Types/Keys/C/CQuestKeyChain";
    const reward = (type: string, trigger: string): object => ({
        trigger: { kind: "quest_reward", quest, type, trigger }
    });
    const locations = {
        "1": reward("/Lotus/Types/StageItem", "stage:2"),
        "2": reward("/Lotus/Types/Blueprint", "completion"),
        "3": { trigger: { kind: "quest_unlock", target: next, sources: [quest, other] } }
    } as unknown as IApPatch["locations"];
    const same = (found: number[], wanted: string): boolean => found.join() == wanted;
    if (!same(stageLocations(locations, quest, 1), "") || !same(stageLocations(locations, quest, 2), "1")) {
        return fail("a quest stage check is wrong");
    }
    if (
        !same(
            completionLocations(locations, quest, () => false),
            "1,2"
        ) ||
        !same(
            completionLocations(locations, quest, () => true),
            "1,2,3"
        )
    ) {
        return fail("quest completion checks are wrong");
    }
    const found = { "4": { trigger: { kind: "quest_unlock" as const, target: "/Lotus/Foo", sources: [] } } };
    const asLocations = found as unknown as Parameters<typeof encounterLocations>[0];
    if (
        !same(encounterLocations(asLocations, "/Lotus/Foo"), "4") ||
        !same(
            completionLocations(asLocations, "/Lotus/Foo", () => true),
            "4"
        ) ||
        !same(encounterLocations(asLocations, "/Lotus/Bar"), "")
    ) {
        return fail("the unlock of a quest found in the world is wrong");
    }

    if (
        !isWithheldQuestItem(locations, quest, "/Lotus/StoreItems/Types/Blueprint") ||
        !isWithheldQuestItem(locations, quest, next) ||
        !isWithheldQuestItem(locations, other, "/Lotus/Types/Keys/C/CEmailItem") ||
        isWithheldQuestItem(locations, quest, "/Lotus/Types/StageItem") ||
        isWithheldQuestItem(locations, other, "/Lotus/Types/Blueprint")
    ) {
        return fail("the wrong quest items are withheld");
    }
    // Archimedeas: only the third mission counts, and Deep, Temporal and Elite are told apart
    const archimedeas = {
        "1": { trigger: { kind: "archimedea", type: "lab", elite: false } },
        "2": { trigger: { kind: "archimedea", type: "lab", elite: true } },
        "3": { trigger: { kind: "archimedea", type: "hex", elite: false } }
    } as unknown as IApPatch["locations"];
    if (
        archimedeaLocationId(archimedeas, undefined, 2, false) !== 1 ||
        archimedeaLocationId(archimedeas, "LabConquest", 2, true) !== 2 ||
        archimedeaLocationId(archimedeas, "HexConquest", 2, false) !== 3 ||
        archimedeaLocationId(archimedeas, "HexConquest", 2, true) !== undefined ||
        archimedeaLocationId(archimedeas, "HexConquest", 1, false) !== undefined
    ) {
        return fail("Archimedea checks are wrong");
    }
    // end-of-mission items for checks: one each, not again once held
    const shown = { "1": { display_type: "/Lotus/Types/Items/MiscItems/A" }, "2": {} };
    const holder = (types: string[]): TInventoryDatabaseDocument =>
        ({ MiscItems: types.map(ItemType => ({ ItemType })) }) as unknown as TInventoryDatabaseDocument;
    if (
        checkRewards(shown as unknown as IApPatch["locations"], [1, 2, 3], holder([])).join() !=
            "/Lotus/StoreItems/Types/Items/MiscItems/A" ||
        checkRewards(shown as unknown as IApPatch["locations"], [1], holder(["/Lotus/Types/Items/MiscItems/A"])).length
    ) {
        return fail("end-of-mission check items are wrong");
    }
    const checks = [
        { id: 1, at: 100_000 }, // before the mission
        { id: 2, at: 500_000 }, // mid-mission
        { id: 3, at: 1_000_000 } // at the end
    ];
    if (checksDuringMission(checks, 600, 1_000_000).join() != "2,3") {
        return fail("checks from before the mission are shown");
    }
    return true;
};
