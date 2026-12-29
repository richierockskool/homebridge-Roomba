import type {
  CharacteristicValue,
  PlatformAccessory,
  Service,
} from 'homebridge';

import type { RoombaPlatform } from './platform.js';

import {
  RoombaController,
  type RoombaState,
} from './roombaController.js';

/**
 * HomeKit representation of one Roomba.
 */
export class RoombaAccessory {

  private readonly controller: RoombaController;

  private readonly cleaningService: Service;
  private readonly roomServices =
    new Map<string, Service>();
  /**
 * HomeKit accessories representing individual
 * Smart Map rooms.
 */
  private readonly roomAccessories =
    new Map<string, PlatformAccessory>(); 
  private readonly dockService: Service;
  private readonly batteryService: Service;
  private roomCleaningConfirmed = false;
  private activeRoomId?: string;

  private connectionRetryTimer?: ReturnType<typeof setTimeout>;

  private connectionPromise?: Promise<void>;

  private shuttingDown = false;

  private readonly connectionRetryDelayMs = 30_000;
  private roomRetryTimer?: ReturnType<typeof setTimeout>;

  private roomRefreshInProgress = false;

  private roomRefreshAttempts = 0;

  private readonly roomRetryDelayMs = 30_000;

  private readonly maxUncachedRoomRefreshAttempts = 3;

  constructor(
  private readonly platform: RoombaPlatform,
  private readonly accessory: PlatformAccessory,
  private readonly robotBlid: string,
  private readonly robotName: string,
  ) {

    this.controller =
  new RoombaController(
    this.platform.log,
    this.platform.config,
    this.robotBlid,
  );

    /**
     * Accessory information
     */
    this.accessory
      .getService(
        this.platform.Service.AccessoryInformation,
      )!
      .setCharacteristic(
        this.platform.Characteristic.Manufacturer,
        'iRobot',
      )
      .setCharacteristic(
        this.platform.Characteristic.Model,
        'Roomba',
      )
      .setCharacteristic(
        this.platform.Characteristic.SerialNumber,
        'Not Connected',
      );

    /**
     * Cleaning switch
     */
    /**
 * Cleaning switch
 *
 * Standalone HomeKit accessory with its own name.
 */
    const cleaningAccessory =
  this.platform.getOrCreateControlAccessory(
    this.robotBlid,
    'cleaning',
    `${this.accessory.displayName} Cleaning`,
  );

    this.cleaningService =
  cleaningAccessory.getService(
    this.platform.Service.Switch,
  ) ||
  cleaningAccessory.addService(
    this.platform.Service.Switch,
    `${this.accessory.displayName} Cleaning`,
    'roomba-cleaning',
  );

    this.cleaningService.setCharacteristic(
      this.platform.Characteristic.Name,
      `${this.accessory.displayName} Cleaning`,
    );
    cleaningAccessory
      .getService(this.platform.Service.AccessoryInformation)
      ?.setCharacteristic(
        this.platform.Characteristic.Name,
        `${this.robotName} Cleaning`,
      );

    this.cleaningService
      .getCharacteristic(
        this.platform.Characteristic.On,
      )
      .onSet(
        this.setCleaning.bind(this),
      )
      .onGet(
        this.getCleaning.bind(this),
      );

    this.platform.api.updatePlatformAccessories([
      cleaningAccessory,
    ]);
    /**
 * Return to Dock switch
 *
 * Standalone HomeKit accessory.
 */
    const dockAccessory =
  this.platform.getOrCreateControlAccessory(
    this.robotBlid,
    'dock',
    `${this.accessory.displayName} Return to Dock`,
  );
    dockAccessory
      .getService(this.platform.Service.AccessoryInformation)
      ?.setCharacteristic(
        this.platform.Characteristic.Name,
        `${this.robotName} Return to Dock`,
      );
    this.dockService =
  dockAccessory.getService(
    this.platform.Service.Switch,
  ) ||
  dockAccessory.addService(
    this.platform.Service.Switch,
    `${this.accessory.displayName} Return to Dock`,
    'roomba-dock',
  );

    this.dockService.setCharacteristic(
      this.platform.Characteristic.Name,
      `${this.accessory.displayName} Return to Dock`,
    );

    this.dockService
      .getCharacteristic(
        this.platform.Characteristic.On,
      )
      .onSet(
        this.setDock.bind(this),
      )
      .onGet(
        this.getDock.bind(this),
      );

    this.platform.api.updatePlatformAccessories([
      dockAccessory,
    ]);
    /**
 * Remove legacy Cleaning and Dock switches
 * from the original Roomba accessory.
 *
 * Their replacements are now standalone accessories.
 */
    for (const service of [...this.accessory.services]) {

      if (
        service.subtype === 'roomba-cleaning' ||
    service.subtype === 'roomba-dock'
      ) {
        this.accessory.removeService(service);
      }

    }

    this.platform.api.updatePlatformAccessories([
      this.accessory,
    ]);
    /**
 * Battery
 */
    this.batteryService =
  this.accessory.getService(
    this.platform.Service.Battery,
  ) ||
  this.accessory.addService(
    this.platform.Service.Battery,
    'Battery',
  );
    this.batteryService.setCharacteristic(
      this.platform.Characteristic.Name,
      'Battery',
    );

    // Battery characteristics must report unavailable
    // until live robot communication is ready.
    this.batteryService
      .getCharacteristic(
        this.platform.Characteristic.BatteryLevel,
      )
      .onGet(() => {

        this.ensureRobotReady();

        return this.controller.getState().batteryLevel;

      });

    this.batteryService
      .getCharacteristic(
        this.platform.Characteristic.StatusLowBattery,
      )
      .onGet(() => {

        this.ensureRobotReady();

        return this.controller.getState().batteryLevel <= 20
          ? this.platform.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW
          : this.platform.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL;

      });

    this.batteryService
      .getCharacteristic(
        this.platform.Characteristic.ChargingState,
      )
      .onGet(() => {

        this.ensureRobotReady();

        return this.controller.getState().isCharging
          ? this.platform.Characteristic.ChargingState.CHARGING
          : this.platform.Characteristic.ChargingState.NOT_CHARGING;

      });
    /**
     * Listen for all state updates from RoombaController.
     */
    this.controller.onStateChange(
      this.handleStateUpdate.bind(this),
    );

    this.platform.log.info(
      `Roomba accessory ready: ${this.accessory.displayName}`,
      `Robot ID: ${this.robotBlid}`,
    );
    void this.connectRobot();
  }

