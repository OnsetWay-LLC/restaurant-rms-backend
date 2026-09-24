import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface RoleSeed {
  code: string;
  name: string;
  description: string;
  requires_mfa: boolean;
}

interface PermissionSeed {
  code: string;
  name: string;
  owner_module: string;
  description: string;
}

interface IdCodeRow {
  id: string;
  code: string;
}

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    /*
     * =====================================================
     * 1. PREDEFINED SYSTEM ROLES
     * =====================================================
     */

    const roles: RoleSeed[] = [
      {
        code: 'OWNER',
        name: 'Owner',
        description: 'Tenant owner with restaurant-wide authority.',
        requires_mfa: true,
      },
      {
        code: 'BRANCH_MANAGER',
        name: 'Branch Manager',
        description: 'Manager responsible for assigned branch scope.',
        requires_mfa: false,
      },
      {
        code: 'CASHIER',
        name: 'Cashier',
        description: 'POS cashier role.',
        requires_mfa: false,
      },
      {
        code: 'WAITER',
        name: 'Waiter',
        description: 'Restaurant waiter role.',
        requires_mfa: false,
      },
      {
        code: 'KITCHEN',
        name: 'Kitchen',
        description: 'Kitchen operations role.',
        requires_mfa: false,
      },
      {
        code: 'STOREKEEPER',
        name: 'Storekeeper',
        description: 'Warehouse and inventory operations role.',
        requires_mfa: false,
      },
      {
        code: 'ACCOUNTANT',
        name: 'Accountant',
        description: 'Accounting and financial operations role.',
        requires_mfa: false,
      },
      {
        code: 'HR_MANAGER',
        name: 'HR Manager',
        description: 'Human resources management role.',
        requires_mfa: false,
      },
      {
        code: 'DRIVER',
        name: 'Driver',
        description: 'Delivery driver role.',
        requires_mfa: false,
      },
      {
        code: 'AUDITOR',
        name: 'Auditor',
        description: 'Read-only audit role.',
        requires_mfa: false,
      },
    ];

    for (const role of roles) {
      await trx<
        RoleSeed & {
          is_system_role: boolean;
          is_active: boolean;
        }
      >('sec_roles')
        .withSchema(APP_SCHEMA)
        .insert({
          ...role,
          is_system_role: true,
          is_active: true,
        })
        .onConflict('code')
        .merge({
          name: role.name,
          description: role.description,
          is_system_role: true,
          is_active: true,
          requires_mfa: role.requires_mfa,
        });
    }

    /*
     * =====================================================
     * 2. CORE SECURITY PERMISSION CATALOG
     * =====================================================
     */

    const permissions: PermissionSeed[] = [
      {
        code: 'sec.user.create',
        name: 'Create User',
        owner_module: 'SEC',
        description: 'Create a security user.',
      },
      {
        code: 'sec.user.update',
        name: 'Update User',
        owner_module: 'SEC',
        description: 'Update or deactivate a security user.',
      },
      {
        code: 'sec.role.create',
        name: 'Create Role',
        owner_module: 'SEC',
        description: 'Create a custom security role.',
      },
      {
        code: 'sec.role.update',
        name: 'Update Role',
        owner_module: 'SEC',
        description: 'Update a role and its permission package.',
      },
      {
        code: 'sec.permission.view',
        name: 'View Permission Catalog',
        owner_module: 'SEC',
        description: 'View the system permission catalog.',
      },
      {
        code: 'sec.scope.view',
        name: 'View Scope Assignments',
        owner_module: 'SEC',
        description: 'View user role scope assignments.',
      },
      {
        code: 'sec.scope.manage',
        name: 'Manage Scope Assignments',
        owner_module: 'SEC',
        description: 'Create and revoke user role scope assignments.',
      },
      {
        code: 'sec.session.view',
        name: 'View Sessions',
        owner_module: 'SEC',
        description: 'View active user sessions.',
      },
      {
        code: 'sec.session.revoke',
        name: 'Revoke Session',
        owner_module: 'SEC',
        description: 'Revoke an active user session.',
      },
      {
        code: 'sec.audit.view',
        name: 'View Audit Log',
        owner_module: 'SEC',
        description: 'View security audit events.',
      },
      {
        code: 'sec.field_permission.configure',
        name: 'Configure Field Permissions',
        owner_module: 'SEC',
        description: 'Configure field-level access policies.',
      },
      {
        code: 'sec.record_rule.configure',
        name: 'Configure Record Rules',
        owner_module: 'SEC',
        description: 'Configure record-level authorization rules.',
      },
      {
        code: 'sec.temporary_grant.approve',
        name: 'Approve Temporary Grant',
        owner_module: 'SEC',
        description: 'Create or revoke temporary authority grants.',
      },
      {
        code: 'sec.sod_rule.configure',
        name: 'Configure SoD Rules',
        owner_module: 'SEC',
        description: 'Configure segregation-of-duties rules.',
      },
      /*
       * =====================================================
       * APPLICATION ACCESS
       * =====================================================
       *
       * Application access remains part of the same RBAC
       * permission model.
       *
       * We intentionally do NOT create a separate
       * user_applications authorization system.
       */

      {
        code: 'app.restaurant.access',
        name: 'Access Restaurant Application',
        owner_module: 'APP',
        description: 'Access the Restaurant Management application.',
      },
      {
        code: 'app.pos.access',
        name: 'Access POS Application',
        owner_module: 'APP',
        description: 'Access the Point of Sale application.',
      },
      {
        code: 'app.kds.access',
        name: 'Access KDS Application',
        owner_module: 'APP',
        description: 'Access the Kitchen Display application.',
      },
      {
        code: 'org.restaurant.view',
        name: 'View Restaurant Profile',
        owner_module: 'ORG',
        description: 'View restaurant profile information.',
      },
      {
        code: 'org.restaurant.update',
        name: 'Update Restaurant Profile',
        owner_module: 'ORG',
        description: 'Update restaurant profile information.',
      },
      {
        code: 'org.branch.view',
        name: 'View Branches',
        owner_module: 'ORG',
        description: 'View branch information within the authorized scope.',
      },
      {
        code: 'org.branch.create',
        name: 'Create Branch',
        owner_module: 'ORG',
        description: 'Create a new restaurant branch.',
      },
      {
        code: 'org.branch.update',
        name: 'Update Branch',
        owner_module: 'ORG',
        description: 'Update branch information within the authorized scope.',
      },
      {
        code: 'inv.warehouse.view',
        name: 'View Warehouses',
        owner_module: 'INV',
        description: 'View warehouse information within the authorized scope.',
      },
      {
        code: 'inv.warehouse.create',
        name: 'Create Warehouse',
        owner_module: 'INV',
        description: 'Create a new warehouse.',
      },
      {
        code: 'inv.warehouse.update',
        name: 'Update Warehouse',
        owner_module: 'INV',
        description: 'Update warehouse information.',
      },
      {
        code: 'inv.warehouse.freeze',
        name: 'Freeze Warehouse',
        owner_module: 'INV',
        description: 'Freeze or unfreeze a warehouse.',
      },
    ];

    for (const permission of permissions) {
      await trx<
        PermissionSeed & {
          is_active: boolean;
        }
      >('sec_permissions')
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

    /*
     * =====================================================
     * 3. LOAD IDS
     * =====================================================
     */

    const roleRows = await trx<IdCodeRow>('sec_roles')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn(
        'code',
        roles.map((role) => role.code),
      );

    const permissionRows = await trx<IdCodeRow>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn(
        'code',
        permissions.map((permission) => permission.code),
      );

    const roleIds = new Map(roleRows.map((row) => [row.code, row.id]));

    const permissionIds = new Map(
      permissionRows.map((row) => [row.code, row.id]),
    );

    /*
     * =====================================================
     * 4. OWNER
     *
     * Owner gets the complete core SEC package.
     * Business-module permissions will be added as those
     * modules are implemented.
     * =====================================================
     */

    const ownerRoleId = roleIds.get('OWNER');

    if (!ownerRoleId) {
      throw new Error('OWNER role was not created');
    }

    const ownerGrants = permissions.map((permission) => {
      const permissionId = permissionIds.get(permission.code);

      if (!permissionId) {
        throw new Error(`Permission not found: ${permission.code}`);
      }

      return {
        role_id: ownerRoleId,
        permission_id: permissionId,
        effect: 'allow',
      };
    });

    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert(ownerGrants)
      .onConflict(['role_id', 'permission_id'])
      .merge({
        effect: 'allow',
      });

    /*
     * =====================================================
     * 5. AUDITOR
     *
     * Requirement: Auditor is read-only.
     * Only read/diagnostic permissions are granted here.
     * =====================================================
     */

    const auditorRoleId = roleIds.get('AUDITOR');

    if (!auditorRoleId) {
      throw new Error('AUDITOR role was not created');
    }

    const auditorPermissionCodes = [
      'sec.permission.view',
      'sec.scope.view',
      'sec.session.view',
      'sec.audit.view',
    ];

    const auditorGrants = auditorPermissionCodes.map((code) => {
      const permissionId = permissionIds.get(code);

      if (!permissionId) {
        throw new Error(`Permission not found: ${code}`);
      }

      return {
        role_id: auditorRoleId,
        permission_id: permissionId,
        effect: 'allow',
      };
    });
    /*
     * =====================================================
     * 6. BRANCH MANAGER
     *
     * Branch Manager operates only inside assigned branch
     * scope.
     *
     * Branch creation remains OWNER / tenant-level authority.
     * =====================================================
     */

    const branchManagerRoleId = roleIds.get('BRANCH_MANAGER');

    if (!branchManagerRoleId) {
      throw new Error('BRANCH_MANAGER role was not created');
    }

    const branchManagerPermissionCodes = [
      'app.restaurant.access',
      'org.branch.view',
      'org.branch.update',
    ];

    const branchManagerGrants = branchManagerPermissionCodes.map((code) => {
      const permissionId = permissionIds.get(code);

      if (!permissionId) {
        throw new Error(`Permission not found: ${code}`);
      }

      return {
        role_id: branchManagerRoleId,
        permission_id: permissionId,
        effect: 'allow',
      };
    });

    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert(branchManagerGrants)
      .onConflict(['role_id', 'permission_id'])
      .merge({
        effect: 'allow',
      });

    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert(branchManagerGrants)
      .onConflict(['role_id', 'permission_id'])
      .merge({
        effect: 'allow',
      });

    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert(auditorGrants)
      .onConflict(['role_id', 'permission_id'])
      .merge({
        effect: 'allow',
      });
    const storekeeperRoleId = roleIds.get('STOREKEEPER');

    if (!storekeeperRoleId) {
      throw new Error('STOREKEEPER role was not created');
    }

    const storekeeperPermissionCodes = [
      'app.restaurant.access',
      'inv.warehouse.view',
      'inv.warehouse.create',
      'inv.warehouse.update',
      'inv.warehouse.freeze',
    ];

    const storekeeperGrants = storekeeperPermissionCodes.map((code) => {
      const permissionId = permissionIds.get(code);

      if (!permissionId) {
        throw new Error(`Permission not found: ${code}`);
      }

      return {
        role_id: storekeeperRoleId,
        permission_id: permissionId,
        effect: 'allow',
      };
    });

    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert(storekeeperGrants)
      .onConflict(['role_id', 'permission_id'])
      .merge({
        effect: 'allow',
      });

    /*
     * =====================================================
     * 7. CASHIER
     *
     * Cashier enters the POS application.
     * Detailed POS permissions will be added with
     * the POS business module.
     * =====================================================
     */

    const cashierRoleId = roleIds.get('CASHIER');

    if (!cashierRoleId) {
      throw new Error('CASHIER role was not created');
    }

    const cashierAppPermissionId = permissionIds.get('app.pos.access');

    if (!cashierAppPermissionId) {
      throw new Error('Permission not found: app.pos.access');
    }

    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert({
        role_id: cashierRoleId,
        permission_id: cashierAppPermissionId,
        effect: 'allow',
      })
      .onConflict(['role_id', 'permission_id'])
      .merge({
        effect: 'allow',
      });

    /*
     * =====================================================
     * 8. KITCHEN
     *
     * Kitchen users enter the Kitchen Display application.
     * Detailed KDS permissions will be added with
     * the KDS business module.
     * =====================================================
     */

    const kitchenRoleId = roleIds.get('KITCHEN');

    if (!kitchenRoleId) {
      throw new Error('KITCHEN role was not created');
    }

    const kitchenAppPermissionId = permissionIds.get('app.kds.access');

    if (!kitchenAppPermissionId) {
      throw new Error('Permission not found: app.kds.access');
    }

    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert({
        role_id: kitchenRoleId,
        permission_id: kitchenAppPermissionId,
        effect: 'allow',
      })
      .onConflict(['role_id', 'permission_id'])
      .merge({
        effect: 'allow',
      });
  });
}
