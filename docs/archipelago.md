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
   - without a `config.json`, the config from the patch is written;
   - with one, only the settings from your YAML (`server_config_overrides` in the patch) are applied, and the room's
     `archipelago.server` and `archipelago.password` that you have filled in are kept. A `config.json.bak` is made
     the first time.
4. Set `archipelago.server` in `config.json` to the room's address (for example `archipelago.gg:38281`), and
   `archipelago.password` if the room has one. Restart the server.

```json
"archipelago": {
    "enabled": true,
    "server": "archipelago.gg:38281",
    "slotName": "YourSlotName",
    "password": "",
    "account": "",
    "locationMessages": true
}
```

`account` is the email or display name of the account that plays the slot. Leave it empty if the server has only one
account. `locationMessages` sends an inbox message when you find a check.

## What the server does

- **Checks:** clearing a node (normal missions, not Steel Path yet) sends its check.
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
- **Found checks:** when you find a check, it is queued for the game's overlay. The overlay script
  (`scripts/archipelago-mission-check-overlay.pluto`) asks the server for waiting checks every two seconds and shows
  "location / item -> player (game)", one check at a time. If the script is not polling, or does not pick a check up
  within 20 seconds, it is sent as an inbox message instead, so a check is never silent.
  `archipelago.locationMessages: false` turns both off.
- **Junctions:** a junction only counts as completed when its activation item has been received. Playing the junction
  without the item does not unlock the planet.
- **Goal:** completing the goal quest reports the goal to the room.
- **Offline:** checks found while the room is unreachable are kept and sent on reconnect.

State is kept in `archipelago-state.json` next to the server. Delete it to start the slot over.

## Not done yet

Steel Path nodes, quest reward and quest unlock locations, suppressing vanilla rewards, quest and area gating beyond
junctions, DeathLink, and the client scripting layer.

## The check overlay, and when it shows nothing

The server cannot push text to a script: the bootstrapper passes only a few documented websocket messages
(`sync_inventory`, `sync_world_state`, `tunables`, `ports`) to the game. So the overlay script polls
`/api/apchecks.php` over HTTP, the same way the `/apchecktest` command already talked to the server. Copy the script into
the game's scripts folder; an older copy of it will not work with this server.

Type `/apchecktest` in the game's chat. The server queues a test check, and it should appear on the overlay within a
couple of seconds ("Overlay test location / Test item -> Test player (Test game)"). The server log tells what happens
to real checks:

- `the overlay script for <name> started polling`, then `queued "<location>" for the game overlay (#N)`, then `gave 1
  check(s) to the overlay script`: the server did its part. If nothing was drawn, the script or the overlay is the
  problem (for example the game was loading and not running scripts, or the overlay is not drawn on that screen).
- `queued ...` but no `gave ... to the overlay script`, followed after 20 s by `never picked up notice #N`: the script
  is not polling. Check that it is loaded and is the current copy.
- `the game's overlay script is not polling the server, so ... is sent as an inbox message`: the script has not polled in
  the last 10 seconds, so the check went to the inbox right away.
- no `queued` line at all: the check was not found (it may have been sent before, or the node is not a location).
