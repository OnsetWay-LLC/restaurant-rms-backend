import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface RoleRow {
  id: string;
  code: string;
}

interface PermissionRow {
  id: string;
  code: string;
}

/*
 * TRF — transfers by vouchers (SRS codes, plus trf.transfer_request.view
 * as a project addition for the read endpoints).
 * OWNER: all. BRANCH_MANAGER: everything except reverse / template
 * delete. STOREKEEPER: daily work (no approve / reject / recall /
 * close / write-off / reverse).
 */
const PERMISSIONS = [
  {
    code: 'trf.transfer_request.view',
    name: 'View Transfers',
    owner_module: 'TRF',
    description: 'View transfer requests, vouchers and reconciliation.',
  },
  {
    code: 'trf.transfer_request.create',
    name: 'Create Transfer Requests',
    owner_module: 'TRF',
    description: 'Create transfer requests (also from templates).',
  },
  {
    code: 'trf.transfer_request.update',
    name: 'Update Transfer Requests',
    owner_module: 'TRF',
    description: 'Edit draft transfer requests and their lines.',
  },
  {
    code: 'trf.transfer_request.submit',
    name: 'Submit Transfer Requests',
    owner_module: 'TRF',
    description: 'Submit a transfer request for approval.',
  },
  {
    code: 'trf.transfer_request.approve',
    name: 'Approve Transfer Requests',
    owner_module: 'TRF',
    description: 'Approve transfer requests.',
  },
  {
    code: 'trf.transfer_request.reject',
    name: 'Reject Transfer Requests',
    owner_module: 'TRF',
    description: 'Reject transfer requests back to draft.',
  },
  {
    code: 'trf.transfer_request.cancel',
    name: 'Cancel Transfer Requests',
    owner_module: 'TRF',
    description: 'Cancel transfer requests before goods issue.',
  },
  {
    code: 'trf.goods_issue.create',
    name: 'Issue Transfer Goods',
    owner_module: 'TRF',
    description: 'Post the goods issue voucher (stock to in transit).',
  },
  {
    code: 'trf.shipment.update',
    name: 'Update Shipment',
    owner_module: 'TRF',
    description: 'Record transport / tracking data.',
  },
  {
    code: 'trf.shipment.recall',
    name: 'Recall Shipment',
    owner_module: 'TRF',
    description: 'Bring a shipment back before it is received.',
  },
  {
    code: 'trf.goods_receipt.create',
    name: 'Receive Transfer Goods',
    owner_module: 'TRF',
    description: 'Post goods receipt vouchers (full / partial / reject).',
  },
  {
    code: 'trf.goods_receipt.finalize',
    name: 'Close Transfers',
    owner_module: 'TRF',
    description: 'Close a fully reconciled transfer.',
  },
  {
    code: 'trf.return_in_transit.create',
    name: 'Return Transfer Goods',
    owner_module: 'TRF',
    description: 'Return in-transit goods to the source.',
  },
  {
    code: 'trf.variance.classify',
    name: 'Classify Transfer Variances',
    owner_module: 'TRF',
    description: 'Write off classified in-transit differences.',
  },
  {
    code: 'trf.transfer.reverse',
    name: 'Reverse Transfers',
    owner_module: 'TRF',
    description: 'Reverse a closed transfer.',
  },
  {
    code: 'trf.in_transit_stock.view',
    name: 'View In-Transit Stock',
    owner_module: 'TRF',
    description: 'View goods in transit.',
  },
  {
    code: 'trf.batch_trace.view',
    name: 'Trace Batches',
    owner_module: 'TRF',
    description: 'Trace a batch across transfers.',
  },
  {
    code: 'trf.transfer_template.view',
    name: 'View Transfer Templates',
    owner_module: 'TRF',
    description: 'View transfer templates.',
  },
  {
    code: 'trf.transfer_template.create',
    name: 'Create Transfer Templates',
    owner_module: 'TRF',
    description: 'Create transfer templates.',
  },
  {
    code: 'trf.transfer_template.delete_soft',
    name: 'Delete Transfer Templates',
    owner_module: 'TRF',
    description: 'Deactivate transfer templates.',
  },
  {
    code: 'trf.control_tower.view',
    name: 'View Transfer Control Tower',
    owner_module: 'TRF',
    description: 'Monitor open transfers.',
  },
  {
    code: 'trf.performance_report.view',
    name: 'View Transfer KPIs',
    owner_module: 'TRF',
    description: 'View transfer performance indicators.',
  },
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: PERMISSIONS.map((permission) => permission.code),
  BRANCH_MANAGER: [
    'trf.transfer_request.view',
    'trf.transfer_request.create',
    'trf.transfer_request.update',
    'trf.transfer_request.submit',
    'trf.transfer_request.cancel',
    'trf.goods_issue.create',
    'trf.shipment.update',
    'trf.goods_receipt.create',
    'trf.return_in_transit.create',
    'trf.in_transit_stock.view',
    'trf.batch_trace.view',
    'trf.transfer_template.view',
    'trf.transfer_template.create',
    'trf.control_tower.view',
    'trf.transfer_request.approve',
    'trf.transfer_request.reject',
    'trf.shipment.recall',
    'trf.goods_receipt.finalize',
    'trf.variance.classify',
    'trf.performance_report.view',
  ],
  STOREKEEPER: [
    'trf.transfer_request.view',
    'trf.transfer_request.create',
    'trf.transfer_request.update',
    'trf.transfer_request.submit',
    'trf.transfer_request.cancel',
    'trf.goods_issue.create',
    'trf.shipment.update',
    'trf.goods_receipt.create',
    'trf.return_in_transit.create',
    'trf.in_transit_stock.view',
    'trf.batch_trace.view',
    'trf.transfer_template.view',
    'trf.transfer_template.create',
    'trf.control_tower.view',
  ],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const permission of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({
          ...permission,
          is_active: true,
        })
        .onConflict('code')
        .merge({
          name: permission.name,
          owner_module: permission.owner_module,
          description: permission.description,
          is_active: true,
        });
    }

    for (const [roleCode, permissionCodes] of Object.entries(ROLE_GRANTS)) {
      const role = await trx<RoleRow>('sec_roles')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .where({ code: roleCode })
        .first();

      if (!role) {
        throw new Error(`${roleCode} role was not found`);
      }

      const permissionRows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', permissionCodes);

      if (permissionRows.length !== permissionCodes.length) {
        throw new Error(`TRF permissions for ${roleCode} were not all found`);
      }

      await trx('sec_role_permissions')
        .withSchema(APP_SCHEMA)
        .insert(
          permissionRows.map((row) => ({
            role_id: role.id,
            permission_id: row.id,
            effect: 'allow',
          })),
        )
        .onConflict(['role_id', 'permission_id'])
        .merge({
          effect: 'allow',
        });
    }
  });
}
