import { execFile } from 'child_process';
import { createSign, randomBytes } from 'crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';

import { MOCK_PASS_TYPE_ID } from '../geo-pass-util';

import { buildZip, hexToRgb, rgbCss, sha1Hex, solidPng } from './pass-files';
import type { ZipEntry } from './pass-files';

const execFileAsync = promisify(execFile);

/* ------------------------------------------------------------------ */
/*  What a pass carries                                                 */
/* ------------------------------------------------------------------ */

/* the artwork the owner uploaded (PNG bytes); null = a generated brand colour block */
export interface PassImages {
  icon: Buffer | null;
  logo: Buffer | null;
  strip: Buffer | null;
}

export const NO_PASS_IMAGES: PassImages = {
  icon: null,
  logo: null,
  strip: null,
};

export interface PassInput {
  serial: string;
  /* used to build a stable Google class id per offer */
  class_key: string;
  org_name: string;
  description: string;
  title: string;
  body: string;
  /* shown as the QR / barcode and as the coupon code */
  code: string;
  /* back of the pass: terms and how to opt out */
  terms: string;
  branch_name: string;
  latitude: number;
  longitude: number;
  /* metres around the branch in which the phone may surface the pass */
  radius_m: number;
  valid_to: Date;
  brand_color: string;
  text_color: string;
  link_url: string | null;
  /* uploaded artwork for Apple (bytes) */
  images: PassImages;
  /* public https addresses of the same artwork, for the Google class */
  logo_url: string | null;
  hero_url: string | null;
  /* revoked: Apple "voided", Google state INACTIVE */
  voided: boolean;
  /* Apple pass update web service (needs https); both or neither */
  web_service_url: string | null;
  auth_token: string | null;
}

export type WalletMode = 'real' | 'mock';

export interface ApplePassResult {
  buffer: Buffer;
  signed: boolean;
}

/*
 * The Apple Wallet side. The pass carries the branch coordinates and the
 * relevance radius, so the PHONE itself shows the pass on the lock screen
 * near the restaurant: the server never learns the location.
 */
export interface ApplePassProvider {
  readonly mode: WalletMode;
  readonly passTypeId: string;
  build(input: PassInput): Promise<ApplePassResult>;
}

export interface GooglePassResult {
  url: string;
}

export interface GooglePassProvider {
  readonly mode: WalletMode;
  readonly issuerId: string;
  saveUrl(input: PassInput): Promise<GooglePassResult>;
}

/* ------------------------------------------------------------------ */
/*  Apple                                                               */
/* ------------------------------------------------------------------ */

function applePassJson(
  input: PassInput,
  passTypeId: string,
  teamId: string,
): Record<string, unknown> {
  return {
    formatVersion: 1,
    ...(input.web_service_url && input.auth_token
      ? {
          webServiceURL: input.web_service_url,
          authenticationToken: input.auth_token,
        }
      : {}),
    ...(input.voided ? { voided: true } : {}),
    passTypeIdentifier: passTypeId,
    teamIdentifier: teamId,
    serialNumber: input.serial,
    organizationName: input.org_name,
    description: input.description,
    logoText: input.org_name,
    foregroundColor: rgbCss(input.text_color),
    labelColor: rgbCss(input.text_color),
    backgroundColor: rgbCss(input.brand_color),
    expirationDate: input.valid_to.toISOString(),
    /* the phone decides when to show the pass: near any of these places */
    locations: [
      {
        latitude: input.latitude,
        longitude: input.longitude,
        relevantText: input.title,
      },
    ],
    maxDistance: input.radius_m,
    barcodes: [
      {
        format: 'PKBarcodeFormatQR',
        message: input.code,
        messageEncoding: 'iso-8859-1',
        altText: input.code,
      },
    ],
    coupon: {
      primaryFields: [
        { key: 'offer', label: input.branch_name, value: input.title },
      ],
      secondaryFields: [{ key: 'details', label: '', value: input.body }],
      auxiliaryFields: [{ key: 'code', label: 'CODE', value: input.code }],
      backFields: [
        { key: 'terms', label: 'Terms', value: input.terms },
        ...(input.link_url
          ? [{ key: 'link', label: 'Link', value: input.link_url }]
          : []),
      ],
    },
  };
}

