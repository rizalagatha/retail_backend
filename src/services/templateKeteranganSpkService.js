const pool = require("../config/database");

const FIELD_COLUMN = {
  JENISKAOS: "brg_jeniskaos",
  LENGAN: "brg_lengan",
  JENISKAIN: "brg_jeniskain",
};
const OPERATORS = ["EQ", "CONTAINS", "WORD"];
const BAGIAN_URUT = ["JUDUL", "SPEK", "AKSESORIS", "PACKING"];
const MAX_BARIS = 40;

const defaultKet = (kode) =>
  `Auto-generate dari Rekomendasi SPK — SKU: ${kode}`;

const norm = (v) =>
  String(v ?? "")
    .trim()
    .toUpperCase();
const splitNilai = (v) =>
  String(v ?? "")
    .split(",")
    .map(norm)
    .filter(Boolean);

const httpError = (status, message) => {
  const err = new Error(message);
  err.status = status;
  return err;
};

// ───────────────────────── MATCHING ─────────────────────────

const matchKriteria = (k, item) => {
  const target = norm(item[FIELD_COLUMN[k.field]]);
  const nilai = splitNilai(k.nilai);
  if (!target || nilai.length === 0) return false;

  switch (k.op) {
    case "EQ":
      return nilai.some((n) => target === n);
    case "CONTAINS":
      return nilai.some((n) => target.includes(n));
    case "WORD": {
      const tokens = target.split(/[^A-Z0-9]+/).filter(Boolean);
      return nilai.some((n) => tokens.includes(n));
    }
    default:
      return false;
  }
};

// Template tanpa kriteria TIDAK PERNAH cocok (supaya tidak menelan semua barang)
const findMatches = (templates, item) =>
  templates.filter(
    (t) =>
      t.kriteria.length > 0 && t.kriteria.every((k) => matchKriteria(k, item)),
  );

// Urutan teks selalu: JUDUL → SPEK → AKSESORIS → PACKING
const composeTeks = (t) =>
  BAGIAN_URUT.flatMap((b) =>
    t.baris.filter((r) => r.bagian === b).map((r) => r.teks),
  ).join("\n");

// Dipanggil generateBulkSpk. Hasil sudah CRLF (wajib untuk TMemo Delphi).
const buildKeterangan = (item, kode, templates) => {
  const winner = findMatches(templates, item)[0];
  const teks = winner ? composeTeks(winner) : "";
  const hasil = teks.trim() ? teks : defaultKet(kode);
  return hasil.replace(/\r?\n/g, "\r\n");
};

// ───────────────────────── BROWSE ─────────────────────────

const loadTemplates = async (db = pool, { aktifSaja = true } = {}) => {
  const [hdr] = await db.query(
    `SELECT tk_id, tk_kode, tk_nama, tk_urut, tk_aktif, user_modified, date_modified
     FROM tspk_template_ket
     ${aktifSaja ? "WHERE tk_aktif = 1" : ""}
     ORDER BY tk_urut, tk_id`,
  );
  if (hdr.length === 0) return [];

  const ids = hdr.map((h) => h.tk_id);
  const [kri] = await db.query(
    `SELECT tkk_tk_id AS tkId, tkk_field AS field, tkk_op AS op, tkk_nilai AS nilai
     FROM tspk_template_ket_kriteria WHERE tkk_tk_id IN (?) ORDER BY tkk_id`,
    [ids],
  );
  const [bar] = await db.query(
    `SELECT tkb_tk_id AS tkId, tkb_bagian AS bagian, tkb_teks AS teks
     FROM tspk_template_ket_baris WHERE tkb_tk_id IN (?) ORDER BY tkb_urut, tkb_id`,
    [ids],
  );

  const group = (rows) => {
    const m = new Map();
    for (const r of rows) {
      if (!m.has(r.tkId)) m.set(r.tkId, []);
      m.get(r.tkId).push(r);
    }
    return m;
  };
  const kriBy = group(kri);
  const barBy = group(bar);

  return hdr.map((h) => ({
    id: h.tk_id,
    kode: h.tk_kode,
    nama: h.tk_nama,
    urut: h.tk_urut,
    aktif: Boolean(h.tk_aktif),
    userModified: h.user_modified,
    dateModified: h.date_modified,
    kriteria: (kriBy.get(h.tk_id) || []).map(({ field, op, nilai }) => ({
      field,
      op,
      nilai,
    })),
    baris: (barBy.get(h.tk_id) || []).map(({ bagian, teks }) => ({
      bagian,
      teks,
    })),
  }));
};