  /**
 * Establish the initial robot connection without
 * allowing overlapping connection attempts.
 */
  private async connectRobot(): Promise<void> {

    if (
      this.shuttingDown ||
    this.connectionPromise
    ) {
      return;
    }

    if (this.connectionRetryTimer) {
      clearTimeout(this.connectionRetryTimer);
      this.connectionRetryTimer = undefined;
    }

    const connection = this.performRobotConnection();

    this.connectionPromise = connection;

    try {

      await connection;

    } finally {

      if (this.connectionPromise === connection) {
        this.connectionPromise = undefined;
      }

    }
  }

  /**
 * Attempt connection and schedule recovery on failure.
 */
  private async performRobotConnection(): Promise<void> {

    try {

      await this.controller.connect();

      if (this.shuttingDown) {
        return;
      }

      this.configureRoomServices();

      this.scheduleRoomRefresh();

      this.platform.log.info(
        `${this.robotName}: Roomba connection established.`,
      );

    } catch (error) {

      if (this.shuttingDown) {
        return;
      }

      const message =
      error instanceof Error
        ? error.message
        : String(error);

      this.platform.log.error(
        `${this.robotName}: Roomba connection failed: ${message}`,
      );

      if (!this.connectionRetryTimer) {

        this.platform.log.warn(
          `${this.robotName}: Connection will retry in 30 seconds.`,
        );

        this.connectionRetryTimer = setTimeout(() => {

          this.connectionRetryTimer = undefined;

          void this.connectRobot();

        }, this.connectionRetryDelayMs);

      }

    }
  }

  /**
 * Determine whether this robot has existing
 * cached HomeKit room accessories.
 */
  private hasCachedRoomAccessories(): boolean {

    for (const accessory of this.platform.accessories.values()) {

      const control = accessory.context.roombaControl as
      | {
          robotBlid?: string;
          controlId?: string;
        }
      | undefined;

      if (
        control?.robotBlid === this.robotBlid &&
      control.controlId?.startsWith('room-')
      ) {
        return true;
      }

    }

    return false;
  }

