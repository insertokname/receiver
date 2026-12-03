// SPDX-License-Identifier: AGPL-3.0-only

// Web build: remembers the account and profile key of each profile key
// credential request for the web build's getProfileKeyCredential
// (web/net/profile-key-requests.ts); the rest of the module is Desktop's.

import { Aci } from '@signalapp/libsignal-client';
import { ProfileKey } from '@signalapp/libsignal-client/zkgroup.js';

import * as Bytes from '../Bytes.std.ts';
import type { ServiceIdString } from '../types/ServiceId.std.ts';
import { generateProfileKeyCredentialRequest as desktopGenerateProfileKeyCredentialRequest } from './zkgroup.node.ts';
import { rememberProfileKeyRequest } from '../../web/net/profile-key-requests.ts';

export * from './zkgroup.node.ts';

export function generateProfileKeyCredentialRequest(
  ...args: Parameters<typeof desktopGenerateProfileKeyCredentialRequest>
): ReturnType<typeof desktopGenerateProfileKeyCredentialRequest> {
  const result = desktopGenerateProfileKeyCredentialRequest(...args);
  const [, serviceId, profileKeyBase64]: [unknown, ServiceIdString, string] = args;
  rememberProfileKeyRequest(result.context, {
    aci: Aci.parseFromServiceIdString(serviceId),
    profileKey: new ProfileKey(Bytes.fromBase64(profileKeyBase64)),
  });
  return result;
}
