import { neon } from "@neondatabase/serverless";

const sql = neon(process.env.DATABASE_URL);
const ROW_ID = "default";

let tableReady = false;
async function ensureTable() {
  if (tableReady) return;
  await sql`
    CREATE TABLE IF NOT EXISTS protocol_state (
      id          text PRIMARY KEY,
      data        jsonb       NOT NULL,
      revision    bigint      NOT NULL DEFAULT 0,
      updated_at  timestamptz NOT NULL DEFAULT now()
    )`;
  tableReady = true;
}

const EMPTY = { peptides: [], logs: [], tombstones: {} };

/**
 * Same rule the app uses: for each peptide or dose, the most recently edited
 * copy wins, and a delete beats any edit older than it. That way two phones
 * can both make changes offline without either one wiping the other.
 */
function mergeDocs(a = EMPTY, b = EMPTY) {
  const tombs = { ...(a.tombstones || {}) };
  Object.entries(b.tombstones || {}).forEach(([id, ts]) => {
    tombs[id] = Math.max(tombs[id] || 0, ts);
  });

  const pick = (x = [], y = []) => {
    const best = new Map();
    x.concat(y).forEach((r) => {
      if (!r || !r.id) return;
      const prev = best.get(r.id);
      if (!prev || (r._ts || 0) > (prev._ts || 0)) best.set(r.id, r);
    });
    return [...best.values()].filter(
      (r) => !(tombs[r.id] && tombs[r.id] >= (r._ts || 0))
    );
  };

  return {
    peptides: pick(a.peptides, b.peptides),
    logs: pick(a.logs, b.logs),
    tombstones: tombs,
  };
}

// Tombstones are tiny but they'd accumulate forever, so drop ones older than a year.
function pruneTombstones(doc) {
  const cutoff = Date.now() - 365 * 24 * 60 * 60 * 1000;
  const kept = {};
  Object.entries(doc.tombstones || {}).forEach(([id, ts]) => {
    if (ts >= cutoff) kept[id] = ts;
  });
  return { ...doc, tombstones: kept };
}

function authorized(req) {
  const expected = process.env.SYNC_TOKEN;
  if (!expected) return false;
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : header;
  return token === expected;
}

async function readDoc() {
  const rows = await sql`SELECT data, revision FROM protocol_state WHERE id = ${ROW_ID}`;
  if (!rows.length) return { data: EMPTY, revision: 0 };
  return { data: rows[0].data || EMPTY, revision: Number(rows[0].revision) };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") return res.status(204).end();

  if (!process.env.DATABASE_URL) {
    return res.status(500).json({ error: "DATABASE_URL is not set on this deployment" });
  }
  if (!process.env.SYNC_TOKEN) {
    return res.status(500).json({ error: "SYNC_TOKEN is not set on this deployment" });
  }
  if (!authorized(req)) {
    return res.status(401).json({ error: "Passphrase rejected" });
  }

  if (req.method !== "GET" && req.method !== "PUT" && req.method !== "POST") {
    res.setHeader("Allow", "GET, PUT, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    await ensureTable();

    if (req.method === "GET") {
      const current = await readDoc();
      return res.status(200).json(current);
    }

    if (req.method === "PUT" || req.method === "POST") {
      const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
      const incoming = body.data || EMPTY;
      if (!Array.isArray(incoming.peptides) || !Array.isArray(incoming.logs)) {
        return res.status(400).json({ error: "Body must be { data: { peptides, logs, tombstones } }" });
      }

      const current = await readDoc();
      const merged = pruneTombstones(mergeDocs(current.data, incoming));
      const revision = current.revision + 1;

      await sql`
        INSERT INTO protocol_state (id, data, revision, updated_at)
        VALUES (${ROW_ID}, ${JSON.stringify(merged)}::jsonb, ${revision}, now())
        ON CONFLICT (id) DO UPDATE
          SET data = EXCLUDED.data,
              revision = EXCLUDED.revision,
              updated_at = now()`;

      return res.status(200).json({ data: merged, revision });
    }
  } catch (err) {
    return res.status(500).json({ error: err.message || "Server error" });
  }
}
