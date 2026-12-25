/**
 * Matterbridge platform for iRobot Roomba vacuum cleaners.
 */

import {
  MatterbridgeDynamicPlatform,
  type PlatformConfig,
  type PlatformMatterbridge,
} from 'matterbridge';
import type { AnsiLogger } from 'matterbridge/logger';
import { RoombaConnection, type DiscoveredMap, type RoombaDeviceConfig } from './roombaConnection.js';
import { RoombaDevice } from './roombaDevice.js';
import { getRoombaCloudCredentials, RoombaCloudClient, RoombaCloudError } from './roombaCloud.js';
import { canonicalAreaType } from './serviceAreaBuilder.js';
import { mergeCloudMaps, mergeLocalCaptures, type CloudMap, type DeviceRoomConfig, type RoomSyncResult } from './roomSync.js';
import type { RoombaStatus } from './roombaConnection.js';
import { applyDiscoveredAddresses, discoverRoombas, type DiscoveredRobot } from './discovery.js';
import { isPortOpen, withTimeout } from './utils.js';

const ROBOT_PORT = 8883;
const ONLINE_CHECK_MS = 60_000;

const CLOUD_MAPS_TIMEOUT_MS = 20_000;
/** Minimum gap between automatic cloud re-syncs for one robot. */
const AUTO_RESYNC_MIN_INTERVAL_MS = 10 * 60_000;
/** Robot error 224: the map version sent with a room clean is out of date. */
const MAP_VERSION_ERROR = 224;

interface RoomsInMissionPayload {
  pmapId: string;
  userPmapvId?: string;
  command?: string;
  selectAll: boolean;
  regions: Array<{ regionId: string; type: string; params?: Record<string, unknown> }>;
  newRegionIds: string[];
  time?: number;
}

interface CloudCredentials {
  /** iRobot account email. */
  email: string;
  /** iRobot account password (NOT the robot's local password). */
  password: string;
  /** Two-letter ISO country code; defaults to "US". */
  countryCode?: string;
}

interface RoombaPlatformConfig extends PlatformConfig {
  devices?: RoombaDeviceConfig[];
  /**
   * Optional cloud login. When set, any device whose `blid`/`password` are empty or
   * missing will have them auto-filled from the cloud account at startup.
   * Other device-level fields (ipAddress, rooms, pmapId, etc.) are left untouched.
   */
  cloud?: CloudCredentials;
  /**
   * Shown as buttons in the config editor (`buttonText` in the schema), which
   * call onAction. Setting one to true in the config file still works: it is
   * processed at startup or on save, then reset.
   */
  testCloudLogin?: boolean;
  applyDiscoveredRooms?: boolean;
  /** One-shot: re-read rooms from the iRobot cloud now. */
  refreshCloudRooms?: boolean;
  /**
   * When cloud credentials are set, read each robot's maps and rooms (with
   * the names from the iRobot app) at startup and whenever the robot's map
   * changes. Default true.
   */
  cloudRoomSync?: boolean;
}

export class RoombaMatterbridgePlatform extends MatterbridgeDynamicPlatform {
  private readonly connections: Map<string, RoombaConnection> = new Map();
  private readonly roombaDevices: Map<string, RoombaDevice> = new Map();
  private reconnectTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private onlineChecks: Map<string, ReturnType<typeof setInterval>> = new Map();
  private reconnectAttempts: Map<string, number> = new Map();
  private shuttingDown = false;
  /** Logged-in iRobot cloud client, when cloud credentials are configured. */
  private cloudClient?: RoombaCloudClient;
  private cloudClientKey?: string;
  /** Last automatic cloud room sync per robot, for rate limiting. */
  private lastCloudSync: Map<string, number> = new Map();
  /** Maps last read from the cloud, for room time estimates. */
  private cloudMaps: Map<string, CloudMap[]> = new Map();
  private cloudSyncInFlight: Set<string> = new Set();
  /** Map version each robot last reported per pmap, to spot map edits. */
  private robotMapVersions: Map<string, string> = new Map();
  /** Room config last pushed to each device, so unchanged saves are no-ops. */
  private appliedRoomSignature: Map<string, string> = new Map();

  constructor(matterbridge: PlatformMatterbridge, log: AnsiLogger, config: PlatformConfig) {
    super(matterbridge, log, config);
  }

  /**
   * Always view the config through matterbridge's own live reference.
   *
   * The frontend Confirm flow REPLACES `platform.config` with a brand-new
   * object on every save (`pluginManager.saveConfigFromJson`), and
   * matterbridge writes `platform.config` back to disk after every plugin
   * start (`saveConfigFromPlugin`). Before v1.7.2 we captured our own alias
   * in the constructor — after the first frontend save that alias and
   * matterbridge's reference diverged, so mutations (saved rooms, one-shot
   * toggle resets) could land on the object matterbridge no longer
   * persisted. Users saw toggles/rooms silently revert across restarts.
   */
  private get platformConfig(): RoombaPlatformConfig {
    return this.config as RoombaPlatformConfig;
  }

