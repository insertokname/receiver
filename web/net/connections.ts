// SPDX-License-Identifier: AGPL-3.0-only
//
// The connection objects WebNet hands to Desktop: libsignal's
// UnauthenticatedChatConnection, AuthenticatedChatConnection and
// ProvisioningConnection (node/ts/net/Chat.ts and the services in
// node/ts/net/chat/), with the typed calls Desktop uses.
//
// The typed calls are the REST-over-WebSocket requests of libsignal-net-chat's
// WebSocket implementation (rust/net/chat/src/ws/): same paths, headers,
// bodies, and response and error mapping. libsignal sends a few calls only
// over gRPC (devices, username reservation and links); for those we use
// the chat server's REST endpoints for the same operations, as Desktop
// called them before it moved to libsignal (getDevices, setDeviceName,
// reserveUsername, replaceUsernameLink, deleteUsername, and since Desktop
// 8.37 pre-keys, capabilities, profile key credentials, challenges,
// usernames, donations, reports, sticker upload forms and account settings,
// and since 8.39 the account's identity, identity key checks and the
// donation configuration, in WebAPI's history). Version 2 profiles and
// password rotation have no REST endpoint: Desktop's code for them is off in
// the web build (isProfilesV2Enabled, passwordRotationService).

import { Buffer } from 'node:buffer';

import {
  Aci,
  CiphertextMessageType,
  KEMPublicKey,
  Pni,
  PreKeyBundle,
  PublicKey,
  ServiceId,
  ServiceIdKind,
  usernames,
} from '@signalapp/libsignal-client';
import type { SvrKey } from '@signalapp/libsignal-client/dist/AccountKeys.js';
import type { Client as KeyTransparencyClient } from '@signalapp/libsignal-client/dist/net/KeyTransparency.js';
import { MultiRecipientMessageResponse } from '@signalapp/libsignal-client/dist/net.js';
import type {
  AccountIdentity,
  Badge,
  BadgeVisibility,
  ChallengeAnswer,
  ChatRequest,
  DeviceCapability,
  GetStickerUploadFormsResponse,
  LinkedDevice,
  PaymentMethod,
  PreKeyCounts,
  PublicEcPreKey,
  PublicKemPreKey,
  PublicSignedEcPreKey,
  PurchaseProductConfiguration,
  ReportMessageRequest,
  RequestOptions,
  S3UploadForm,
  SendMessageRequest,
  SendSealedMessageRequest,
  SendSyncMessageRequest,
  MultiRecipientMessageRequest,
  TaggedBadges,
  UploadForm,
} from '@signalapp/libsignal-client/dist/net.js';
import {
  ClientZkProfileOperations,
  DonationPermitResponse,
  ExpiringProfileKeyCredentialResponse,
  GroupSendFullToken,
} from '@signalapp/libsignal-client/zkgroup.js';
import type {
  DonationPermit,
  DonationPermitRequestContext,
  ExpiringProfileKeyCredential,
  ProfileKeyCredentialRequestContext,
  ReceiptCredentialPresentation,
  ServerPublicParams,
} from '@signalapp/libsignal-client/zkgroup.js';

import { sha256 } from '@noble/hashes/sha2.js';
import type { BigUint64, DurationDays, DurationSecs, UnitBytes } from '@signalapp/types';

import type { ChatResponse, ChatSocket, WebConnectionInfo } from './chat.ts';
import { DEFAULT_CHAT_REQUEST_TIMEOUT_MILLIS } from './chat.ts';
import {
  ErrorCode,
  ioError,
  libsignalError,
  LibSignalErrorBase,
  mismatchedDevices,
  notAvailable,
  rateLimited,
  retryAfterSeconds,
} from './errors.ts';
import { getProfileKeyRequest } from './profile-key-requests.ts';
import { createLogger } from '../../ts/logging/log.std.ts';
import { ZERO_DECIMAL_CURRENCIES } from '../../ts/util/currency.dom.ts';

const log = createLogger('chat-api');

type Headers = Array<[string, string]>;

const CONTENT_TYPE_JSON: [string, string] = ['content-type', 'application/json'];
const MULTI_RECIPIENT_CONTENT_TYPE = 'application/vnd.signal-messenger.mrm';
const ACCESS_KEY_LEN = 16;

const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
const toBase64Url = (bytes: Uint8Array): string =>
  toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromBase64 = (text: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));

const isSuccess = (status: number): boolean => status >= 200 && status < 300;

function headerValue(response: ChatResponse, name: string): string | undefined {
  return response.headers.find(([key]) => key === name)?.[1];
}

/** parse_json_from_body: exactly application/json, a body, valid JSON. */
function parseJson<T>(response: ChatResponse, operation: string): T {
  const contentType = headerValue(response, 'content-type');
  if (contentType !== 'application/json') {
    throw ioError(`unexpected content-type ${contentType ?? '(none)'}`, operation);
  }
  if (!response.body) throw ioError('response had no body', operation);
  try {
    return JSON.parse(new TextDecoder().decode(response.body)) as T;
  } catch {
    throw ioError('response had invalid JSON', operation);
  }
}

/** An empty success response (TryIntoResponse<Empty>). */
function expectEmptySuccess(response: ChatResponse, operation: string): void {
  if (headerValue(response, 'content-type') !== undefined || response.body) {
    throw ioError('response had unexpected data', operation);
  }
}

function warnIfBody(response: ChatResponse, label: string): void {
  if (response.body && response.body.length > 0) {
    log.warn(`ignoring body for ${response.status} result from ${label}`);
  }
}

/** ResponseError::into_request_error for a status nothing else handled. */
function requestError(
  response: ChatResponse,
  operation: string,
  allowChallenge: boolean
): LibSignalErrorBase {
  const { status } = response;
  if (status >= 500 && status < 600) return ioError('server-side error, retryable with backoff', operation);
  if (status === 429) {
    const retryAfter = retryAfterSeconds(response.headers);
    if (retryAfter !== undefined) return rateLimited(retryAfter, operation);
  }
  if (status === 428 && allowChallenge) {
    try {
      const { token, options } = parseJson<{ token: unknown; options: unknown }>(response, operation);
      if (typeof token === 'string' && Array.isArray(options) && options.every(o => o === 'pushChallenge' || o === 'captcha')) {
        return libsignalError('RateLimitChallengeError', 'rate limit challenge', operation, {
          token,
          options: new Set(options),
          retryAfterSecs: retryAfterSeconds(response.headers) ?? null,
        });
      }
    } catch {
      // fall through: not a well-formed challenge
    }
  }
  if (status === 422) return ioError('the request did not pass server validation', operation);
  return ioError(`unexpected response status ${status}`, operation);
}

type MismatchedDevicesJson = {
  missingDevices?: Array<number>;
  extraDevices?: Array<number>;
  staleDevices?: Array<number>;
};

function deviceList(input: unknown, label: string, operation: string): Array<number> {
  if (input === undefined) return [];
  if (!Array.isArray(input) || !input.every(id => Number.isInteger(id) && id >= 1 && id <= 127)) {
    throw ioError(`invalid device ID in ${label} array`, operation);
  }
  return input;
}

