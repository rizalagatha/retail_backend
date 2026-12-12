const pool = require("../config/database");
// Dipakai ulang agar dropdown cabang tidak diduplikasi.
const { getCabangOptions } = require("./laporanInvoiceService");

// Jasa SO: nomor SO tercatat sebagai kode barang di baris invoice, mis. K01.SD.2612.0034.
// Segmen ke-2 (SD/SB/BR/TG/DP) adalah kode jenis order.
const SO_REGEX = "^[A-Z0-9]{3}[.][A-Z]{2}[.][0-9]{4}[.][0-9]{4}$";

const JASA_SO_LABEL = {
  SD: "Sablon DTF",
  TG: "DTG",
  DP: "DTF Premium",
  BR: "Bordir",
  SB: "Sablon",
  PL: "Polyflex",
  PM: "Permak",
};

// Isi label sesuai nama di master barang. Selama kosong, laporan menampilkan kodenya.
const JASA_DESIGN_LABEL = {
  "JASA-0001": "Jasa Design Tulisan",
  "JASA-0002": "Jasa Design Gambar",
  "JASA-0003": "Jasa Proof Bordir",
  SAMPLE: "Jasa Sample Barang",
};

const SECONDARY_LABEL = {
  2500053: "STICKER DTF",
  2500060: "STICKER DTF PREMIUM",
  2600085: "DTF ULT",
  2600087: "PATCH BORDIR EMBLEM",
};

const KELOMPOK = {
  JASA_SO: { labels: JASA_SO_LABEL, fallback: (k) => `Lainnya (${k})` },
  JASA_DESIGN: { labels: JASA_DESIGN_LABEL, fallback: (k) => k },
  SECONDARY: { labels: SECONDARY_LABEL, fallback: (k) => k },
};

const KELOMPOK_SQL = `CASE
    WHEN d.invd_kode REGEXP '${SO_REGEX}' THEN 'JASA_SO'
    WHEN d.invd_kode LIKE 'JASA-%' OR d.invd_kode LIKE 'SAMPLE-%' THEN 'JASA_DESIGN'
    ELSE 'SECONDARY'
  END`;
const JENIS_SQL = `CASE
    WHEN d.invd_kode REGEXP '${SO_REGEX}' THEN SUBSTRING(d.invd_kode, 5, 2)
    WHEN d.invd_kode LIKE 'SAMPLE-%' THEN 'SAMPLE'
    ELSE d.invd_kode
  END`;
// Sama dengan rumus baris di laporanInvoiceService, tanpa diskon header dan PPN.
const NILAI_SQL = "d.invd_jumlah * (d.invd_harga - d.invd_diskon)";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 366;
const MAX_DETAIL_ROWS = 20000;

const badRequest = (message, status = 400) =>
  Object.assign(new Error(message), { status });

const validatePeriode = (startDate, endDate) => {
  if (!DATE_RE.test(startDate || "") || !DATE_RE.test(endDate || "")) {
    throw badRequest("Periode wajib diisi (format YYYY-MM-DD).");
  }
  const start = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw badRequest("Tanggal tidak valid.");
  }
  if (end < start) {
    throw badRequest("Tanggal akhir tidak boleh sebelum tanggal awal.");
  }
  if ((end - start) / 86400000 + 1 > MAX_RANGE_DAYS) {
    throw badRequest(`Periode maksimal ${MAX_RANGE_DAYS} hari.`);
  }
};

// Pusat/KDC boleh pilih cabang atau ALL. Selain itu dipaksa ke cabang sendiri,
// apa pun isi query.
const resolveCabang = (user, requested) => {
  const cabangUtama = user && (user.cabangUtama || user.cabang);
  if (!cabangUtama) {
    throw badRequest("Informasi user atau cabang tidak ditemukan.", 403);
  }
  if (cabangUtama !== "KDC") return cabangUtama;
  if (!requested || requested === "ALL") return "ALL";
  if (!/^[A-Z0-9]{3}$/.test(requested)) {
    throw badRequest("Kode cabang tidak valid.");
  }
  return requested;
};

