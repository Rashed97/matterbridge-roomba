declare module 'dorita980' {
  import { EventEmitter } from 'events';

  interface RobotState {
    batPct?: number;
    bin?: {
      present: boolean;
      full: boolean;
    };
    cleanMissionStatus?: {
      cycle: string;
      phase: string;
      expireM: number;
      rechrgM: number;
      error: number;
      notReady: number;
      mssnM: number;
      /** Cumulative square feet cleaned in the current mission. Pauses when the robot recharges. */
      sqft?: number;
      /** What it is doing right now, as bits: 1 travelling, 2 vacuuming, 4 mopping, … */
      operatingMode?: number;
      /** Mission start time, Unix epoch seconds. */
      mssnStrtTm?: number;
      initiator: string;
      nMssn: number;
    };
    /**
     * Historical mission averages the robot keeps in flash. `aMssnM` is the user's
     * home-specific average whole-home mission length in minutes. Useful for
     * calibrating per-room progress estimates.
     */
    bbmssn?: {
      aMssnM?: number;
      nMssnC?: number;
      nMssnF?: number;
      nMssnOk?: number;
    };
    dock?: {
      known?: boolean;
      /** Dock status/fault code; see dockState.ts. */
      state?: number;
      /** What the dock can do. `evac`: empties the robot's bin. */
      cap?: { evac?: number };
    };
    name?: string;
    sku?: string;
    softwareVer?: string;
    hardwareVer?: string;
    bootloaderVer?: string;
    mobilityVer?: string;
    batteryType?: string;
    /**
     * Installed tool on swappable / combo models. Reports whether the dust bin
     * is physically present and its type. When the user swaps a bin-only Roomba
     * (j5/j6) over to a mop reservoir, `bin.present` flips to false and the mop
     * fields below populate.
     * - `bin.type`: "std" (standard bin), varies for combo/mop carriers
     */
    bin?: {
      present?: boolean;
      full?: boolean;
      type?: string;
    };
    /** Water tank level 0-100. Only populated when a mop/combo tool is installed. */
    tankLvl?: number;
    /** Combo-model mop readiness gate. */
    mopReady?: {
      tankPresent?: boolean;
      lidClosed?: boolean;
    };
    /**
     * Detected mop pad type on Combo / Braava models.
     * Values: "reusableDry", "reusableWet", "dispDry", "dispWet", "invalid", ...
     */
    detectedPad?: string;
    /** Off: the robot decides how often to go over an area. */
    noAutoPasses?: boolean;
    /** Cleans every room twice. */
    twoPass?: boolean;
    /** Braava: overlap between passes, in percent (67 standard, 85 deep, 25 extended). */
    rankOverlap?: number;
    /** Braava: how wet each kind of pad gets, 1 (light) to 3 (heavy). */
    padWetness?: {
      disposable?: number;
      reusable?: number;
    };
    /**
     * The robot's own IP-level network state. DHCP config + the BSSID of the
     * Wi-Fi access point it's associated with. Reported verbatim by every j/i/s
     * series firmware we've tested.
     */
    netinfo?: {
      dhcp?: boolean;
      /** IPv4 address as a uint32 (network byte order). */
      addr?: number;
      mask?: number;
      gw?: number;
      dns1?: number;
      dns2?: number;
      /** BSSID (AP MAC) colon-separated hex. */
      bssid?: string;
      sec?: number;
    };
    /** Current Wi-Fi config: the SSID the robot is joined to, plus security mode. */
    wlcfg?: {
      sec?: number;
      /** SSID the robot is currently associated with. */
      ssid?: string;
    };
    /** Wi-Fi signal / cloud-reachability snapshot. `wifi` is a 0-4-ish bar level. */
    wifistat?: {
      wifi?: number;
      uap?: boolean;
      cloud?: number;
    };
    /** Robot's own MAC address. Colon-separated hex. */
    mac?: string;
    /** ISO-2 country code the owner registered the robot in. */
    country?: string;
    lastCommand?: {
      command: string;
      initiator: string;
      time: number;
      ordered: number;
      pmap_id?: string;
      user_pmapv_id?: string;
      regions?: Array<{
        region_id: string;
        type: string;
        params?: Record<string, unknown>;
      }>;
      select_all?: boolean;
    };
    [key: string]: unknown;
  }

  interface LocalOptions {
    ciphers?: string;
  }

  class Local extends EventEmitter {
    constructor(
      blid: string,
      password: string,
      ipAddress: string,
      firmwareVersion?: number,
      options?: LocalOptions,
    );

    on(event: 'connect', listener: () => void): this;
    on(event: 'close', listener: () => void): this;
    on(event: 'offline', listener: () => void): this;
    on(event: 'state', listener: (state: RobotState) => void): this;
    on(event: string, listener: (...args: unknown[]) => void): this;

    clean(): Promise<void>;
    cleanRoom(args: {
      ordered: number;
      pmap_id: string;
      user_pmapv_id?: string;
      regions: Array<{ region_id: string; type: string; params?: Record<string, unknown> }>;
    }): Promise<void>;
    pause(): Promise<void>;
    resume(): Promise<void>;
    stop(): Promise<void>;
    dock(): Promise<void>;
    find(): Promise<void>;
    /** Start a "Training Run" mission — robot explores the floor to refine its map. */
    train(): Promise<void>;
    /** Trigger the AutoEmpty dock to evacuate the bin (CleanBase models only). */
    evac(): Promise<void>;

    /** The robot object is the MQTT client itself. */
    publish(topic: string, message: string, callback?: (err?: Error) => void): void;
    /** Write raw robot preferences (an MQTT `delta`). */
    setPreferences(prefs: Record<string, unknown>): Promise<void>;

    /** Carpet boost: auto-detect and ramp suction on carpet. */
    setCarpetBoostAuto(): Promise<void>;
    /** Carpet boost: always run at max suction (Performance preset). */
    setCarpetBoostPerformance(): Promise<void>;
    /** Carpet boost: always run at low suction (Eco preset, quietest). */
    setCarpetBoostEco(): Promise<void>;
    /** Cleaning passes: auto-decide (single pass, or two on dirt detection). */
    setCleaningPassesAuto(): Promise<void>;
    /** Cleaning passes: force single pass. */
    setCleaningPassesOne(): Promise<void>;
    /** Cleaning passes: force two passes over every area. */
    setCleaningPassesTwo(): Promise<void>;

    end(): void;

    getRobotState(fields: string[]): Promise<RobotState>;
    /**
     * Explicitly fetch the robot's Wi-Fi configuration (wlcfg + netinfo).
     * These fields aren't in the default state stream — dorita980 blocks
     * until the robot publishes them in response.
     */
    getWirelessConfig(): Promise<RobotState>;
    /**
     * Fetch live Wi-Fi status (wifistat + netinfo) — signal strength and
     * current association state.
     */
    getWirelessStatus(): Promise<RobotState>;
  }
}
