const pool = require("../config/database");

const getCabangList = async (user) => {
  let query = "";
  const params = [];

  // Logika dari TfrmBrowMSK.FormCreate
  if (user.cabang === "KDC") {
    query =
      "SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang WHERE gdg_dc = 0 ORDER BY gdg_kode";
  } else {
    query =
      "SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang WHERE gdg_kode = ? ORDER BY gdg_kode";
    params.push(user.cabang);
  }
  const [rows] = await pool.query(query, params);
  return rows;
};

// Satu sumber filter untuk getList & getExportDetails.
// Alias wajib: h = tmsk_hdr, d = tmsk_dtl, f = tgudang (cabang asal)
const buildMutasiKirimFilter = (
  { startDate, endDate, cabang, itemCode },
  user,
) => {
  // Non-KDC dipaksa ke cabangnya sendiri; KDC boleh memilih cabang
  const cab = user?.cabang === "KDC" ? cabang : user?.cabang;
  const code = itemCode || null;

  return {
    // Predikat tanggal aman untuk DATE maupun DATETIME
    where: `f.gdg_kode = ?
        AND h.msk_tanggal >= ?
        AND h.msk_tanggal < DATE_ADD(?, INTERVAL 1 DAY)
        AND (? IS NULL OR d.mskd_kode = ?)`,
    params: [cab ?? "", startDate, endDate, code, code], // cab kosong => tidak ada hasil
  };
};

const getList = async (filters, user) => {
  const { where, params } = buildMutasiKirimFilter(filters, user);

  const query = `
    SELECT
        h.msk_nomor AS nomor,
        h.msk_tanggal AS tanggal,
        h.msk_noterima AS nomorTerima,
        t.mst_tanggal AS tglTerima,
        h.msk_kecab AS storeTujuan,
        g.gdg_nama AS namaStoreTujuan,
        h.msk_ket AS keterangan,
        h.user_create AS usr,
        h.msk_closing AS 'closing',
        h.msk_status_acc AS statusAcc
    FROM tmsk_hdr h
    INNER JOIN tmsk_dtl d ON d.mskd_nomor = h.msk_nomor
    LEFT JOIN tgudang f ON f.gdg_kode = h.msk_cab
    LEFT JOIN tgudang g ON g.gdg_kode = h.msk_kecab
    LEFT JOIN tmst_hdr t ON t.mst_nomor = h.msk_noterima
    WHERE ${where}
    GROUP BY h.msk_nomor
    ORDER BY h.msk_tanggal DESC, h.msk_nomor DESC;
    `;

  const [rows] = await pool.query(query, params);
  return rows;
};

const getDetails = async (nomor) => {
  const query = `
    SELECT
        d.mskd_kode AS kode,
        TRIM(CONCAT(a.brg_jeniskaos, ' ', a.brg_tipe, ' ', a.brg_lengan, ' ', a.brg_jeniskain, ' ', a.brg_warna)) AS nama,
        d.mskd_ukuran AS ukuran,
        d.mskd_jumlah AS jumlah
    FROM tmsk_dtl d
    LEFT JOIN tbarangdc a ON a.brg_kode = d.mskd_kode
    WHERE d.mskd_nomor = ?
    `;
  const [rows] = await pool.query(query, [nomor]);
  return rows;
};

const remove = async (nomor, user) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.query(
      "SELECT msk_cab, msk_noterima, msk_closing, msk_status_acc FROM tmsk_hdr WHERE msk_nomor = ? FOR UPDATE",
      [nomor],
    );

    if (rows.length === 0) throw new Error("Data tidak ditemukan.");
    const doc = rows[0];

    if (doc.msk_status_acc === "MENUNGGU")
      throw new Error("Mutasi sedang menunggu ACC SPV. Tidak bisa dihapus.");

    // Validasi dari TfrmBrowMSK.cxButton4Click
    if (doc.msk_noterima)
      throw new Error("Sudah ada penerimaan. Tidak bisa dihapus.");
    if (doc.msk_closing === "Y")
      throw new Error("Sudah Close Transaksi. Tidak bisa dihapus.");
    if (nomor.substring(0, 3) !== user.cabang && user.cabang !== "KDC") {
      throw new Error(
        `Anda tidak berhak menghapus data milik store ${nomor.substring(0, 3)}.`,
      );
    }

    // Kembalikan unit serial yang ditandai TRANSIT_ANTAR_STORE oleh save
    const [serials] = await connection.query(
      "SELECT mskd_unit_serial FROM tmsk_dtl WHERE mskd_nomor = ? AND mskd_unit_serial IS NOT NULL",
      [nomor],
    );
    if (serials.length > 0) {
      await connection.query(
        `UPDATE tbarangdc_unit
         SET unit_status = 'DI_TOKO', unit_lokasi_saat_ini = ?, date_modified = NOW(), user_modified = ?
         WHERE unit_serial IN (?)`,
        [doc.msk_cab, user.kode, serials.map((r) => r.mskd_unit_serial)],
      );
    }

    // Hapus detail dan header (trigger before_delete mengembalikan stok)
    await connection.query("DELETE FROM tmsk_dtl WHERE mskd_nomor = ?", [
      nomor,
    ]);
    await connection.query("DELETE FROM tmsk_hdr WHERE msk_nomor = ?", [nomor]);

    await connection.commit();
    return { message: `Dokumen ${nomor} berhasil dihapus.` };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

