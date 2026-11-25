import type { ExporterDef } from '../export.types';

import { DATA_ENTITY_EXPORTERS } from '../../data-io/entity-engine.service';

import { ACCOUNTING_EXPORTERS } from './accounting.exporters';
import { INVENTORY_EXPORTERS } from './inventory.exporters';
import { OPERATIONS_EXPORTERS } from './operations.exporters';
import { PURCHASING_EXPORTERS } from './purchasing.exporters';
import { T1_EXPORTERS } from './t1.exporters';

export const EXPORTERS: ExporterDef[] = [
  ...INVENTORY_EXPORTERS,
  ...PURCHASING_EXPORTERS,
  ...OPERATIONS_EXPORTERS,
  ...ACCOUNTING_EXPORTERS,
  ...DATA_ENTITY_EXPORTERS,
  ...T1_EXPORTERS,
];
