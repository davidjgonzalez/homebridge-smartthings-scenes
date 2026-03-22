import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import type { SmartThingsRoutinesPlatform } from './platform.js';
import { executeScene } from './smartthings.js';

const SWITCH_RESET_DELAY_MS = 2000;

export class RoutineAccessory {
  private service: Service;

  constructor(
    private readonly platform: SmartThingsRoutinesPlatform,
    private readonly accessory: PlatformAccessory,
  ) {
    const routine = accessory.context.routine as { name: string; sceneId: string };
    if (!routine?.sceneId) {
      throw new Error('Accessory missing routine context');
    }

    this.accessory
      .getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Samsung')
      .setCharacteristic(this.platform.Characteristic.Model, 'SmartThings Scene')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, routine.sceneId);

    this.service =
      this.accessory.getService(this.platform.Service.Switch) ||
      this.accessory.addService(this.platform.Service.Switch);

    this.service.setCharacteristic(this.platform.Characteristic.Name, routine.name);

    this.service
      .getCharacteristic(this.platform.Characteristic.On)
      .onSet(this.setOn.bind(this))
      .onGet(this.getOn.bind(this));
  }

  async setOn(value: CharacteristicValue): Promise<void> {
    const on = value as boolean;
    this.platform.log.debug('Set On ->', on);

    if (!on) {
      return;
    }

    const routine = this.accessory.context.routine as { name: string; sceneId: string };
    const accessToken = this.platform.getAccessToken();

    if (!accessToken) {
      this.platform.log.error('No access token available');
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }

    try {
      await executeScene(accessToken, routine.sceneId);
      this.platform.log.info('Executed scene:', routine.name);

      // Reset to OFF after delay so "turn on" can trigger again in automations
      setTimeout(() => {
        this.service.updateCharacteristic(this.platform.Characteristic.On, false);
      }, SWITCH_RESET_DELAY_MS);
    } catch (err) {
      this.platform.log.error('Failed to execute scene:', routine.name, err instanceof Error ? err.message : String(err));
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
  }

  async getOn(): Promise<CharacteristicValue> {
    return false;
  }
}
