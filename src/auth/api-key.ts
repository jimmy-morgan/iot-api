import type { FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import { digestEquals, sha256 } from '../lib/crypto.js';

declare module 'fastify' {
  interface FastifyRequest {
    authenticated: boolean;
    apiKeyDigest: Buffer | null;
  }
}

export function createMarkApiKey(apiKey: string): onRequestAsyncHookHandler {
  const expected = sha256(apiKey);
  return async function markApiKey(request: FastifyRequest) {
    const header = request.headers['x-api-key'];
    request.authenticated = false;
    request.apiKeyDigest = null;
    if (typeof header !== 'string') return;
    const digest = sha256(header);
    request.apiKeyDigest = digest;
    request.authenticated = digestEquals(digest, expected);
  };
}

export async function requireApiKey(request: FastifyRequest, reply: FastifyReply) {
  if (!request.authenticated) return reply.status(401).send({ error: 'unauthorized' });
}