  override async onStart(reason?: string): Promise<void> {
    this.log.info(`Starting Roomba plugin (reason: ${reason ?? 'unknown'})`);

    const devices = [...(this.platformConfig.devices ?? [])];
    if (devices.length === 0 && !this.platformConfig.cloud) {
      this.log.warn(
        'No Roomba devices configured. Add a device under "devices" or supply cloud credentials to auto-discover them.',
      );
      return;
    }

    this.ensureCloudClient();

    // Resolve cloud-sourced credentials in place — fills blid/password/name/model for
    // devices where they're missing, and can auto-add all cloud robots if `devices` is empty.
    await this.resolveCloudCredentials(devices);

    // Auto-IP: broadcast-discover any Roombas on the LAN and fill in missing
    // `ipAddress` fields. Happens AFTER cloud onboarding so we can match on BLID
    // (which the cloud lookup resolves first) as well as on name.
    await this.resolveIpAddresses(devices);

    // Cloud room sync: read each robot's maps + room names from the iRobot
    // cloud and merge them into the device entries BEFORE they're persisted,
    // so the config editor shows the synced rooms and the Matter device is
    // built with them. Failures leave the existing room config untouched.
    await this.syncCloudRoomsAtStartup(devices);
    this.normalizeRoomTypes(devices);

    // Persist the EFFECTIVE device list — including robots auto-added from
    // cloud credentials — back into the config object matterbridge holds.
    // matterbridge writes `platform.config` to disk right after onStart
    // returns (pluginManager.saveConfigFromPlugin), so this is what makes
    // auto-added robots (a) visible in the frontend config editor and
    // (b) reachable by "Save discovered rooms to config", which previously
    // reported "no devices configured" because the auto-added entries lived
    // only in this method's local array. The `_resolvedFromCloud` marker is
    // runtime-only — strip it before persisting.
    this.platformConfig.devices = devices.map((d) => {
      const persisted = { ...d };
      delete persisted._resolvedFromCloud;
      return persisted;
    });

    for (const deviceConfig of devices) {
      if (!deviceConfig.blid || !deviceConfig.password) {
        this.log.error(
          `Device "${deviceConfig.name ?? '(unnamed)'}" is missing blid/password and cloud lookup did not resolve them. Skipping.`,
        );
        continue;
      }
      if (!deviceConfig.ipAddress) {
        this.log.error(
          `Device "${deviceConfig.name ?? deviceConfig.blid}" has no ipAddress and LAN discovery didn't find it. ` +
            `Check that the robot is powered on and on the same subnet as Matterbridge (UDP/5678). ` +
            `As a fallback, set ipAddress manually in the config.`,
        );
        continue;
      }
      try {
        await this.setupDevice(deviceConfig);
      } catch (err) {
        this.log.error(`Failed to set up Roomba ${deviceConfig.blid}: ${err}`);
      }
    }
  }

  /**
   * Discovered robots from the startup LAN probe, keyed by BLID. Retained
   * so per-device setup can enrich `RoombaInfo.network.mac` from the probe
   * payload — j-series firmware doesn't publish `mac` on the MQTT state
   * stream, so the probe is the only reliable source pre-connect.
   */
  private discoveredRobotsByBlid: Map<string, DiscoveredRobot> = new Map();

  /**
   * Broadcast iRobot discovery probe on the LAN and cache the reply map.
   * Runs unconditionally at startup (not just when IPs are missing) so we
   * can harvest `mac` + `sku` metadata the MQTT state doesn't expose.
   *
   * - Fills missing `devices[].ipAddress` by matching on BLID (preferred)
   *   then `name`.
   * - Replaces a configured address the robot has moved away from.
   * - Silent when LAN discovery finds nothing AND nothing in config needed
   *   it (e.g. cross-subnet manual setup) — to avoid needless warnings.
   */
  private async resolveIpAddresses(devices: RoombaDeviceConfig[]): Promise<void> {
    const missing = devices.filter((d) => !d.ipAddress).length;

    this.log.info(
      `Broadcasting Roomba discovery on LAN (metadata harvest${missing ? ` + ${missing} missing ipAddress` : ''})…`,
    );
    let result;
    try {
      result = await discoverRoombas(3_000, this.log);
    } catch (err) {
      this.log.warn(`Roomba auto-discovery failed: ${err}`);
      return;
    }
    this.discoveredRobotsByBlid = result.byBlid;
    const foundCount = result.byBlid.size;
    if (foundCount === 0) {
      if (missing > 0) {
        this.log.warn(
          'Roomba auto-discovery returned no robots. ' +
            'Check that Matterbridge is on the same subnet as your Roomba(s) ' +
            '(UDP broadcast on port 5678 must reach them). ' +
            'Falling back to any manually-configured ipAddress values.',
        );
      }
      return;
    }

    for (const { device, robot, previous } of applyDiscoveredAddresses(devices, result)) {
      this.log.info(
        previous
          ? `"${device.name ?? robot.robotname}" has moved from ${previous} to ${robot.ipAddress}; using the new address.`
          : `Found "${device.name ?? robot.robotname}" at ${robot.ipAddress} (sku=${robot.sku || 'unknown'}).`,
      );
    }
  }

  /**
   * If `cloud.email` + `cloud.password` are set, call the iRobot cloud API to fetch
   * all robots on the account. Any device in config that's missing blid/password has
   * those fields filled in from the cloud record with the matching name (or the sole
   * robot on a single-robot account). If `devices` is empty entirely, every cloud
   * robot is auto-added with a placeholder config (user still supplies ipAddress).
   *
   * Mutates `devices` in place.
   */
  private async resolveCloudCredentials(devices: RoombaDeviceConfig[]): Promise<void> {
    const cloud = this.platformConfig.cloud;
    if (!cloud?.email || !cloud?.password || !this.cloudClient) return;

    const needsLookup = devices.some((d) => !d.blid || !d.password) || devices.length === 0;
    if (!needsLookup) return;

    this.log.info(`Fetching iRobot cloud credentials for ${cloud.email}…`);
    let cloudRobots;
    try {
      cloudRobots = await this.cloudClient.getRobots();
    } catch (err) {
      if (err instanceof RoombaCloudError) {
        this.log.error(`iRobot cloud lookup failed (${err.kind}): ${err.message}`);
      } else {
        this.log.error(`iRobot cloud lookup failed: ${err}`);
      }
      return;
    }
    this.log.info(`Cloud returned ${cloudRobots.length} robot(s) on this account.`);

    // Auto-add robots that aren't in the devices list (by blid match on name).
    if (devices.length === 0) {
      for (const robot of cloudRobots) {
        this.log.warn(
          `Robot "${robot.name}" (blid ${robot.blid}) was auto-added from cloud. Set its ipAddress in the config before it can connect.`,
        );
        devices.push({
          name: robot.name,
          blid: robot.blid,
          password: robot.password,
          ipAddress: '',
          model: robot.sku,
          _resolvedFromCloud: true,
        });
      }
      return;
    }

    // Fill missing creds on existing device entries by matching on name (case-insensitive).
    for (const device of devices) {
      if (device.blid && device.password) continue;
      const match =
        cloudRobots.find((r) => r.name.toLowerCase() === (device.name ?? '').toLowerCase()) ??
        (cloudRobots.length === 1 ? cloudRobots[0] : undefined);
      if (!match) {
        this.log.warn(
          `Could not find a cloud robot matching "${device.name}". Known cloud robots: ${cloudRobots.map((r) => r.name).join(', ') || '(none)'}.`,
        );
        continue;
      }
      device.blid = device.blid || match.blid;
      device.password = device.password || match.password;
      if (!device.model) device.model = match.sku;
      device._resolvedFromCloud = true;
      this.log.info(`Resolved cloud credentials for "${device.name ?? match.name}" (blid ${match.blid}).`);
    }
  }