const getList = async () => loadTemplates(pool, { aktifSaja: false });

// Pilihan nilai dari master barang, supaya user memilih, bukan mengetik (anti-typo)
const getOpsi = async () => {
  const kolom = async (col) => {
    const [rows] = await pool.query(
      `SELECT DISTINCT TRIM(${col}) AS v
       FROM tbarangdc
       WHERE brg_aktif = 0 AND IFNULL(TRIM(brg_jeniskaos), '') <> ''
         AND IFNULL(TRIM(${col}), '') <> ''
       ORDER BY v`,
    );
    return rows.map((r) => r.v);
  };
  const [jeniskaos, lengan, jeniskain] = await Promise.all([
    kolom("brg_jeniskaos"),
    kolom("brg_lengan"),
    kolom("brg_jeniskain"),
  ]);
  return { jeniskaos, lengan, jeniskain };
};

// Uji: barang dengan atribut ini kena template mana? Tampilkan SEMUA yang cocok,
// supaya terlihat template mana yang kalah/tertimpa.
const testMatch = async (item) => {
  const templates = await loadTemplates();
  const matches = findMatches(templates, item);
  const winner = matches[0] || null;
  return {
    winnerId: winner ? winner.id : null,
    matches: matches.map((m) => ({ id: m.id, nama: m.nama, urut: m.urut })),
    keterangan: winner ? composeTeks(winner) : defaultKet("(kode barang)"),
  };
};

// ───────────────────────── FORM ─────────────────────────

const validatePayload = (p) => {
  const nama = String(p.nama ?? "").trim();
  if (!nama || nama.length > 100)
    throw httpError(400, "Nama template wajib diisi (maks 100 karakter).");

  const kriteria = (p.kriteria || []).map((k) => ({
    field: norm(k.field),
    op: norm(k.op),
    nilai: splitNilai(k.nilai).join(","),
  }));
  if (kriteria.length === 0)
    throw httpError(
      400,
      "Minimal 1 kriteria. Template tanpa kriteria tidak akan pernah terpakai.",
    );
  for (const k of kriteria) {
    if (!FIELD_COLUMN[k.field])
      throw httpError(400, `Field kriteria tidak dikenal: ${k.field}`);
    if (!OPERATORS.includes(k.op))
      throw httpError(400, `Operator tidak dikenal: ${k.op}`);
    if (!k.nilai || k.nilai.length > 200)
      throw httpError(400, "Nilai kriteria wajib diisi (maks 200 karakter).");
    if (k.op === "WORD" && k.nilai.split(",").some((n) => /[^A-Z0-9]/.test(n)))
      throw httpError(
        400,
        "Operator 'kata utuh' hanya untuk satu kata per nilai.",
      );
  }

  const baris = (p.baris || [])
    .map((b) => ({
      bagian: norm(b.bagian),
      teks: String(b.teks ?? "")
        .replace(/\s*[\r\n]+\s*/g, " ")
        .trim(),
    }))
    .filter((b) => b.teks);
  if (baris.length === 0) throw httpError(400, "Isi template minimal 1 baris.");
  if (baris.length > MAX_BARIS)
    throw httpError(400, `Maksimal ${MAX_BARIS} baris per template.`);
  for (const b of baris) {
    if (!BAGIAN_URUT.includes(b.bagian))
      throw httpError(400, `Bagian tidak dikenal: ${b.bagian}`);
    if (b.teks.length > 300)
      throw httpError(400, "Satu baris maksimal 300 karakter.");
  }

  return { nama, aktif: p.aktif === false ? 0 : 1, kriteria, baris };
};

