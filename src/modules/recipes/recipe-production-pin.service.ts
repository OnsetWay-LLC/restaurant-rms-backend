import {
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { PinService } from '../pos/common/pin.service';

import { RecipeProductionOrdersRepository } from './recipe-production-orders.repository';

/* same rule as the POS PIN sign-in: 5 wrong PINs lock the user for 5 minutes */
const MAX_FAILURES = 5;
const LOCK_MINUTES = 5;
const PIN_FORMAT = /^\d{4,8}$/;

export interface PinConfirmation {
  order_id: string;
  branch_id: string | null;
  /* the cook who picked */
  picked_by: string;
  pin: string;
  /* the signed-in user (shared device) */
  actor_id: string;
}

/*
 * Q2 - BR-PRD-12: the worker who really picked a line confirms it with
 * their own PIN (the POS employee PIN: sec_users.pin_hash, Argon2id, set
 * through POST /pos/auth/pin). A wrong PIN is logged in prd_pin_attempts;
 * 5 wrong PINs lock that user's confirmations for 5 minutes.
 */
@Injectable()
export class RecipeProductionPinService {
  constructor(
    private readonly repository: RecipeProductionOrdersRepository,
    private readonly pins: PinService,
  ) {}

  async confirm(input: PinConfirmation): Promise<void> {
    const db = this.repository.knex;
    const user = await this.repository.findPinUser(db, input.picked_by);

    if (!user) {
      throw new UnprocessableEntityException({
        code: 'PICKED_BY_NOT_FOUND',
        message: 'The user who picked this line was not found.',
      });
    }

    if (user.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'PICKED_BY_INACTIVE',
        message: 'The user who picked this line is not active.',
      });
    }

    if (!user.pin_hash) {
      throw new UnprocessableEntityException({
        code: 'PICKED_BY_NO_PIN',
        message:
          'This user has no PIN yet. Set one (POS PIN management) before confirming picks.',
        user_id: user.id,
      });
    }

    if (input.branch_id) {
      const candidates = await this.pins.candidatesForBranch(
        input.branch_id,
        user.id,
        db,
      );

      if (candidates.length === 0) {
        throw new UnprocessableEntityException({
          code: 'PICKED_BY_NOT_IN_BRANCH',
          message: 'This user does not work in the branch of the order.',
          user_id: user.id,
        });
      }
    }

    if (!PIN_FORMAT.test(input.pin)) {
      throw new UnprocessableEntityException({
        code: 'PIN_INVALID_FORMAT',
        message: 'The PIN is 4 to 8 digits.',
      });
    }

    const failures = await this.repository.recentPinFailures(
      db,
      user.id,
      LOCK_MINUTES,
      MAX_FAILURES,
    );

    if (failures.length >= MAX_FAILURES) {
      const until = new Date(failures[0].getTime() + LOCK_MINUTES * 60 * 1000);

      if (until.getTime() > Date.now()) {
        throw new HttpException(
          {
            statusCode: HttpStatus.LOCKED,
            code: 'PIN_LOCKED',
            message: 'Too many wrong PINs. Try again later.',
            locked_until: until.toISOString(),
            retry_after_seconds: Math.ceil(
              (until.getTime() - Date.now()) / 1000,
            ),
          },
          HttpStatus.LOCKED,
        );
      }
    }

    const ok = await this.pins.verify(user.pin_hash, input.pin);

    await this.repository.recordPinAttempt(db, {
      user_id: user.id,
      order_id: input.order_id,
      success: ok,
      reason: ok ? null : 'invalid_pin',
      created_by: input.actor_id,
    });

    if (!ok) {
      throw new UnauthorizedException({
        code: 'INVALID_PIN',
        message: 'The PIN is not correct.',
        attempts_left: Math.max(0, MAX_FAILURES - failures.length - 1),
      });
    }
  }

  /* a manager clears the wrong-PIN lock of a user */
  async unlock(userId: string): Promise<{ user_id: string; cleared: number }> {
    const cleared = await this.repository.clearPinFailures(
      this.repository.knex,
      userId,
    );

    return { user_id: userId, cleared };
  }
}