  /**
   * (Re)create the cloud client when cloud credentials are set or changed.
   * A client that hit a credential/captcha error stays blocked until the
   * credentials change, so a wrong password is never retried in a loop
   * (that can lock the user's iRobot account).
   */
  private ensureCloudClient(): RoombaCloudClient | undefined {
    const cloud = this.platformConfig.cloud;
    if (!cloud?.email || !cloud?.password) {
      this.cloudClient = undefined;
      this.cloudClientKey = undefined;
      return undefined;
    }
    const key = JSON.stringify([cloud.email.trim().toLowerCase(), cloud.password, (cloud.countryCode ?? 'US').toUpperCase()]);
    if (!this.cloudClient || key !== this.cloudClientKey) {
      this.cloudClient = new RoombaCloudClient({ email: cloud.email, password: cloud.password, countryCode: cloud.countryCode });
      this.cloudClientKey = key;
    }
    return this.cloudClient;
  }

  private cloudRoomSyncEnabled(): boolean {
    return this.platformConfig.cloudRoomSync !== false && this.ensureCloudClient() !== undefined;
  }

  /** Copy the room fields of a sync result onto a device config entry. */
  private assignRoomFields(target: RoombaDeviceConfig, result: DeviceRoomConfig): void {
    target.rooms = result.rooms;
    target.maps = result.maps;
    if (result.pmapId !== undefined) target.pmapId = result.pmapId;
    else delete target.pmapId;
    if (result.userPmapvId !== undefined) target.userPmapvId = result.userPmapvId;
    else delete target.userPmapvId;
  }

  private roomSignature(cfg: DeviceRoomConfig): string {
    return JSON.stringify([cfg.rooms ?? [], cfg.maps ?? [], cfg.pmapId ?? null, cfg.userPmapvId ?? null]);
  }

  private logSyncResult(label: string, source: string, result: RoomSyncResult): void {
    const rooms = result.rooms ?? [];
    if (result.changes.length === 0) {
      this.log.info(`[${label}] ${source}: ${rooms.length} room(s), no changes.`);
      return;
    }
    this.log.info(`[${label}] ${source}: ${rooms.length} room(s); ${result.changes.length} change(s):\n  - ${result.changes.join('\n  - ')}`);
  }

  /** Fetch one robot's maps from the cloud and merge them into `target`. */
  private async fetchAndMergeCloudRooms(target: RoombaDeviceConfig): Promise<RoomSyncResult | undefined> {
    const client = this.ensureCloudClient();
    if (!client || !target.blid) return undefined;
    const label = target.name ?? target.blid;
    let cloudMaps;
    try {
      cloudMaps = await withTimeout(client.getMaps(target.blid), CLOUD_MAPS_TIMEOUT_MS, 'cloud maps timeout');
    } catch (err) {
      const detail = err instanceof RoombaCloudError ? `${err.kind}: ${err.message}` : `${err}`;
      this.log.warn(`[${label}] Could not read rooms from the iRobot cloud (${detail}). Keeping the current room config.`);
      return undefined;
    }
    if (!cloudMaps.some((m) => m.regions.length > 0)) {
      this.log.warn(
        `[${label}] The iRobot cloud returned no rooms for this robot. Either no Smart Map with rooms exists yet ` +
          `(run a mapping/training run in the iRobot app and label the rooms), or this model uses a newer map API ` +
          `the plugin can't read yet. Room capture from local missions still works ("Save discovered rooms").`,
      );
      return undefined;
    }
    for (const m of cloudMaps) {
      if (m.userPmapvId && m.unsavedRegions && m.unsavedRegions.length > 0) {
        this.log.info(
          `[${label}] Map "${m.name || m.pmapId}" has an update from the robot that hasn't been saved in the iRobot app; ` +
            `left out ${m.unsavedRegions.length} area(s) that exist only in that update (they can't be cleaned until it's saved): ` +
            m.unsavedRegions.map((r) => `${r.kind === 'zid' ? 'zone' : 'region'} ${r.id}${r.name ? ` "${r.name}"` : ''}`).join(', ') +
            '.',
        );
      }
    }
    this.cloudMaps.set(target.blid, cloudMaps);
    this.roombaDevices.get(target.blid)?.setRoomEstimates(cloudMaps);
    const result = mergeCloudMaps(target, cloudMaps);
    if (result.skippedMaps.length > 0) {
      this.log.info(
        `[${label}] Ignored ${result.skippedMaps.length} map(s) that were never saved in the iRobot app ` +
          `(robot-started or unfinished mapping runs): ` +
          result.skippedMaps.map((m) => `${m.name || m.pmapId} (${m.regions.length} room(s))`).join(', ') +
          `. Save or delete them in the iRobot app.`,
      );
    }
    if (result.changes.length === 0 && result.rooms === target.rooms) {
      this.log.warn(`[${label}] None of the robot's maps has been saved in the iRobot app yet, so there are no rooms to sync.`);
      return undefined;
    }
    this.assignRoomFields(target, result);
    this.lastCloudSync.set(target.blid, Date.now());
    return result;
  }

  /**
   * The config UI offers room types as a dropdown of canonical names. Rewrite
   * older spellings ("Living", "living_room") to the canonical one and drop
   * values Matter has no tag for (incl. null), which would otherwise fail the
   * form's validation and block saving.
   */
  private normalizeRoomTypes(devices: RoombaDeviceConfig[]): void {
    for (const device of devices) {
      for (const room of device.rooms ?? []) {
        const raw = room.type as string | null | undefined;
        if (raw === undefined) continue;
        const canonical = canonicalAreaType(raw);
        if (canonical === raw) continue;
        if (canonical) {
          room.type = canonical;
        } else {
          if (raw !== null && raw !== '') {
            this.log.warn(`[${device.name ?? device.blid}] Room "${room.name}": type "${raw}" isn't a known room type; cleared it. Pick one from the list in the config UI.`);
          }
          delete room.type;
        }
      }
    }
  }

