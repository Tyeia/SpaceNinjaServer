import fs from "node:fs";
import path from "node:path";
import { repoDir } from "../../helpers/pathHelper.ts";

/** Progress that must survive restarts: which items were applied, which checks were found, and for whom. */
export interface IUnshownCheck {
    id: number;
    at: number; // when the check was made, in milliseconds since the epoch
}

export interface IArchipelagoState {
    seedName: string;
    slotName: string;
    accountId?: string;
    itemsApplied: number; // how many of the items the Archipelago server sent (in order) have been applied
    checked: number[]; // location ids this slot has completed
    unshown?: IUnshownCheck[]; // checked, but not yet on an end-of-mission screen
    junctionsGranted: string[]; // junction node tags granted by an item
    goalSent: boolean;
}

const stateFilePath = path.join(repoDir, "archipelago-state.json");

export const loadState = (seedName: string, slotName: string): IArchipelagoState => {
    if (fs.existsSync(stateFilePath)) {
        const state = JSON.parse(fs.readFileSync(stateFilePath, "utf-8")) as IArchipelagoState;
        if (state.seedName == seedName && state.slotName == slotName) {
            return state;
        }
    }
    return { seedName, slotName, itemsApplied: 0, checked: [], junctionsGranted: [], goalSent: false };
};

export const deleteState = (): void => {
    fs.rmSync(stateFilePath, { force: true });
};

export const saveState = (state: IArchipelagoState): void => {
    fs.writeFileSync(stateFilePath, JSON.stringify(state, null, 2) + "\n");
};