function mismatchedEntry(account: ServiceId, devices: MismatchedDevicesJson, operation: string) {
  const entry = {
    account,
    missingDevices: deviceList(devices.missingDevices, 'missingDevices', operation),
    extraDevices: deviceList(devices.extraDevices, 'extraDevices', operation),
    staleDevices: deviceList(devices.staleDevices, 'staleDevices', operation),
  };
  if (!entry.missingDevices.length && !entry.extraDevices.length && !entry.staleDevices.length) {
    throw ioError('no devices listed in mismatched device response', operation);
  }
  return entry;
}

function singleMismatched(destination: ServiceId, response: ChatResponse, operation: string): LibSignalErrorBase {
  try {
    const parsed = parseJson<MismatchedDevicesJson>(response, operation);
    return mismatchedDevices([mismatchedEntry(destination, parsed, operation)], operation);
  } catch (error) {
    return error instanceof LibSignalErrorBase ? error : ioError(String(error), operation);
  }
}

/** EnvelopeType for an unsealed message (ws/messages.rs). */
function envelopeType(message: { type(): number }, operation: string): number {
  switch (message.type()) {
    case CiphertextMessageType.Whisper:
      return 1; // DoubleRatchet
    case CiphertextMessageType.PreKey:
      return 3;
    case CiphertextMessageType.Plaintext:
      return 8; // PlaintextContent
    default:
      throw new TypeError(`${operation}: this message type cannot be sent unsealed`);
  }
}

function jsonBody(value: unknown): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(value)) as Uint8Array<ArrayBuffer>;
}

const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/** The `identity` query parameter of the REST key endpoints. */
function identityQuery(identity: ServiceIdKind): string {
  switch (identity) {
    case ServiceIdKind.Aci:
      return 'identity=aci';
    case ServiceIdKind.Pni:
      return 'identity=pni';
    default:
      throw new TypeError(`unsupported identity type ${identity}`);
  }
}

/** A success with or without a body; the body is not used. */
function expectSuccess(response: ChatResponse, operation: string): void {
  if (!isSuccess(response.status)) throw requestError(response, operation, false);
}

/** The capability names of PUT /v1/devices/capabilities (the server's DeviceCapability JSON names). */
const REST_CAPABILITY_NAMES: Record<DeviceCapability, string> = {
  storage: 'storage',
  transfer: 'transfer',
  attachmentBackfill: 'attachmentBackfill',
  sparsePostQuantumRatchet: 'spqr',
  usernameChangeSyncMessage: 'usernameChangeSyncMessage',
  optionalPhoneNumber: 'optionalPhoneNumber',
  replyPrivately: 'replyPrivately',
  contactDelete: 'contactDelete',
  adminRemoveAndDelete: 'adminRemoveAndDelete',
};

type S3UploadFormJson = Partial<Record<keyof S3UploadForm | 'id', unknown>>;

function s3UploadForm(json: S3UploadFormJson | undefined, operation: string): S3UploadForm {
  const fields = ['key', 'credential', 'acl', 'algorithm', 'date', 'policy', 'signature'] as const;
  if (json == null || !fields.every(field => typeof json[field] === 'string')) {
    throw ioError('response had unexpected data', operation);
  }
  const { key, credential, acl, algorithm, date, policy, signature } = json as Record<(typeof fields)[number], string>;
  return { key, credential, acl, algorithm, date, policy, signature };
}

function base64Field(value: unknown, operation: string): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string') throw ioError('response had unexpected data', operation);
  return fromBase64(value);
}

type PreKeysJson = {
  identityKey?: unknown;
  devices?: Array<{
    deviceId?: unknown;
    registrationId?: unknown;
    signedPreKey?: { keyId?: unknown; publicKey?: unknown; signature?: unknown };
    preKey?: { keyId?: unknown; publicKey?: unknown } | null;
    pqPreKey?: { keyId?: unknown; publicKey?: unknown; signature?: unknown };
  }>;
};

/** parse_pre_keys_response (rust/net/chat/src/ws/keys.rs). */
function preKeyBundles(json: PreKeysJson, operation: string): { identityKey: PublicKey; preKeyBundles: Array<PreKeyBundle> } {
  const unexpected = (what: string) => ioError(what, operation);
  const keyId = (value: unknown): number => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw unexpected('response had unexpected data');
    }
    return value;
  };
  if (!Array.isArray(json.devices)) throw unexpected('response had unexpected data');
  let identityKey: PublicKey;
  try {
    identityKey = PublicKey.deserialize(base64Field(json.identityKey, operation));
  } catch (error) {
    throw error instanceof LibSignalErrorBase && error.is(ErrorCode.IoError) ? error : unexpected('invalid identity key');
  }
  const bundles = json.devices.map(device => {
    const deviceId = keyId(device.deviceId);
    if (deviceId < 1 || deviceId > 127) throw unexpected('invalid deviceId');
    const { signedPreKey, preKey, pqPreKey } = device;
    if (signedPreKey == null || pqPreKey == null) throw unexpected('response had unexpected data');
    try {
      return PreKeyBundle.new(
        keyId(device.registrationId),
        deviceId,
        preKey != null ? keyId(preKey.keyId) : null,
        preKey != null ? PublicKey.deserialize(base64Field(preKey.publicKey, operation)) : null,
        keyId(signedPreKey.keyId),
        PublicKey.deserialize(base64Field(signedPreKey.publicKey, operation)),
        base64Field(signedPreKey.signature, operation),
        identityKey,
        keyId(pqPreKey.keyId),
        KEMPublicKey.deserialize(base64Field(pqPreKey.publicKey, operation)),
        base64Field(pqPreKey.signature, operation)
      );
    } catch (error) {
      if (error instanceof LibSignalErrorBase && error.is(ErrorCode.IoError)) throw error;
      throw unexpected('invalid pre-key bundle content');
    }
  });
  return { identityKey, preKeyBundles: bundles };
}

/** GET /v2/keys/{service ID}/{device} */
async function fetchPreKeys(
  send: Send,
  operation: string,
  { target, device }: { target: ServiceId; device: 'all' | { deviceId: number } },
  headers: Headers,
  options?: RequestOptions
): Promise<{ identityKey: PublicKey; preKeyBundles: Array<PreKeyBundle> }> {
  const deviceSpecifier = device === 'all' ? '*' : String(device.deviceId);
  const response = await send(
    operation,
    { verb: 'GET', path: `/v2/keys/${target.getServiceIdString()}/${deviceSpecifier}`, headers },
    options
  );
  if (!isSuccess(response.status)) {
    if (response.status === 401) {
      warnIfBody(response, '/v2/keys/*');
      throw libsignalError('RequestUnauthorized', 'the request was unauthorized', operation);
    }
    if (response.status === 404) {
      warnIfBody(response, '/v2/keys/*');
      throw libsignalError('ServiceIdNotFound', 'the service ID was not found', operation);
    }
    throw requestError(response, operation, false);
  }
  return preKeyBundles(parseJson<PreKeysJson>(response, operation), operation);
}

/** GET /v1/subscription/configuration (the server's SubscriptionController). */
type SubscriptionConfigurationJson = {
  currencies: Record<
    string,
    {
      minimum: number;
      oneTime?: Record<string, Array<number>>;
      subscription?: Record<string, number>;
      backupSubscription?: Record<string, number>;
      supportedPaymentMethods: Array<string>;
    }
  >;
  levels: Record<string, { badge: Badge & { duration?: number | null } }>;
  backup?: {
    levels?: Record<string, { storageAllowanceBytes: number; playProductId: string; mediaTtlDays: number }>;
    freeTierMediaDays?: number;
  };
  login?: { level: number; playProductId: string; playOptionId: string; appStoreProductId: string };
  sepaMaximumEuros?: number;
};

