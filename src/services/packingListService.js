const pool = require("../config/database");

// KDC & KBS boleh melihat semua cabang tujuan (sama dengan getCabangList)
const isPrivileged = (user) => ["KDC", "KBS"].includes(user?.cabang);

// Satu sumber filter untuk getList & exportDetails.
// Alias wajib: h = tpacking_list_hdr
const buildPackingListFilter = (
  { startDate, endDate, kodeBarang, cabang, status, search },
  user,
) => {
  // Predikat tanggal aman untuk DATE maupun DATETIME
  const conditions = [
    "h.pl_tanggal >= ?",
    "h.pl_tanggal < DATE_ADD(?, INTERVAL 1 DAY)",
  ];
  const params = [startDate, endDate];

  // Cabang Tujuan (Store)
  if (isPrivileged(user)) {
    // Perilaku lama: kosong / ALL / KDC = semua tujuan
    if (cabang && cabang !== "KDC" && cabang !== "ALL") {
      conditions.push("h.pl_cab_tujuan = ?");
      params.push(cabang);
    }
  } else {
    // Selain KDC/KBS dipaksa ke cabangnya sendiri; kosong => tidak ada hasil
    conditions.push("h.pl_cab_tujuan = ?");
    params.push(user?.cabang ?? "");
  }

  // Filter status di level DB (O = Open, C = Closed)
  if (status === "O" || status === "C") {
    conditions.push("h.pl_status = ?");
    params.push(status);
  }

  // Pencarian nomor PL / keterangan
  const keyword = search ? String(search).trim() : "";
  if (keyword) {
    conditions.push("(h.pl_nomor LIKE ? OR h.pl_ket LIKE ?)");
    params.push(`%${keyword}%`, `%${keyword}%`);
  }

  // Filter item: EXISTS menggantikan INNER JOIN + GROUP BY
  if (kodeBarang) {
    conditions.push(
      "EXISTS (SELECT 1 FROM tpacking_list_dtl d WHERE d.pld_nomor = h.pl_nomor AND d.pld_kode = ?)",
    );
    params.push(kodeBarang);
  } else {
    // Perilaku lama: hanya PL yang punya detail
    conditions.push(
      "EXISTS (SELECT 1 FROM tpacking_list_dtl d WHERE d.pld_nomor = h.pl_nomor)",
    );
  }

  return { where: conditions.join("\n      AND "), params };
};

/**
 * Mengambil daftar Packing List.
 */
const getList = async (filters, user) => {
  const { where, params } = buildPackingListFilter(filters, user);

  const query = `
    SELECT 
        h.pl_nomor AS Nomor,
        h.pl_tanggal AS Tanggal,
        LEFT(h.pl_nomor, 3) AS Cabang_Asal,
        h.pl_cab_tujuan AS Store,
        g.gdg_nama AS Nama_Store,
        h.pl_mt_nomor AS NoMinta,
        m.mt_tanggal AS TglMinta,
        CASE 
            WHEN h.pl_status = 'O' THEN 'OPEN'
            WHEN h.pl_status = 'C' AND (sj.sj_noterima IS NULL OR sj.sj_noterima = '') THEN 'SENT'
            WHEN h.pl_status = 'C' AND sj.sj_noterima <> '' THEN 'RECEIVED'
            ELSE h.pl_status 
        END AS Status,
        IFNULL(sj.sj_noterima, '-') AS NoTerima,
        IFNULL(h.pl_sj_nomor, '-') AS NoSJFinal,
        h.pl_ket AS Keterangan,
        h.user_create AS Usr
    FROM tpacking_list_hdr h
    LEFT JOIN tgudang g ON g.gdg_kode = h.pl_cab_tujuan
    LEFT JOIN tdc_sj_hdr sj ON sj.sj_nomor = h.pl_sj_nomor
    LEFT JOIN tmintabarang_hdr m ON m.mt_nomor = h.pl_mt_nomor
    WHERE ${where}
    ORDER BY h.pl_tanggal DESC, h.pl_nomor DESC
  `;

  const [rows] = await pool.query(query, params);
  return rows;
};

/**
 * Mengambil detail item untuk accordion/expand.
 */