function appleFiles(
  input: PassInput,
  passTypeId: string,
  teamId: string,
): { entries: ZipEntry[]; manifest: Buffer } {
  const rgb = hexToRgb(input.brand_color);
  const { icon, logo, strip } = input.images;
  const entries: ZipEntry[] = [
    {
      name: 'pass.json',
      data: Buffer.from(
        JSON.stringify(applePassJson(input, passTypeId, teamId)),
        'utf8',
      ),
    },
  ];

  /* uploaded art is used as is for every scale (iOS scales it); otherwise a brand colour block */
  if (icon) {
    entries.push(
      { name: 'icon.png', data: icon },
      { name: 'icon@2x.png', data: icon },
      { name: 'icon@3x.png', data: icon },
    );
  } else {
    entries.push(
      { name: 'icon.png', data: solidPng(29, 29, rgb) },
      { name: 'icon@2x.png', data: solidPng(58, 58, rgb) },
    );
  }

  if (logo) {
    entries.push(
      { name: 'logo.png', data: logo },
      { name: 'logo@2x.png', data: logo },
    );
  } else {
    entries.push(
      { name: 'logo.png', data: solidPng(160, 50, rgb) },
      { name: 'logo@2x.png', data: solidPng(320, 100, rgb) },
    );
  }

  if (strip) {
    entries.push(
      { name: 'strip.png', data: strip },
      { name: 'strip@2x.png', data: strip },
    );
  }

  const manifestObject: Record<string, string> = {};

  for (const entry of entries) manifestObject[entry.name] = sha1Hex(entry.data);

  return {
    entries,
    manifest: Buffer.from(JSON.stringify(manifestObject), 'utf8'),
  };
}

/* no certificate: a structurally complete but UNSIGNED pass (iOS will refuse it) */
export class MockApplePassProvider implements ApplePassProvider {
  readonly mode: WalletMode = 'mock';
  readonly passTypeId: string = MOCK_PASS_TYPE_ID;

  build(input: PassInput): Promise<ApplePassResult> {
    const { entries, manifest } = appleFiles(
      input,
      MOCK_PASS_TYPE_ID,
      'MOCKTEAM00',
    );

    return Promise.resolve({
      buffer: buildZip([...entries, { name: 'manifest.json', data: manifest }]),
      signed: false,
    });
  }
}

export interface AppleConfig {
  pass_type_id: string;
  team_id: string;
  /* PEM text */
  certificate_pem: string;
  private_key_pem: string;
  key_passphrase: string | null;
  wwdr_pem: string;
}

/*
 * Signs the manifest with the `openssl` binary (no npm package needed):
 *   openssl smime -binary -sign -signer cert.pem -inkey key.pem -certfile wwdr.pem
 * The key is written to a private temp folder for the call and removed at once.
 */
export class OpensslApplePassProvider implements ApplePassProvider {
  readonly mode: WalletMode = 'real';
  readonly passTypeId: string;

  constructor(private readonly config: AppleConfig) {
    this.passTypeId = config.pass_type_id;
  }