  private scheduleRoomRefresh(): void {

    if (
      this.shuttingDown ||
    this.roomRetryTimer ||
    this.roomRefreshInProgress ||
    this.controller.getRooms().length > 0
    ) {
      return;
    }

    if (
      !this.hasCachedRoomAccessories() &&
    this.roomRefreshAttempts >=
      this.maxUncachedRoomRefreshAttempts
    ) {
      return;
    }

    this.platform.log.info(
      `${this.robotName}: Smart Map discovery will retry in 30 seconds.`,
    );

    this.roomRetryTimer = setTimeout(() => {

      this.roomRetryTimer = undefined;

      void this.retryRoomDiscovery();

    }, this.roomRetryDelayMs);
  }

  private async retryRoomDiscovery(): Promise<void> {

    if (
      this.shuttingDown ||
    this.roomRefreshInProgress
    ) {
      return;
    }

    if (!this.controller.isReady()) {

      this.scheduleRoomRefresh();

      return;
    }

    this.roomRefreshInProgress = true;
    this.roomRefreshAttempts++;

    try {

      await this.controller.refreshRooms();

      if (this.shuttingDown) {
        return;
      }

      if (this.controller.getRooms().length > 0) {

        this.configureRoomServices();

        this.platform.log.info(
          `${this.robotName}: Smart Map recovery completed.`,
        );

      }

    } catch (error) {

      if (!this.shuttingDown) {

        const message =
        error instanceof Error
          ? error.message
          : String(error);

        this.platform.log.warn(
          `${this.robotName}: Smart Map refresh failed: ${message}`,
        );

      }

    } finally {

      this.roomRefreshInProgress = false;

      this.scheduleRoomRefresh();

    }
  }
  public async shutdown(): Promise<void> {

    if (this.shuttingDown) {
      return;
    }

    this.shuttingDown = true;

    if (this.roomRetryTimer) {
      clearTimeout(this.roomRetryTimer);
      this.roomRetryTimer = undefined;
    }

    if (this.connectionRetryTimer) {
      clearTimeout(this.connectionRetryTimer);
      this.connectionRetryTimer = undefined;
    }

    if (this.connectionPromise) {
      try {
        await this.connectionPromise;
      } catch {
      // Continue releasing the robot during shutdown.
      }
    }

    await this.controller.disconnect();
  }
  /**
   * Reject HomeKit requests while this robot's
   * communication is unavailable.
   */
  private ensureRobotReady(): void {

    if (
      this.shuttingDown ||
      !this.controller.isReady()
    ) {
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
  }

  /**
   * Cleaning switch changed from Apple Home.
   */
  private async setCleaning(
    value: CharacteristicValue,
  ) {

    this.ensureRobotReady();

    this.platform.log.info(
      `HomeKit Cleaning SET received: ${String(value)}`,
    );

    const requestedOn =
    value as boolean;

    if (requestedOn) {

      if (this.activeRoomId !== undefined) {

        this.platform.log.info(
          'Ignoring general START: targeted room cleaning is active.',
        );

        return;
      }

      this.platform.log.info(
        'HomeKit Cleaning requested ON.',
      );

      await this.controller.startCleaning();

    } else {

      // Do not interrupt a targeted room cleaning mission.
      if (this.activeRoomId !== undefined) {

        const activeRoomId = this.activeRoomId;

        this.platform.log.info(
          'Ignoring general STOP: targeted room cleaning is active.',
        );

        setImmediate(() => {
          if (
            this.activeRoomId === activeRoomId &&
            this.controller.getState().isCleaning
          ) {
            this.cleaningService.updateCharacteristic(
              this.platform.Characteristic.On,
              true,
            );
          }
        });

        return;
      }

      // No need to STOP a robot that is already idle.
      const state = this.controller.getState();

      if (!state.isCleaning) {

        this.platform.log.debug(
          'Ignoring general STOP: robot is already idle.',
        );

        return;
      }

      this.platform.log.info(
        'HomeKit Cleaning requested OFF.',
      );

      await this.controller.stopCleaning();
    }
  }

  /**
 * Kitchen/Dining switch changed from Apple Home.
 */
  
  private async getCleaning():
    Promise<CharacteristicValue> {

    this.ensureRobotReady();

    return this.controller
      .getState()
      .isCleaning;
  }

  /**
   * Return the current docking switch value
   * only while robot communication is available.
   */
  private getDock(): CharacteristicValue {

    this.ensureRobotReady();

    return this.dockService
      .getCharacteristic(
        this.platform.Characteristic.On,
      ).value ?? false;
  }
  /**
   * Return-to-dock switch.
   *
   * This is treated as a momentary command.
   * Once triggered it automatically returns OFF.
   */
  private async setDock(
    value: CharacteristicValue,
  ): Promise<void> {

    this.ensureRobotReady();

    const requestedOn = value as boolean;

    if (!requestedOn) {
      return;
    }

    // Already docked — keep the switch OFF.
    const state = this.controller.getState();

    if (state.isDocked || state.isCharging) {

      this.dockService.updateCharacteristic(
        this.platform.Characteristic.On,
        false,
      );

      return;
    }

    // Send the docking command.
    await this.controller.returnToDock();
  }

  /**
   * Push controller state into HomeKit.
   */
  /**
 * Create HomeKit switches for every named room
 * discovered from the active Roomba Smart Map.
 */
  private configureRoomServices(): void {

    const rooms = this.controller.getRooms();

    this.platform.log.info(
      `Configuring ${rooms.length} Roomba room service(s).`,
    );
    /**
 * An empty Smart Map response may indicate a temporary
 * iRobot API or connection problem.
 *
 * Preserve existing HomeKit accessories rather than
 * deleting rooms until a valid map is available.
 */
    if (rooms.length === 0) {

      this.platform.log.warn(
        'Roomba Smart Map returned no rooms. ' +
    'Preserving existing HomeKit room accessories.',
      );

      return;
    }

    const validRoomIds = new Set(
      rooms.map(room => room.id),
    );

    for (const room of rooms) {

      const roomAccessory =
  this.platform.getOrCreateControlAccessory(
    this.robotBlid,
    `room-${room.id}`,
    room.name,
  );

      roomAccessory
        .getService(this.platform.Service.AccessoryInformation)
        ?.setCharacteristic(
          this.platform.Characteristic.Name,
          room.name,
        );

      this.roomAccessories.set(
        room.id,
        roomAccessory,
      );

      // Give each room its own named HomeKit Switch accessory.
      const roomSwitch =
      roomAccessory.getService(
        this.platform.Service.Switch,
      ) ||
      roomAccessory.addService(
        this.platform.Service.Switch,
        room.name,
      );

      roomSwitch.setCharacteristic(
        this.platform.Characteristic.Name,
        room.name,
      );

      roomSwitch
        .getCharacteristic(
          this.platform.Characteristic.On,
        )
        .onSet(async (value: CharacteristicValue) => {
          await this.setRoomCleaning(
            room.id,
            room.name,
            value,
          );
        })
        .onGet(() => {
          this.ensureRobotReady();

          return this.activeRoomId === room.id;
        });

      // Track the NEW service for cleaning-state updates.
      this.roomServices.set(
        room.id,
        roomSwitch,
      );

      this.platform.api.updatePlatformAccessories([
        roomAccessory,
      ]);

      this.platform.log.info(
        `Roomba HomeKit room registered: ${room.name} [${room.id}]`,
      );
    }

    /**
   * Remove the original room Switch services from
   * the robot accessory.
   *
   * Cleaning, Return to Dock and Battery are preserved.
   */
    for (const service of [...this.accessory.services]) {

      if (
        service.UUID !== this.platform.Service.Switch.UUID ||
      !service.subtype?.startsWith('roomba-room-')
      ) {
        continue;
      }

      this.platform.log.info(
        `Removing original Roomba room switch: ${service.displayName}`,
      );

      this.accessory.removeService(service);
    }

    /**
   * Remove room accessories from the current in-memory
   * tracking maps if their rooms are no longer present.
   *
   * Note: Homebridge cache unregistration of obsolete
   * standalone room accessories will be handled separately.
   */
    for (const roomId of [...this.roomAccessories.keys()]) {

      if (validRoomIds.has(roomId)) {
        continue;
      }

      this.roomAccessories.delete(roomId);
      this.roomServices.delete(roomId);
    }
    /**
 * Remove standalone room accessories that are
 * no longer present in the current Smart Map.
 *
 * Only affects this robot's obsolete rooms.
 */
    this.platform.removeObsoleteRoomAccessories(
      this.robotBlid,
      validRoomIds,
    );
    // Save the updated original robot accessory.
    this.platform.api.updatePlatformAccessories([
      this.accessory,
    ]);

    this.platform.log.info(
      'Roomba Smart Map room accessories saved to Homebridge.',
    );
  }
  

  /**
 * Generic mapped-room switch handler.
 */
  /**
 * Generic mapped-room switch handler.
 *
 * HomeKit can occasionally deliver duplicate SET events.
 * activeRoomId makes room commands idempotent so one tap
 * results in only one robot command.
 */
  private async setRoomCleaning(
    roomId: string,
    roomName: string,
    value: CharacteristicValue,
  ): Promise<void> {

    this.ensureRobotReady();

    const requestedOn =
      value as boolean;

    this.platform.log.info(
      `HomeKit room SET received: ${roomName} [${roomId}] = ${String(requestedOn)}`,
    );

    if (requestedOn) {

      /**
     * Ignore duplicate ON events for the room
     * we already started.
     */
      if (this.activeRoomId === roomId) {

        this.platform.log.debug(
          `Ignoring duplicate HomeKit room ON: ${roomName} [${roomId}]`,
        );

        return;
      }

      /**
     * Record this BEFORE awaiting the MQTT command.
     * That blocks duplicate async SET callbacks immediately.
     */
      this.activeRoomId =
  roomId;

      this.roomCleaningConfirmed = false;

      try {

        await this.controller.startRoomCleaning(
          roomId,
        );

      } catch (error) {

        this.activeRoomId =
    undefined;

        this.roomCleaningConfirmed = false;

        throw error;
      }

      return;
    }

    /**
   * Ignore duplicate OFF events and OFF updates
   * generated when we synchronize HomeKit state.
   */
    if (this.activeRoomId !== roomId) {

      this.platform.log.debug(
        `Ignoring duplicate HomeKit room OFF: ${roomName} [${roomId}]`,
      );

      return;
    }

    this.platform.log.debug(
      `Room switch OFF ignored: ${roomName} [${roomId}]`,
    );

    setImmediate(() => {
      if (this.activeRoomId === roomId) {
        this.roomServices.get(roomId)?.updateCharacteristic(
          this.platform.Characteristic.On,
          true,
        );
      }
    });

    return;
  }
  private handleStateUpdate(
    state: RoombaState,
  ) {
    // Automatically reset Return to Dock
  // when the robot reaches its dock.
    if (state.isDocked || state.isCharging) {

      this.dockService.updateCharacteristic(
        this.platform.Characteristic.On,
        false,
      );
    }

    this.cleaningService.updateCharacteristic(
      this.platform.Characteristic.On,
      state.isCleaning,
    );
    /**
     * Remember that the targeted room mission has
     * entered an active cleaning state.
     *
     * Preserve this confirmation through intermediate
     * phases, including automatic bin emptying.
     */
    if (
      this.activeRoomId !== undefined &&
      state.isCleaning
    ) {
      this.roomCleaningConfirmed = true;
    }

    /**
     * Reset room switches only after a confirmed
     * cleaning mission has stopped and reached its dock.
     */
    if (
      this.activeRoomId !== undefined &&
      this.roomCleaningConfirmed &&
      !state.isCleaning &&
      (state.isDocked || state.isCharging)
    ) {
      // Clear mission tracking before updating HomeKit.
      this.activeRoomId = undefined;
      this.roomCleaningConfirmed = false;

      for (const service of this.roomServices.values()) {
        service.updateCharacteristic(
          this.platform.Characteristic.On,
          false,
        );
      }

      this.platform.log.info(
        'Roomba room cleaning completed; room switches reset to OFF.',
      );
    }

    this.batteryService.updateCharacteristic(
      this.platform.Characteristic.BatteryLevel,
      state.batteryLevel,
    );

    this.batteryService.updateCharacteristic(
      this.platform.Characteristic.StatusLowBattery,
      state.batteryLevel <= 20
        ? this.platform.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW
        : this.platform.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL,
    );

    this.batteryService.updateCharacteristic(
      this.platform.Characteristic.ChargingState,
      state.isCharging
        ? this.platform.Characteristic.ChargingState.CHARGING
        : this.platform.Characteristic.ChargingState.NOT_CHARGING,
    );

    this.platform.log.debug(
      'Roomba state:',
      `cleaning=${state.isCleaning}`,
      `docked=${state.isDocked}`,
      `charging=${state.isCharging}`,
      `battery=${state.batteryLevel}%`,
    );
  }
}