import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import type { FastifyInstance } from 'fastify';

export const DOCS_PATH = '/docs';

/** OpenAPI 3.1 document at /docs/json and Swagger UI at /docs, built from the route schemas. */
export async function registerDocs(app: FastifyInstance): Promise<void> {
  await app.register(fastifySwagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'iot-api',
        description:
          'Receives Tive webhook payloads, transforms them to the PAXAFE sensor and location formats and stores ' +
          'them. Every /api route takes the `x-api-key` header.',
        version: '1.0.0',
      },
      components: {
        securitySchemes: { apiKey: { type: 'apiKey', in: 'header', name: 'x-api-key' } },
      },
      tags: [
        { name: 'webhook', description: 'Tive ingestion' },
        { name: 'jobs', description: 'What the worker did with a webhook' },
        { name: 'readings', description: 'Stored readings' },
        { name: 'quarantine', description: 'Rejected payloads kept for review and replay' },
        { name: 'health', description: 'Liveness and readiness' },
      ],
    },
  });
  // staticCSP lets the UI's own assets run under helmet's default Content-Security-Policy.
  await app.register(fastifySwaggerUi, { routePrefix: DOCS_PATH, staticCSP: true });
}
