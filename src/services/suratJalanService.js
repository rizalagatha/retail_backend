const pool = require("../config/database");

// Hanya KDC yang boleh melihat semua store tujuan (sama dengan getCabangList)
const isPrivileged = (user) => user?.cabang === "KDC";

// Nama barang: tbarangdc, fallback ke nama di master garmen.
// Dipakai getDetails & exportDetails supaya export sama dengan baris expand di halaman.
const NAMA_BARANG_SQL = `COALESCE(
        NULLIF(TRIM(CONCAT(
          IFNULL(a.brg_jeniskaos,''), ' ',
          IFNULL(a.brg_tipe,''), ' ',
          IFNULL(a.brg_lengan,''), ' ',
          IFNULL(a.brg_jeniskain,''), ' ',
          IFNULL(a.brg_warna,'')
        )), ''),
        b.brg_nama
      )`;

// Satu sumber filter untuk getList & exportDetails.
// Alias wajib: h = tdc_sj_hdr, d = tdc_sj_dtl
const buildSuratJalanFilter = (
  { startDate, endDate, kodeBarang, cabang },
  user,
) => {
  // Predikat tanggal aman untuk DATE maupun DATETIME
  const conditions = [
    '(h.sj_peminta = "" OR h.sj_peminta IS NULL)',
    "h.sj_tanggal >= ?",
    "h.sj_tanggal < DATE_ADD(?, INTERVAL 1 DAY)",
  ];
  const params = [startDate, endDate];

  if (isPrivileged(user)) {
    // KDC: kosong / ALL = semua store
    if (cabang && cabang !== "ALL") {
      conditions.push("h.sj_kecab = ?");
      params.push(cabang);
    }
  } else {
    // Selain KDC dipaksa ke cabangnya sendiri; kosong => tidak ada hasil
    conditions.push("h.sj_kecab = ?");
    params.push(user?.cabang ?? "");
  }

  if (kodeBarang) {
    conditions.push("d.sjd_kode = ?");
    params.push(kodeBarang);
  }

  return { where: conditions.join("\n          AND "), params };
};

/**
 * Mengambil daftar header Surat Jalan berdasarkan filter.
 * @param {object} filters - Objek berisi startDate, endDate, kodeBarang.
 * @returns {Promise<Array>}
 */
const getList = async (filters) => {
  const { startDate, endDate, kodeBarang, cabang } = filters;
  let params = [startDate, endDate];
  let branchFilter = "";
  let itemFilter = "";

  if (cabang && cabang !== "") {
    branchFilter = "AND h.sj_kecab = ?";
    params.push(cabang);
  }

  if (kodeBarang) {
    itemFilter = "AND d.sjd_kode = ?";
    params.push(kodeBarang);
  }

  const query = `
        SELECT 
            h.sj_nomor AS Nomor,
            h.sj_tanggal AS Tanggal,
            h.sj_kecab AS Store,
            g.gdg_nama AS Nama_Store,
            h.sj_kategori AS Kategori,
            h.sj_mt_nomor AS NoMinta,
            IFNULL(h.sj_manifest_nomor, "") AS NoManifest,
            -- FIX: Cari invoice yang inv_nomor_so nya adalah Nomor SJ (sj_nomor)
            IFNULL((SELECT inv_nomor FROM tinv_hdr WHERE inv_nomor_so = h.sj_nomor LIMIT 1), "") AS NoInvoice,
            m.mt_tanggal AS TglMinta,
            h.sj_noterima AS NomorTerima,
            t.tj_tanggal AS TglTerima,
            h.sj_ket AS Keterangan,
            sj_stbj AS NoSTBJ,
            SUM(d.sjd_jumlah) AS TotalQty,
            IFNULL((
                SELECT IFNULL(
                    IF(pin_acc="" AND pin_dipakai="", "WAIT",
                        IF(pin_acc="Y" AND pin_dipakai="", "ACC",
                            IF(pin_acc="Y" AND pin_dipakai="Y", "",
                                IF(pin_acc="N", "TOLAK", "")
                            )
                        )
                    ), ""
                )
                FROM kencanaprint.tspk_pin5 
                WHERE pin_trs="SURAT JALAN" AND pin_nomor=h.sj_nomor 
                ORDER BY pin_urut DESC LIMIT 1
            ), "") AS Ngedit,
            h.user_create AS Usr,
            sj_closing AS Closing
        FROM tdc_sj_hdr h
        INNER JOIN tdc_sj_dtl d ON d.sjd_nomor = h.sj_nomor
        LEFT JOIN tgudang g ON g.gdg_kode = h.sj_kecab
        LEFT JOIN ttrm_sj_hdr t ON t.tj_nomor = h.sj_noterima
        LEFT JOIN tmintabarang_hdr m ON m.mt_nomor = h.sj_mt_nomor
        WHERE (h.sj_peminta = "" OR h.sj_peminta IS NULL)
          AND h.sj_tanggal BETWEEN ? AND ?
          ${branchFilter}
          ${itemFilter}
        GROUP BY h.sj_nomor 
        ORDER BY h.date_create DESC
    `;

  const [rows] = await pool.query(query, params);
  return rows;
};