async function fetchSubscriptionConfiguration(
  send: Send,
  operation: string,
  options?: RequestOptions
): Promise<SubscriptionConfigurationJson> {
  const response = await send(operation, { verb: 'GET', path: '/v1/subscription/configuration' }, options);
  expectSuccess(response, operation);
  const json = parseJson<SubscriptionConfigurationJson>(response, operation);
  if (typeof json.currencies !== 'object' || typeof json.levels !== 'object') {
    throw ioError('response had unexpected data', operation);
  }
  return json;
}

const PAYMENT_METHODS: Partial<Record<string, PaymentMethod>> = {
  CARD: 'card',
  SEPA_DEBIT: 'sepaDebit',
  IDEAL: 'ideal',
  PAYPAL: 'payPal',
  GOOGLE_PLAY_BILLING: 'googlePlayBilling',
  APPLE_APP_STORE: 'appleAppStore',
};

const levelMap = <In, Out>(levels: Record<string, In> | undefined, map: (value: In) => Out): Map<BigUint64, Out> =>
  new Map(Object.entries(levels ?? {}).map(([level, value]) => [BigInt(level) as BigUint64, map(value)]));

/** The REST amounts are in the currency's main unit; libsignal's are in its minor unit. */
function purchaseProductConfiguration(json: SubscriptionConfigurationJson): PurchaseProductConfiguration {
  return {
    currencies: new Map(
      Object.entries(json.currencies).map(([currency, config]) => {
        const minorUnits = (amount: number) =>
          ZERO_DECIMAL_CURRENCIES.has(currency.toLowerCase()) ? Math.trunc(amount) : Math.round(amount * 100);
        return [
          currency,
          {
            minimum: minorUnits(config.minimum),
            oneTimeDonationAmounts: levelMap(config.oneTime, amounts => amounts.map(minorUnits)),
            subscriptionAmounts: levelMap(config.subscription, minorUnits),
            backupSubscriptionAmounts: levelMap(config.backupSubscription, minorUnits),
            supportedPaymentMethods: config.supportedPaymentMethods.flatMap(method => PAYMENT_METHODS[method] ?? []),
          },
        ];
      })
    ),
    badgeLevels: levelMap(json.levels, ({ badge }) => ({
      badgeId: badge.id,
      badgeDurationSeconds: (badge.duration ?? null) as DurationSecs | null,
    })),
    backup: {
      levels: levelMap(json.backup?.levels, level => ({
        storageAllowanceBytes: level.storageAllowanceBytes as UnitBytes,
        playProductId: level.playProductId,
        mediaTtlDays: level.mediaTtlDays as DurationDays,
      })),
      freeTierMediaDays: (json.backup?.freeTierMediaDays ?? 0) as DurationDays,
    },
    sepaMaximumEuros: Math.round((json.sepaMaximumEuros ?? 0) * 100),
    login: {
      level: BigInt(json.login?.level ?? 0) as BigUint64,
      playProductId: json.login?.playProductId ?? '',
      playOptionId: json.login?.playOptionId ?? '',
      appStoreProductId: json.login?.appStoreProductId ?? '',
    },
  };
}

/** BatchIdentityCheckRequest's limit. */
const MAX_IDENTITY_CHECKS = 1000;

/** A signed pre-key as the REST key endpoints take it (ECSignedPreKey, KEMSignedPreKey). */
function signedKeyJson({
  keyId,
  publicKey,
  signature,
}: {
  keyId: number;
  publicKey: PublicKey | KEMPublicKey;
  signature: Uint8Array;
}): { keyId: number; publicKey: string; signature: string } {
  return { keyId, publicKey: toBase64(publicKey.serialize()), signature: toBase64(signature) };
}

/** The access key header of an unsealed-sender-style authorization (UserBasedAuthorization). */
function userBasedAuthHeader(auth: { accessKey: Uint8Array } | GroupSendFullToken | 'unrestricted'): [string, string] {
  if (auth === 'unrestricted') return ['unidentified-access-key', toBase64(new Uint8Array(ACCESS_KEY_LEN))];
  if (auth instanceof GroupSendFullToken) return ['group-send-token', toBase64(auth.serialize())];
  if (auth.accessKey.length !== ACCESS_KEY_LEN) throw new TypeError('access key must be 16 bytes');
  return ['unidentified-access-key', toBase64(auth.accessKey)];
}

// libsignal's typed APIs have no request timeout of their own (the
// connection's liveness checks end them when it dies); a generous one here
// bounds a request that a live connection never answers.
const TYPED_REQUEST_TIMEOUT_MS = 120_000;

/** A typed REST-over-WebSocket request. */
type Send = (
  operation: string,
  request: { verb: string; path: string; headers?: Headers; body?: Uint8Array<ArrayBuffer> },
  options?: RequestOptions
) => Promise<ChatResponse>;

class BaseChatConnection {
  constructor(
    protected readonly socket: ChatSocket,
    protected readonly info: WebConnectionInfo,
    protected readonly kind: 'Unauthenticated' | 'Authenticated'
  ) {}

  fetch(chatRequest: ChatRequest, options?: RequestOptions): Promise<ChatResponse> {
    return this.socket.fetch(
      chatRequest,
      chatRequest.timeoutMillis ?? DEFAULT_CHAT_REQUEST_TIMEOUT_MILLIS,
      `${this.kind}ChatConnection_send`,
      options?.abortSignal
    );
  }

  disconnect(): Promise<void> {
    return this.socket.disconnect();
  }

  connectionInfo(): WebConnectionInfo {
    return this.info;
  }

  protected send: Send = (operation, { verb, path, headers = [], body }, options) =>
    this.socket.fetch({ verb, path, headers, body }, TYPED_REQUEST_TIMEOUT_MS, operation, options?.abortSignal);
}

export class WebUnauthenticatedChatConnection extends BaseChatConnection {
  constructor(socket: ChatSocket, info: WebConnectionInfo) {
    super(socket, info, 'Unauthenticated');
  }

  async lookUpUsernameHash({ hash }: { hash: Uint8Array<ArrayBuffer> }, options?: RequestOptions): Promise<Aci | null> {
    const operation = 'UnauthenticatedChatConnection_look_up_username_hash';
    const response = await this.send(
      operation,
      { verb: 'GET', path: `/v1/accounts/username_hash/${toBase64Url(hash)}` },
      options
    );
    if (response.status === 404) {
      warnIfBody(response, '/v1/accounts/username_hash/*');
      return null;
    }
    if (!isSuccess(response.status)) throw requestError(response, operation, false);
    const { uuid } = parseJson<{ uuid?: unknown }>(response, operation);
    if (typeof uuid !== 'string') throw ioError('response had unexpected data', operation);
    try {
      return Aci.parseFromServiceIdString(uuid);
    } catch {
      throw ioError('could not parse UUID', operation);
    }
  }