  private async syncCloudRoomsAtStartup(devices: RoombaDeviceConfig[]): Promise<void> {
    if (!this.cloudRoomSyncEnabled()) return;
    for (const device of devices) {
      if (!device.blid) continue;
      const label = device.name ?? device.blid;
      this.log.info(`[${label}] Reading maps and rooms from the iRobot cloud…`);
      const result = await this.fetchAndMergeCloudRooms(device);
      if (result) this.logSyncResult(label, 'Cloud room sync', result);
    }
  }

  /**
   * Re-sync one robot's rooms at runtime (map edited in the iRobot app, error
   * 224, or the manual refresh button), persist, and push to Matter live.
   */
  private async resyncCloudRooms(blid: string, reason: string, force = false): Promise<void> {
    if (!this.cloudRoomSyncEnabled() || this.cloudSyncInFlight.has(blid)) return;
    const last = this.lastCloudSync.get(blid) ?? 0;
    if (!force && Date.now() - last < AUTO_RESYNC_MIN_INTERVAL_MS) {
      this.log.debug(`[${blid}] Skipping cloud room re-sync (${reason}): synced ${Math.round((Date.now() - last) / 1000)}s ago.`);
      return;
    }
    const cfg = this.platformConfig;
    const entry = cfg.devices?.find((d) => d.blid === blid);
    if (!entry) return;
    const label = entry.name ?? blid;
    this.cloudSyncInFlight.add(blid);
    this.lastCloudSync.set(blid, Date.now());
    try {
      this.log.info(`[${label}] Re-reading rooms from the iRobot cloud (${reason})…`);
      const result = await this.fetchAndMergeCloudRooms(entry);
      if (!result) return;
      this.logSyncResult(label, 'Cloud room re-sync', result);
      if (result.changes.length === 0 && !result.areasChanged) return;
      try {
        this.saveConfig(cfg);
      } catch (err) {
        this.log.warn(`Failed to save config after cloud room re-sync: ${err}`);
      }
      await this.applyRoomsLive(blid, entry, 'cloud sync');
    } finally {
      this.cloudSyncInFlight.delete(blid);
    }
  }

  /**
   * Push a device's room config to its Matter endpoint if it differs from
   * what was last applied. Used after cloud syncs, "Save discovered rooms",
   * and any config save from the frontend (renames, types, enabled toggles).
   */
  private async applyRoomsLive(blid: string, entry: RoombaDeviceConfig, why: string): Promise<void> {
    const device = this.roombaDevices.get(blid);
    if (!device) return;
    const sig = this.roomSignature(entry);
    if (this.appliedRoomSignature.get(blid) === sig) return;
    const label = entry.name ?? blid;
    // Claim the signature before awaiting so a concurrent trigger (the
    // saveConfig → onConfigChanged round-trip) doesn't apply it twice.
    const previous = this.appliedRoomSignature.get(blid);
    this.appliedRoomSignature.set(blid, sig);
    const outcome = await device.applyRoomConfig({
      rooms: entry.rooms,
      maps: entry.maps,
      pmapId: entry.pmapId,
      userPmapvId: entry.userPmapvId,
    });
    if (outcome === 'failed') {
      if (previous !== undefined) this.appliedRoomSignature.set(blid, previous);
      else this.appliedRoomSignature.delete(blid);
      this.notifyUser(`Roomba ${label}: rooms updated in config — restart the plugin to show them in Home apps.`, 'warning');
      return;
    }
    if (outcome === 'deferred') {
      this.log.info(`[${label}] Room changes (${why}) will reach Matter controllers when the current mission ends.`);
      this.notifyUser(`Roomba ${label}: room changes will apply when the current clean finishes.`, 'info');
    } else {
      this.log.info(`[${label}] Room changes (${why}) pushed to Matter controllers — no restart needed.`);
      this.notifyUser(`Roomba ${label}: rooms updated.`, 'success');
    }
  }

  /** After a frontend save, push any edited room lists to their devices. */
  private async applyRoomEditsLive(): Promise<void> {
    for (const entry of this.platformConfig.devices ?? []) {
      if (entry.blid && this.roombaDevices.has(entry.blid)) {
        this.roombaDevices.get(entry.blid)?.setCleanOptions(entry);
        await this.applyRoomsLive(entry.blid, entry, 'config edit');
      }
    }
  }

  /**
   * Watch for signs the robot's map changed under us: a new map version in a
   * mission the iRobot app started, a map we've never seen, or the robot
   * rejecting a room clean with error 224 (stale map version).
   */
  private watchForMapChanges(blid: string, connection: RoombaConnection, device: RoombaDevice): void {
    connection.on('roomsInMission', (mission: RoomsInMissionPayload) => {
      if (!this.cloudRoomSyncEnabled()) return;
      const key = `${blid}|${mission.pmapId}`;
      const previous = this.robotMapVersions.get(key);
      if (mission.userPmapvId) this.robotMapVersions.set(key, mission.userPmapvId);
      const known = device.getActiveMapVersion();
      const pmapKnown = known.pmapId === mission.pmapId || known.maps.some((m) => m.pmapId === mission.pmapId);
      if (!pmapKnown) {
        void this.resyncCloudRooms(blid, `robot used map ${mission.pmapId}, which isn't in the config`);
      } else if (previous && mission.userPmapvId && previous !== mission.userPmapvId) {
        void this.resyncCloudRooms(blid, `map version changed ${previous} → ${mission.userPmapvId}`);
      }
    });
    let lastError = 0;
    connection.on('stateUpdate', (status: RoombaStatus) => {
      if (status.errorCode === MAP_VERSION_ERROR && lastError !== MAP_VERSION_ERROR) {
        this.log.warn(`[${blid}] Robot reported error ${MAP_VERSION_ERROR} (map out of date).`);
        if (this.cloudRoomSyncEnabled()) void this.resyncCloudRooms(blid, `error ${MAP_VERSION_ERROR}`, true);
      }
      lastError = status.errorCode;
    });
  }

