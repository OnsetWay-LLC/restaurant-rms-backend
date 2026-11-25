import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import { DrcAuthService } from './drc-auth.service';
import type { SocialLinkDto, SocialLoginDto } from './dto/drc-n8.dto';
import { APP, isUnique } from './drc.constants';
import { DRC_SOCIAL_PROVIDER } from './providers/drc-n8-providers';
import type {
  SocialIdentity,
  SocialLoginProvider,
  SocialProviderCode,
} from './providers/drc-n8-providers';

interface CustomerLite {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  is_blacklisted: boolean;
}

/*
 * N8_MISC / FR-DRC-002 - social login (Google / Apple / Facebook) behind
 * SocialLoginProvider. A social identity only ever signs in a customer that
 * already exists: it is linked (a) while signed in with the phone OTP, or
 * (b) automatically when the provider vouches for an email that belongs to
 * exactly one customer. A brand-new person registers through the phone OTP
 * (a verified phone is the account key of the restaurant CRM).
 */
@Injectable()
export class DrcSocialService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly auth: DrcAuthService,
    @Inject(DRC_SOCIAL_PROVIDER) private readonly social: SocialLoginProvider,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async login(dto: SocialLoginDto, ip: string) {
    this.auth.throttle(`social-ip:${ip}`, 20);

    const identity = await this.verified(dto.provider, dto.id_token);
    const linked = await this.db()('drc_social_identities')
      .withSchema(APP)
      .where({ provider: dto.provider, subject: identity.subject })
      .select<{ customer_id: string }[]>('customer_id')
      .first();
    let customerId = linked?.customer_id ?? null;

    if (!customerId && identity.email && identity.email_verified) {
      const matches = await this.db()('crm_customers')
        .withSchema(APP)
        .whereRaw('lower(email) = ?', [identity.email.toLowerCase()])
        .whereNull('anonymized_at')
        .whereNull('merged_into')
        .select<{ id: string }[]>('id')
        .limit(2);

      if (matches.length === 1) {
        customerId = matches[0].id;
        await this.link(customerId, dto.provider, identity);
      }
    }

    if (!customerId) {
      throw new UnprocessableEntityException({
        code: 'DRC_SOCIAL_LINK_REQUIRED',
        message:
          'No account is linked to this social identity. Sign in with your phone number once, then link it from your profile.',
      });
    }

    const customer = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .select<CustomerLite[]>('id', 'name', 'phone', 'email', 'is_blacklisted')
      .first();

    if (!customer) {
      throw new UnauthorizedException({
        code: 'DRC_SOCIAL_TOKEN_INVALID',
        message: 'The linked account no longer exists.',
      });
    }

    if (customer.is_blacklisted) {
      throw new ForbiddenException({
        code: 'DRC_CUSTOMER_BLOCKED',
        message:
          'This account cannot place online orders. Please contact the restaurant.',
      });
    }

    const tokens = await this.auth.createSession({
      kind: 'customer',
      customerId: customer.id,
      channel: dto.channel ?? 'web',
      deviceId: dto.device_id ?? null,
      ip,
    });

    return {
      ...tokens,
      kind: 'customer' as const,
      customer: {
        id: customer.id,
        name: customer.name,
        phone: customer.phone,
        email: customer.email,
      },
    };
  }

  async linkIdentity(customerId: string, dto: SocialLinkDto) {
    const identity = await this.verified(dto.provider, dto.id_token);

    await this.link(customerId, dto.provider, identity);

    return this.identities(customerId);
  }

  async unlink(customerId: string, provider: SocialProviderCode) {
    await this.db()('drc_social_identities')
      .withSchema(APP)
      .where({ customer_id: customerId, provider })
      .delete();

    return this.identities(customerId);
  }

  async identities(customerId: string) {
    return {
      items: await this.db()('drc_social_identities')
        .withSchema(APP)
        .where({ customer_id: customerId })
        .select<{ provider: string; email: string | null; created_at: Date }[]>(
          'provider',
          'email',
          'created_at',
        ),
    };
  }

  private async verified(
    provider: SocialProviderCode,
    token: string,
  ): Promise<SocialIdentity> {
    const identity = await this.social.verify(provider, token);

    if (!identity) {
      throw new UnauthorizedException({
        code: 'DRC_SOCIAL_TOKEN_INVALID',
        message: 'The social sign-in token is invalid or expired.',
      });
    }

    return identity;
  }

  private async link(
    customerId: string,
    provider: SocialProviderCode,
    identity: SocialIdentity,
  ): Promise<void> {
    try {
      await this.db()('drc_social_identities')
        .withSchema(APP)
        .insert({
          customer_id: customerId,
          provider,
          subject: identity.subject,
          email: identity.email,
        })
        .onConflict(['provider', 'subject'])
        .ignore();
    } catch (error) {
      if (isUnique(error)) {
        throw new ConflictException({
          code: 'DRC_SOCIAL_ALREADY_LINKED',
          message:
            'This customer already has a different identity of this provider.',
        });
      }

      throw error;
    }

    const owner = await this.db()('drc_social_identities')
      .withSchema(APP)
      .where({ provider, subject: identity.subject })
      .select<{ customer_id: string }[]>('customer_id')
      .first();

    if (owner && owner.customer_id !== customerId) {
      throw new ConflictException({
        code: 'DRC_SOCIAL_ALREADY_LINKED',
        message: 'This social identity is linked to another customer.',
      });
    }
  }
}
