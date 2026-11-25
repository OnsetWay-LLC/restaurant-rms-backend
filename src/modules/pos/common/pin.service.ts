import { Injectable } from '@nestjs/common';
import * as argon2 from 'argon2';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

export interface PinCandidate {
  id: string;
  full_name: string;
  pin_hash: string;
}

/*
 * PIN hashing (Argon2id, OWASP-minimum cost so a branch with a few dozen
 * PIN users can still be searched inside the 2-second sign-in budget) and
 * the "who can sign in on this branch" lookup.
 */
@Injectable()
export class PinService {
  constructor(private readonly databaseService: DatabaseService) {}

  hash(pin: string): Promise<string> {
    return argon2.hash(pin, {
      type: argon2.argon2id,
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
    });
  }

  async verify(pinHash: string, pin: string): Promise<boolean> {
    try {
      return await argon2.verify(pinHash, pin);
    } catch {
      return false;
    }
  }

  /*
   * Active users that have a PIN and an active assignment on the branch
   * (their own branch assignment or a restaurant-wide one).
   */
  async candidatesForBranch(
    branchId: string,
    userId: string | null,
    db?: Knex | Knex.Transaction,
  ): Promise<PinCandidate[]> {
    const connection = db ?? this.databaseService.getConnection();

    const result = await connection.raw<{ rows: PinCandidate[] }>(
      `
      SELECT u.id, u.full_name, u.pin_hash
      FROM app.sec_users u
      WHERE u.pin_hash IS NOT NULL
        AND u.status = 'active'
        AND (?::uuid IS NULL OR u.id = ?::uuid)
        AND EXISTS (
          SELECT 1 FROM app.sec_user_scope_assignments a
          WHERE a.user_id = u.id
            AND a.effective_from <= now()
            AND (a.effective_to IS NULL OR a.effective_to > now())
            AND (a.scope_type = 'tenant' OR a.branch_id = ?::uuid)
        )
      ORDER BY u.full_name
      `,
      [userId, userId, branchId],
    );

    return result.rows;
  }

  /*
   * Branches a user works in: their own assignments, or every branch when
   * they have a restaurant-wide assignment.
   */
  async branchesOfUser(
    userId: string,
    db?: Knex | Knex.Transaction,
  ): Promise<string[]> {
    const connection = db ?? this.databaseService.getConnection();

    const result = await connection.raw<{ rows: { branch_id: string }[] }>(
      `
      SELECT DISTINCT b.id AS branch_id
      FROM app.sec_user_scope_assignments a
      JOIN app.branches b ON (a.scope_type = 'tenant' OR b.id = a.branch_id)
      WHERE a.user_id = ?::uuid
        AND a.effective_from <= now()
        AND (a.effective_to IS NULL OR a.effective_to > now())
      `,
      [userId],
    );

    return result.rows.map((r) => r.branch_id);
  }

  /*
   * True when another user of any of these branches already uses the PIN.
   */
  async isUsedByOther(
    pin: string,
    userId: string,
    branchIds: string[],
    db?: Knex | Knex.Transaction,
  ): Promise<boolean> {
    const others = new Map<string, string>();

    for (const branchId of branchIds) {
      const candidates = await this.candidatesForBranch(branchId, null, db);

      for (const candidate of candidates) {
        if (candidate.id !== userId) {
          others.set(candidate.id, candidate.pin_hash);
        }
      }
    }

    for (const pinHash of others.values()) {
      if (await this.verify(pinHash, pin)) {
        return true;
      }
    }

    return false;
  }
}
