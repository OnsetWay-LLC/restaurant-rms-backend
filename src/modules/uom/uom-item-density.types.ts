export type UomDensitySource = 'manual' | 'lab_measured' | 'supplier_provided';

export interface UomItemDensity {
  id: string;

  item_id: string;

  density_value: string;

  mass_unit_id: string;
  volume_unit_id: string;

  source: UomDensitySource;

  effective_from: Date;
  effective_to: Date | null;

  created_at: Date;
  updated_at: Date | null;

  created_by: string | null;
  updated_by: string | null;
}

export interface CreateUomItemDensityRecord {
  item_id: string;

  density_value: number;

  mass_unit_id: string;
  volume_unit_id: string;

  source: UomDensitySource;

  effective_from?: Date;
  effective_to?: Date | null;
}

export interface UpdateUomItemDensityRecord {
  density_value?: number;

  mass_unit_id?: string;
  volume_unit_id?: string;

  source?: UomDensitySource;

  effective_to?: Date | null;

  updated_at?: Date;
}

export interface SetUomItemDensityResult {
  density: UomItemDensity;

  created_new_version: boolean;
}
