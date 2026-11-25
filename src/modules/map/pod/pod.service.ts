import {
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { ReadStream } from 'node:fs';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { APP, MAP_OTP_SENDER, isUnique, maskPhone } from '../map.constants';
import type { PodKind, PodPolicy } from '../map.constants';
import type { DeliveryProofRow, UploadedMapFile } from '../map.types';
import { MapSettingsService } from '../settings/map-settings.service';

import type { IMapOtpSender } from './otp-sender';
import { removePodFile, resolvePodFile, savePodFile } from './pod-storage';

const MAX_OTP_ATTEMPTS = 5;

export interface CaptureInput {
  delivery_order_id: string;
  branch_id: string;
  kind: PodKind;
  driver_id?: string;
  recipient_name?: string;
  lat?: number;
  lng?: number;
}

export interface ProofView {
  id: string;
  delivery_order_id: string;
  branch_id: string;
  kind: PodKind;
  recipient_name: string | null;
  has_file: boolean;
  file_path_api: string | null;
  mime: string | null;
  size_bytes: number | null;
  lat: number | null;
  lng: number | null;
  captured_at: Date;
}

export interface PodStatus {
  delivery_order_id: string;
  branch_id: string;
  policy: PodPolicy;
  satisfied: boolean;
  evidence: PodKind[];
}

export interface OtpIssued {
  delivery_order_id: string;
  expires_at: Date;
  sent_to: string;
  /* only when MAP_EXPOSE_OTP=true (development / tests) */
  dev_code?: string;
}

interface OtpRow {
  delivery_order_id: string;
  branch_id: string;
  code_hash: string;
  phone_masked: string;
  expires_at: Date;
  attempts: number;
  verified_at: Date | null;
}

function view(row: DeliveryProofRow): ProofView {
  return {
    id: row.id,
    delivery_order_id: row.delivery_order_id,
    branch_id: row.branch_id,
    kind: row.kind,
    recipient_name: row.recipient_name,
    has_file: row.file_path !== null,
    file_path_api: row.file_path
      ? `/api/v1/map/delivery-proofs/file/${row.id}`
      : null,
    mime: row.mime,
    size_bytes: row.size_bytes,
    lat: row.lat === null ? null : Number(row.lat),
    lng: row.lng === null ? null : Number(row.lng),
    captured_at: row.captured_at,
  };
}

function hashOtp(orderId: string, code: string): string {
  return createHmac('sha256', orderId).update(code).digest('hex');
}

/*
 * FR-MAP-014 / BR-MAP-07 — proof of delivery: photo, signature or OTP, by the
 * branch policy. The delivery module calls assertProofSatisfied() before it
 * lets an order reach `delivered` (422 MAP_POD_REQUIRED).
 */
@Injectable()
export class PodService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: MapSettingsService,
    @Inject(MAP_OTP_SENDER) private readonly otpSender: IMapOtpSender,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ---------- policy ---------- */

  async getPolicy(branchId: string): Promise<PodPolicy> {
    const row = await this.db()('map_pod_policies')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<{ policy: PodPolicy }[]>('policy')
      .first();

    if (row) return row.policy;

    return (await this.settings.get()).pod_default_policy;
  }

  async setPolicy(
    branchId: string,
    policy: PodPolicy,
    userId: string,
    scope: DataScope,
  ): Promise<{ branch_id: string; policy: PodPolicy }> {
    assertBranchInScope(scope, branchId);

    const branch = await this.db()('branches')
      .withSchema(APP)
      .where({ id: branchId })
      .select<{ id: string }[]>('id')
      .first();

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    await this.db()('map_pod_policies')
      .withSchema(APP)
      .insert({ branch_id: branchId, policy, updated_by: userId })
      .onConflict('branch_id')
      .merge({ policy, updated_by: userId, updated_at: new Date() });

    return { branch_id: branchId, policy };
  }

  /* ---------- evidence ---------- */

  private async evidenceKinds(orderId: string): Promise<PodKind[]> {
    const rows = await this.db()('map_delivery_proofs')
      .withSchema(APP)
      .where({ delivery_order_id: orderId })
      .select<{ kind: PodKind }[]>('kind')
      .groupBy('kind');

    return rows.map((r) => r.kind);
  }

  async status(orderId: string, branchId: string): Promise<PodStatus> {
    const policy = await this.getPolicy(branchId);
    const evidence = await this.evidenceKinds(orderId);
    const satisfied =
      policy === 'none' ||
      (policy === 'any' ? evidence.length > 0 : evidence.includes(policy));

    return {
      delivery_order_id: orderId,
      branch_id: branchId,
      policy,
      satisfied,
      evidence,
    };
  }

  /* BR-MAP-07: for the delivery module, before `delivered` */
  async assertProofSatisfied(orderId: string, branchId: string): Promise<void> {
    const st = await this.status(orderId, branchId);

    if (!st.satisfied) {
      throw new UnprocessableEntityException({
        code: 'MAP_POD_REQUIRED',
        message: `Proof of delivery is required (policy: ${st.policy}).`,
      });
    }
  }

  async capture(
    input: CaptureInput,
    file: UploadedMapFile | undefined,
    idempotencyKey: string | undefined,
    userId: string,
    scope: DataScope,
  ): Promise<ProofView> {
    assertBranchInScope(scope, input.branch_id);

    if (input.kind === 'otp') {
      throw new UnprocessableEntityException({
        code: 'MAP_POD_USE_OTP_ENDPOINT',
        message: 'OTP proofs are created by the otp/verify endpoint.',
      });
    }

    if (idempotencyKey) {
      const dup = await this.db()('map_delivery_proofs')
        .withSchema(APP)
        .where({ idempotency_key: idempotencyKey })
        .select<DeliveryProofRow[]>('*')
        .first();

      if (dup) return view(dup);
    }

    if (!file) {
      throw new UnprocessableEntityException({
        code: 'MAP_POD_FILE_REQUIRED',
        message: 'The image file is required (multipart field "file").',
      });
    }

    const saved = await savePodFile(file);

    try {
      const [row] = await this.db()('map_delivery_proofs')
        .withSchema(APP)
        .insert({
          delivery_order_id: input.delivery_order_id,
          branch_id: input.branch_id,
          driver_id: input.driver_id ?? null,
          kind: input.kind,
          file_path: saved.path,
          file_name: saved.name,
          mime: saved.mime,
          size_bytes: saved.size,
          recipient_name: input.recipient_name ?? null,
          lat: input.lat ?? null,
          lng: input.lng ?? null,
          idempotency_key: idempotencyKey ?? null,
          created_by: userId,
        })
        .returning<DeliveryProofRow[]>('*');

      return view(row);
    } catch (error) {
      await removePodFile(saved.path);

      if (isUnique(error) && idempotencyKey) {
        const raced = await this.db()('map_delivery_proofs')
          .withSchema(APP)
          .where({ idempotency_key: idempotencyKey })
          .select<DeliveryProofRow[]>('*')
          .first();

        if (raced) return view(raced);
      }

      throw error;
    }
  }

  async list(orderId: string, scope: DataScope): Promise<ProofView[]> {
    const rows = await this.db()('map_delivery_proofs')
      .withSchema(APP)
      .where({ delivery_order_id: orderId })
      .orderBy('captured_at', 'asc')
      .select<DeliveryProofRow[]>('*');

    rows.forEach((r) => assertBranchInScope(scope, r.branch_id));

    return rows.map(view);
  }

  /* deliveryOrderId (optional): the proof must belong to that order */
  async openFile(
    proofId: string,
    scope: DataScope,
    deliveryOrderId?: string,
  ): Promise<{ stream: ReadStream; mime: string; name: string }> {
    const row = await this.db()('map_delivery_proofs')
      .withSchema(APP)
      .where({ id: proofId })
      .select<DeliveryProofRow[]>('*')
      .first();

    if (
      !row ||
      !row.file_path ||
      (deliveryOrderId && row.delivery_order_id !== deliveryOrderId)
    ) {
      throw new NotFoundException({
        code: 'MAP_POD_NOT_FOUND',
        message: 'Proof file was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    return {
      stream: createReadStream(resolvePodFile(row.file_path)),
      mime: row.mime ?? 'application/octet-stream',
      name: row.file_name ?? 'proof',
    };
  }

  /* ---------- OTP ---------- */

  async issueOtp(
    input: { delivery_order_id: string; branch_id: string; phone: string },
    scope: DataScope,
  ): Promise<OtpIssued> {
    assertBranchInScope(scope, input.branch_id);

    const s = await this.settings.get();
    const code = String(
      randomInt(10 ** (s.otp_length - 1), 10 ** s.otp_length),
    );
    const expires = new Date(Date.now() + s.otp_ttl_minutes * 60_000);
    const masked = maskPhone(input.phone);

    await this.db()('map_pod_otps')
      .withSchema(APP)
      .insert({
        delivery_order_id: input.delivery_order_id,
        branch_id: input.branch_id,
        code_hash: hashOtp(input.delivery_order_id, code),
        phone_masked: masked,
        expires_at: expires,
        attempts: 0,
        verified_at: null,
      })
      .onConflict('delivery_order_id')
      .merge({
        branch_id: input.branch_id,
        code_hash: hashOtp(input.delivery_order_id, code),
        phone_masked: masked,
        expires_at: expires,
        attempts: 0,
        verified_at: null,
        created_at: new Date(),
      });

    await this.otpSender.send({
      phone: input.phone,
      code,
      delivery_order_id: input.delivery_order_id,
    });

    return {
      delivery_order_id: input.delivery_order_id,
      expires_at: expires,
      sent_to: masked,
      ...(process.env.MAP_EXPOSE_OTP === 'true' ? { dev_code: code } : {}),
    };
  }

  async verifyOtp(
    input: { delivery_order_id: string; code: string; driver_id?: string },
    userId: string,
    scope: DataScope,
  ): Promise<ProofView> {
    const otp = await this.db()('map_pod_otps')
      .withSchema(APP)
      .where({ delivery_order_id: input.delivery_order_id })
      .select<OtpRow[]>('*')
      .first();

    if (!otp) {
      throw new NotFoundException({
        code: 'MAP_OTP_NOT_ISSUED',
        message: 'No OTP was issued for this delivery order.',
      });
    }

    assertBranchInScope(scope, otp.branch_id);

    if (otp.verified_at) {
      const existing = await this.db()('map_delivery_proofs')
        .withSchema(APP)
        .where({ delivery_order_id: input.delivery_order_id, kind: 'otp' })
        .select<DeliveryProofRow[]>('*')
        .first();

      if (existing) return view(existing);
    }

    if (otp.expires_at.getTime() <= Date.now()) {
      throw new UnprocessableEntityException({
        code: 'MAP_OTP_EXPIRED',
        message: 'The OTP has expired; issue a new one.',
      });
    }

    if (otp.attempts >= MAX_OTP_ATTEMPTS) {
      throw new UnprocessableEntityException({
        code: 'MAP_OTP_LOCKED',
        message: 'Too many wrong attempts; issue a new OTP.',
      });
    }

    const expected = Buffer.from(otp.code_hash, 'hex');
    const given = Buffer.from(
      hashOtp(input.delivery_order_id, input.code),
      'hex',
    );

    if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
      await this.db()('map_pod_otps')
        .withSchema(APP)
        .where({ delivery_order_id: input.delivery_order_id })
        .increment('attempts', 1);

      throw new UnprocessableEntityException({
        code: 'MAP_OTP_INVALID',
        message: 'The OTP is not correct.',
      });
    }

    await this.db()('map_pod_otps')
      .withSchema(APP)
      .where({ delivery_order_id: input.delivery_order_id })
      .update({ verified_at: new Date() });

    const [row] = await this.db()('map_delivery_proofs')
      .withSchema(APP)
      .insert({
        delivery_order_id: input.delivery_order_id,
        branch_id: otp.branch_id,
        driver_id: input.driver_id ?? null,
        kind: 'otp',
        created_by: userId,
      })
      .returning<DeliveryProofRow[]>('*');

    return view(row);
  }
}