  async lookUpUsernameLink(
    { uuid, entropy }: { uuid: string; entropy: Uint8Array<ArrayBuffer> },
    options?: RequestOptions
  ): Promise<{ username: string; hash: Uint8Array<ArrayBuffer> } | null> {
    const operation = 'UnauthenticatedChatConnection_look_up_username_link';
    if (entropy.length !== 32) {
      throw libsignalError('InvalidEntropyDataLength', 'invalid entropy data length', operation);
    }
    const response = await this.send(operation, { verb: 'GET', path: `/v1/accounts/username_link/${uuid}` }, options);
    if (response.status === 404) {
      warnIfBody(response, '/v1/accounts/username_link/*');
      return null;
    }
    if (!isSuccess(response.status)) throw requestError(response, operation, false);
    const { usernameLinkEncryptedValue } = parseJson<{ usernameLinkEncryptedValue?: unknown }>(response, operation);
    if (typeof usernameLinkEncryptedValue !== 'string') throw ioError('response had unexpected data', operation);
    const username = usernames.decryptUsernameLink({
      entropy,
      encryptedUsername: fromBase64(usernameLinkEncryptedValue),
    });
    let hash: Uint8Array<ArrayBuffer>;
    try {
      hash = usernames.hash(username);
    } catch {
      log.warn('username link decrypted to an invalid username');
      throw libsignalError('InvalidUsernameLinkEncryptedData', 'invalid username link encrypted data', operation);
    }
    return { username, hash };
  }

  async accountExists({ account }: { account: ServiceId }, options?: RequestOptions): Promise<boolean> {
    const operation = 'UnauthenticatedChatConnection_account_exists';
    const response = await this.send(
      operation,
      { verb: 'HEAD', path: `/v1/accounts/account/${account.getServiceIdString()}` },
      options
    );
    warnIfBody(response, 'HEAD /v1/accounts/account/*');
    if (response.status === 200) return true;
    if (response.status === 404) return false;
    throw requestError(response, operation, false);
  }

  async sendMultiRecipientMessage(
    { payload, timestamp, auth, onlineOnly, urgent }: MultiRecipientMessageRequest,
    options?: RequestOptions
  ): Promise<MultiRecipientMessageResponse> {
    const operation = 'UnauthenticatedChatConnection_send_multi_recipient_message';
    const story = auth === 'story';
    const headers: Headers = [['content-type', MULTI_RECIPIENT_CONTENT_TYPE]];
    if (!story) headers.push(['group-send-token', toBase64((auth as GroupSendFullToken).serialize())]);
    const response = await this.send(
      operation,
      {
        verb: 'PUT',
        path: `/v1/messages/multi_recipient?ts=${timestamp}&online=${onlineOnly}&urgent=${urgent}${story ? '&story=true' : ''}`,
        headers,
        body: payload,
      },
      options
    );
    if (!isSuccess(response.status)) {
      if (response.status === 401) {
        warnIfBody(response, '/v1/messages/multi_recipient');
        throw libsignalError('RequestUnauthorized', 'the request was unauthorized', operation);
      }
      if (response.status === 409 || response.status === 410) {
        let entries;
        try {
          const parsed = parseJson<Array<{ uuid: string; devices: MismatchedDevicesJson }>>(response, operation);
          entries = parsed.map(({ uuid, devices }) => {
            let account: ServiceId;
            try {
              account = ServiceId.parseFromServiceIdString(uuid);
            } catch {
              throw ioError('could not parse ServiceId in mismatched device response', operation);
            }
            return mismatchedEntry(account, devices ?? {}, operation);
          });
        } catch (error) {
          throw error instanceof LibSignalErrorBase ? error : ioError(String(error), operation);
        }
        throw mismatchedDevices(entries, operation);
      }
      throw requestError(response, operation, false);
    }
    const { uuids404 = [] } = parseJson<{ uuids404?: Array<string> }>(response, operation);
    let unregistered: Array<ServiceId>;
    try {
      unregistered = uuids404.map(id => ServiceId.parseFromServiceIdString(id));
    } catch {
      throw ioError('could not parse ServiceId in uuids404', operation);
    }
    return new MultiRecipientMessageResponse(unregistered);
  }

  async sendMessage(
    { destination, timestamp, contents, auth, onlineOnly, urgent }: SendSealedMessageRequest,
    options?: RequestOptions
  ): Promise<void> {
    const operation = 'UnauthenticatedChatConnection_send_message';
    if (contents.length === 0) throw new TypeError('cannot send messages to 0 devices');
    const headers: Headers = [CONTENT_TYPE_JSON];
    let storySuffix = '';
    if (auth === 'story') {
      storySuffix = '?story=true';
    } else if (auth === 'unrestricted') {
      headers.push(['unidentified-access-key', toBase64(new Uint8Array(ACCESS_KEY_LEN))]);
    } else if (auth instanceof GroupSendFullToken) {
      headers.push(['group-send-token', toBase64(auth.serialize())]);
    } else {
      if (auth.accessKey.length !== ACCESS_KEY_LEN) throw new TypeError('access key must be 16 bytes');
      headers.push(['unidentified-access-key', toBase64(auth.accessKey)]);
    }
    const response = await this.send(
      operation,
      {
        verb: 'PUT',
        path: `/v1/messages/${destination.getServiceIdString()}${storySuffix}`,
        headers,
        body: jsonBody({
          messages: contents.map(message => ({
            type: 6, // UnidentifiedSender
            destinationDeviceId: message.deviceId,
            destinationRegistrationId: message.registrationId,
            content: toBase64(message.contents),
          })),
          online: onlineOnly,
          urgent,
          timestamp,
        }),
      },
      options
    );
    if (isSuccess(response.status)) {
      parseJson(response, operation);
      return;
    }
    switch (response.status) {
      case 401:
        warnIfBody(response, '/v1/messages/*');
        throw libsignalError('RequestUnauthorized', 'the request was unauthorized', operation);
      case 404:
        warnIfBody(response, '/v1/messages/*');
        throw libsignalError('ServiceIdNotFound', 'the service ID was not found', operation);
      case 409:
      case 410:
        throw singleMismatched(destination, response, operation);
      default:
        throw requestError(response, operation, false);
    }
  }

  async getPreKeys(
    {
      target,
      device,
      auth,
    }: {
      target: ServiceId;
      device: 'all' | { deviceId: number };
      auth: { accessKey: Uint8Array<ArrayBuffer> } | GroupSendFullToken | 'unrestricted';
    },
    options?: RequestOptions
  ): Promise<{ identityKey: PublicKey; preKeyBundles: Array<PreKeyBundle> }> {
    return fetchPreKeys(
      this.send,
      'UnauthenticatedChatConnection_get_pre_keys',
      { target, device },
      [userBasedAuthHeader(auth)],
      options
    );
  }

