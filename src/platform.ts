import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';

import { RoombaMatterAccessory } from './matterAccessory.js';
import { RoombaController } from './roombaController.js';
import { RoombaAccessory } from './platformAccessory.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import {
  V4Authentication,
} from './transports/v4Authentication.js';

/**
 * RoombaPlatform
 *
 * Main Homebridge platform for Roomba Pro.
 *
 * This class owns Homebridge accessory registration.
 * Robot communication will be owned separately by RoombaController.
 */
export class RoombaPlatform implements DynamicPlatformPlugin {

  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  public readonly accessories: Map<string, PlatformAccessory> = new Map();

  private readonly robotAccessories =
    new Map<string, RoombaAccessory>();

  private discoveryRetryTimer?: ReturnType<typeof setTimeout>;

  private discoveryInProgress = false;

  private shuttingDown = false;

  private readonly discoveryRetryDelayMs = 30_000;

  /**
 * Remove standalone Roomba control accessories
 * that are no longer present in the current Smart Map.
 */
  public removeObsoleteRoomAccessories(
    robotBlid: string,
    validRoomIds: Set<string>,
  ): void {

    for (const [uuid, accessory] of this.accessories) {

      const control = accessory.context.roombaControl as
      | {
          robotBlid?: string;
          controlId?: string;
        }
      | undefined;

      if (
        control?.robotBlid !== robotBlid ||
      !control.controlId?.startsWith('room-')
      ) {
        continue;
      }

      const roomId = control.controlId.slice('room-'.length);

      if (validRoomIds.has(roomId)) {
        continue;
      }

      this.log.info(
        `Removing obsolete Roomba room accessory: ${accessory.displayName}`,
      );

      this.api.unregisterPlatformAccessories(
        PLUGIN_NAME,
        PLATFORM_NAME,
        [accessory],
      );

      this.accessories.delete(uuid);
    }
  }

  /**
 * Register or restore a named HomeKit control accessory.
 *
 * Uses a deterministic UUID so the same control is restored
 * rather than duplicated after a Homebridge restart.
 */
  public getOrCreateControlAccessory(
    robotBlid: string,
    controlId: string,
    controlName: string,
  ): PlatformAccessory {

    const uuid = this.api.hap.uuid.generate(
      `homebridge-roomba-pro-control-${robotBlid}-${controlId}`,
    );

    let accessory = this.accessories.get(uuid);

    if (accessory) {
      this.log.info(
        `Restoring Roomba control: ${controlName}`,
      );

      accessory.displayName = controlName;

      return accessory;
    }

    accessory = new this.api.platformAccessory(
      controlName,
      uuid,
    );

    accessory.context.roombaControl = {
      robotBlid,
      controlId,
    };

    this.api.registerPlatformAccessories(
      PLUGIN_NAME,
      PLATFORM_NAME,
      [accessory],
    );

    this.accessories.set(uuid, accessory);

    this.log.info(
      `Registered Roomba control: ${controlName}`,
    );

    return accessory;
  }

  constructor(
    public readonly log: Logging,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    this.log.info('Roomba Pro platform initializing...');

    this.api.on('didFinishLaunching', () => {
      this.log.info('Homebridge finished launching.');

      void this.runDiscovery();
    });

    this.api.on('shutdown', () => {
      this.shuttingDown = true;

      if (this.discoveryRetryTimer) {
        clearTimeout(this.discoveryRetryTimer);
        this.discoveryRetryTimer = undefined;
      }

      for (const robotAccessory of this.robotAccessories.values()) {

        void robotAccessory.shutdown().catch(error => {

          this.log.error(
            `Roomba shutdown failed: ${String(error)}`,
          );

        });

      }
    });
  }
  /**
   * Called by Homebridge when restoring an accessory from cache.
   */
  configureAccessory(accessory: PlatformAccessory) {
    this.log.info(
      'Loading Roomba accessory from cache:',
      accessory.displayName,
    );

    // Cached accessories must report unavailable until
    // their live robot handlers have been installed.
    this.configureUnavailableAccessory(accessory);

    this.accessories.set(
      accessory.UUID,
      accessory,
    );
  }

