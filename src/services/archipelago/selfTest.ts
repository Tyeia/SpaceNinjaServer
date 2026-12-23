import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TInventoryDatabaseDocument } from "../../models/inventoryModels/inventoryModel.ts";
import { applyInventoryGrant, formatCheckNotice, planCheckNotice } from "./archipelagoService.ts";
import {
    formatOverlayResponse,
    isOverlayPolling,
    OVERLAY_FALLBACK_MS,
    OVERLAY_POLL_TIMEOUT_MS,
    queueOverlayNotice,
    takeExpiredOverlayNotices,
    takeOverlayNotices
} from "./overlayQueue.ts";
import { applyPatchToConfigFile } from "./patchFile.ts";
import type { IApPatch, IApPatchLocation } from "./patchFile.ts";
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
    // the overlay message must start with the prefix that the overlay script registers, and survive URI encoding
    const location = {
        name: "Earth: Lith",
        trigger: { kind: "node", node: "SolNode1", region: "Earth" },
        item: { name: "Soma", player: "Alice", game: "OpenWF", classification: 1 }
    } as IApPatchLocation;
    const notice = formatCheckNotice(location);
    if (notice != "Earth: Lith\nSoma -> Alice (OpenWF)") {
        return fail(`check notice text is ${JSON.stringify(notice)}`);
    }
    // the overlay queue: the script polls, a poll empties the queue, and an unpicked notice expires
    const fallback = { sub: "x", msg: "y" };
    const t0 = 1_000_000;
    if (isOverlayPolling("a1", t0)) {
        return fail("the overlay counted as polling before it ever polled");
    }
    queueOverlayNotice("a1", notice, fallback, t0);
    queueOverlayNotice("a1", "Second\nthing", fallback, t0 + 1);
    queueOverlayNotice("a2", "Other\naccount", fallback, t0);
    const taken = takeOverlayNotices("a1", t0 + 100);
    if (taken.length != 2 || takeOverlayNotices("a1", t0 + 200).length != 0) {
        return fail("polling did not hand over exactly the queued notices once");
    }
    if (
        !isOverlayPolling("a1", t0 + OVERLAY_POLL_TIMEOUT_MS) ||
        isOverlayPolling("a1", t0 + OVERLAY_POLL_TIMEOUT_MS + 1000)
    ) {
        return fail("the poll timeout is wrong");
    }
    const lines = formatOverlayResponse(taken).split("\n");
    const [firstId, firstText] = lines[0].split("\t");
    if (lines.length != 2 || decodeURIComponent(firstText) != notice || Number.isNaN(Number(firstId))) {
        return fail(`overlay poll response is ${JSON.stringify(lines)}`);
    }
    const expired = takeExpiredOverlayNotices(OVERLAY_FALLBACK_MS, t0 + OVERLAY_FALLBACK_MS + 1);
    if (expired.length != 1 || expired[0].accountId != "a2" || takeOverlayNotices("a2", t0).length != 0) {
        return fail("an unpicked notice did not expire");
    }

    // a found check goes to the overlay while the script polls, and to the inbox otherwise
    const onOverlay = planCheckNotice(location, true);
    const byMail = planCheckNotice(location, false);
    if (onOverlay.via != "overlay" || byMail.via != "inbox" || byMail.fallback.sub != "Earth: Lith") {
        return fail("a found check was not routed to the overlay or the inbox correctly");
    }
    return true;
};