  /**
   * POST /v1/profile/identity_check/batch answers with the keys that differ.
   * It leaves out unknown accounts (libsignal's call: 'notFound'), which
   * therefore look unchanged here, as they did to Desktop before 8.39.
   */
  async *checkIdentityKeys({
    entries,
  }: {
    entries: ReadonlyArray<{ target: ServiceId; identityKey: PublicKey }>;
  }): AsyncGenerator<{ target: ServiceId; newKey: PublicKey | null }> {
    const operation = 'UnauthenticatedChatConnection_check_identity_keys';
    for (let start = 0; start < entries.length; start += MAX_IDENTITY_CHECKS) {
      const chunk = entries.slice(start, start + MAX_IDENTITY_CHECKS);
      const response = await this.send(operation, {
        verb: 'POST',
        path: '/v1/profile/identity_check/batch',
        headers: [CONTENT_TYPE_JSON],
        body: jsonBody({
          elements: chunk.map(({ target, identityKey }) => ({
            uuid: target.getServiceIdString(),
            fingerprint: toBase64(sha256(identityKey.serialize()).slice(0, 4)),
          })),
        }),
      });
      expectSuccess(response, operation);
      const { elements } = parseJson<{ elements?: Array<{ uuid?: unknown; identityKey?: unknown }> }>(response, operation);
      if (!Array.isArray(elements)) throw ioError('response had unexpected data', operation);
      const newKeys = new Map<unknown, PublicKey>();
      for (const { uuid, identityKey } of elements) {
        const bytes = base64Field(identityKey, operation);
        try {
          newKeys.set(uuid, PublicKey.deserialize(bytes));
        } catch {
          throw ioError('invalid identity key', operation);
        }
      }
      for (const { target } of chunk) {
        yield { target, newKey: newKeys.get(target.getServiceIdString()) ?? null };
      }
    }
  }

  async getPurchaseProductConfiguration(
    _request: Record<string, never>,
    options?: RequestOptions
  ): Promise<PurchaseProductConfiguration> {
    const operation = 'UnauthenticatedChatConnection_get_purchase_product_configuration';
    const json = await fetchSubscriptionConfiguration(this.send, operation, options);
    try {
      return purchaseProductConfiguration(json);
    } catch {
      throw ioError('response had unexpected data', operation);
    }
  }

  // Version 2 profiles: see the top of this file.
  getProfile(): Promise<never> {
    return Promise.reject(notAvailable('version 2 profiles', 'UnauthenticatedChatConnection_get_profile'));
  }
  getCapabilities(): Promise<never> {
    return Promise.reject(notAvailable('version 2 profiles', 'UnauthenticatedChatConnection_get_capabilities'));
  }

  async getProfileKeyCredential(
    { requestContext, serverParams }: { requestContext: ProfileKeyCredentialRequestContext; serverParams: ServerPublicParams },
    options?: RequestOptions
  ): Promise<ExpiringProfileKeyCredential> {
    const operation = 'UnauthenticatedChatConnection_get_profile_key_credential';
    const request = getProfileKeyRequest(requestContext);
    if (!request) {
      // Every context comes from generateProfileKeyCredentialRequest (ts/util/zkgroup.web.ts).
      throw libsignalError(undefined, 'unknown profile key credential request context', operation);
    }
    const { aci, profileKey } = request;
    const version = profileKey.getProfileKeyVersion(aci).toString();
    const credentialRequest = toHex(requestContext.getRequest().serialize());
    const response = await this.send(
      operation,
      {
        verb: 'GET',
        path: `/v1/profile/${aci.getServiceIdString()}/${version}/${credentialRequest}?credentialType=expiringProfileKey`,
        headers: [['unidentified-access-key', toBase64(profileKey.deriveAccessKey())]],
      },
      options
    );
    if (!isSuccess(response.status)) {
      if (response.status === 401) {
        warnIfBody(response, '/v1/profile/*');
        throw libsignalError('RequestUnauthorized', 'the request was unauthorized', operation);
      }
      if (response.status === 404) {
        warnIfBody(response, '/v1/profile/*');
        throw libsignalError('ProfileNotFound', 'profile not found', operation);
      }
      throw requestError(response, operation, false);
    }
    const { credential } = parseJson<{ credential?: unknown }>(response, operation);
    // The REST endpoint answers a version that is not the current one with
    // the profile but no credential (the gRPC call: NotFound).
    if (credential == null) throw libsignalError('ProfileNotFound', 'profile not found', operation);
    let credentialResponse: ExpiringProfileKeyCredentialResponse;
    try {
      credentialResponse = new ExpiringProfileKeyCredentialResponse(base64Field(credential, operation));
    } catch {
      throw ioError('response had unexpected data', operation);
    }
    return new ClientZkProfileOperations(serverParams).receiveExpiringProfileKeyCredential(
      requestContext,
      credentialResponse
    );
  }

  // Call quality surveys follow calls, which the web build does not have.
  submitCallQualitySurvey(): Promise<void> {
    return Promise.reject(notAvailable('calling', 'UnauthenticatedChatConnection_submit_call_quality_survey'));
  }

  keyTransparencyClient(): KeyTransparencyClient {
    const fail = (operation: string) => () =>
      Promise.reject(notAvailable('key transparency', operation, 'KeyTransparencyError'));
    return {
      search: fail('KeyTransparency_Search'),
      monitor: fail('KeyTransparency_Monitor'),
      check: fail('KeyTransparency_Check'),
    } as unknown as KeyTransparencyClient;
  }

  // Backups (message and media backups, link-and-sync transfer) are not
  // part of the web build yet.
  #backups = (operation: string) => () => Promise.reject(notAvailable('Signal backups', operation));
  getUploadForm = this.#backups('UnauthenticatedChatConnection_backup_get_upload_form');
  getMediaUploadForm = this.#backups('UnauthenticatedChatConnection_backup_get_media_upload_form');
  getMessageBackupInfo = this.#backups('UnauthenticatedChatConnection_backup_get_message_backup_info');
  getMediaBackupInfo = this.#backups('UnauthenticatedChatConnection_backup_get_media_backup_info');
  getBackupCdnCredentials = this.#backups('UnauthenticatedChatConnection_backup_get_cdn_credentials');
  refreshBackup = this.#backups('UnauthenticatedChatConnection_backup_refresh');
  setBackupPublicKey = this.#backups('UnauthenticatedChatConnection_backup_set_public_key');
  listBackupMedia = this.#backups('UnauthenticatedChatConnection_backup_list_media');
  copyBackupMedia(): AsyncIterable<never> {
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(notAvailable('Signal backups', 'UnauthenticatedChatConnection_backup_copy_media')),
      }),
    };
  }
}

export class WebAuthenticatedChatConnection extends BaseChatConnection {
  constructor(
    socket: ChatSocket,
    info: WebConnectionInfo,
    private readonly selfAci: Aci
  ) {
    super(socket, info, 'Authenticated');
  }

  async getUploadForm({ uploadSize }: { uploadSize: bigint }, options?: RequestOptions): Promise<UploadForm> {
    const operation = 'AuthenticatedChatConnection_get_upload_form';
    const response = await this.send(
      operation,
      { verb: 'GET', path: `/v4/attachments/form/upload?uploadLength=${uploadSize}` },
      options
    );
    if (!isSuccess(response.status)) {
      if (response.status === 413) {
        warnIfBody(response, '/v4/attachments/form/upload');
        throw libsignalError('UploadTooLarge', 'upload too large', operation);
      }
      throw requestError(response, operation, true);
    }
    const form = parseJson<{ cdn?: unknown; key?: unknown; headers?: unknown; signedUploadLocation?: unknown }>(
      response,
      operation
    );
    const { cdn, key, headers, signedUploadLocation } = form;
    if (
      typeof cdn !== 'number' ||
      typeof key !== 'string' ||
      typeof signedUploadLocation !== 'string' ||
      typeof headers !== 'object' ||
      headers === null ||
      !Object.values(headers).every(value => typeof value === 'string')
    ) {
      throw ioError('response had unexpected data', operation);
    }
    let signedUploadUrl: URL;
    try {
      signedUploadUrl = new URL(signedUploadLocation);
    } catch (e) {
      throw libsignalError(undefined, `Invalid URL for getUploadForm: ${e}`, 'getUploadForm');
    }
    return { cdn, key, headers: new Map(Object.entries(headers as Record<string, string>)), signedUploadUrl };
  }

