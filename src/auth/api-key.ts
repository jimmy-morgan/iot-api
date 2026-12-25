import type { FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import { digestEquals, sha256 } from '../lib/crypto.js';

declare module 'fastify' {
  interface FastifyRequest {
    authenticated: boolean;
    apiKeyDigest: Buffer | null;
    apiKeyLabel: string | null;
  }
}

export interface ApiKey {
  label: string;
  key: string;
}

export function createMarkApiKey(apiKeys: readonly ApiKey[]): onRequestAsyncHookHandler {
  const expected = apiKeys.map(({ label, key }) => ({ label, digest: sha256(key) }));
  return async function markApiKey(request: FastifyRequest) {
    const header = request.headers['x-api-key'];
    request.authenticated = false;
    request.apiKeyDigest = null;
    request.apiKeyLabel = null;
    if (typeof header !== 'string') return;
    const digest = sha256(header);
    request.apiKeyDigest = digest;
    // Every key is compared, so the time taken doesn't reveal which one (if any) matched.
    for (const { label, digest: candidate } of expected) {
      if (digestEquals(digest, candidate) && !request.authenticated) {
        request.authenticated = true;
        request.apiKeyLabel = label;
      }
    }
  };
}

export async function requireApiKey(request: FastifyRequest, reply: FastifyReply) {
  if (!request.authenticated) return reply.status(401).send({ error: 'unauthorized' });
}
