import { isPostgresUnavailable, ServiceUnavailableError } from '../lib/errors.js';

/** Runs a query and turns a PostgreSQL outage into a 503. */
export async function query<T>(run: () => PromiseLike<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (isPostgresUnavailable(err)) throw new ServiceUnavailableError({ cause: err });
    throw err;
  }
}
