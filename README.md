# Device Agent for Obsidian

**What this is.** An Obsidian plugin that sets up vaults on a phone or tablet for you, with no taps, from another computer. You drop a request note into a small "hub" vault; [Self-hosted LiveSync](https://github.com/vrtmrz/obsidian-livesync) carries it to the device; the plugin creates the vault, joins it to LiveSync, installs its plugins, and writes a result note back. It works wherever the device can reach your LiveSync server, at home or away, with no cable and no Mac on the same Wi-Fi.

**Who it is for.** People who already run Self-hosted LiveSync on their own CouchDB server and want to put new vaults on an iPhone or iPad (or Android) without walking through LiveSync's setup on the device each time. It is a power-user tool: read "Security" before you install it.

Status: working for its author. Tested on iPadOS with Obsidian 1.16.2 and Self-hosted LiveSync 1.0.58, for new vaults, plugin installs, self-update, and removal. Not tested on iPhone or Android, though they run the same Obsidian app.

## How it works

1. **The hub.** One small vault on the device is on LiveSync and holds this plugin. A vault is a hub when it has a `_device-agent/requests/` folder.
2. **A request.** On another computer, you (or a script) write a note into the hub's `_device-agent/requests/`, with YAML front matter naming the device and the job. LiveSync carries it to the device.
3. **The job.** The next time Obsidian is open on the hub, the plugin reads the request and runs it. For a new vault it:
   - creates the vault's folder, containing only this plugin and an enabled-plugins list naming it, and switches community plugins on for that new vault (the value Obsidian stores when you tap "Trust");
   - opens the vault with an `obsidian://open` link, where its own copy of the plugin takes over;
   - installs Self-hosted LiveSync with Obsidian's own installer, and walks LiveSync's own setup wizard as a later device (Join, Fetch, "Compare time and take newer");
   - switches live sync on, installs the plugins the request lists, and reloads;
   - returns to the hub, which writes `_device-agent/results/<request id>.md` (ok or STOP with the reason, and a step log). LiveSync carries it back.

The job is saved after every step in the app's local storage, so it continues where it left off after LiveSync restarts the app during setup.

**One-time setup per device** needs one session where you can run JavaScript in Obsidian on the device (for example Safari's Web Inspector over USB), or a manual install of this plugin into the hub vault. After that, nothing on the device needs a cable or a tap.

## Jobs

All jobs are request notes in the hub's `_device-agent/requests/`, front matter in YAML:

| op | What it does | Fields |
|---|---|---|
| `status` | Reports the device's vaults and the agent's version; with `vault`, that vault's plugins, versions, and a fingerprint of each plugin's settings | `vault` (optional) |
| `enrol` | Puts a NEW vault on the device and joins it to LiveSync | `vault`, `database`, `setup_uri` (LiveSync's Setup URI), `plugins`, optional `ignore` (LiveSync's ignore list), `livesync_version`, `hidden_sync` |
| `install-plugins` | Installs and enables plugins in a vault that has the agent installed; reports load errors | `vault`, `plugins`, optional `stay_seconds`, `hidden_sync` |
| `update-agent` | Replaces this plugin with a newer, signed release found in the hub at `_device-agent/dist/agent-<version>.json` | `version`, optional `vaults` (other vaults whose copy is replaced too) |
| `remove` | Moves vaults that have the agent installed (never the hub) into the app's `.Trash` folder; never deletes | `vaults` |

Every request also carries `id` (any other characters are removed; an id left empty is ignored), `device` (must equal the device name in the plugin's settings), and `op`. `plugins` and `vaults` are lists. `plugins` is a list of `{id, version}` (optionally `repo`, `settings`); versions and vault names are checked against a strict pattern. Example:

```yaml
---
id: "20261223T202617-enrol-notes-ipad"
device: "ipad"
op: "enrol"
vault: "notes"
database: "notes"
setup_uri: "obsidian://setuplivesync?settings=..."
plugins: [{"id": "dataview", "version": "0.5.67"}]
---
```

`hidden_sync` (optional) switches on LiveSync's Hidden File Sync for plugin folders, so plugin code and settings stay in step across devices through LiveSync: `{"mode": "FETCH", "target": "^\\.obsidian$, ^\\.obsidian\\/plugins$, ^\\.obsidian\\/plugins\\/", "ignore": "\\/obsidian-livesync\\/, \\/obsidian-git\\/, \\/device-agent\\/"}`. It also switches LiveSync's Customisation Sync off: while that is on, it owns every plugin folder and Hidden File Sync skips them. The enabled-plugins list stays per device.

## Settings

The plugin's `data.json` holds `device` (this device's name, matched against requests) and `passphrase` (the passphrase that unlocks your LiveSync Setup URIs). Set them once, in the hub's copy; new vaults are seeded with the same values. The passphrase is stored in plain text in each vault's `data.json` on the device.

## Security

Read this before installing.

- **Anyone who can write to your hub database can ask your device to do these jobs.** That is whoever holds your LiveSync login. The plugin runs only the fixed jobs above, never code from a request.
- **Plugins.** A request can install only plugins from Obsidian's community catalogue, or ids listed in `ALLOWED_REPOS` in `main.js` (the author's own plugins; edit it for yours). A request that names a different repository for a known plugin is refused.
- **Self-update** accepts only a bundle signed with the key whose public half is `RELEASE_PUBLIC_KEY` in `main.js` (ECDSA P-256, SHA-256), and only a newer version. **If you use this plugin, replace `RELEASE_PUBLIC_KEY` with your own key** before you sign releases. Bundles are `{version, manifest, main, sig}` JSON, signed over `version + "\n" + manifest + "\n" + main`; `sig` is the raw 64-byte r‖s signature in base64.
- **What it writes outside Obsidian's own code paths:** only the new vault's folder (this plugin's files and the enabled-plugins list), that vault's "community plugins on" switch, and its own plugin files on update. Every other step goes through Obsidian's and LiveSync's own code.
- **The wizard's choices** on a new vault: Join (never "Initialise or overwrite the remote"), "Compare time and take newer", "Delete local files if deleted on remote" (the new vault holds nothing yet), and, only for a database no device has joined, "Use this device's settings".
- **What it never does:** resolve a LiveSync conflict, choose "Initialise or overwrite the remote", let a new vault connect to Obsidian Sync, touch an existing vault's folder in `enrol`, or click a dialog it does not recognise. On anything unexpected it stops and reports why.
- The Setup URI travels inside the request note, still locked by its passphrase. If your LiveSync is not end-to-end encrypted, the note sits in plain text on your server, like the rest of that vault.

## Limits

- Jobs run only while Obsidian is open on the hub vault: iOS does not let plugins run in the background, and a vault's LiveSync only syncs while that vault is open.
- Desktop vaults are refused: on a computer, use Obsidian's command line or LiveSync's setup directly.
- The setup-wizard steps match Self-hosted LiveSync's dialogs as of 1.0.5x. A later LiveSync that renames a dialog makes the job stop and report the dialog, rather than guess.

## Install

Through [BRAT](https://github.com/TfTHacker/obsidian42-brat) in the hub vault: add `johntrandall/obsidian-device-agent`. Then set `device` and `passphrase` in `.obsidian/plugins/device-agent/data.json`, and add a `_device-agent/requests/` folder (with any note in it) to the hub vault.

## License

MIT. See `LICENSE`.
