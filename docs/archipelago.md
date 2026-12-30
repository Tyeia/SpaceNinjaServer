# Archipelago (OpenWF randomizer)

SpaceNinjaServer can play one slot of an [Archipelago](https://archipelago.gg) multiworld as the game **OpenWF**.
The server is the Archipelago client: clearing nodes sends checks, and items from the multiworld are given to the
account.

## Setup

1. Generate your multiworld with the OpenWF apworld. Generation writes a patch file for your slot,
   `AP_<seed>_P<slot>_<name>.apopenwf`.
2. Put the patch file in the server folder (next to `config.json`), or start the server with
   `--archipelagoPatch path/to/file.apopenwf`. With no argument, the server uses the one `.apopenwf` file in its folder.
3. Start the server once. It reads the patch and makes `config.json` match it:
   - for a new seed or slot (or with no `archipelago-seed.json` yet), the whole file is replaced by the patch's
     config, the old one is kept as `config.json.bak`, and the database is saved to `db-backups/` and wiped;
   - for the same seed, only the settings your YAML asked for are changed, so the room address and password you filled
     in are kept.
4. Set `archipelago.server` in `config.json` to the room's address (for example `archipelago.gg:38281`), and
   `archipelago.password` if the room has one. Restart the server.

```json
"archipelago": {
    "enabled": true,
    "server": "archipelago.gg:38281",
    "slotName": "YourSlotName",
    "password": "",
    "account": ""
}
```

`account` is the email or display name of the account that plays the slot. Leave it empty if the server has only one
account.

## What the server does

- **End-of-mission screen:** it shows the item for every check made during the mission, including those
  made mid-mission. Checks made outside a mission are not shown.
- **Checks:** clearing a node (normal missions, not Steel Path yet) sends its check.
- **Quest checks:** completion rewards are sent as checks and not given. Rewards from the middle of a quest are sent as
  checks but still given, because the quest often needs them to continue. Completing a quest also sends the check for
  each quest it would unlock (once every quest needed for it is done), and that quest is not handed out. In a quest's inbox
  messages, an item that is a location is replaced by that location's item, and the check is sent when the message
  arrives.
- **Items:** received items are applied in order and remembered, so a restart never gives one twice. Items that are
  things (Warframes, weapons, blueprints, mods, medallions, resources) arrive as an inbox message with attachments,
  and you get them when you open the message. Junction activations, quest access, Orbiter segments and Endo are applied
  directly, with a message as notice.
- **Tutorial:** the weapons the tutorial hands out (primary, secondary, melee) are not given. Picking them up is a
  check instead, and the multiworld gives you your starting loadout when you connect. With `skipTutorial` on, the
  server sends those checks for you when the account is created, and does not hand out the usual free starting
  gear, quests and cleared nodes.
- **Account cheats:** the cheats listed as `account_cheats` in the patch (no daily standing or Focus limits, infinite
  platinum and Regal Aya, no Argon Crystal decay) are turned on for the account that plays the slot.
- **Junctions:** a junction only counts as completed when its activation item has been received. Playing the junction
  without the item does not unlock the planet.
- **Goal:** completing the goal quest reports the goal to the room.
- **Offline:** checks found while the room is unreachable are kept and sent on reconnect.

State is kept in `archipelago-state.json` next to the server. Delete it to start the slot over.

## Not done yet

Steel Path nodes, quest and area gating beyond junctions, DeathLink, and the client scripting layer.