  /** Persist the local room catalog so captures survive restarts. */
  private async restoreLocalCaptures(blid: string, connection: RoombaConnection): Promise<void> {
    const storageKey = `discoveredRooms:${blid}`;
    try {
      await this.ready;
      const stored = await this.context?.get<DiscoveredMap[]>(storageKey, []);
      if (stored && stored.length > 0) {
        connection.seedDiscoveredMaps(stored);
        const count = stored.reduce((n, m) => n + (m.regions?.length ?? 0), 0);
        this.log.debug(`[${blid}] Restored ${count} locally captured region(s) from storage.`);
      }
    } catch (err) {
      this.log.debug(`[${blid}] Could not restore captured rooms: ${err}`);
    }
    connection.on('roomsDiscovered', (maps: DiscoveredMap[]) => {
      this.context?.set(storageKey, maps).catch((err: unknown) => this.log.debug(`Could not persist captured rooms: ${err}`));
    });
  }

  private async setupDevice(deviceConfig: RoombaDeviceConfig): Promise<void> {
    const blid = deviceConfig.blid;
    this.log.info(`Setting up Roomba ${deviceConfig.name ?? blid}`);

    const connection = new RoombaConnection(deviceConfig, this.log);
    this.connections.set(blid, connection);
    await this.restoreLocalCaptures(blid, connection);

    // Connect first so we can classify the robot by SKU BEFORE building the Matter
    // device — supported clean modes depend on family (vacuum/swappable/combo/mop)
    // and Matter's SupportedModes list is fixed at endpoint construction.
    const vendorName = deviceConfig.vendor ?? 'iRobot';
    const FALLBACK_INFO = {
      name: deviceConfig.name ?? blid,
      sku: deviceConfig.model ?? 'Roomba',
      softwareVer: 'unknown',
      hardwareVer: 'unknown',
      network: {} as { mac?: string; ssid?: string; bssid?: string },
      capabilities: { multiPass: false, carpetBoost: false },
    };
    let family: 'vacuum' | 'swappable' | 'combo' | 'mop' | 'unknown' = 'unknown';
    let cleanCapabilities = { multiPass: false, carpetBoost: false };
    // Start with the fallback shape; overwritten after identity fetch succeeds.
    let identityInfo: typeof FALLBACK_INFO = FALLBACK_INFO;
    let identityApplied = false;
    try {
      await withTimeout(connection.connect(), 15_000, 'connect timeout');
      identityInfo = await withTimeout(connection.fetchIdentity(), 8_000, 'identity fetch timeout');
      await connection.waitForMopFields();
      family = connection.classifyFamily();
      cleanCapabilities = identityInfo.capabilities;

      // Enrich with the MAC from LAN discovery when the MQTT state didn't
      // publish it. j-series firmware omits the top-level `mac` field from
      // its state stream; the UDP discovery probe reply carries it reliably
      // across every generation.
      if (!identityInfo.network.mac) {
        const discovered = this.discoveredRobotsByBlid.get(blid);
        if (discovered?.mac) {
          identityInfo.network = { ...identityInfo.network, mac: discovered.mac };
          this.log.info(
            `[${deviceConfig.name ?? blid}] MAC ${discovered.mac} sourced from LAN discovery ` +
              `(MQTT state didn't publish \`mac\` — common on j-series firmware).`,
          );
        }
      }

      this.log.info(
        `[${deviceConfig.name ?? blid}] Classified as family "${family}" (sku=${identityInfo.sku}) ` +
          `capabilities: multiPass=${cleanCapabilities.multiPass} carpetBoost=${cleanCapabilities.carpetBoost}`,
      );
    } catch (err) {
      // Offline: the configured model (filled in from the iRobot account) or
      // robotType is still enough to tell a Braava from a vacuum.
      family = connection.classifyFamily();
      this.log.warn(
        `Could not pre-fetch identity for ${blid} (${err}); using config fallbacks — classified as "${family}" from the config. ` +
          `Restart the plugin once the robot is online to detect all its clean modes.`,
      );
    }

    // Create the device with room definitions from config (empty array suppresses defaults).
    // Default to server mode ('server') — Apple Home / Google Home handle standalone RVC
    // better than bridged RVC. Users can set serverMode:false to fold it into the bridge.
    const serverMode = deviceConfig.serverMode ?? true;
    const roombaDevice = new RoombaDevice(
      connection,
      this.log,
      blid,
      deviceConfig.rooms,
      serverMode,
      deviceConfig.pmapId,
      deviceConfig.userPmapvId,
      deviceConfig.roomCleanDurationMinutes,
      deviceConfig.roomCleanSqft,
      family,
      deviceConfig.maps,
      cleanCapabilities,
      deviceConfig.iosAllRoomsWorkaround ?? true,
      deviceConfig.exposeRobotNetworkInfo ?? true,
      deviceConfig.overrideRobotNetworkInterfaces ?? false,
      deviceConfig.disableRootCustomizations ?? false,
      deviceConfig.useExtendedBasicInformation ?? false,
    );
    this.roombaDevices.set(blid, roombaDevice);
    roombaDevice.setRoomEstimates(this.cloudMaps.get(blid) ?? []);
    roombaDevice.setCleanOptions(deviceConfig);
    this.appliedRoomSignature.set(blid, this.roomSignature(deviceConfig));
    this.watchForMapChanges(blid, connection, roombaDevice);
    this.log.info(
      `[${deviceConfig.name ?? blid}] Exposing robot in ${serverMode ? 'server (standalone Matter device)' : 'bridged (under Matterbridge aggregator)'} mode`,
    );

    try {
      roombaDevice.applyIdentity(identityInfo, vendorName, deviceConfig.model);
      identityApplied = true;
    } catch (err) {
      this.log.warn(`applyIdentity failed: ${err}`);
    }
    void identityApplied;

    await this.registerDevice(roombaDevice.device);
    this.log.info(`Registered Roomba device: ${connection.getDeviceName()}`);

    // In server mode, matterbridge stamped its own version onto the root node. Overwrite
    // with the robot's real firmware now that the server is up.
    await roombaDevice.overrideRootNodeIdentity();

    // Set up reconnection handler + reachable flag tracking so the Matter
    // controller's "No Response" tile lights up when the robot drops off.
    connection.on('disconnected', () => {
      this.log.warn(`Roomba ${blid} disconnected, will attempt reconnection...`);
      roombaDevice.setReachable(false);
      this.scheduleReconnect(blid, deviceConfig);
    });

    // Discovery logging: region capture itself is ALWAYS on (the connection
    // accumulates discovered maps regardless — that's what "Save discovered
    // rooms to config" reads). The `discoverRooms` flag only gates the
    // per-mission log lines that help identify which region id belongs to
    // which room. Attach the listeners unconditionally and check the CURRENT
    // config value at event time, so flipping the flag in the frontend takes
    // effect immediately — no restart round-trip.
    const label = deviceConfig.name ?? blid;
    const discoverLoggingEnabled = (): boolean =>
      this.platformConfig.devices?.find((d) => d.blid === blid)?.discoverRooms ?? deviceConfig.discoverRooms ?? false;
    connection.on('roomsInMission', (mission: RoomsInMissionPayload) => {
      if (discoverLoggingEnabled()) this.logMission(label, mission);
    });
    connection.on('roomsDiscovered', (maps: DiscoveredMap[]) => {
      if (discoverLoggingEnabled()) this.logDiscoveredRooms(label, maps);
    });
    if (deviceConfig.discoverRooms) {
      this.log.info(
        `[${label}] Room discovery logging is ON. ` +
          `Clean rooms ONE AT A TIME from the iRobot app — each mission will be logged ` +
          `with its region id and timestamp so you can tell which room is which.`,
      );
    }
  }