const getDetails = async (nomor, user) => {
  const conditions = ["d.pld_nomor = ?"];
  const params = [nomor];

  // Selain KDC/KBS hanya boleh melihat PL yang ditujukan ke cabangnya
  if (!isPrivileged(user)) {
    conditions.push("h.pl_cab_tujuan = ?");
    params.push(user?.cabang ?? "");
  }

  const query = `
    SELECT 
        d.pld_kode AS Kode,
        TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS Nama,
        d.pld_ukuran AS Ukuran,
        d.pld_jumlah AS Jumlah
    FROM tpacking_list_dtl d
    JOIN tpacking_list_hdr h ON h.pl_nomor = d.pld_nomor
    LEFT JOIN tbarangdc a ON a.brg_kode = d.pld_kode
    WHERE ${conditions.join(" AND ")}
    ORDER BY d.pld_kode, d.pld_ukuran;
  `;
  const [rows] = await pool.query(query, params);
  return rows;
};

/**
 * Menghapus Packing List (Hanya jika status masih OPEN/Belum jadi SJ).
 */
const remove = async (nomor) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // Cek Status dulu
    const [headers] = await connection.query(
      "SELECT pl_status, pl_sj_nomor FROM tpacking_list_hdr WHERE pl_nomor = ?",
      [nomor],
    );

    if (headers.length === 0) throw new Error("Data tidak ditemukan.");

    if (headers[0].pl_status === "C" || headers[0].pl_sj_nomor) {
      throw new Error(
        `Packing List sudah diproses menjadi SJ Final (${headers[0].pl_sj_nomor}). Tidak bisa dihapus.`,
      );
    }

    await connection.query("DELETE FROM tpacking_list_hdr WHERE pl_nomor = ?", [
      nomor,
    ]);
    await connection.query(
      "DELETE FROM tpacking_list_dtl WHERE pld_nomor = ?",
      [nomor],
    );

    await connection.commit();
    return { message: `Packing List ${nomor} berhasil dihapus.` };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

/**
 * Export data detail untuk Excel: dokumen dari getList (filter, urutan, dan
 * kolom identik dengan halaman), lalu baris barang dengan satu query ringan.
 */
const exportDetails = async (filters, user) => {
  const headers = await getList(filters, user);
  if (headers.length === 0) return [];

  // Bila filter barang aktif, hanya baris barang itu yang diexport
  const kode = filters.kodeBarang || null;

  const [lines] = await pool.query(
    `SELECT
        d.pld_nomor AS Nomor,
        d.pld_kode AS Kode,
        TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS NamaBarang,
        d.pld_ukuran AS Ukuran,
        d.pld_jumlah AS Jumlah
     FROM tpacking_list_dtl d
     LEFT JOIN tbarangdc a ON a.brg_kode = d.pld_kode
     WHERE d.pld_nomor IN (?)
       AND (? IS NULL OR d.pld_kode = ?)
     ORDER BY d.pld_nomor, d.pld_kode, d.pld_ukuran`,
    [headers.map((h) => h.Nomor), kode, kode],
  );

  const byDoc = new Map();
  for (const line of lines) {
    if (!byDoc.has(line.Nomor)) byDoc.set(line.Nomor, []);
    byDoc.get(line.Nomor).push(line);
  }

  // Urutan dokumen mengikuti getList
  const result = [];
  for (const h of headers) {
    for (const line of byDoc.get(h.Nomor) ?? []) {
      result.push({ ...h, ...line });
    }
  }
  return result;
};

// Ambil list cabang untuk filter (reuse logic existing SJ)
const getCabangList = async (user) => {
  let query = "";
  const params = [];

  // Izinkan KDC dan KBS untuk melihat daftar semua gudang
  if (user.cabang === "KDC" || user.cabang === "KBS") {
    query = `SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang ORDER BY gdg_kode`;
  } else {
    // Cabang lain hanya bisa melihat cabangnya sendiri
    query = `SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang WHERE gdg_kode = ? ORDER BY gdg_kode`;
    params.push(user.cabang);
  }

  const [rows] = await pool.query(query, params);
  return rows;
};

module.exports = {
  getList,
  getDetails,
  remove,
  exportDetails,
  getCabangList,
};
