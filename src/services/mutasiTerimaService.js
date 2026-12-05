const pool = require("../config/database");

// Satu sumber filter untuk getList & getExportDetails.
// Alias wajib: h = tmsk_hdr, d = tmsk_dtl
const buildMutasiTerimaFilter = (
  { startDate, endDate, cabang, itemCode },
  user,
) => {
  // Non-KDC dipaksa ke cabangnya sendiri; KDC boleh memilih cabang
  const cab = user?.cabang === "KDC" ? cabang : user?.cabang;
  const code = itemCode || null;

  return {
    // Predikat tanggal aman untuk DATE maupun DATETIME
    where: `h.msk_kecab = ?
        AND h.msk_status_acc <> 'MENUNGGU'
        AND h.msk_tanggal >= ?
        AND h.msk_tanggal < DATE_ADD(?, INTERVAL 1 DAY)
        AND (? IS NULL OR d.mskd_kode = ?)`,
    params: [cab ?? "", startDate, endDate, code, code], // cab kosong => tidak ada hasil
  };
};

const getList = async (filters, user) => {
  const { where, params } = buildMutasiTerimaFilter(filters, user);

  const query = `
    SELECT
      h.msk_nomor AS nomor,
      h.msk_tanggal AS tanggal,
      h.msk_noterima AS nomorTerima,
      t.mst_tanggal AS tglTerima,
      f.gdg_nama AS dariStore,
      h.msk_ket AS keterangan,
      h.user_create AS usr,
      IFNULL(t.mst_closing, 'N') AS closing
    FROM tmsk_hdr h
    INNER JOIN tmsk_dtl d ON d.mskd_nomor = h.msk_nomor
    LEFT JOIN tmst_hdr t ON t.mst_nomor = h.msk_noterima
    LEFT JOIN tgudang f ON f.gdg_kode = h.msk_cab
    WHERE ${where}
    GROUP BY h.msk_nomor
    ORDER BY h.msk_noterima, h.msk_tanggal DESC, h.msk_nomor DESC;
  `;
  const [rows] = await pool.query(query, params);
  return rows;
};

const getDetails = async (nomor) => {
  const query = `
    SELECT
      d.mskd_kode AS kode,
      TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS nama,
      d.mskd_ukuran AS ukuran,
      d.mskd_jumlah AS jumlah
    FROM tmsk_dtl d
    LEFT JOIN tbarangdc a ON a.brg_kode = d.mskd_kode
    WHERE d.mskd_nomor = ?;
  `;
  const [rows] = await pool.query(query, [nomor]);
  return rows;
};

// Fungsi untuk membatalkan penerimaan (meniru cxButton4Click)
const cancelReceipt = async (nomorKirim, user) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [headerRows] = await connection.query(
      "SELECT msk_noterima, msk_kecab FROM tmsk_hdr WHERE msk_nomor = ?",
      [nomorKirim],
    );
    if (headerRows.length === 0)
      throw new Error("Dokumen pengiriman tidak ditemukan.");
    const header = headerRows[0];
    const nomorTerima = header.msk_noterima;

    if (!nomorTerima) throw new Error("Dokumen ini memang belum diterima.");
    if (header.msk_kecab !== user.cabang)
      throw new Error(
        "Anda tidak berhak membatalkan penerimaan milik cabang lain.",
      );

    const [terimaRows] = await connection.query(
      "SELECT mst_closing FROM tmst_hdr WHERE mst_nomor = ?",
      [nomorTerima],
    );
    if (terimaRows.length > 0 && terimaRows[0].mst_closing === "Y") {
      throw new Error("Penerimaan sudah di-closing dan tidak bisa dibatalkan.");
    }

    // Hapus header penerimaan
    await connection.query("DELETE FROM tmst_hdr WHERE mst_nomor = ?", [
      nomorTerima,
    ]);
    // Kosongkan referensi di header pengiriman
    await connection.query(
      'UPDATE tmsk_hdr SET msk_noterima = "" WHERE msk_nomor = ?',
      [nomorKirim],
    );

    await connection.commit();
    return {
      message: `Penerimaan untuk dokumen ${nomorKirim} berhasil dibatalkan.`,
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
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
  getList,
  getDetails,
  cancelReceipt,
  getExportDetails,
};