const buildScope = ({ startDate, endDate }, cabang) => {
  const params = [startDate, endDate, Object.keys(SECONDARY_LABEL)];
  let cabangCond = "AND LEFT(h.inv_nomor, 3) <> 'KDC'";
  if (cabang !== "ALL") {
    cabangCond = "AND LEFT(h.inv_nomor, 3) = ?";
    params.push(cabang);
  }
  const where = `h.inv_sts_pro = 0
    AND h.inv_tanggal BETWEEN ? AND ?
    AND d.invd_jumlah > 0
    AND (d.invd_kode REGEXP '${SO_REGEX}' OR d.invd_kode LIKE 'JASA-%' OR d.invd_kode LIKE 'SAMPLE-%' OR d.invd_kode IN (?))
    ${cabangCond}`;
  return { where, params };
};

const labelOf = (kelompok, kode) => {
  const { labels, fallback } = KELOMPOK[kelompok];
  return labels[kode] || fallback(kode);
};

const susunKelompok = (kelompok, perJenis, perKelompok) => {
  const { labels } = KELOMPOK[kelompok];
  const known = Object.keys(labels);
  const byKode = new Map(
    perJenis
      .filter((r) => r.kelompok === kelompok)
      .map((r) => [r.jenis_kode, r]),
  );
  const tambahan = [...byKode.keys()].filter((k) => !known.includes(k)).sort();

  const rows = [...known, ...tambahan].map((kode) => {
    const r = byKode.get(kode);
    return {
      kode,
      label: labelOf(kelompok, kode),
      jmlInvoice: Number(r?.jmlInvoice || 0),
      qty: Number(r?.qty || 0),
      nilai: Math.round(Number(r?.nilai || 0)),
    };
  });

  const totalNilai = rows.reduce((sum, r) => sum + r.nilai, 0);
  const sub = perKelompok.find((r) => r.kelompok === kelompok);
  return {
    rows: rows.map((r) => ({
      ...r,
      persen:
        totalNilai > 0 ? Math.round((r.nilai / totalNilai) * 1000) / 10 : 0,
    })),
    // Qty sengaja tidak dijumlah lintas jenis; satuannya bisa berbeda.
    total: { jmlInvoice: Number(sub?.jmlInvoice || 0), nilai: totalNilai },
  };
};

const calcPersen = (nilai, pembagi) =>
  pembagi > 0 ? Math.round((nilai / pembagi) * 1000) / 10 : 0;

