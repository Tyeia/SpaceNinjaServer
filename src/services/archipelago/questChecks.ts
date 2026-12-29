/**
 * Which quest locations a quest event completes, and which vanilla grants it must no longer make.
 * See the "quest_reward" and "quest_unlock" triggers that the apworld writes into locations.json.
 */
import type { IApPatchItem, IApPatchLocation } from "./patchFile.ts";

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

/** The unlock of a quest that is found in the world (it has no source quests), for when the game tries to give it. */
export const encounterLocations = (locations: TLocations, questKey: string): number[] =>
    Object.entries(locations)
        .filter(
            ([, { trigger }]) => trigger.kind == "quest_unlock" && !trigger.sources.length && trigger.target == questKey
        )
        .map(([id]) => Number(id));

/**
 * Every reward of the quest, plus the unlocks for which this was the last quest still to be completed. A quest found in
 * the world also sends its own unlock: with the access item already received, the game may never offer it again.
 */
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
            if (trigger.kind == "quest_unlock" && !trigger.sources.length) {
                return trigger.target == questKey;
            }
            return (
                trigger.kind == "quest_unlock" &&
                trigger.sources.includes(questKey) &&
                trigger.sources.every(source => source == questKey || isCompleted(source))
            );
        })
        .map(([id]) => Number(id));

/**
 * Whether the quest must not give this item: a completion reward that is in the multiworld's pool, or the key (or the
 * email that hands out the key) of a quest whose unlock is a check. Items given at a stage are not withheld, because
 * the quest often needs them to continue.
 */
export const isWithheldQuestItem = (locations: TLocations, questKey: string, itemType: string): boolean => {
    const type = normalize(itemType);
    return Object.values(locations).some(({ trigger }) => {
        if (trigger.kind == "quest_reward") {
            return trigger.quest == questKey && trigger.trigger == "completion" && trigger.type == type;
        }
        return (
            trigger.kind == "quest_unlock" &&
            trigger.sources.includes(questKey) &&
            (type == trigger.target || (type.endsWith("EmailItem") && folder(type) == folder(trigger.target)))
        );
    });
};

/**
 * Whether the multiworld holds this quest's access item, in which case nothing else may hand out the quest key: not an
 * NPC or a shop in the world, a mission drop or an earlier quest.
 */
export const isQuestAccessInPool = (items: Record<string, IApPatchItem>, questKey: string): boolean =>
    Object.values(items).some(({ grant }) => grant.kind == "quest_access" && grant.quest == questKey);

/**
 * What completing a junction still gives when its rewards are randomized: everything but blueprints and weapons. Quest
 * keys stay in the list, as trying to give one is how its unlock check is found.
 */
export const keptJunctionRewards = (items: readonly string[]): string[] =>
    items.filter(item => !item.includes("/Types/Recipes/") && !item.includes("/Weapons/Tenno/"));
