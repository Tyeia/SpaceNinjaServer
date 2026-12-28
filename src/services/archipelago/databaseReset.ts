import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import { configPath } from "../configService.ts";
import { repoDir } from "../../helpers/pathHelper.ts";
import { logger } from "../../utils/logger.ts";
import { readSeedRecord, writeSeedRecord } from "./patchFile.ts";

/** Saves every collection as Extended JSON, so a wipe can be undone with mongoimport. */
const backupDatabase = async (folder: string): Promise<number> => {
    const db = mongoose.connection.db!;
    let saved = 0;
    for (const { name } of await db.listCollections({ type: "collection" }, { nameOnly: true }).toArray()) {
        const documents = await db.collection(name).find().toArray();
        if (documents.length) {
            fs.mkdirSync(folder, { recursive: true });
            fs.writeFileSync(
                path.join(folder, `${name}.json`),
                mongoose.mongo.BSON.EJSON.stringify(documents, { relaxed: false })
            );
            saved++;
        }
    }
    return saved;
};

/** Wipes the database if config.json was set up for a new seed. Runs once connected, before anything reads it. */
export const wipeDatabaseForNewSeed = async (): Promise<void> => {
    const folder = path.dirname(configPath);
    const record = readSeedRecord(folder);
    if (!record?.wipeDatabase) {
        return;
    }
    // Let mongoose finish its automatic index builds, so none of them races the drop.
    const models = Object.values(mongoose.models);
    await Promise.all(models.map(model => model.init()));
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = path.join(repoDir, "db-backups", stamp);
    if (await backupDatabase(backup)) {
        logger.info(`Archipelago: the old database was saved to ${backup}`);
    }
    await mongoose.connection.db!.dropDatabase();
    await Promise.all(models.map(model => model.createIndexes()));
    writeSeedRecord(folder, { ...record, wipeDatabase: false });
    logger.info(`Archipelago: database wiped for seed ${record.seedName}`);
};
