/**
 * Which quest locations a quest event completes, and which vanilla grants it must no longer make.
 * See the "quest_reward" and "quest_unlock" triggers that the apworld writes into locations.json.
 */
import type { IApPatchLocation } from "./patchFile.ts";

type TLocations = Record<string, IApPatchLocation>;

const normalize = (itemType: string): string => itemType.replace("/Lotus/StoreItems/", "/Lotus/");

const folder = (itemType: string): string => itemType.substring(0, itemType.lastIndexOf("/"));

/**
 * The rewards given while playing a quest, up to and including the given stage. Stages before it are included in case
 * the game never asked for their items.
 */
export const stageLocations = (locations: TLocations, questKey: string, stage: number): number[] =>
    Object.entries(locations)
        .filter(
            ([, { trigger }]) =>
                trigger.kind == "quest_reward" &&
                trigger.quest == questKey &&
                trigger.trigger.startsWith("stage:") &&
                Number(trigger.trigger.substring("stage:".length)) <= stage
        )
        .map(([id]) => Number(id));

/** Every reward of the quest, plus the unlocks for which this was the last quest still to be completed. */
export const completionLocations = (
    locations: TLocations,
    questKey: string,
    isCompleted: (questKey: string) => boolean
): number[] =>
    Object.entries(locations)
        .filter(([, { trigger }]) => {
            if (trigger.kind == "quest_reward") {
                return trigger.quest == questKey;
            }
            return (
                trigger.kind == "quest_unlock" &&
                trigger.sources.includes(questKey) &&
                trigger.sources.every(source => source == questKey || isCompleted(source))
            );
        })
        .map(([id]) => Number(id));

/**
 * The locations that hold an item the quest would give: a completion reward that is in the multiworld's pool, or the key
 * (or the email that hands out the key) of a quest whose unlock is a check. Items given at a stage are not counted,
 * because the quest often needs them to continue.
 */
export const questItemLocations = (locations: TLocations, questKey: string, itemType: string): number[] => {
    const type = normalize(itemType);
    return Object.entries(locations)
        .filter(([, { trigger }]) => {
            if (trigger.kind == "quest_reward") {
                return trigger.quest == questKey && trigger.trigger == "completion" && trigger.type == type;
            }
            return (
                trigger.kind == "quest_unlock" &&
                trigger.sources.includes(questKey) &&
                (type == trigger.target || (type.endsWith("EmailItem") && folder(type) == folder(trigger.target)))
            );
        })
        .map(([id]) => Number(id));
};

/** Whether the quest must not give this item, because the multiworld does. */
export const isWithheldQuestItem = (locations: TLocations, questKey: string, itemType: string): boolean =>
    questItemLocations(locations, questKey, itemType).length > 0;