/**
 * Mengambil detail item dari sebuah Surat Jalan.
 * @param {string} nomor - Nomor Surat Jalan.
 * @param {object} user - req.user (cabang menentukan akses).
 * @returns {Promise<Array>}
 */
const getDetails = async (nomor, user) => {
  const conditions = ["d.sjd_nomor = ?"];
  const params = [nomor];

  // Selain KDC hanya boleh melihat SJ yang tujuannya cabangnya sendiri
  if (!isPrivileged(user)) {
    conditions.push("h.sj_kecab = ?");
    params.push(user?.cabang ?? "");
  }

  const query = `
    SELECT 
      d.sjd_kode AS Kode,
      ${NAMA_BARANG_SQL} AS Nama,
      d.sjd_ukuran AS Ukuran,
      d.sjd_jumlah AS Jumlah
    FROM tdc_sj_dtl d
    JOIN tdc_sj_hdr h ON h.sj_nomor = d.sjd_nomor
    LEFT JOIN tbarangdc a ON a.brg_kode = d.sjd_kode
    LEFT JOIN kencanaprint.tgarmen_brg b ON b.brg_kode = d.sjd_kode
    WHERE ${conditions.join(" AND ")}
    ORDER BY d.sjd_kode, d.sjd_ukuran
  `;
  const [rows] = await pool.query(query, params);
  return rows;
};

/**
 * Menghapus data Surat Jalan.
 * @param {string} nomor - Nomor Surat Jalan.
 * @returns {Promise<object>}
 */
const remove = async (nomor) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [headers] = await connection.query(
      "SELECT sj_noterima, sj_stbj, sj_closing FROM tdc_sj_hdr WHERE sj_nomor = ?",
      [nomor],
    );
    if (headers.length === 0) {
      throw new Error("Data tidak ditemukan.");
    }
    const sj = headers[0];

    // Migrasi Validasi dari Delphi (cxButton4Click)
    if (sj.sj_noterima) {
      throw new Error("Sudah ada penerimaan. Tidak bisa dihapus.");
    }
    if (sj.sj_stbj) {
      throw new Error("SJ Otomatis dari Terima STBJ. Tidak bisa dihapus.");
    }
    if (sj.sj_closing === "Y") {
      throw new Error("Sudah Closing Stok Opname. Tidak bisa dihapus.");
    }

    await connection.query("DELETE FROM tdc_sj_hdr WHERE sj_nomor = ?", [
      nomor,
    ]);
    await connection.query("DELETE FROM tdc_sj_dtl WHERE sjd_nomor = ?", [
      nomor,
    ]);

    // Log sinkronisasi (jika diperlukan)
    const ccab = nomor.substring(0, 3);
    if (["K02", "K03", "K04", "K05", "K06", "K07", "K08"].includes(ccab)) {
      const logSql = `
                INSERT INTO kencanaprint.tlog_sync (log_tabel, log_nomor, log_cab, log_task, log_sync) 
                VALUES ('tdc_sj_hdr', ?, ?, "DELETE", "Y") 
                ON DUPLICATE KEY UPDATE log_sync="Y"
             `;
      await connection.query(logSql, [nomor, ccab]);
    }

    await connection.commit();
    return { message: `Surat Jalan ${nomor} berhasil dihapus.` };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

/**
 * Mendapatkan status terakhir pengajuan perubahan.
 * @param {string} nomor - Nomor Surat Jalan.
 * @returns {Promise<object>}
 */
const getRequestStatus = async (nomor) => {
  const query = `
        SELECT pin_urut, pin_alasan, pin_dipakai 
        FROM kencanaprint.tspk_pin5 
        WHERE pin_trs="SURAT JALAN" AND pin_nomor = ?
        ORDER BY pin_urut DESC LIMIT 1
    `;
  const [rows] = await pool.query(query, [nomor]);

  if (rows.length === 0) {
    return { nextUrut: 1, alasan: "" };
  }

  const lastRequest = rows[0];
  if (lastRequest.pin_dipakai === "") {
    return { nextUrut: lastRequest.pin_urut, alasan: lastRequest.pin_alasan };
  } else {
    return { nextUrut: lastRequest.pin_urut + 1, alasan: "" };
  }
};

/**
 * Mengajukan permintaan perubahan data.
 * @param {object} payload - Data pengajuan.
 * @returns {Promise<object>}
 */
