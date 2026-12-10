import { selfTestTransmutation } from "../controllers/api/artifactTransmutationController.ts";
import { selfTestGuildTech } from "../controllers/api/guildTechController.ts";
import { selfTestRandomProjection } from "./itemDataService.ts";
import { selfTestServersideVendors } from "./serversideVendorsService.ts";
import { selfTestArchipelago } from "./archipelago/selfTest.ts";

export const runSelfTests = (): boolean => {
    let allGood = true;
    allGood &&= selfTestServersideVendors();
    allGood &&= selfTestGuildTech();
    allGood &&= selfTestTransmutation();
    allGood &&= selfTestRandomProjection();
    allGood &&= selfTestArchipelago();
    return allGood;
};
