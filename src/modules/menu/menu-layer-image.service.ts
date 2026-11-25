import { Injectable, NotFoundException } from '@nestjs/common';

import { removeCheckedImage, saveCheckedImage } from './menu-checked-image';
import { MenuModifiersService } from './menu-modifiers.service';
import { MenuRepository } from './menu.repository';
import type { ModifierGroupView, UploadedImage } from './menu.types';

export const MAX_LAYER_IMAGE_SIZE = 2 * 1024 * 1024;

const LAYER_FOLDER = 'menu/modifier-layers';

/*
 * Builder items: the picture of an option layer (transparent PNG /
 * WEBP up to 2 MB). Both calls answer with the whole modifier group.
 */
@Injectable()
export class MenuLayerImageService {
  constructor(
    private readonly repository: MenuRepository,
    private readonly modifiers: MenuModifiersService,
  ) {}

  async set(
    optionId: string,
    file: UploadedImage | undefined,
  ): Promise<ModifierGroupView> {
    const groupId = await this.groupOf(optionId);
    const saved = await saveCheckedImage(file, {
      folder: LAYER_FOLDER,
      maxBytes: MAX_LAYER_IMAGE_SIZE,
      allowed: ['png', 'webp'],
    });
    const old = await this.repository.findOptionLayerPath(optionId);

    try {
      await this.repository.updateOption(optionId, {
        layer_image_path: saved,
      });
    } catch (error) {
      await removeCheckedImage(saved);
      throw error;
    }

    await removeCheckedImage(old);

    return this.modifiers.get(groupId);
  }

  /*
   * Removing a layer image that is not there is not an error.
   */
  async remove(optionId: string): Promise<ModifierGroupView> {
    const groupId = await this.groupOf(optionId);
    const old = await this.repository.findOptionLayerPath(optionId);

    if (old) {
      await this.repository.updateOption(optionId, { layer_image_path: null });
      await removeCheckedImage(old);
    }

    return this.modifiers.get(groupId);
  }

  private async groupOf(optionId: string): Promise<string> {
    const option = await this.repository.findOption(optionId);

    if (!option) {
      throw new NotFoundException({
        code: 'MODIFIER_OPTION_NOT_FOUND',
        message: 'Modifier option was not found.',
      });
    }

    return option.modifier_group_id;
  }
}
