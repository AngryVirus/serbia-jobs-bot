import { db, api, fetch, InputFile } from 'sdk';
import { administer } from '../lib/admin.js';
import { countedDb, diagnosticError } from '../lib/diagnostics.js';
export default async function(input, ctx) {
  const counted = countedDb(db);
  try {
    return await administer(input,ctx,{ db: counted.db, api, fetch, InputFile });
  } catch (error) {
    throw diagnosticError(input?.operation, counted.counter, error);
  }
}