  async signManifest(manifest: Buffer): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'geo-pass-'));

    try {
      await chmod(dir, 0o700);
      await writeFile(join(dir, 'cert.pem'), this.config.certificate_pem, {
        mode: 0o600,
      });
      await writeFile(join(dir, 'key.pem'), this.config.private_key_pem, {
        mode: 0o600,
      });
      await writeFile(join(dir, 'wwdr.pem'), this.config.wwdr_pem, {
        mode: 0o600,
      });
      await writeFile(join(dir, 'manifest.json'), manifest, { mode: 0o600 });

      const args = [
        'smime',
        '-binary',
        '-sign',
        '-signer',
        join(dir, 'cert.pem'),
        '-inkey',
        join(dir, 'key.pem'),
        '-certfile',
        join(dir, 'wwdr.pem'),
        '-in',
        join(dir, 'manifest.json'),
        '-out',
        join(dir, 'signature'),
        '-outform',
        'DER',
      ];
      const env: Record<string, string> = { PATH: process.env.PATH ?? '' };

      if (this.config.key_passphrase) {
        args.push('-passin', 'env:GEO_PASS_KEY');
        env.GEO_PASS_KEY = this.config.key_passphrase;
      }

      await execFileAsync('openssl', args, { env, timeout: 15_000 });

      return await readFile(join(dir, 'signature'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /*
   * Checks the detached signature against the manifest with the public part of
   * the signing certificate (the chain is NOT validated: -noverify). Used by the
   * readiness check after signing a sample manifest.
   */
  async verifyManifest(manifest: Buffer, signature: Buffer): Promise<boolean> {
    const dir = await mkdtemp(join(tmpdir(), 'geo-pass-'));

    try {
      await chmod(dir, 0o700);
      await writeFile(join(dir, 'manifest.json'), manifest, { mode: 0o600 });
      await writeFile(join(dir, 'signature'), signature, { mode: 0o600 });

      await execFileAsync(
        'openssl',
        [
          'smime',
          '-verify',
          '-noverify',
          '-binary',
          '-inform',
          'DER',
          '-in',
          join(dir, 'signature'),
          '-content',
          join(dir, 'manifest.json'),
          '-out',
          join(dir, 'verified'),
        ],
        { env: { PATH: process.env.PATH ?? '' }, timeout: 15_000 },
      );

      return true;
    } catch {
      return false;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async build(input: PassInput): Promise<ApplePassResult> {
    const { entries, manifest } = appleFiles(
      input,
      this.config.pass_type_id,
      this.config.team_id,
    );
    const signature = await this.signManifest(manifest);

    return {
      buffer: buildZip([
        ...entries,
        { name: 'manifest.json', data: manifest },
        { name: 'signature', data: signature },
      ]),
      signed: true,
    };
  }
}

/* the first line of `openssl version`, or null when the binary is missing */
export async function opensslVersion(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('openssl', ['version'], {
      env: { PATH: process.env.PATH ?? '' },
      timeout: 5000,
    });

    return stdout.trim().split('\n')[0] ?? null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/*  Google                                                              */
/* ------------------------------------------------------------------ */

export function safeId(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60);
}

export function googleClassId(issuerId: string, classKey: string): string {
  return `${issuerId}.${safeId(`geo_${classKey}`)}`;
}

export function googleObjectId(issuerId: string, serial: string): string {
  return `${issuerId}.${safeId(serial)}`;
}

function googleImage(
  uri: string,
  description: string,
): Record<string, unknown> {
  return {
    sourceUri: { uri },
    contentDescription: {
      defaultValue: { language: 'en-US', value: description },
    },
  };
}

/* the OfferClass: shared by every pass of one offer */
export function googleClassBody(
  input: PassInput,
  issuerId: string,
): Record<string, unknown> {
  const location = { latitude: input.latitude, longitude: input.longitude };

  return {
    id: googleClassId(issuerId, input.class_key),
    issuerName: input.org_name,
    provider: input.org_name,
    title: input.title,
    redemptionChannel: 'INSTORE',
    reviewStatus: 'UNDER_REVIEW',
    hexBackgroundColor: input.brand_color,
    locations: [location],
    ...(input.logo_url
      ? { titleImage: googleImage(input.logo_url, input.org_name) }
      : {}),
    ...(input.hero_url
      ? { heroImage: googleImage(input.hero_url, input.title) }
      : {}),
  };
}

/* the OfferObject: one customer's pass */
export function googleObjectBody(
  input: PassInput,
  issuerId: string,
): Record<string, unknown> {
  const location = { latitude: input.latitude, longitude: input.longitude };

  return {
    id: googleObjectId(issuerId, input.serial),
    classId: googleClassId(issuerId, input.class_key),
    state: input.voided ? 'INACTIVE' : 'ACTIVE',
    barcode: { type: 'QR_CODE', value: input.code, alternateText: input.code },
    locations: [location],
    validTimeInterval: { end: { date: input.valid_to.toISOString() } },
    textModulesData: [
      { id: 'details', header: input.title, body: input.body },
      { id: 'terms', header: input.branch_name, body: input.terms },
    ],
    ...(input.link_url
      ? {
          linksModuleData: {
            uris: [
              { id: 'link', uri: input.link_url, description: input.org_name },
            ],
          },
        }
      : {}),
  };
}

function googlePayload(
  input: PassInput,
  issuerId: string,
): Record<string, unknown> {
  return {
    offerClasses: [googleClassBody(input, issuerId)],
    offerObjects: [googleObjectBody(input, issuerId)],
  };
}

export function base64Url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

/* no service account: an unsigned token that only shows the payload shape */
export class MockGooglePassProvider implements GooglePassProvider {
  readonly mode: WalletMode = 'mock';
  readonly issuerId: string = 'MOCK_ISSUER';

  saveUrl(input: PassInput): Promise<GooglePassResult> {
    const claims = {
      iss: 'mock@example.invalid',
      aud: 'google',
      typ: 'savetowallet',
      iat: Math.floor(Date.now() / 1000),
      payload: googlePayload(input, 'MOCK_ISSUER'),
    };
    const jwt = `${base64Url(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${base64Url(JSON.stringify(claims))}.`;

    return Promise.resolve({
      url: `https://example.invalid/mock-google-wallet/${jwt}`,
    });
  }
}

export interface GoogleConfig {
  issuer_id: string;
  service_account_email: string;
  private_key_pem: string;
}

/*
 * "Save to Google Wallet" link: a JWT (RS256) signed with the service
 * account key, https://pay.google.com/gp/v/save/<jwt>. The offer class is
 * sent inline in the JWT. Google reviews the issuer before passes show to the
 * public (see NOTES.md).
 */
export class SignedGooglePassProvider implements GooglePassProvider {
  readonly mode: WalletMode = 'real';
  readonly issuerId: string;

  constructor(
    private readonly config: GoogleConfig,
    private readonly origins: string[],
  ) {
    this.issuerId = config.issuer_id;
  }

  saveUrl(input: PassInput): Promise<GooglePassResult> {
    try {
      const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
      const claims = base64Url(
        JSON.stringify({
          iss: this.config.service_account_email,
          aud: 'google',
          typ: 'savetowallet',
          iat: Math.floor(Date.now() / 1000),
          origins: this.origins,
          jti: randomBytes(8).toString('hex'),
          payload: googlePayload(input, this.config.issuer_id),
        }),
      );
      const signer = createSign('RSA-SHA256');

      signer.update(`${header}.${claims}`);

      const signature = signer
        .sign(this.config.private_key_pem)
        .toString('base64url');

      return Promise.resolve({
        url: `https://pay.google.com/gp/v/save/${header}.${claims}.${signature}`,
      });
    } catch (error: unknown) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }
}
