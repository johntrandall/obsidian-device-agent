/* Device Agent: puts vaults on this device on request, with no taps (see README.md).
 *
 * Two roles, decided by where it runs:
 *  - HUB: a vault with a `_device-agent/requests/` folder. It reads requests addressed to this device, runs `status`,
 *    or starts an `enrol`: it seeds the NEW vault's folder with this plugin only (and nothing else),
 *    records the job in app localStorage (shared by every vault on the device), opens the vault.
 *  - TARGET: the vault a job names. It resumes the job at its recorded step after every reload (LiveSync's wizard
 *    restarts the app), does every step through Obsidian's and LiveSync's own code, stores the result in localStorage,
 *    and opens the hub again, which writes the result note that LiveSync carries back to the requesting computer.
 *
 * Never: resolve a conflict, "Initialise/Overwrite the remote", Rebuild, connect Obsidian Sync, run code from a request,
 * install a plugin outside the community catalogue or ALLOWED_REPOS, touch an existing vault's folder.
 * The dialog labels are those of Self-hosted LiveSync 1.0.5x's setup wizard (tested on iPadOS, Obsidian 1.16).
 */
const { Plugin, Notice, Platform, requestUrl, parseYaml, normalizePath } = require("obsidian");

const DIR = "_device-agent";
const REQ = DIR + "/requests";
const RES = DIR + "/results";
const JOB_KEY = "device-agent:job";
const RESULT_KEY = "device-agent:result:";
const JOB_TIMEOUT_MS = 45 * 60 * 1000;
const LIVESYNC = "obsidian-livesync";
const LIVESYNC_REPO = "vrtmrz/obsidian-livesync";
// Plugins outside the community catalogue that a request may install, by id (edit for your own).
const ALLOWED_REPOS = {
  "track-changes": "johntrandall/obsidian-track-changes",
  "decision-maker": "johntrandall/obsidian-bases-decision-maker",
  "base-bookmarks": "johntrandall/obsidian-plugin-base-bookmarks",
  "device-agent": "johntrandall/obsidian-device-agent",
};
const NEVER_ON_DEVICE = new Set(["obsidian-git", "obsidian-livesync", "obsidian-sync", "remotely-save", "remotely-secure"]);
const DEFAULTS = { device: "", passphrase: "" };
// Releases of this agent are accepted only when signed by this key (ECDSA P-256, SHA-256). The private half is on
// maintainer's computer. Replace RELEASE_PUBLIC_KEY with your own key's SPKI (base64) before you sign releases.
const RELEASE_PUBLIC_KEY = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEqSFNmXLbGpi+tfJDDowS3+bHh3xtNOeLw8G4aMEn8YJ7RtVlVucgmU1/OkCDYuifh+tudJrSPRV7jPoFHUCOQg==";
const DIST = DIR + "/dist";
const UPDATED_KEY = "device-agent:updated";
const AGENT_ID = "device-agent";
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,40}$/;
const VAULT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/;

