// Owner-run operations (GitHub Actions through /run) report why they failed
// without private data. The platform passes an uncaught exception's message to
// the caller; this message keeps only the static operation name, how many
// database calls and rows the run made, the error class and its text with every
// digit, quoted value and non-ASCII character removed.
export function countedDb(db) {
  const counter = { calls: 0, rows: 0 };
  return { counter, db: {
    run: (...args) => { counter.calls++; return db.run(...args); },
    get: async (...args) => { counter.calls++; const row = await db.get(...args); if (row) counter.rows++; return row; },
    all: async (...args) => { counter.calls++; const rows = await db.all(...args); counter.rows += Array.isArray(rows) ? rows.length : 0; return rows; },
  } };
}
export function redact(text) {
  return String(text ?? '')
    .replace(/(["'`«“„])[^"'`»”“]*(["'`»”“])/g, '~')
    .replace(/\d+/g, '#')
    .replace(/[^ -~]+/g, '~')
    .replace(/["'`]/g, '~')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}
export function diagnosticError(operation, counter, error) {
  const op = /^[a-z_]{1,40}$/.test(operation || '') ? operation : 'unknown';
  const kind = /^[A-Za-z]{1,30}$/.test(error?.name || '') ? error.name : 'Error';
  return new Error(`diag op=${op} calls=${counter.calls} rows=${counter.rows} ${kind}: ${redact(error?.message)}`);
}