  /** Log a single mission as it arrives so users can correlate id -> physical room. */
  private logMission(deviceLabel: string, mission: RoomsInMissionPayload): void {
    const ids = mission.regions.map((r) => `${r.regionId}${r.type !== 'rid' ? `(${r.type})` : ''}`).join(', ');
    const newSuffix = mission.newRegionIds.length > 0 ? ` (NEW: ${mission.newRegionIds.join(', ')})` : '';
    const ts = mission.time ? new Date(mission.time * 1000).toLocaleTimeString() : 'unknown';
    this.log.info(
      `[${deviceLabel}] Mission "${mission.command ?? 'start'}" at ${ts}: ` +
        `${mission.selectAll ? 'whole home' : `regions=[${ids}]`}${newSuffix}. ` +
        `(If you just cleaned a single room in the iRobot app, region ${ids} = that room.)`,
    );
  }

  /** Summarize the captured room catalog (discoverRooms logging). */
  private logDiscoveredRooms(deviceLabel: string, maps: DiscoveredMap[]): void {
    for (const map of maps) {
      const regions = map.regions
        .map((r) => `${r.regionId}${r.type !== 'rid' ? `(${r.type})` : ''}${r.seenAloneAt ? '*' : ''}`)
        .join(', ');
      this.log.info(
        `[${deviceLabel}] Captured ${map.regions.length} region(s) on map ${map.pmapId}: ${regions} ` +
          `(* = cleaned alone, so easy to identify). Use "Save rooms captured from cleans" to add them to the config.`,
      );
    }
  }

  override async onConfigure(): Promise<void> {
    this.log.info('Configuring Roomba devices...');

    // Mark devices active so state can be pushed to Matter attributes.
    // Connection may already have been established during onStart for identity pre-fetch;
    // if so, we just reuse it. Otherwise, attempt to (re)connect.
    for (const [blid, connection] of this.connections) {
      try {
        if (!connection.isConnected()) {
          await connection.connect();
        }
        const device = this.roombaDevices.get(blid);
        if (device) {
          device.markActive();
          device.initializeState();
          device.setReachable(true);
        }
        this.log.info(`Roomba ${blid} connected and configured`);
      } catch (err) {
        this.log.error(`Failed to connect to Roomba ${blid}: ${err}`);
        const config = this.platformConfig.devices?.find((d) => d.blid === blid);
        if (config) {
          this.scheduleReconnect(blid, config);
        }
      }
    }

    // Process one-shot action toggles that were already pending in the config
    // at startup. The frontend flags EVERY config save as "restart required",
    // so users routinely restart right after flipping a toggle — before
    // v1.7.2 the toggles were only handled on a live save (onConfigChanged),
    // and a pending `applyDiscoveredRooms: true` after a restart sat in the
    // config unprocessed forever, looking like the button "did nothing".
    await this.processOneShotActions('startup');
  }

  /**
   * Invoked by matterbridge when the user clicks Confirm in the config UI.
   * We use it to implement one-shot "action toggles": a boolean field in the
   * schema, when flipped true, triggers an action here and is then reset to
   * false and re-saved so it behaves like a push-button.
   */
  override async onConfigChanged(config: PlatformConfig): Promise<void> {
    this.log.debug('Config changed; checking for pending one-shot actions…');
    // matterbridge (>= 3.7) replaces `platform.config` with the new object
    // BEFORE invoking this hook, so `this.platformConfig` (a getter over
    // `this.config`) already views the fresh values. Guard for older cores
    // that invoke the hook without swapping the reference first.
    if (this.config !== config) {
      this.config = config;
    }
    await this.processOneShotActions('config save');
    await this.applyRoomEditsLive();
  }

  /** A button in the config editor was pressed. `formData` is the form as shown, saved or not. */
  override async onAction(action: string, _value?: string, _id?: string, formData?: PlatformConfig): Promise<void> {
    switch (action) {
      case 'testCloudLogin':
        // Test what is typed in, so a login can be checked before saving it.
        return this.runTestCloudLogin((formData as RoombaPlatformConfig | undefined)?.cloud);
      case 'refreshCloudRooms':
        return this.runRefreshCloudRooms();
      case 'applyDiscoveredRooms':
        return this.runApplyDiscoveredRooms();
      default:
        this.log.warn(`Unknown action "${action}"`);
    }
  }