  /**
   * Protect cached controls while authentication,
   * discovery and robot connection are pending.
   *
   * Live handlers replace these temporary handlers
   * when the corresponding robot becomes available.
   */
  private configureUnavailableAccessory(
    accessory: PlatformAccessory,
  ): void {

    const unavailable = (): never => {
      throw new this.api.hap.HapStatusError(
        this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    };

    for (const service of accessory.services) {

      if (service.UUID === this.Service.Switch.UUID) {

        service
          .getCharacteristic(this.Characteristic.On)
          .onGet(unavailable)
          .onSet(unavailable);

      }

      if (service.UUID === this.Service.Battery.UUID) {

        service
          .getCharacteristic(this.Characteristic.BatteryLevel)
          .onGet(unavailable);

        service
          .getCharacteristic(this.Characteristic.ChargingState)
          .onGet(unavailable);

        service
          .getCharacteristic(this.Characteristic.StatusLowBattery)
          .onGet(unavailable);

      }
    }
  }

  /**
   * Register or restore the primary Roomba accessory.
   *
   * For our first development stage we create one deterministic accessory.
   * Later this method will be replaced by real robot discovery.
   */
  /**
   * Discover and register each Roomba independently.
   */
  private async runDiscovery(): Promise<void> {

    if (
      this.shuttingDown ||
    this.discoveryInProgress
    ) {
      return;
    }

    if (this.discoveryRetryTimer) {
      clearTimeout(this.discoveryRetryTimer);
      this.discoveryRetryTimer = undefined;
    }

    this.discoveryInProgress = true;

    try {

      await this.discoverRoombas();

    } catch (error) {

      if (!this.shuttingDown) {

        const message =
        error instanceof Error
          ? error.message
          : String(error);

        this.log.error(
          `Roomba discovery failed: ${message}`,
        );

        this.scheduleDiscoveryRetry();
      }

    } finally {

      this.discoveryInProgress = false;

    }
  }

  private scheduleDiscoveryRetry(): void {

    if (
      this.shuttingDown ||
    this.discoveryRetryTimer
    ) {
      return;
    }

    this.log.warn(
      'Roomba discovery will retry in 30 seconds.',
    );

    this.discoveryRetryTimer = setTimeout(() => {

      this.discoveryRetryTimer = undefined;

      void this.runDiscovery();

    }, this.discoveryRetryDelayMs);
  }
  private async discoverRoombas(): Promise<void> {

    const email =
      typeof this.config.email === 'string'
        ? this.config.email.trim()
        : '';

    const password =
      typeof this.config.password === 'string'
        ? this.config.password
        : '';

    const countryCode =
      typeof this.config.countryCode === 'string'
        ? this.config.countryCode
        : 'CA';

    const authentication = new V4Authentication(
      this.log,
      {
        email,
        password,
        countryCode,
      },
    );

    const session = await authentication.authenticate();

    if (this.shuttingDown) {
      return;
    }
    

    this.log.info(
      'iRobot MQTT client ID obtained successfully.',
    );

    if (session.robots.length === 0) {
      throw new Error('No Roomba robots discovered.');
    }

    const enableMatter = this.config.enableMatter === true;
    const matterApi = (
      this.api as unknown as {
        matter?: {
          registerPlatformAccessories?: (
            pluginName: string,
            platformName: string,
            accessories: Record<string, unknown>[],
          ) => Promise<void>;
          publishExternalAccessories?: (
            pluginName: string,
            accessories: Record<string, unknown>[],
          ) => Promise<void>;
        };
      }
    ).matter;

    if (
      enableMatter &&
      (matterApi?.publishExternalAccessories || matterApi?.registerPlatformAccessories)
    ) {
      const matterAccessoriesToRegister: Record<string, unknown>[] = [];
      const matterInstances: RoombaMatterAccessory[] = [];

      for (const robot of session.robots) {
        const accessoryName = robot.name;
        this.log.info(`Roomba discovered for Matter: "${accessoryName}" (${robot.sku})`);

        const controller = new RoombaController(
          this.log,
          this.config,
          robot.blid,
        );

        await controller.connect();

        const matterAccessory = new RoombaMatterAccessory(
          this.api,
          this.log,
          controller,
          robot.blid,
          accessoryName,
          robot.sku,
        );

        matterAccessoriesToRegister.push(matterAccessory.toAccessory());
        matterInstances.push(matterAccessory);
      }

      if (matterAccessoriesToRegister.length > 0) {
        if (matterApi.publishExternalAccessories) {
          await matterApi.publishExternalAccessories(
            PLUGIN_NAME,
            matterAccessoriesToRegister,
          );
          this.log.info(
            `Published ${matterAccessoriesToRegister.length} Roomba Matter accessory(ies) as external.`,
          );
        } else if (matterApi.registerPlatformAccessories) {
          await matterApi.registerPlatformAccessories(
            PLUGIN_NAME,
            PLATFORM_NAME,
            matterAccessoriesToRegister,
          );
          this.log.info(
            `Registered ${matterAccessoriesToRegister.length} Roomba Matter accessory(ies).`,
          );
        }

        for (const instance of matterInstances) {
          instance.start();
        }
      }

      if (this.accessories.size > 0) {
        const staleHapAccessories = Array.from(this.accessories.values());
        this.api.unregisterPlatformAccessories(
          PLUGIN_NAME,
          PLATFORM_NAME,
          staleHapAccessories,
        );
        this.accessories.clear();
      }

      return;
    }

    for (const robot of session.robots) {

      if (this.shuttingDown) {
        return;
      }

      if (this.robotAccessories.has(robot.blid)) {
        continue;
      }

      const isLittleBob =
        robot.blid ===
        '20F7790E082EFE7D6485D55ADCCC0AE8';

      const uuid = isLittleBob
        ? this.api.hap.uuid.generate(
          'homebridge-roomba-pro-primary',
        )
        : this.api.hap.uuid.generate(
          `homebridge-roomba-pro-${robot.blid}`,
        );

      const accessoryName = robot.name;

      this.log.info(
        `Roomba discovered name: "${accessoryName}"`,
      );

      let accessory = this.accessories.get(uuid);

      if (accessory) {

        this.log.info(
          `Restoring Roomba: ${accessoryName} (${robot.sku})`,
        );
        accessory.displayName = accessoryName;

        accessory.context.device = {
          id: robot.blid,
          name: accessoryName,
          sku: robot.sku,
        };

        this.api.updatePlatformAccessories([
          accessory,
        ]);

      } else {

        this.log.info(
          `Adding Roomba: ${accessoryName} (${robot.sku})`,
        );

        accessory = new this.api.platformAccessory(
          accessoryName,
          uuid,
        );
        accessory.displayName = accessoryName;

        accessory.context.device = {
          id: robot.blid,
          name: accessoryName,
          sku: robot.sku,
        };

        this.api.registerPlatformAccessories(
          PLUGIN_NAME,
          PLATFORM_NAME,
          [accessory],
        );

        this.accessories.set(uuid, accessory);
      }

      const informationService =
        accessory.getService(
          this.Service.AccessoryInformation,
        );

      if (informationService) {
        informationService.setCharacteristic(
          this.Characteristic.Name,
          accessoryName,
        );
      }

      const robotAccessory = new RoombaAccessory(
        this,
        accessory,
        robot.blid,
        accessoryName,
      );

      this.robotAccessories.set(
        robot.blid,
        robotAccessory,
      );
    }
  }
}