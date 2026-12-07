import { getPool } from './db.js';
import type { DbEntry } from './config.js';
import { shapeRows } from './output.js';
import { parseShowplan } from './showplan.js';

/** A SHOWPLAN result set is a single column holding the plan XML. */
function isShowplan(rs: any): boolean {
  if (!rs || !rs.length) return false;
  const row = rs[0];
  const keys = Object.keys(row);
  return (
    keys.length === 1 &&
    typeof row[keys[0]] === 'string' &&
    row[keys[0]].includes('<ShowPlanXML')
  );
}

// Table 'Orders'. Scan count 1, logical reads 1284, physical reads 0, ...
const IO_RE =
  /Table '([^']+)'\. Scan count (\d+), logical reads (\d+), physical reads (\d+)(?:, page server reads \d+)?, read-ahead reads (\d+)/g;

function parseIo(infos: string[]) {
  const text = infos.join('\n');
  const out: any[] = [];
  IO_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IO_RE.exec(text)) !== null) {
    out.push({
      table: m[1],
      scan_count: Number(m[2]),
      logical_reads: Number(m[3]),
      physical_reads: Number(m[4]),
      read_ahead_reads: Number(m[5]),
    });
  }
  return out;
}

/** Fallback timing from STATISTICS TIME text (last block = execution time). */
function parseTime(infos: string[]) {
  const re = /CPU time = (\d+) ms,\s+elapsed time = (\d+) ms/g;
  let last: { cpu_ms: number; elapsed_ms: number } | undefined;
  let m: RegExpExecArray | null;
  const text = infos.join('\n');
  while ((m = re.exec(text)) !== null) {
    last = { cpu_ms: Number(m[1]), elapsed_ms: Number(m[2]) };
  }
  return last;
}

export async function runQuery(db: DbEntry, cleanSql: string, maxRows: number) {
  const pool = await getPool(db);
  const result: any = await pool.request().query(cleanSql);
  const recordsets: any[] = result.recordsets ?? [];
  const data = recordsets.filter((rs) => !isShowplan(rs));
  const rows = data.length ? data[data.length - 1] : [];
  const truncated = rows.length > maxRows;
  return {
    row_count: rows.length,
    truncated,
    ...shapeRows(truncated ? rows.slice(0, maxRows) : rows, rows.columns),
  };
}

/** Error 262: "SHOWPLAN permission denied in database '...'". */
const isShowplanDenied = (err: any) =>
  err?.number === 262 || /SHOWPLAN permission denied/i.test(String(err?.message ?? ''));

const NO_PLAN =
  'no execution plan was collected (operators, missing_indexes and warnings are omitted). ' +
  'Timing and io_by_table are complete. ';
const PLAN_OFF =
  'Plan collection is off for this database, so ' + NO_PLAN +
  'An administrator can enable it with "showplan": true (or MSSQL_SHOWPLAN=true) ' +
  'if the login has SHOWPLAN permission.';
const PLAN_DENIED =
  'The login lacks SHOWPLAN permission, so ' + NO_PLAN + 'To enable plans: GRANT SHOWPLAN TO <user>.';

/** Per database: whether the login may collect plans. Asked once, then remembered. */
const showplanAllowed = new Map<string, boolean>();

async function canShowplan(db: DbEntry): Promise<boolean> {
  const known = showplanAllowed.get(db.name);
  if (known !== undefined) return known;
  let allowed = true; // if the probe itself fails, try the plan and let error 262 decide
  try {
    const pool = await getPool(db);
    const r: any = await pool
      .request()
      .query("SELECT HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'SHOWPLAN') AS ok");
    allowed = r.recordset?.[0]?.ok !== 0;
  } catch {
    /* keep the optimistic default */
  }
  showplanAllowed.set(db.name, allowed);
  return allowed;
}

/** Run the statement with statistics on; `withPlan` adds STATISTICS XML (needs SHOWPLAN). */
async function runWithStats(db: DbEntry, cleanSql: string, withPlan: boolean) {
  // Separate pools, so these session settings never reach a connection `query` uses.
  const pool = await getPool(db, withPlan ? 'plan' : 'stats');
  const request = pool.request();

  // STATISTICS IO / TIME arrive on the info-message channel, separate from rows.
  const infos: string[] = [];
  request.on('info', (info: any) => {
    if (info?.message) infos.push(String(info.message));
  });

  const batch = [
    ...(withPlan ? ['SET STATISTICS XML ON;'] : []),
    'SET STATISTICS IO ON;',
    'SET STATISTICS TIME ON;',
    cleanSql + ';',
    ...(withPlan ? ['SET STATISTICS XML OFF;'] : []),
    'SET STATISTICS IO OFF;',
    'SET STATISTICS TIME OFF;',
  ].join('\n');

  const result: any = await request.query(batch);
  return { recordsets: (result.recordsets ?? []) as any[], infos };
}

export async function runAnalyze(
  db: DbEntry,
  cleanSql: string,
  maxRows: number,
  includePlanXml: boolean
) {
  // Plans are opt-in, and optional even then: without SHOWPLAN the query still runs
  // and reports IO and timing.
  let withPlan = db.showplan && (await canShowplan(db));
  let run;
  try {
    run = await runWithStats(db, cleanSql, withPlan);
  } catch (err) {
    // The probe covers the connected database only; a cross-database query can still be
    // denied. Retry without the plan, but only where a second run cannot repeat a write.
    if (!withPlan || !isShowplanDenied(err) || !db.readonly) throw err;
    withPlan = false;
    run = await runWithStats(db, cleanSql, false);
  }
  const { recordsets, infos } = run;

  let planXml: string | null = null;
  const data: any[] = [];
  for (const rs of recordsets) {
    if (isShowplan(rs)) planXml = rs[0][Object.keys(rs[0])[0]];
    else data.push(rs);
  }

  const rows = data.length ? data[data.length - 1] : [];
  const truncated = rows.length > maxRows;
  const plan = planXml ? parseShowplan(planXml) : null;

  return {
    row_count: rows.length,
    truncated,
    ...shapeRows(truncated ? rows.slice(0, maxRows) : rows, rows.columns),
    timing: plan?.timing ?? parseTime(infos),
    io_by_table: parseIo(infos),
    statement: plan?.statement,
    operators: plan?.operators,
    missing_indexes: plan?.missing_indexes,
    warnings: plan?.warnings,
    ...(withPlan ? {} : { plan_unavailable: db.showplan ? PLAN_DENIED : PLAN_OFF }),
    ...(includePlanXml ? { plan_xml: planXml } : {}),
  };
}