  async sendMessage(
    { destination, timestamp, contents, onlineOnly, urgent }: SendMessageRequest,
    options?: RequestOptions
  ): Promise<void> {
    return this.#sendUnsealed('AuthenticatedChatConnection_send_message', destination, timestamp, contents, onlineOnly, urgent, options);
  }

  async sendSyncMessage({ timestamp, contents, urgent }: SendSyncMessageRequest, options?: RequestOptions): Promise<void> {
    const operation = 'AuthenticatedChatConnection_send_sync_message';
    try {
      await this.#sendUnsealed(operation, this.selfAci, timestamp, contents, false, urgent, options);
    } catch (error) {
      if (error instanceof LibSignalErrorBase && error.is(ErrorCode.ServiceIdNotFound)) {
        throw ioError('ServiceIdNotFound for sync message', operation);
      }
      throw error;
    }
  }

  async #sendUnsealed(
    operation: string,
    destination: ServiceId,
    timestamp: number,
    contents: SendMessageRequest['contents'],
    onlineOnly: boolean,
    urgent: boolean,
    options?: RequestOptions
  ): Promise<void> {
    const response = await this.send(
      operation,
      {
        verb: 'PUT',
        path: `/v1/messages/${destination.getServiceIdString()}`,
        headers: [CONTENT_TYPE_JSON],
        body: jsonBody({
          messages: contents.map(message => ({
            type: envelopeType(message.contents, operation),
            destinationDeviceId: message.deviceId,
            destinationRegistrationId: message.registrationId,
            content: toBase64(message.contents.serialize()),
          })),
          online: onlineOnly,
          urgent,
          timestamp,
        }),
      },
      options
    );
    if (isSuccess(response.status)) {
      parseJson(response, operation);
      return;
    }
    switch (response.status) {
      case 404:
        warnIfBody(response, '/v1/messages/*');
        throw libsignalError('ServiceIdNotFound', 'the service ID was not found', operation);
      case 409:
      case 410:
        throw singleMismatched(destination, response, operation);
      default:
        throw requestError(response, operation, true);
    }
  }

  async getDevices(options?: RequestOptions): Promise<Array<LinkedDevice>> {
    const operation = 'AuthenticatedChatConnection_get_devices';
    const response = await this.send(operation, { verb: 'GET', path: '/v1/devices' }, options);
    if (!isSuccess(response.status)) throw requestError(response, operation, false);
    const { devices } = parseJson<{ devices?: unknown }>(response, operation);
    if (!Array.isArray(devices)) throw ioError('response had unexpected data', operation);
    return devices.map(device => {
      const { id, name, lastSeen, registrationId, createdAtCiphertext } = device as Record<string, unknown>;
      if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || id > 127) {
        throw ioError('Invalid device ID', operation);
      }
      if (typeof registrationId !== 'number' || !Number.isInteger(registrationId) || registrationId < 0 || registrationId > 0xffff) {
        throw ioError('Invalid registration ID', operation);
      }
      return {
        id,
        encryptedName: typeof name === 'string' ? fromBase64(name) : new Uint8Array(0),
        lastSeen: typeof lastSeen === 'number' ? lastSeen : 0,
        registrationId,
        createdAtCiphertext: typeof createdAtCiphertext === 'string' ? fromBase64(createdAtCiphertext) : new Uint8Array(0),
      };
    });
  }

  async setDeviceName(
    { deviceId, encryptedName }: { deviceId: number; encryptedName: Uint8Array<ArrayBuffer> },
    options?: RequestOptions
  ): Promise<void> {
    const operation = 'AuthenticatedChatConnection_set_device_name';
    const response = await this.send(
      operation,
      {
        verb: 'PUT',
        path: `/v1/accounts/name?deviceId=${deviceId}`,
        headers: [CONTENT_TYPE_JSON],
        body: jsonBody({ deviceName: toBase64(encryptedName) }),
      },
      options
    );
    if (isSuccess(response.status)) return;
    if (response.status === 404) throw libsignalError('DeviceIdNotFound', 'device ID not found in account', operation);
    throw requestError(response, operation, false);
  }

  async reserveUsernameHash(
    { usernameHashes }: { usernameHashes: Array<Uint8Array<ArrayBuffer>> },
    options?: RequestOptions
  ): Promise<Uint8Array<ArrayBuffer>> {
    const operation = 'AuthenticatedChatConnection_reserve_username_hash';
    const response = await this.send(
      operation,
      {
        verb: 'PUT',
        path: '/v1/accounts/username_hash/reserve',
        headers: [CONTENT_TYPE_JSON],
        body: jsonBody({ usernameHashes: usernameHashes.map(toBase64Url) }),
      },
      options
    );
    if (!isSuccess(response.status)) {
      if (response.status === 409) throw libsignalError('UsernameNotAvailable', 'username not available', operation);
      throw requestError(response, operation, false);
    }
    const { usernameHash } = parseJson<{ usernameHash?: unknown }>(response, operation);
    if (typeof usernameHash !== 'string') throw ioError('response had unexpected data', operation);
    return fromBase64(usernameHash);
  }

  async setUsernameLink(
    { usernameCiphertext, keepLinkHandle }: { usernameCiphertext: Uint8Array<ArrayBuffer>; keepLinkHandle: boolean },
    options?: RequestOptions
  ): Promise<string> {
    const operation = 'AuthenticatedChatConnection_set_username_link';
    const response = await this.send(
      operation,
      {
        verb: 'PUT',
        path: '/v1/accounts/username_link',
        headers: [CONTENT_TYPE_JSON],
        body: jsonBody({ usernameLinkEncryptedValue: toBase64Url(usernameCiphertext), keepLinkHandle }),
      },
      options
    );
    if (!isSuccess(response.status)) {
      if (response.status === 409) throw libsignalError('UsernameNotSet', 'username not set', operation);
      throw requestError(response, operation, false);
    }
    const { usernameLinkHandle } = parseJson<{ usernameLinkHandle?: unknown }>(response, operation);
    if (typeof usernameLinkHandle !== 'string') throw ioError('response had unexpected data', operation);
    return usernameLinkHandle;
  }

  async deleteUsernameHash(options?: RequestOptions): Promise<void> {
    const operation = 'AuthenticatedChatConnection_delete_username_hash';
    const response = await this.send(operation, { verb: 'DELETE', path: '/v1/accounts/username_hash' }, options);
    if (!isSuccess(response.status)) throw requestError(response, operation, false);
    if (response.body?.length) expectEmptySuccess(response, operation);
  }

  // The REST equivalents of libsignal's gRPC-only authenticated calls (see
  // the top of this file), with the errors its gRPC implementations report.

  async getAccountIdentity(_request: Record<string, never>, options?: RequestOptions): Promise<AccountIdentity> {
    const operation = 'AuthenticatedChatConnection_get_account_identity';
    const response = await this.send(operation, { verb: 'GET', path: '/v1/accounts/whoami' }, options);
    expectSuccess(response, operation);
    const { uuid, pni, number, usernameHash, usernameLinkHandle } = parseJson<Record<string, unknown>>(response, operation);
    const optionalString = (value: unknown): string | null => {
      if (value == null) return null;
      if (typeof value !== 'string') throw ioError('response had unexpected data', operation);
      return value;
    };
    const pniString = optionalString(pni);
    const hash = optionalString(usernameHash);
    try {
      return {
        aci: Aci.parseFromServiceIdString(String(uuid)),
        // The server's JSON has the PNI's UUID without a prefix.
        pni: pniString != null ? Pni.parseFromServiceIdString(`PNI:${pniString.replace(/^PNI:/, '')}`) : null,
        e164: optionalString(number),
        usernameHash: hash != null ? fromBase64(hash) : null,
        usernameLinkHandle: optionalString(usernameLinkHandle),
      };
    } catch (error) {
      throw error instanceof LibSignalErrorBase && error.is(ErrorCode.IoError) ? error : ioError('could not parse UUID', operation);
    }
  }

  getPreKeys(
    request: { target: ServiceId; device: 'all' | { deviceId: number } },
    options?: RequestOptions
  ): Promise<{ identityKey: PublicKey; preKeyBundles: Array<PreKeyBundle> }> {
    return fetchPreKeys(this.send, 'AuthenticatedChatConnection_get_pre_keys', request, [], options);
  }

  /**
   * The badges one can get for a donation, which the REST donation
   * configuration describes in full. Desktop asks for no others: contacts'
   * badges come with their (version 1) profiles. The endpoint has no entity
   * tag, so this always answers with the badges.
   */
  async getBadges(_request: { etag: Uint8Array | null }, options?: RequestOptions): Promise<TaggedBadges> {
    const operation = 'AuthenticatedChatConnection_get_badges';
    const { levels } = await fetchSubscriptionConfiguration(this.send, operation, options);
    return {
      badges: new Map(Object.values(levels).map(({ badge }) => [badge.id, badge])),
      etag: new Uint8Array(0),
    };
  }

  // Version 2 profiles and password rotation: see the top of this file.
  #unavailable = (feature: string, operation: string) => () =>
    Promise.reject(notAvailable(feature, `AuthenticatedChatConnection_${operation}`));
  getProfile = this.#unavailable('version 2 profiles', 'get_profile');
  setProfile = this.#unavailable('version 2 profiles', 'set_profile');
  getAvatarUploadFormLegacy = this.#unavailable('version 2 profiles', 'get_avatar_upload_form_legacy');
  getAccountEntitlements = this.#unavailable('version 2 profiles', 'get_entitlements');
  getAccountCapabilities = this.#unavailable('version 2 profiles', 'get_capabilities');
  changeDevicePassword = this.#unavailable('password rotation', 'change_device_password');

  async getPreKeyCount(options?: RequestOptions): Promise<PreKeyCounts> {
    const operation = 'AuthenticatedChatConnection_get_pre_key_count';
    const count = async (identity: ServiceIdKind) => {
      const response = await this.send(operation, { verb: 'GET', path: `/v2/keys?${identityQuery(identity)}` }, options);
      expectSuccess(response, operation);
      const { count: ec, pqCount: kem } = parseJson<{ count?: unknown; pqCount?: unknown }>(response, operation);
      if (typeof ec !== 'number' || typeof kem !== 'number') throw ioError('response had unexpected data', operation);
      return { ec, kem };
    };
    const [aci, pni] = await Promise.all([count(ServiceIdKind.Aci), count(ServiceIdKind.Pni)]);
    return {
      aciEcPreKeyCount: aci.ec,
      aciKemPreKeyCount: aci.kem,
      pniEcPreKeyCount: pni.ec,
      pniKemPreKeyCount: pni.kem,
    };
  }

  /** PUT /v2/keys: every key type is optional; the request sets the ones given. */
  async #setKeys(operation: string, identity: ServiceIdKind, keys: Record<string, unknown>, options?: RequestOptions): Promise<void> {
    const response = await this.send(
      operation,
      { verb: 'PUT', path: `/v2/keys?${identityQuery(identity)}`, headers: [CONTENT_TYPE_JSON], body: jsonBody(keys) },
      options
    );
    expectSuccess(response, operation);
  }

  setOneTimeEcPreKeys(
    { identity, preKeys }: { identity: ServiceIdKind; preKeys: ReadonlyArray<PublicEcPreKey> },
    options?: RequestOptions
  ): Promise<void> {
    return this.#setKeys(
      'AuthenticatedChatConnection_set_one_time_ec_pre_keys',
      identity,
      { preKeys: preKeys.map(({ keyId, publicKey }) => ({ keyId, publicKey: toBase64(publicKey.serialize()) })) },
      options
    );
  }

  setOneTimeKemPreKeys(
    { identity, preKeys }: { identity: ServiceIdKind; preKeys: ReadonlyArray<PublicKemPreKey> },
    options?: RequestOptions
  ): Promise<void> {
    return this.#setKeys(
      'AuthenticatedChatConnection_set_one_time_kem_pre_keys',
      identity,
      { pqPreKeys: preKeys.map(signedKeyJson) },
      options
    );
  }

  setSignedEcPreKey(
    { identity, preKey }: { identity: ServiceIdKind; preKey: PublicSignedEcPreKey },
    options?: RequestOptions
  ): Promise<void> {
    return this.#setKeys(
      'AuthenticatedChatConnection_set_signed_ec_pre_key',
      identity,
      { signedPreKey: signedKeyJson(preKey) },
      options
    );
  }

  setLastResortKemPreKey(
    { identity, preKey }: { identity: ServiceIdKind; preKey: PublicKemPreKey },
    options?: RequestOptions
  ): Promise<void> {
    return this.#setKeys(
      'AuthenticatedChatConnection_set_last_resort_kem_pre_key',
      identity,
      { pqLastResortPreKey: signedKeyJson(preKey) },
      options
    );
  }

  async setCapabilities(
    { capabilities }: { capabilities: ReadonlySet<DeviceCapability> },
    options?: RequestOptions
  ): Promise<void> {
    const operation = 'AuthenticatedChatConnection_set_capabilities';
    const body = Object.fromEntries([...capabilities].map(capability => [REST_CAPABILITY_NAMES[capability], true]));
    const response = await this.send(
      operation,
      { verb: 'PUT', path: '/v1/devices/capabilities', headers: [CONTENT_TYPE_JSON], body: jsonBody(body) },
      options
    );
    expectSuccess(response, operation);
  }

  async removeDevice({ deviceId }: { deviceId: number }, options?: RequestOptions): Promise<void> {
    const operation = 'AuthenticatedChatConnection_remove_device';
    const response = await this.send(operation, { verb: 'DELETE', path: `/v1/devices/${deviceId}` }, options);
    expectSuccess(response, operation);
  }

  async answerChallenge({ token, ...answer }: { token: string } & ChallengeAnswer, options?: RequestOptions): Promise<boolean> {
    const operation = 'AuthenticatedChatConnection_answer_challenge';
    const body =
      'captcha' in answer
        ? { type: 'captcha', token, captcha: answer.captcha }
        : { type: 'rateLimitPushChallenge', challenge: answer.push };
    const response = await this.send(
      operation,
      { verb: 'PUT', path: '/v1/challenge', headers: [CONTENT_TYPE_JSON], body: jsonBody(body) },
      options
    );
    if (isSuccess(response.status)) return true;
    // ChallengeController answers an answer it does not accept with 428.
    if (response.status === 428) {
      warnIfBody(response, '/v1/challenge');
      return false;
    }
    throw requestError(response, operation, false);
  }

  async confirmUsername(
    { username, usernameCiphertext }: { username: string; usernameCiphertext: Uint8Array<ArrayBuffer> },
    options?: RequestOptions
  ): Promise<string> {
    const operation = 'AuthenticatedChatConnection_confirm_username';
    const response = await this.send(
      operation,
      {
        verb: 'PUT',
        path: '/v1/accounts/username_hash/confirm',
        headers: [CONTENT_TYPE_JSON],
        body: jsonBody({
          usernameHash: toBase64Url(usernames.hash(username)),
          zkProof: toBase64Url(usernames.generateProof(username)),
          encryptedUsername: toBase64Url(usernameCiphertext),
        }),
      },
      options
    );
    if (!isSuccess(response.status)) {
      if (response.status === 409) {
        warnIfBody(response, '/v1/accounts/username_hash/confirm');
        throw libsignalError('UsernameReservationNotFound', 'username reservation not found', operation);
      }
      if (response.status === 410) {
        warnIfBody(response, '/v1/accounts/username_hash/confirm');
        throw libsignalError('UsernameNotAvailable', 'username not available', operation);
      }
      throw requestError(response, operation, false);
    }
    const { usernameLinkHandle } = parseJson<{ usernameLinkHandle?: unknown }>(response, operation);
    if (typeof usernameLinkHandle !== 'string') throw ioError('response had unexpected data', operation);
    return usernameLinkHandle;
  }

  async reportMessage({ source, messageGuid, reportSpamToken }: ReportMessageRequest, options?: RequestOptions): Promise<void> {
    const operation = 'AuthenticatedChatConnection_report_message';
    const token = reportSpamToken != null && reportSpamToken.length > 0 ? toBase64(reportSpamToken) : undefined;
    const response = await this.send(
      operation,
      {
        verb: 'POST',
        path: `/v1/messages/report/${source.getServiceIdString()}/${messageGuid}`,
        headers: [CONTENT_TYPE_JSON],
        body: jsonBody({ token }),
      },
      options
    );
    expectSuccess(response, operation);
  }

  async getStickerUploadForms(
    { numberOfStickers }: { numberOfStickers: number },
    options?: RequestOptions
  ): Promise<GetStickerUploadFormsResponse> {
    const operation = 'AuthenticatedChatConnection_get_sticker_upload_forms';
    if (!Number.isInteger(numberOfStickers) || numberOfStickers < 1 || numberOfStickers > 201) {
      throw new RangeError('numberOfStickers must be between 1 and 201');
    }
    const response = await this.send(operation, { verb: 'GET', path: `/v1/sticker/pack/form/${numberOfStickers}` }, options);
    expectSuccess(response, operation);
    const { packId, manifest, stickers } = parseJson<{
      packId?: unknown;
      manifest?: S3UploadFormJson;
      stickers?: Array<S3UploadFormJson>;
    }>(response, operation);
    if (typeof packId !== 'string' || !Array.isArray(stickers) || stickers.length !== numberOfStickers) {
      throw ioError('response had unexpected data', operation);
    }
    return {
      packId,
      manifestUploadForm: s3UploadForm(manifest, operation),
      stickerUploadForms: stickers.map(form => s3UploadForm(form, operation)),
    };
  }

  async createDonationPermits(
    { requestContext, serverParams }: { requestContext: DonationPermitRequestContext; serverParams: ServerPublicParams },
    options?: RequestOptions
  ): Promise<Array<DonationPermit>> {
    const operation = 'AuthenticatedChatConnection_create_donation_permits';
    const response = await this.send(
      operation,
      {
        verb: 'POST',
        path: '/v1/donation/permit',
        headers: [CONTENT_TYPE_JSON],
        body: jsonBody({ permitRequest: toBase64(requestContext.request().serialize()) }),
      },
      options
    );
    expectSuccess(response, operation);
    const { permitResponse } = parseJson<{ permitResponse?: unknown }>(response, operation);
    const bytes = base64Field(permitResponse, operation);
    try {
      return requestContext.receive(new DonationPermitResponse(bytes), serverParams, new Date());
    } catch {
      throw ioError('response had unexpected data', operation);
    }
  }

  async redeemDonationReceipt(
    { presentation, badgeVisibility }: { presentation: ReceiptCredentialPresentation; badgeVisibility: BadgeVisibility },
    options?: RequestOptions
  ): Promise<void> {
    const operation = 'AuthenticatedChatConnection_redeem_donation_receipt';
    const response = await this.send(
      operation,
      {
        verb: 'POST',
        path: '/v1/donation/redeem-receipt',
        headers: [CONTENT_TYPE_JSON],
        body: jsonBody({
          receiptCredentialPresentation: toBase64(presentation.serialize()),
          visible: badgeVisibility !== 'doNotSet',
          primary: badgeVisibility === 'setPrimary',
        }),
      },
      options
    );
    if (isSuccess(response.status)) return;
    warnIfBody(response, '/v1/donation/redeem-receipt');
    // The REST endpoint answers 400 both for a presentation that does not
    // verify and for a receipt another account redeemed (libsignal's gRPC
    // call tells them apart).
    if (response.status === 400) throw libsignalError('InvalidReceipt', 'invalid receipt', operation);
    throw requestError(response, operation, false);
  }

  async setDiscoverableByPhoneNumber({ discoverable }: { discoverable: boolean }, options?: RequestOptions): Promise<void> {
    const operation = 'AuthenticatedChatConnection_set_discoverable_by_phone_number';
    const response = await this.send(
      operation,
      {
        verb: 'PUT',
        path: '/v2/accounts/phone_number_discoverability',
        headers: [CONTENT_TYPE_JSON],
        body: jsonBody({ discoverableByPhoneNumber: discoverable }),
      },
      options
    );
    expectSuccess(response, operation);
  }

  async setRegistrationLock({ svrKey }: { svrKey: SvrKey }, options?: RequestOptions): Promise<void> {
    const operation = 'AuthenticatedChatConnection_set_registration_lock';
    const response = await this.send(
      operation,
      {
        verb: 'PUT',
        path: '/v1/accounts/registration_lock',
        headers: [CONTENT_TYPE_JSON],
        body: jsonBody({ registrationLock: toHex(svrKey.deriveRegistrationLock()) }),
      },
      options
    );
    expectSuccess(response, operation);
  }

  async clearRegistrationLock(options?: RequestOptions): Promise<void> {
    const operation = 'AuthenticatedChatConnection_clear_registration_lock';
    const response = await this.send(operation, { verb: 'DELETE', path: '/v1/accounts/registration_lock' }, options);
    expectSuccess(response, operation);
  }

  async deleteAccount(options?: RequestOptions): Promise<void> {
    const operation = 'AuthenticatedChatConnection_delete_account';
    const response = await this.send(operation, { verb: 'DELETE', path: '/v1/accounts/me' }, options);
    expectSuccess(response, operation);
  }
}

export class WebProvisioningConnection {
  constructor(
    private readonly socket: ChatSocket,
    private readonly info: WebConnectionInfo
  ) {}

  disconnect(): Promise<void> {
    return this.socket.disconnect();
  }

  connectionInfo(): WebConnectionInfo {
    return this.info;
  }
}