const b64bytes = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
const newer = (a, b) => { const p = (v) => String(v).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const x = p(a), y = p(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();

class Stop extends Error {}

module.exports = class DeviceAgent extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.busy = false;
    this.addCommand({ id: "run-now", name: "Check requests now", callback: () => this.tick("command") });
    this.addCommand({ id: "show-job", name: "Show current job", callback: () => new Notice(localStorage.getItem(JOB_KEY) || "no job", 10000) });
    this.app.workspace.onLayoutReady(() => this.tick("load"));
    this.registerEvent(this.app.vault.on("create", (f) => this.onFile(f)));
    this.registerEvent(this.app.vault.on("modify", (f) => this.onFile(f)));
    this.registerInterval(window.setInterval(() => this.tick("timer"), 60 * 1000));
  }

  onFile(f) {
    if (f.path.startsWith(REQ + "/")) { clearTimeout(this._deb); this._deb = setTimeout(() => this.tick("request"), 3000); }
  }

  vaultName() { return this.app.vault.getName(); }
  isHub() { return !!this.app.vault.getAbstractFileByPath(REQ); }
  job() { try { return JSON.parse(localStorage.getItem(JOB_KEY) || "null"); } catch (e) { return null; } }
  saveJob(j) { localStorage.setItem(JOB_KEY, JSON.stringify(j)); }

  async tick(why) {
    if (this.busy) return;
    this.busy = true;
    try {
      const j = this.job();
      if (j && j.vault === this.vaultName() && !j.finished) { await this.runTarget(j); return; }
      if (this.isHub()) await this.runHub(j);
    } catch (e) {
      console.error("device-agent", e);
    } finally {
      this.busy = false;
    }
  }

  // ---------------------------------------------------------------- hub
  async runHub(j) {
    // A self-update reloads this plugin: the new code confirms its own version and closes the update job.
    const up = (() => { try { return JSON.parse(localStorage.getItem(UPDATED_KEY) || "null"); } catch (e) { return null; } })();
    if (up) {
      localStorage.removeItem(UPDATED_KEY);
      const ok = this.manifest.version === up.version;
      this.finish(up.job, ok, ok ? `agent updated to ${up.version}` : `agent still at ${this.manifest.version} after the update to ${up.version}`,
                  { version: this.manifest.version, vaults: up.vaults });
    }
    await this.flushResults();
    if (j && !j.finished) {
      // Back in the hub while a job is open: the target vault never finished (its agent did not load, the user switched,
      // or the app was killed). Record that once the job is old enough not to be a vault switch still in progress.
      if (Date.now() - Date.parse(j.openedAt || j.startedAt) > 3 * 60 * 1000) {
        this.finish(j, false, `back in the hub at step '${j.step}': the target vault did not finish the job`);
        await this.flushResults();
      } else return;
    }
    if (!this.settings.device) return;
    for (const f of this.app.vault.getFiles().filter((x) => x.path.startsWith(REQ + "/") && x.extension === "md").sort((a, b) => a.path.localeCompare(b.path))) {
      const req = await this.readRequest(f);
      if (!req || req.device !== this.settings.device) continue;
      if (this.app.vault.getAbstractFileByPath(`${RES}/${req.id}.md`) || localStorage.getItem(RESULT_KEY + req.id)) continue;
      await this.startRequest(req);
      return; // one job at a time; an enrol leaves this vault
    }
  }

  async readRequest(f) {
    const text = await this.app.vault.read(f);
    const m = text.match(/^---\n([\s\S]*?)\n---/);
    if (!m) return null;
    let fm;
    try { fm = parseYaml(m[1]); } catch (e) { return null; }
    if (!fm || !fm.id || !fm.device || !fm.op) return null;
    fm.id = String(fm.id).replace(/[^A-Za-z0-9._-]/g, "");
    if (!fm.id) return null;
    fm.device = String(fm.device);
    return fm;
  }

  async startRequest(req) {
    const j = { id: req.id, op: req.op, vault: req.vault || "", hub: this.vaultName(), device: this.settings.device,
                startedAt: now(), step: "start", log: [], request: req };
    try {
      if (req.op === "status") { this.finish(j, true, "status", await this.status(req)); await this.flushResults(); return; }
      if (req.op === "update-agent") return await this.updateAgent(j, req);
      if (req.op === "install-plugins") return await this.startExisting(j, req);
      if (req.op === "remove") { this.finish(j, true, "removed", await this.removeVaults(j, req)); await this.flushResults(); return; }
      if (req.op !== "enrol") throw new Stop(`unknown op '${req.op}'`);
      await this.startEnrol(j, req);
    } catch (e) {
      this.finish(j, false, e instanceof Stop ? e.message : "error: " + (e && e.message));
      await this.flushResults();
    }
  }

  async status(req) {
    const fs = this.fs();
    const vaults = fs ? await this.deviceVaults(fs) : null;
    const out = { device: this.settings.device, agent: this.manifest.version, mobile: Platform.isMobile,
                  vaults, hubPlugins: [...this.app.plugins.enabledPlugins],
                  versions: Object.fromEntries(Object.entries(this.app.plugins.manifests).map(([k, v]) => [k, v.version])) };
    // Read-only look at another vault's plugin folder: which plugins are there, at what version, with what settings.
    if (fs && req && req.vault && vaults.includes(String(req.vault))) {
      const D = { directory: "DOCUMENTS" }, base = `${req.vault}/.obsidian`;
      const read = async (p) => { try { return (await fs.Filesystem.readFile({ ...D, path: p, encoding: "utf8" })).data; } catch (e) { return null; } };
      const dirs = await fs.Filesystem.readdir({ ...D, path: `${base}/plugins` }).then((r) => r.files.map((x) => x.name || x)).catch(() => []);
      const plugins = {};
      for (const d of dirs) {
        const mf = await read(`${base}/plugins/${d}/manifest.json`);
        const data = await read(`${base}/plugins/${d}/data.json`);
        let h = null;
        if (data != null) { const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data)); h = [...new Uint8Array(b)].slice(0, 6).map((x) => x.toString(16).padStart(2, "0")).join(""); }
        plugins[d] = { version: mf ? JSON.parse(mf).version : null, settingsHash: h };
      }
      out.vault = { name: req.vault, enabled: JSON.parse((await read(`${base}/community-plugins.json`)) || "[]"), plugins };
    }
    return out;
  }

  // LiveSync's Hidden File Sync, narrowed to plugin folders with a deny-list (sync almost all
  // plugins through LiveSync; never the sync engines or this agent). Set through LiveSync's own settings service and
  // its own Hidden File Sync set-up, as a later device (FETCH: take what the first device published).
  async hiddenSync(j, hs) {
    const core = await this.waitCore();
    // Customisation Sync off: while it is on it owns every plugin folder and Hidden File Sync skips them
    // (LiveSync 1.0.58 selectCustomisationOwner).
    await core._services._setting.applyPartial({ usePluginSync: false, syncInternalFilesTargetPatterns: String(hs.target || ""), syncInternalFilesIgnorePatterns: String(hs.ignore || "") });
    await core._services._setting.saveSettingData();
    // Two add-ons have configureHiddenFileSync (ConfigSync first): pick HiddenFileSync by name.
    const addon = (core.addOns || []).find((x) => x && x.constructor && x.constructor.name === "HiddenFileSync");
    if (!addon) throw new Stop("LiveSync's Hidden File Sync add-on not found");
    await addon.configureHiddenFileSync(hs.mode || "FETCH");
    await sleep(8000);
    const s = (await this.waitCore()).settings;
    if (!s.syncInternalFiles) throw new Stop("Hidden File Sync did not switch on");
    this.log(j, `Hidden File Sync on (${hs.mode || "FETCH"}), target ${s.syncInternalFilesTargetPatterns}, ignore ${s.syncInternalFilesIgnorePatterns}`);
  }

  // Capacitor's filesystem, which Obsidian on iOS and Android ships; null on desktop.
  fs() {
    const c = window.Capacitor;
    return c && c.Plugins && c.Plugins.Filesystem ? { Filesystem: c.Plugins.Filesystem } : null;
  }

  // Every vault on the device is a folder in the app's Documents directory; its id is "documents/<name>"
  // (measured on iPadOS, Obsidian 1.16.2: app.appId "documents/<vault>", adapter basePath "<vault>").
  async deviceVaults(fs) {
    return (await fs.Filesystem.readdir({ path: "", directory: "DOCUMENTS" })).files
      .filter((x) => (x.type || "directory") === "directory").map((x) => x.name || x).filter((n) => !n.startsWith("."));
  }

  async startEnrol(j, req) {
    if (!Platform.isMobile) throw new Stop("enrol runs on a phone or tablet only");
    const name = String(req.vault || "");
    if (!VAULT_RE.test(name)) throw new Stop(`bad vault name '${name}'`);
    if (!req.setup_uri || !this.settings.passphrase) throw new Stop("no Setup URI in the request, or no passphrase in this device's settings");
    const fs = this.fs();
    if (!fs) throw new Stop("no Capacitor filesystem on this device");
    // The exception covers a folder that does not exist yet, never an existing vault.
    if ((await this.deviceVaults(fs)).some((n) => n.toLowerCase() === name.toLowerCase()))
      throw new Stop(`a vault named '${name}' is already on this device: never a second sync`);
    const own = this.manifest.dir;
    const files = {
      ".obsidian/plugins/device-agent/main.js": await this.app.vault.adapter.read(own + "/main.js"),
      ".obsidian/plugins/device-agent/manifest.json": await this.app.vault.adapter.read(own + "/manifest.json"),
      ".obsidian/plugins/device-agent/data.json": JSON.stringify({ device: this.settings.device, passphrase: this.settings.passphrase }),
      ".obsidian/community-plugins.json": JSON.stringify(["device-agent"]),
    };
    const D = { directory: "DOCUMENTS" };
    await fs.Filesystem.mkdir({ ...D, path: `${name}/.obsidian/plugins/device-agent`, recursive: true });
    for (const [p, data] of Object.entries(files)) await fs.Filesystem.writeFile({ ...D, path: `${name}/${p}`, data, encoding: "utf8" });
    // The "plugins on" switch Obsidian stores when the user taps Trust, for
    // this new vault only, so the agent loads there without a tap.
    localStorage.setItem("enable-plugin-documents/" + name, "true");
    this.log(j, `seeded ${name} with the agent; plugins switched on for it`);
    j.step = "opened"; j.openedAt = now();
    this.saveJob(j);
    // obsidian://open switches vaults with no tap (tested on iPadOS). If the app is still here after
    // 20 s, open it from the vault chooser instead.
    window.open("obsidian://open?vault=" + encodeURIComponent(name));
    await sleep(20000);
    await this.openFromChooser(name);
  }


  // Self-update, so the device never needs a cable after setup. The release is a JSON bundle in
  // the hub's `_device-agent/dist/`, carried by LiveSync, accepted only with a valid signature by RELEASE_PUBLIC_KEY
  // and a newer version. It replaces this agent's own two files here and in each named vault that already has it.
  async updateAgent(j, req) {
    const version = String(req.version || "");
    if (!VERSION_RE.test(version)) throw new Stop(`bad version "${version}"`);
    const raw = await this.app.vault.adapter.read(`${DIST}/agent-${version}.json`).catch(() => null);
    if (!raw) throw new Stop(`no release bundle ${DIST}/agent-${version}.json in the hub yet`);
    const b = JSON.parse(raw);
    if (b.version !== version) throw new Stop(`bundle names version ${b.version}, request ${version}`);
    const key = await crypto.subtle.importKey("spki", b64bytes(RELEASE_PUBLIC_KEY), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const signed = new TextEncoder().encode(`${b.version}\n${b.manifest}\n${b.main}`);
    if (!(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, b64bytes(b.sig), signed)))
      throw new Stop("release signature does not verify: not installed");
    const mf = JSON.parse(b.manifest);
    if (mf.id !== AGENT_ID || mf.version !== version) throw new Stop("release manifest is not this agent at that version");
    if (!newer(version, this.manifest.version)) throw new Stop(`release ${version} is not newer than ${this.manifest.version}`);
    const fs = this.fs();
    const done = [];
    if (req.vaults != null && !Array.isArray(req.vaults)) throw new Stop("vaults must be a list");
    for (const v of (req.vaults || [])) {
      const name = String(v);
      if (!VAULT_RE.test(name)) throw new Stop(`bad vault name '${name}'`);
      if (!fs || name === this.vaultName()) continue;
      const D = { directory: "DOCUMENTS" };
      const dir = `${name}/.obsidian/plugins/${AGENT_ID}`;
      try { await fs.Filesystem.stat({ ...D, path: `${dir}/manifest.json` }); } catch (e) { this.log(j, `${name}: no agent installed there; skipped`); continue; }
      await fs.Filesystem.writeFile({ ...D, path: `${dir}/main.js`, data: b.main, encoding: "utf8" });
      await fs.Filesystem.writeFile({ ...D, path: `${dir}/manifest.json`, data: b.manifest, encoding: "utf8" });
      done.push(name); this.log(j, `${name}: agent replaced by ${version}`);
    }
    await this.app.vault.adapter.write(`${this.manifest.dir}/main.js`, b.main);
    await this.app.vault.adapter.write(`${this.manifest.dir}/manifest.json`, b.manifest);
    this.log(j, `hub: agent replaced by ${version}; reloading`);
    localStorage.setItem(UPDATED_KEY, JSON.stringify({ version, vaults: done, job: j }));
    setTimeout(async () => { await this.app.plugins.disablePlugin(AGENT_ID); await this.app.plugins.loadManifests(); await this.app.plugins.enablePlugin(AGENT_ID); }, 500);
  }

  // Remove vaults the agent put on this device. Each is
  // moved into the app's Documents/.Trash, never deleted, and only when: named in the request, not the hub, not open,
  // and the agent is installed there (so it is a vault this agent created).
  async removeVaults(j, req) {
    const fs = this.fs();
    if (!fs) throw new Stop("no Capacitor filesystem on this device");
    const D = { directory: "DOCUMENTS" };
    const have = await this.deviceVaults(fs);
    const out = { moved: [], skipped: [] };
    if (req.vaults != null && !Array.isArray(req.vaults)) throw new Stop("vaults must be a list");
    for (const v of (req.vaults || [])) {
      const name = String(v);
      if (!VAULT_RE.test(name)) throw new Stop(`bad vault name '${name}'`);
      const why = !have.includes(name) ? "not on this device" : name === this.vaultName() ? "it is the hub" : null;
      if (why) { out.skipped.push(`${name}: ${why}`); continue; }
      try { await fs.Filesystem.stat({ ...D, path: `${name}/.obsidian/plugins/${AGENT_ID}/manifest.json` }); }
      catch (e) { out.skipped.push(`${name}: the agent is not installed there, so the agent did not create it`); continue; }
      const dest = `.Trash/${name}-removed-${now().replace(/[:.]/g, "")}`;
      try { await fs.Filesystem.mkdir({ ...D, path: ".Trash", recursive: true }); } catch (e) {}
      await fs.Filesystem.rename({ ...D, from: name, to: dest, toDirectory: "DOCUMENTS" });
      out.moved.push(`${name} -> Documents/${dest}`); this.log(j, `${name} moved to Documents/${dest}`);
    }
    return out;
  }

  // A job in a vault that already exists on the device and already has the agent (install-plugins).
  async startExisting(j, req) {
    const name = String(req.vault || "");
    if (!VAULT_RE.test(name)) throw new Stop(`bad vault name '${name}'`);
    const fs = this.fs();
    if (!fs || !(await this.deviceVaults(fs)).includes(name)) throw new Stop(`no vault named '${name}' on this device`);
    try { await fs.Filesystem.stat({ directory: "DOCUMENTS", path: `${name}/.obsidian/plugins/${AGENT_ID}/manifest.json` }); }
    catch (e) { throw new Stop(`'${name}' has no agent installed: it was not enrolled by the agent`); }
    j.step = "opened"; j.openedAt = now(); this.saveJob(j);
    window.open("obsidian://open?vault=" + encodeURIComponent(name));
  }

  async openFromChooser(name) {
    this.app.openVaultChooser();
    await sleep(4000);
    const el = [...document.querySelectorAll("*")].find((e) => e.children.length === 0 && e.textContent.trim() === name);
    if (!el) return;
    el.closest("[class]").click(); el.click();
    await sleep(3000);
    const a = [...document.querySelectorAll(".button-container button")].find((b) => b.innerText.trim() === "Open vault" && !b.classList.contains("mod-destructive"));
    if (a) a.click();
  }

  // ---------------------------------------------------------------- target
  async runTarget(j) {
    if (Date.now() - Date.parse(j.startedAt) > JOB_TIMEOUT_MS) return this.endTarget(j, false, `timed out at step '${j.step}'`);
    const req = j.request;
    if (j.op === "install-plugins") {
      try {
        if (req.hidden_sync) await this.hiddenSync(j, req.hidden_sync);
        await this.installPlugins(j, req.plugins || []);
        await this.waitEnabledSaved((req.plugins || []).map((p) => p.id));
        // Stay in the vault a while when asked, so its LiveSync (and Hidden File Sync) runs before the hub reopens.
        const stay = Math.min(Number(req.stay_seconds) || 0, 600);
        if (stay) { this.log(j, `staying ${stay} s for sync`); await sleep(stay * 1000); }
        const enabled = [...this.app.plugins.enabledPlugins];
        const loaded = Object.keys(this.app.plugins.plugins);
        const missing = (req.plugins || []).map((p) => p.id).filter((id) => !NEVER_ON_DEVICE.has(id) && !(enabled.includes(id) && loaded.includes(id)));
        const st = { vault: this.vaultName(), enabled, loaded, errors: j.errors || {} };
        return this.endTarget(j, !missing.length, missing.length ? `plugins not running: ${missing.join(", ")}` : "plugins installed", st);
      } catch (e) {
        return this.endTarget(j, false, e instanceof Stop ? e.message : "error: " + (e && e.message), { errors: j.errors || {} });
      }
    }
    try {
      if (!j.guarded) { await this.syncGuard(); j.guarded = true; this.saveJob(j); this.log(j, "Obsidian Sync not connected"); }
      if (!this.app.plugins.isEnabled()) { this.app.plugins.setEnable(true); await sleep(6000); }
      await this.ensureLiveSync(j, req);
      const ls = () => this.app.plugins.plugins[LIVESYNC];
      if (req.ignore != null && !j.ignoreSet) { await this.setIgnore(String(req.ignore)); j.ignoreSet = true; this.saveJob(j); this.log(j, "ignore list set before the wizard"); }
      if (!j.wizardDone) { await this.walkWizard(j, req); j.wizardDone = true; this.saveJob(j); }
      await this.waitCore();
      if (req.ignore != null && String(ls().core.settings.syncIgnoreRegEx) !== String(req.ignore)) { await this.setIgnore(String(req.ignore)); this.log(j, "ignore list written again after the wizard"); }
      if (!ls().core.settings.liveSync) { this.app.commands.executeCommandById("obsidian-livesync:livesync-toggle"); await sleep(6000); }
      if (req.hidden_sync && !j.hiddenDone) { await this.hiddenSync(j, req.hidden_sync); j.hiddenDone = true; this.saveJob(j); }
      if (!j.pluginsDone) { await this.installPlugins(j, req.plugins || []); j.pluginsDone = true; this.saveJob(j); }
      const sync = this.app.internalPlugins.plugins.sync;
      if (sync && sync.enabled && !(sync.instance && sync.instance.vaultId)) await sync.disable(true);
      // The enabled list is saved after enablePluginAndSave returns; reloading at once lost the last plugins enabled
      // (seen on iPadOS: the last plugins enabled came up disabled). Wait until it is on disk.
      if (!j.reloaded) { await this.waitEnabledSaved((req.plugins || []).map((p) => p.id)); j.reloaded = true; this.saveJob(j); setTimeout(() => location.reload(), 300); return; }
      const st = { vault: this.vaultName(), live: !!ls().core.settings.liveSync, db: ls().core.settings.couchDB_DBNAME,
                   enabled: [...this.app.plugins.enabledPlugins], files: this.app.vault.getFiles().length };
      const missing = (req.plugins || []).map((p) => p.id).filter((id) => !st.enabled.includes(id));
      if (!st.live || (req.database && st.db !== req.database) || missing.length) throw new Stop(`not as expected after setup (missing ${missing}): ${JSON.stringify(st)}`);
      return this.endTarget(j, true, "enrolled", st);
    } catch (e) {
      return this.endTarget(j, false, e instanceof Stop ? e.message : "error: " + (e && e.message));
    }
  }

  async syncGuard() {
    const p = this.app.internalPlugins.plugins.sync;
    const id = (p && p.instance && p.instance.vaultId) || "";
    if (p && p.enabled) await p.disable(true);
    if (id) throw new Stop(`the new vault was attached to Obsidian Sync remote ${id}: Sync switched off; disconnect it with the device offline`);
  }

  async ensureLiveSync(j, req) {
    if (!this.app.plugins.manifests[LIVESYNC]) {
      const m = JSON.parse((await requestUrl(`https://raw.githubusercontent.com/${LIVESYNC_REPO}/HEAD/manifest.json`)).text);
      const ver = req.livesync_version || m.version;
      if (!VERSION_RE.test(String(ver))) throw new Stop(`bad LiveSync version "${ver}"`);
      await this.app.plugins.installPlugin(LIVESYNC_REPO, ver, Object.assign(m, { version: ver }));
      this.log(j, `LiveSync ${ver} installed`);
    }
    if (this.app.plugins.manifests[LIVESYNC].author !== "vorotamoroz") throw new Stop("LiveSync's author is not vorotamoroz");
    if (!this.app.plugins.enabledPlugins.has(LIVESYNC)) await this.app.plugins.enablePluginAndSave(LIVESYNC);
    await this.waitCore();
  }

  async waitEnabledSaved(ids) {
    const want = ids.filter((id) => !NEVER_ON_DEVICE.has(id) && this.app.plugins.enabledPlugins.has(id));
    for (let i = 0; i < 20; i++) {
      const raw = await this.app.vault.adapter.read(this.app.vault.configDir + "/community-plugins.json").catch(() => "[]");
      let saved = [];
      try { saved = JSON.parse(raw); } catch (e) {}
      if (want.every((id) => saved.includes(id))) return;
      await sleep(1000);
    }
  }

  async waitCore() {
    for (let i = 0; i < 60; i++) {
      const p = this.app.plugins.plugins[LIVESYNC];
      if (p && p.core && p.core.settings) return p.core;
      await sleep(3000);
    }
    throw new Stop("LiveSync did not come back after its restart");
  }

  async setIgnore(v) {
    const core = this.app.plugins.plugins[LIVESYNC].core;
    await core._services._setting.applyPartial({ syncIgnoreRegEx: v });
    await core._services._setting.saveSettingData();
    if (String(core.settings.syncIgnoreRegEx) !== v) throw new Stop("the ignore list did not take");
  }

  topDialog() {
    const m = [...document.querySelectorAll(".modal-container .modal")].pop();
    return m ? { el: m, t: m.innerText.slice(0, 400), b: [...m.querySelectorAll("button")] } : null;
  }

  async click(d, ...starts) {
    let b;
    for (const s of starts) { b = d.b.find((x) => x.innerText.startsWith(s)); if (b) break; }
    if (!b) throw new Stop(`dialog has no button starting with ${starts.join("/")}: ${d.b.map((x) => x.innerText).join("|")}`);
    await sleep(300); b.click();
  }

  // LiveSync's own wizard as a later device. Resumes after the app restarts it causes: the steps done are in the job.
  async walkWizard(j, req) {
    const core = () => (this.app.plugins.plugins[LIVESYNC] || {}).core;
    j.done = j.done || [];
    await this.waitCore();
    const configured = !!core().settings.isConfigured;
    if (!configured && !j.done.includes("uri")) {
      let m;
      for (let i = 0; i < 8 && !m; i++) {
        m = [...document.querySelectorAll(".modal-container .modal")].find((x) => x.innerText.startsWith("Enter Setup URI"));
        if (!m) { this.app.commands.executeCommandById("obsidian-livesync:livesync-opensetupuri"); await sleep(4000); }
      }
      if (!m) throw new Stop("the Setup URI dialog never opened");
      const u = m.querySelector("input[type=text]"), p = m.querySelector("input[type=password]");
      u.value = req.setup_uri; u.dispatchEvent(new Event("input", { bubbles: true }));
      p.value = this.settings.passphrase; p.dispatchEvent(new Event("input", { bubbles: true }));
      j.done.push("uri"); this.saveJob(j);
      await sleep(300);
      [...m.querySelectorAll("button")].find((b) => b.innerText.includes("Test Settings")).click();
      this.log(j, "Setup URI submitted");
    }
    let last = "", lastAt = 0, quiet = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 30 * 60 * 1000) {
      await sleep(4000);
      // LiveSync unloads and reloads itself after "Restart and Fetch": no core means "restarting".
      if (!core() || !core().settings) { quiet = 0; continue; }
      const d = this.topDialog();
      if (!d) {
        if (j.done.includes("delete") || (core().settings.isConfigured && j.done.length > 1)) {
          quiet = quiet || Date.now();
          if (Date.now() - quiet > 40000) return;
        }
        continue;
      }
      quiet = 0;
      const t = d.t;
      if (t.startsWith("Enter Setup URI") || (last === t.slice(0, 60) && Date.now() - lastAt < 90000)) continue;
      last = t.slice(0, 60); lastAt = Date.now();
      let step;
      if (t.includes("Mostly Complete")) {
        d.el.querySelectorAll("input[type=radio]")[1].click(); await sleep(500);
        await this.click(d, "Proceed"); step = "join";
      } else if (t.startsWith("Before restarting")) { step = "restart"; this.mark(j, step); await this.click(d, "Restart and Fetch"); }
      else if (t.includes("Preparing to Fetch")) { step = "prepare"; this.mark(j, step); await this.click(d, "Next", "Restart and Fetch"); }
      else if (t.startsWith("Data retrieval scheduled")) { await this.click(d, "Compare time and take newer"); step = "newer"; }
      else if (t.startsWith("Conflict & Deletion Options")) { await this.click(d, "Delete local files"); step = "delete"; }
      else if (t.includes("differed slightly")) { await this.click(d, "OK"); step = "ok"; }
      // A database no device has joined yet: this device's settings become the remote's.
      else if (t.startsWith("No Synchronisation Settings Found")) { await this.click(d, "Use this device's settings"); step = "use-device"; }
      else if (t.startsWith("Broken files has been detected")) { await this.click(d, "Check it later"); step = "broken-files-later"; }
      else if (t.startsWith("Resume scheduled fetch?")) {
        if (!t.includes("take newer") || !t.includes("Delete local")) throw new Stop(`resume-fetch dialog without the expected choices: ${t.slice(0, 200)}`);
        await this.click(d, "Continue with these choices"); step = "resume-fetch";
      } else if (t.startsWith("Synchronisation Issues Detected")) {
        if (j.done.includes("reboot")) throw new Stop("LiveSync reports synchronisation issues a second time: left for the user");
        step = "reboot"; this.mark(j, step); await this.click(d, "Reboot to re-run the process");
      } else if (t.includes("Conflicting changes")) throw new Stop("LiveSync shows a conflict dialog: left for the user; nothing resolved");
      else throw new Stop(`unexpected dialog: ${t.slice(0, 200)} buttons ${d.b.map((x) => x.innerText).join("|")}`);
      if (!j.done.includes(step)) this.mark(j, step);
      this.log(j, "wizard: " + step);
    }
    throw new Stop("wizard did not finish in 30 minutes");
  }

  mark(j, step) { if (!j.done.includes(step)) { j.done.push(step); j.step = "wizard:" + step; this.saveJob(j); } }

  async installPlugins(j, wanted) {
    let catalogue = null;
    if (!Array.isArray(wanted)) throw new Stop("plugins must be a list");
    for (const p of wanted) {
      if (p && !VERSION_RE.test(String(p.version))) throw new Stop(`plugin ${p.id}: bad version "${p.version}"`);
      if (!p || !p.id || NEVER_ON_DEVICE.has(p.id)) continue;
      let repo = ALLOWED_REPOS[p.id];
      if (!repo) {
        catalogue = catalogue || JSON.parse((await requestUrl("https://raw.githubusercontent.com/obsidianmd/obsidian-releases/HEAD/community-plugins.json")).text);
        const hit = catalogue.find((x) => x.id === p.id);
        if (!hit) throw new Stop(`plugin ${p.id}: not in the community catalogue nor allowed`);
        repo = hit.repo;
      }
      if (p.repo && p.repo !== repo) throw new Stop(`plugin ${p.id}: request names repo ${p.repo}, the agent knows ${repo}`);
      const have = this.app.plugins.manifests[p.id];
      if (!have || have.version !== p.version) {
        const m = JSON.parse((await requestUrl(`https://raw.githubusercontent.com/${repo}/HEAD/manifest.json`)).text);
        await this.app.plugins.installPlugin(repo, p.version, Object.assign(m, { version: p.version }));
      }
      if (!this.app.plugins.enabledPlugins.has(p.id) || !this.app.plugins.plugins[p.id]) {
        // Keep what the plugin itself reports while loading, so a plugin that fails on the device says why.
        const seen = [], orig = console.error;
        console.error = (...a) => { seen.push(a.map((x) => (x && x.stack) || String(x)).join(" ").slice(0, 600)); orig.apply(console, a); };
        try { await this.app.plugins.enablePluginAndSave(p.id); }
        catch (e) { seen.push(String((e && e.stack) || e).slice(0, 600)); }
        finally { console.error = orig; }
        if (seen.length || !this.app.plugins.plugins[p.id]) { j.errors = j.errors || {}; j.errors[p.id] = seen.slice(0, 5); this.saveJob(j); }
      }
      if (p.settings && typeof p.settings === "object") {
        const pl = this.app.plugins.plugins[p.id];
        if (pl && pl.settings && pl.saveSettings) { Object.assign(pl.settings, p.settings); await pl.saveSettings(); }
      }
      this.log(j, `plugin ${p.id} ${p.version} from ${repo}`);
    }
  }

  endTarget(j, ok, message, state) {
    this.finish(j, ok, message, state);
    setTimeout(() => window.open("obsidian://open?vault=" + encodeURIComponent(j.hub)), 1500);
  }

  // ---------------------------------------------------------------- results
  log(j, m) { j.log.push(`${now()} ${m}`); this.saveJob(j); }

  finish(j, ok, message, state) {
    const r = { id: j.id, op: j.op, vault: j.vault, device: j.device, ok, message, state: state || null,
                startedAt: j.startedAt, endedAt: now(), log: j.log || [] };
    localStorage.setItem(RESULT_KEY + j.id, JSON.stringify(r));
    j.finished = true; this.saveJob(j);
    localStorage.removeItem(JOB_KEY);
    new Notice(`Device agent: ${j.op} ${j.vault} ${ok ? "done" : "STOPPED: " + message}`, 15000);
  }

  // Results are kept in localStorage until the hub has written them as notes (the only place LiveSync carries them).
  async flushResults() {
    if (!this.isHub()) return;
    if (!this.app.vault.getAbstractFileByPath(RES)) await this.app.vault.createFolder(RES);
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(RESULT_KEY)) continue;
      const r = JSON.parse(localStorage.getItem(k));
      const path = normalizePath(`${RES}/${r.id}.md`);
      const body = ["---", `id: ${r.id}`, `op: ${r.op}`, `vault: "${r.vault}"`, `device: ${r.device}`,
                    `result: ${r.ok ? "ok" : "stop"}`, `message: ${JSON.stringify(r.message)}`, `started: ${r.startedAt}`, `ended: ${r.endedAt}`,
                    "---", "", "```json", JSON.stringify(r.state, null, 2), "```", "", "## Log", "", ...r.log.map((l) => "- " + l), ""].join("\n");
      if (!this.app.vault.getAbstractFileByPath(path)) await this.app.vault.create(path, body);
      localStorage.removeItem(k);
    }
  }
};