const submitRequest = async (payload) => {
  const { nomor, tanggal, keterangan, alasan, urut, kdUser } = payload;

  if (!alasan || !alasan.trim()) {
    throw new Error("Alasan harus diisi.");
  }

  const query = `
        INSERT INTO kencanaprint.tspk_pin5 (
            pin_trs, pin_nomor, pin_urut, pin_tgl_trs, pin_ket, 
            pin_tgl_minta, pin_user_minta, pin_alasan
        ) VALUES (
            "SURAT JALAN", ?, ?, ?, ?, NOW(), ?, ?
        ) ON DUPLICATE KEY UPDATE 
            pin_tgl_trs = VALUES(pin_tgl_trs),
            pin_ket = VALUES(pin_ket),
            pin_acc = "",
            pin_dipakai = "",
            pin_tgl_minta = NOW(),
            pin_user_minta = VALUES(pin_user_minta),
            pin_alasan = VALUES(pin_alasan)
    `;

  await pool.query(query, [nomor, urut, tanggal, keterangan, kdUser, alasan]);
  return { message: "Pengajuan perubahan berhasil. Menunggu ACC." };
};

/**
 * Mengambil data yang diformat untuk cetak Surat Jalan.
 * @param {string} nomor - Nomor Surat Jalan.
 * @returns {Promise<object>}
 */
const getPrintData = async (nomor) => {
  // 1. Query untuk header, mengambil data SJ, data store tujuan, dan data perusahaan pengirim
  const headerQuery = `
        SELECT 
            h.sj_nomor,
            h.sj_tanggal,
            h.sj_mt_nomor,
            h.sj_so_nomor,
            h.sj_kategori,
            h.sj_ket,
            h.user_create,
            h.date_create,
            CONCAT(h.sj_kecab, ' - ', g.gdg_nama) AS store,
            src.gdg_inv_nama AS perush_nama,
            src.gdg_inv_alamat AS perush_alamat,
            src.gdg_inv_telp AS perush_telp
        FROM tdc_sj_hdr h
        LEFT JOIN tgudang g ON g.gdg_kode = h.sj_kecab
        LEFT JOIN tgudang src ON src.gdg_kode = LEFT(h.sj_nomor, 3)
        WHERE h.sj_nomor = ?;
    `;
  const [headerRows] = await pool.query(headerQuery, [nomor]);
  if (headerRows.length === 0) {
    throw new Error("Data Surat Jalan tidak ditemukan.");
  }

  // 2. Query untuk detail item
  const detailQuery = `
    SELECT 
      d.sjd_kode,
      COALESCE(
        NULLIF(TRIM(CONCAT(
          IFNULL(a.brg_jeniskaos,''), ' ',
          IFNULL(a.brg_tipe,''), ' ',
          IFNULL(a.brg_lengan,''), ' ',
          IFNULL(a.brg_jeniskain,''), ' ',
          IFNULL(a.brg_warna,'')
        )), ''),
        b.brg_nama
      ) AS nama_barang,
      d.sjd_ukuran,
      d.sjd_jumlah
    FROM tdc_sj_dtl d
    LEFT JOIN tbarangdc a ON a.brg_kode = d.sjd_kode
    LEFT JOIN kencanaprint.tgarmen_brg b ON b.brg_kode = d.sjd_kode
    WHERE d.sjd_nomor = ?
    ORDER BY d.sjd_kode, d.sjd_ukuran
  `;
  const [detailRows] = await pool.query(detailQuery, [nomor]);

  return {
    header: headerRows[0],
    details: detailRows,
  };
};

const getCabangList = async (user) => {
  let query = "";
  const params = [];

  if (user.cabang === "KDC") {
    query = `
      SELECT gdg_kode AS kode, gdg_nama AS nama
      FROM tgudang
      ORDER BY gdg_kode
    `;
  } else {
    query = `
      SELECT gdg_kode AS kode, gdg_nama AS nama
      FROM tgudang
      WHERE gdg_kode = ?
      ORDER BY gdg_kode
    `;
    params.push(user.cabang);
  }

  const [rows] = await pool.query(query, params);
  return rows;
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
        d.sjd_nomor AS Nomor,
        d.sjd_kode AS Kode,
        ${NAMA_BARANG_SQL} AS NamaBarang,
        d.sjd_ukuran AS Ukuran,
        d.sjd_jumlah AS Jumlah
     FROM tdc_sj_dtl d
     LEFT JOIN tbarangdc a ON a.brg_kode = d.sjd_kode
     LEFT JOIN kencanaprint.tgarmen_brg b ON b.brg_kode = d.sjd_kode
     WHERE d.sjd_nomor IN (?)
       AND (? IS NULL OR d.sjd_kode = ?)
     ORDER BY d.sjd_nomor, d.sjd_kode, d.sjd_ukuran`,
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

module.exports = {
  getList,
  getDetails,
  remove,
  getRequestStatus,
  submitRequest,
  getPrintData,
  getCabangList,
  exportDetails,
};
