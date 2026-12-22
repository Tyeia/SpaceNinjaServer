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
- **Found checks:** when you find a check, the server sends it to the game client's overlay (the script
  `scripts/archipelago-mission-check-overlay.pluto` shows "location / item -> player (game)"). Only when no game client
  is connected to the server's websocket is it sent as an inbox message instead, so a check is never silent. Several
  checks from one mission are shown one after another. `archipelago.locationMessages: false` turns both off.
  `archipelago.overlayDelayMs` (default 1500) is how long after the game reports a check the overlay is told, and
  `archipelago.overlayRepeatMs` (default off) shows each check a second time that long after the first.
- **Junctions:** a junction only counts as completed when its activation item has been received. Playing the junction
  without the item does not unlock the planet.
- **Goal:** completing the goal quest reports the goal to the room.
- **Offline:** checks found while the room is unreachable are kept and sent on reconnect.

State is kept in `archipelago-state.json` next to the server. Delete it to start the slot over.

## Not done yet

Steel Path nodes, quest reward and quest unlock locations, suppressing vanilla rewards, quest and area gating beyond
junctions, DeathLink, and the client scripting layer.

## The check overlay, and when it shows nothing

Type `/apchecktest` in the game's chat (the overlay script provides it). The script asks the server to send a test
check to the overlay exactly the way a real check is sent, then shows how many game clients the server sent it to:

- **"No game WebSocket connected":** the game's websocket connection is not authenticated on the server, so nothing can
  reach it. Look in the server log for `got bootstrapper connection for <name>` (connected) or `bootstrapper
  websocket could not be authenticated` (it tried and failed, with the reason). A real check then arrives as an
  inbox message.
- **"Sent test check to N game WebSocket(s)", followed by a second overlay reading "WebSocket test location / Test
  item -> Test player (Test game)":** the whole path works.
- **"Sent test check to N ..." but the second overlay never appears:** the server did its part. The websocket message
  does not reach the script's handler: check that the script is loaded and that the prefix it registers is
  `{"archipelago_check":"`.
- **The test works but real checks do not appear:** look in the server log for `Archipelago: checked <location>`, and
  then `showed ... on the game overlay` (or the warning that it was sent as an inbox message). If `checked` is
  missing, the check was not found (it may have been sent before, or the node is not a location).

### Telling where a check got lost

The overlay script confirms every check it receives by requesting `/api/apcheckack.php`. For each check the server log
then shows one of:

- `sent "<location>" to the game overlay (#N)`, then `the overlay script confirmed "<location>" after X ms`: the script
  got the message. If you still saw nothing, the game was not drawing the overlay at that moment (for example while
  loading). Try a larger `overlayDelayMs`, or `overlayRepeatMs` to show it a second time.
- the same, but `confirmed ... only after X ms` as a warning: the script only received the message late, which means
  the game does not run the script while it is loading.
- `the overlay script did not confirm "<location>"`: it never got the message. It is not running, or it is an old copy
  of `scripts/archipelago-mission-check-overlay.pluto` that does not confirm checks yet.
- `no game client is connected ... sent as an inbox message instead`: no websocket login, see above.