  /**
   * Run any pending one-shot action toggles, then reset them to false and
   * re-save so they behave like push-buttons. Called from BOTH onConfigure
   * (toggles pending at startup, e.g. saved right before a restart) and
   * onConfigChanged (live frontend saves).
   */
  private async processOneShotActions(trigger: string): Promise<void> {
    const cfg = this.platformConfig;
    let dirty = false;
    if (cfg.testCloudLogin) {
      this.log.info(`Running one-shot action "testCloudLogin" (trigger: ${trigger})…`);
      await this.runTestCloudLogin();
      cfg.testCloudLogin = false;
      dirty = true;
    }
    if (cfg.applyDiscoveredRooms) {
      this.log.info(`Running one-shot action "applyDiscoveredRooms" (trigger: ${trigger})…`);
      await this.runApplyDiscoveredRooms();
      cfg.applyDiscoveredRooms = false;
      dirty = true;
    }
    if (cfg.refreshCloudRooms) {
      this.log.info(`Running one-shot action "refreshCloudRooms" (trigger: ${trigger})…`);
      cfg.refreshCloudRooms = false;
      dirty = true;
      await this.runRefreshCloudRooms();
    }
    if (dirty) {
      try {
        // Re-entrancy note: saveConfig round-trips through matterbridge's
        // saveConfigFromJson, which calls onConfigChanged again with this
        // same object — by then the toggles are false, so it's a no-op.
        this.saveConfig(cfg);
      } catch (err) {
        this.log.warn(`Failed to re-save config after action: ${err}`);
      }
    }
  }

  /** Hit the cloud API with the configured credentials and log what we find. */
  private async runTestCloudLogin(cloud = this.platformConfig.cloud): Promise<void> {
    if (!cloud?.email || !cloud?.password) {
      this.log.error('Test cloud login: no cloud.email/cloud.password set.');
      this.notifyUser('Roomba: enter your iRobot email and password first.', 'warning');
      return;
    }
    try {
      const robots = await getRoombaCloudCredentials({
        email: cloud.email,
        password: cloud.password,
        countryCode: cloud.countryCode,
      });
      if (robots.length === 0) {
        this.log.warn('Cloud login OK, but the account has no paired robots.');
        this.notifyUser('Roomba: login works, but this iRobot account has no robots.', 'warning');
        return;
      }
      this.log.info(`Cloud login OK. ${robots.length} robot(s) found:`);
      for (const r of robots) {
        this.log.info(`  - ${r.name}: blid=${r.blid} sku=${r.sku} softwareVer=${r.softwareVer}`);
      }
      this.notifyUser(`Roomba: login works. Found ${robots.map((r) => r.name).join(', ')}.`, 'success');
    } catch (err) {
      const reason = err instanceof RoombaCloudError ? `${err.kind}: ${err.message}` : `${err}`;
      this.log.error(`Cloud login failed (${reason})`);
      this.notifyUser(`Roomba: iRobot login failed. ${err instanceof Error ? err.message : reason}`, 'error');
    }
  }

  /**
   * Pull currently-accumulated room discoveries out of each connection's in-memory
   * cache, merge them into the device configs (preserving user-renamed rooms), and
   * persist via `saveConfig`. The user then only needs to rename the rooms they
   * care about — nothing else to edit.
   */
  /**
   * Push a snackbar message to the matterbridge frontend when the running
   * core supports it (>= 3.7.x). Falls back to log-only silently — the log
   * line is always emitted by the caller anyway. This is what makes the
   * one-shot actions feel like buttons: without it, "Save discovered rooms"
   * with nothing captured looked like it did nothing at all.
   */
  private notifyUser(message: string, severity: 'info' | 'success' | 'warning' | 'error' = 'info'): void {
    try {
      (this as unknown as { wssSendSnackbarMessage?: (msg: string, timeout?: number, severity?: string) => void })
        .wssSendSnackbarMessage?.(message, 10, severity);
    } catch {
      // Frontend not available (e.g. matterbridge < 3.7 or headless) — ignore.
    }
  }

  private async runRefreshCloudRooms(): Promise<void> {
    if (!this.ensureCloudClient()) {
      this.log.warn('Refresh rooms from iRobot cloud: set cloud.email / cloud.password first.');
      this.notifyUser('Roomba: add your iRobot account under "cloud" to read rooms from the iRobot app.', 'warning');
      return;
    }
    if (this.platformConfig.cloudRoomSync === false) {
      this.log.warn('Refresh rooms from iRobot cloud: cloudRoomSync is off.');
      this.notifyUser('Roomba: turn on "Sync rooms from the iRobot app" first.', 'warning');
      return;
    }
    if (this.connections.size === 0) {
      this.notifyUser('Roomba: no robots connected.', 'warning');
      return;
    }
    for (const blid of this.connections.keys()) {
      await this.resyncCloudRooms(blid, 'manual refresh', true);
    }
  }