const saveTemplate = async (payload, id, userKode) => {
  const data = validatePayload(payload);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    let tkId = id ? Number(id) : null;
    if (tkId) {
      const [r] = await conn.query(
        `UPDATE tspk_template_ket
         SET tk_nama = ?, tk_aktif = ?, user_modified = ?, date_modified = NOW()
         WHERE tk_id = ?`,
        [data.nama, data.aktif, userKode, tkId],
      );
      if (r.affectedRows === 0)
        throw httpError(404, "Template tidak ditemukan.");
      await conn.query(
        `DELETE FROM tspk_template_ket_kriteria WHERE tkk_tk_id = ?`,
        [tkId],
      );
      await conn.query(
        `DELETE FROM tspk_template_ket_baris WHERE tkb_tk_id = ?`,
        [tkId],
      );
    } else {
      // Template baru ditaruh paling bawah; geser ke atas lewat urutan bila perlu
      const [[mx]] = await conn.query(
        `SELECT IFNULL(MAX(tk_urut), 0) + 10 AS urut FROM tspk_template_ket`,
      );
      const [r] = await conn.query(
        `INSERT INTO tspk_template_ket (tk_nama, tk_urut, tk_aktif, user_create, date_create)
         VALUES (?, ?, ?, ?, NOW())`,
        [data.nama, mx.urut, data.aktif, userKode],
      );
      tkId = r.insertId;
    }

    await conn.query(
      `INSERT INTO tspk_template_ket_kriteria (tkk_tk_id, tkk_field, tkk_op, tkk_nilai) VALUES ?`,
      [data.kriteria.map((k) => [tkId, k.field, k.op, k.nilai])],
    );
    await conn.query(
      `INSERT INTO tspk_template_ket_baris (tkb_tk_id, tkb_bagian, tkb_urut, tkb_teks) VALUES ?`,
      [data.baris.map((b, i) => [tkId, b.bagian, (i + 1) * 10, b.teks])],
    );

    await conn.commit();
    return { id: tkId };
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
};

const urutkan = async (ids, userKode) => {
  const list = (ids || []).map(Number);
  if (
    list.length === 0 ||
    list.some((n) => !Number.isInteger(n) || n <= 0) ||
    new Set(list).size !== list.length
  )
    throw httpError(400, "Daftar urutan tidak valid.");

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[cnt]] = await conn.query(
      `SELECT COUNT(*) AS n FROM tspk_template_ket`,
    );
    if (Number(cnt.n) !== list.length)
      throw httpError(
        409,
        "Daftar template sudah berubah. Muat ulang lalu atur urutan lagi.",
      );

    for (let i = 0; i < list.length; i++) {
      await conn.query(
        `UPDATE tspk_template_ket
         SET tk_urut = ?, user_modified = ?, date_modified = NOW() WHERE tk_id = ?`,
        [(i + 1) * 10, userKode, list[i]],
      );
    }
    await conn.commit();
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
};

// SO lama aman: keterangan sudah tersimpan sebagai teks di SO saat generate.
const deleteTemplate = async (id) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query(
      `DELETE FROM tspk_template_ket_kriteria WHERE tkk_tk_id = ?`,
      [id],
    );
    await conn.query(
      `DELETE FROM tspk_template_ket_baris WHERE tkb_tk_id = ?`,
      [id],
    );
    const [r] = await conn.query(
      `DELETE FROM tspk_template_ket WHERE tk_id = ?`,
      [id],
    );
    if (r.affectedRows === 0) throw httpError(404, "Template tidak ditemukan.");
    await conn.commit();
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
};

module.exports = {
  loadTemplates,
  buildKeterangan,
  getList,
  getOpsi,
  testMatch,
  saveTemplate,
  urutkan,
  deleteTemplate,
};
