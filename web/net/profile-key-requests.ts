// SPDX-License-Identifier: AGPL-3.0-only
//
// The account and profile key behind each profile key credential request
// Desktop makes. libsignal's getProfileKeyCredential reads them from the
// request context inside Rust (it sends the request over gRPC); the web
// build sends it as the chat server's REST request, whose path names the
// account and the profile key version, so it needs them in JavaScript too.
// Filled by ts/util/zkgroup.web.ts when Desktop creates the context.

import type { Aci } from '@signalapp/libsignal-client';
import type { ProfileKey, ProfileKeyCredentialRequestContext } from '@signalapp/libsignal-client/zkgroup.js';

export type ProfileKeyRequest = Readonly<{ aci: Aci; profileKey: ProfileKey }>;

const requests = new WeakMap<ProfileKeyCredentialRequestContext, ProfileKeyRequest>();

export function rememberProfileKeyRequest(context: ProfileKeyCredentialRequestContext, request: ProfileKeyRequest): void {
  requests.set(context, request);
}

export function getProfileKeyRequest(context: ProfileKeyCredentialRequestContext): ProfileKeyRequest | undefined {
  return requests.get(context);
}