  /**
   * Merge rooms captured locally (from missions started in the iRobot app or
   * on the robot) into the device configs, persist, and push them to Matter
   * live. For users without cloud credentials; with cloud sync on, the cloud
   * already provides every room with its real name.
   */
  private async runApplyDiscoveredRooms(): Promise<void> {
    const cfg = this.platformConfig;
    cfg.devices = cfg.devices ?? [];

    // Belt-and-braces: make sure every live connection has a persistent
    // config entry to write rooms into. Normally guaranteed since v1.7.2
    // (onStart persists auto-added robots), but configs written by older
    // versions can still be device-less here.
    for (const [blid, connection] of this.connections) {
      if (!cfg.devices.some((d) => d.blid === blid)) {
        this.log.info(
          `Apply discovered rooms: creating a config entry for auto-added robot ` +
            `"${connection.getDeviceName()}" (blid ${blid}).`,
        );
        const persisted = { ...connection.getDeviceConfig() };
        delete persisted._resolvedFromCloud;
        cfg.devices.push(persisted);
      }
    }

    if (cfg.devices.length === 0) {
      this.log.warn('Apply discovered rooms: no devices configured and no robots connected.');
      this.notifyUser('Roomba: no robots connected — nothing to save rooms for.', 'warning');
      return;
    }

    const changed: RoombaDeviceConfig[] = [];
    for (const deviceConfig of cfg.devices) {
      const connection = this.connections.get(deviceConfig.blid);
      if (!connection) continue;
      const label = deviceConfig.name ?? deviceConfig.blid;
      const discovered = connection.getDiscoveredMaps();
      if (discovered.length === 0) {
        this.log.warn(
          `[${label}] No rooms captured yet. Clean a room from the iRobot app (capture is automatic), ` +
            `wait a few seconds, then click this again. Cleaning rooms ONE AT A TIME makes them easy to name: ` +
            `each gets a placeholder like "Room 3 (cleaned alone Dec 19 14:02)".`,
        );
        this.notifyUser(`Roomba ${label}: no rooms captured yet — clean a room from the iRobot app first, then retry.`, 'warning');
        continue;
      }
      const result = mergeLocalCaptures(deviceConfig, discovered);
      this.assignRoomFields(deviceConfig, result);
      this.logSyncResult(label, 'Saved captured rooms', result);
      changed.push(deviceConfig);
    }

    if (changed.length === 0) return;
    try {
      this.saveConfig(cfg);
    } catch (err) {
      this.log.error(`Failed to save config: ${err}`);
      this.notifyUser('Roomba: saving discovered rooms failed — see the log.', 'error');
      return;
    }
    for (const entry of changed) {
      await this.applyRoomsLive(entry.blid, entry, 'captured rooms');
    }
    this.notifyUser('Roomba: rooms saved. Rename them in the plugin settings — changes apply as soon as you save.', 'success');
  }

  override async onShutdown(reason?: string): Promise<void> {
    this.log.info(`Shutting down Roomba plugin (reason: ${reason ?? 'unknown'})`);
    this.shuttingDown = true;

    // Clear all reconnect timers
    for (const blid of [...this.reconnectTimers.keys()]) this.clearReconnect(blid);
    this.reconnectAttempts.clear();

    // Disconnect all robots
    for (const [blid, connection] of this.connections) {
      this.log.info(`Disconnecting Roomba ${blid}`);
      connection.disconnect();
    }
    this.connections.clear();
    this.roombaDevices.clear();
  }

  private scheduleReconnect(blid: string, config: RoombaDeviceConfig): void {
    if (this.shuttingDown) return;
    // Don't schedule if already pending
    if (this.reconnectTimers.has(blid)) return;

    // Exponential backoff: 30s, 60s, 120s, 240s, capped at 600s
    const attempts = (this.reconnectAttempts.get(blid) ?? 0) + 1;
    this.reconnectAttempts.set(blid, attempts);
    const delayMs = Math.min(30_000 * 2 ** (attempts - 1), 600_000);
    this.log.info(`Scheduling reconnect #${attempts} for Roomba ${blid} in ${Math.round(delayMs / 1000)}s`);

    const attempt = async (): Promise<void> => {
      this.clearReconnect(blid);
      if (this.shuttingDown) return;
      this.log.info(`Attempting to reconnect to Roomba ${blid}...`);

      const connection = this.connections.get(blid);
      if (connection) {
        try {
          await this.findRobot(blid, connection);
          await connection.connect();
          const device = this.roombaDevices.get(blid);
          if (device) {
            // markActive is idempotent. Call it here too because onConfigure's initial
            // connect may have failed (robot offline during plugin restart), leaving
            // endpointActive=false. Without this, every updateMatterState after a
            // recovery reconnect is a silent no-op and Apple Home keeps showing the
            // stale initial values.
            device.markActive();
            device.initializeState();
            device.setReachable(true);
          }
          this.reconnectAttempts.delete(blid);
          this.log.info(`Reconnected to Roomba ${blid}`);
        } catch (err) {
          this.log.warn(`Reconnect failed for ${blid}: ${err}`);
          this.scheduleReconnect(blid, config);
        }
      }
    };
    this.reconnectTimers.set(blid, setTimeout(attempt, delayMs));
    if (delayMs > ONLINE_CHECK_MS) this.reconnectWhenBack(blid, attempt);
  }

  /**
   * Between the slow retries, check every minute whether the robot has come
   * back on the network and connect right away if so. Only a robot that was
   * gone counts: one that is reachable but refuses us is busy with another
   * connection, which it allows only one of, and is left to the slow retries.
   */
  private reconnectWhenBack(blid: string, attempt: () => Promise<void>): void {
    const connection = this.connections.get(blid);
    if (!connection) return;
    let wasGone = false;
    const check = setInterval(async () => {
      const moved = await this.findRobot(blid, connection);
      const online = moved || (await isPortOpen(connection.getAddress(), ROBOT_PORT, 3_000));
      if (this.onlineChecks.get(blid) !== check) return;
      if (online && (wasGone || moved)) {
        this.log.info(`Roomba ${blid} is back on the network`);
        await attempt();
      }
      wasGone = !online;
    }, ONLINE_CHECK_MS);
    this.onlineChecks.set(blid, check);
  }

  /** Ask the network where the robot is now. Returns true if it has moved. */
  private async findRobot(blid: string, connection: RoombaConnection): Promise<boolean> {
    try {
      const robot = (await discoverRoombas(2_000, this.log)).byBlid.get(blid);
      if (!robot || robot.ipAddress === connection.getAddress()) return false;
      this.log.info(`Roomba ${blid} has moved from ${connection.getAddress()} to ${robot.ipAddress}`);
      connection.setAddress(robot.ipAddress);
      const entry = this.platformConfig.devices?.find((d) => d.blid === blid);
      if (entry) entry.ipAddress = robot.ipAddress;
      return true;
    } catch (err) {
      this.log.debug(`Discovery while reconnecting failed: ${err}`);
      return false;
    }
  }

  private clearReconnect(blid: string): void {
    clearTimeout(this.reconnectTimers.get(blid));
    this.reconnectTimers.delete(blid);
    clearInterval(this.onlineChecks.get(blid));
    this.onlineChecks.delete(blid);
  }
}