const searchProducts = async (filters) => {
  // Disesuaikan untuk menerima objek filter
  const { term, gudang, page, itemsPerPage } = filters;
  const offset = (page - 1) * itemsPerPage;
  const searchTerm = term ? `%${term}%` : null;

  let fromClause = `
    FROM tbarangdc a
    LEFT JOIN tbarangdc_dtl b ON CAST(a.brg_kode AS CHAR) = CAST(b.brgd_kode AS CHAR)

    LEFT JOIN (
        SELECT 
            mst_brg_kode, 
            mst_ukuran, 
            SUM(mst_stok_in - mst_stok_out) AS stok
        FROM tmasterstok
        WHERE mst_aktif = 'Y' AND mst_cab = ? -- Hanya ambil stok untuk gudang yang relevan
        GROUP BY mst_brg_kode, mst_ukuran
    ) s ON s.mst_brg_kode = b.brgd_kode AND s.mst_ukuran = b.brgd_ukuran
    `;
  let whereClause = "WHERE a.brg_aktif=0 AND b.brgd_kode IS NOT NULL";

  // Penting: parameter untuk subquery stok harus ada di paling depan
  let params = [gudang];

  // Logika filter spesifik modul (jika ada, seperti untuk 'KBD')
  if (gudang === "KBD") {
    whereClause += ' AND a.brg_ktg <> ""';
  }

  if (term) {
    whereClause += ` AND (
        a.brg_kode LIKE ? OR
        TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) LIKE ? OR
        b.brgd_barcode LIKE ?
        )`;
    params.push(searchTerm, searchTerm, searchTerm);
  }

  const countQuery = `SELECT COUNT(*) as total ${fromClause} ${whereClause}`;
  const [countRows] = await pool.query(countQuery, params);
  const total = countRows[0].total;

  const dataQuery = `
    SELECT
        a.brg_kode AS kode, b.brgd_barcode AS barcode,
        TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS nama,
        b.brgd_ukuran AS ukuran, b.brgd_harga AS harga,
        IFNULL(s.stok, 0) AS stok -- Ambil hasil stok dari JOIN
    ${fromClause}
    ${whereClause}
    ORDER BY nama, b.brgd_ukuran
    LIMIT ? OFFSET ?
    `;

  // Tambahkan parameter pagination di akhir
  params.push(itemsPerPage, offset);
  const [items] = await pool.query(dataQuery, params);

  return { items, total };
};

// Detail untuk export: dokumen dari getList (filter, urutan, dan kolom identik
// dengan halaman), lalu baris barang diambil dengan satu query ringan.
const getExportDetails = async (filters, user) => {
  const headers = await getList(filters, user);
  if (headers.length === 0) return [];

  const itemCode = filters.itemCode || null;

  const [lines] = await pool.query(
    `SELECT
        d.mskd_nomor AS nomor,
        d.mskd_kode AS kode,
        TRIM(CONCAT(a.brg_jeniskaos, ' ', a.brg_tipe, ' ', a.brg_lengan, ' ', a.brg_jeniskain, ' ', a.brg_warna)) AS nama,
        d.mskd_ukuran AS ukuran,
        d.mskd_jumlah AS jumlah
     FROM tmsk_dtl d
     LEFT JOIN tbarangdc a ON a.brg_kode = d.mskd_kode
     WHERE d.mskd_nomor IN (?)
       AND (? IS NULL OR d.mskd_kode = ?)
     ORDER BY d.mskd_nomor, d.mskd_kode, d.mskd_ukuran`,
    [headers.map((h) => h.nomor), itemCode, itemCode],
  );

  const byDoc = new Map();
  for (const line of lines) {
    if (!byDoc.has(line.nomor)) byDoc.set(line.nomor, []);
    byDoc.get(line.nomor).push(line);
  }

  // Urutan dokumen mengikuti getList
  const result = [];
  for (const h of headers) {
    for (const line of byDoc.get(h.nomor) ?? []) {
      result.push({ ...h, ...line });
    }
  }
  return result;
};

module.exports = {
  getCabangList,
  getList,
  getDetails,
  remove,
  searchProducts,
  getExportDetails,
};