const getRekap = async (filters, user) => {
  const { startDate, endDate } = filters;
  validatePeriode(startDate, endDate);
  const cabang = resolveCabang(user, filters.cabang);
  const { where, params } = buildScope(filters, cabang);

  // Scope total omset keseluruhan (periode & cabang sama, seluruh item)
  const omsetParams = [startDate, endDate];
  let omsetCabangCond = "AND LEFT(h.inv_nomor, 3) <> 'KDC'";
  if (cabang !== "ALL") {
    omsetCabangCond = "AND LEFT(h.inv_nomor, 3) = ?";
    omsetParams.push(cabang);
  }

  const dasar = `FROM tinv_hdr h
    JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
    WHERE ${where}`;

  const [[perJenis], [perKelompok], [[omsetRow]]] = await Promise.all([
    pool.query(
      `SELECT ${KELOMPOK_SQL} AS kelompok,
              ${JENIS_SQL} AS jenis_kode,
              COUNT(DISTINCT h.inv_nomor) AS jmlInvoice,
              SUM(d.invd_jumlah) AS qty,
              SUM(${NILAI_SQL}) AS nilai
       ${dasar}
       GROUP BY kelompok, jenis_kode`,
      params,
    ),
    pool.query(
      `SELECT ${KELOMPOK_SQL} AS kelompok,
              COUNT(DISTINCT h.inv_nomor) AS jmlInvoice
       ${dasar}
       GROUP BY kelompok`,
      params,
    ),
    pool.query(
      `SELECT COALESCE(SUM(${NILAI_SQL}), 0) AS totalOmset
       FROM tinv_hdr h
       JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
       WHERE h.inv_sts_pro = 0
         AND h.inv_tanggal BETWEEN ? AND ?
         AND d.invd_jumlah > 0
         ${omsetCabangCond}`,
      omsetParams,
    ),
  ]);

  const totalOmset = Math.round(Number(omsetRow?.totalOmset || 0));

  const jasaSo = susunKelompok("JASA_SO", perJenis, perKelompok);
  const jasaDesign = susunKelompok("JASA_DESIGN", perJenis, perKelompok);
  const secondary = susunKelompok("SECONDARY", perJenis, perKelompok);

  jasaSo.total.persenOmset = calcPersen(jasaSo.total.nilai, totalOmset);
  jasaDesign.total.persenOmset = calcPersen(jasaDesign.total.nilai, totalOmset);
  secondary.total.persenOmset = calcPersen(secondary.total.nilai, totalOmset);

  const totalNilaiJasa = jasaSo.total.nilai + jasaDesign.total.nilai;

  return {
    periode: { startDate, endDate },
    cabang,
    jasaSo,
    jasaDesign,
    secondary,
    totalNilaiJasa,
    totalOmset,
    persenJasaDariOmset: calcPersen(totalNilaiJasa, totalOmset),
    persenSecondaryDariOmset: calcPersen(secondary.total.nilai, totalOmset),
  };
};

const getDetail = async (filters, user) => {
  const { startDate, endDate, kelompok, jenis } = filters;
  validatePeriode(startDate, endDate);
  const cabang = resolveCabang(user, filters.cabang);

  let { where, params } = buildScope(filters, cabang);

  if (kelompok) {
    if (!Object.keys(KELOMPOK).includes(kelompok)) {
      throw badRequest("Kelompok tidak valid.");
    }
    where += ` AND ${KELOMPOK_SQL} = ?`;
    params.push(kelompok);
    if (jenis) {
      where += ` AND ${JENIS_SQL} = ?`;
      params.push(jenis);
    }
  }

  const [rows] = await pool.query(
    `SELECT DATE_FORMAT(h.inv_tanggal, '%Y-%m-%d') AS tanggal,
            h.inv_nomor AS invoice,
            LEFT(h.inv_nomor, 3) AS cabang,
            h.inv_cus_kode AS kodeCustomer,
            c.cus_nama AS customer,
            ${KELOMPOK_SQL} AS kelompok,
            ${JENIS_SQL} AS jenis_kode,
            d.invd_kode AS kode,
            d.invd_jumlah AS qty,
            d.invd_harga AS harga,
            d.invd_diskon AS diskon,
            ${NILAI_SQL} AS nilai
     FROM tinv_hdr h
     JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
     LEFT JOIN tcustomer c ON c.cus_kode = h.inv_cus_kode
     WHERE ${where}
     ORDER BY h.inv_tanggal, h.inv_nomor, d.invd_nourut
     LIMIT ${MAX_DETAIL_ROWS + 1}`,
    params,
  );

  const truncated = rows.length > MAX_DETAIL_ROWS;
  return {
    truncated,
    maxRows: MAX_DETAIL_ROWS,
    rows: rows.slice(0, MAX_DETAIL_ROWS).map((r) => ({
      ...r,
      label: labelOf(r.kelompok, r.jenis_kode),
      qty: Number(r.qty),
      harga: Number(r.harga),
      diskon: Number(r.diskon),
      nilai: Math.round(Number(r.nilai)),
    })),
  };
};

module.exports = { getRekap, getDetail, getCabangOptions };
