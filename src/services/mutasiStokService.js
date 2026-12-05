const pool = require("../config/database");
const { JENIS_LABEL_SQL } = require("./mutasiStokFormService");

const getCabangList = async (user) => {
  // Pola yang sama dari form sebelumnya
  let query = "";
  const params = [];
  if (user.cabang === "KDC") {
    query =
      "SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang WHERE gdg_dc IN (0, 3) ORDER BY gdg_kode";
  } else {
    query =
      "SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang WHERE gdg_kode = ? ORDER BY gdg_kode";
    params.push(user.cabang);
  }
  const [rows] = await pool.query(query, params);
  return rows;
};

// Satu sumber filter untuk getList & getExportDetails.
// Alias wajib: h = tmutasistok_hdr
const buildMutasiFilter = ({ startDate, endDate, cabang }, user) => {
  // Non-KDC dipaksa ke cabangnya sendiri; KDC boleh pilih cabang
  const cab = user?.cabang === "KDC" ? cabang : user?.cabang;
  return {
    // Predikat tanggal aman untuk DATE maupun DATETIME
    where: `h.mso_cab = ?
        AND h.mso_tanggal >= ?
        AND h.mso_tanggal < DATE_ADD(?, INTERVAL 1 DAY)`,
    params: [cab ?? "", startDate, endDate], // cab kosong => tidak ada hasil
  };
};

const getList = async (filters, user) => {
  const { where, params } = buildMutasiFilter(filters, user);

  const query = `
    SELECT 
        h.mso_nomor AS Nomor,
        h.mso_tanggal AS Tanggal,
        ${JENIS_LABEL_SQL} AS Jenis,
        h.mso_so_nomor AS NoSO,
        IF(h.mso_so_nomor = "", "", IFNULL((SELECT inv_nomor FROM tinv_hdr v WHERE inv_nomor_so = h.mso_so_nomor ORDER BY v.inv_nomor DESC LIMIT 1), "")) AS Invoice,
        o.so_cus_kode AS KdCus,
        c.cus_nama AS Customer,
        c.cus_alamat AS Alamat,
        c.cus_kota AS Kota,
        h.mso_ket AS Keterangan,
        h.user_create AS Usr
    FROM tmutasistok_hdr h
    LEFT JOIN tso_hdr o ON o.so_nomor = h.mso_so_nomor
    LEFT JOIN tcustomer c ON c.cus_kode = o.so_cus_kode
    WHERE ${where}
    ORDER BY h.mso_nomor DESC;
    `;
  const [rows] = await pool.query(query, params);
  return rows;
};

// Detail untuk export: header dari getList (urutan & angka identik dengan halaman),
// lalu baris barang diambil dengan satu query ringan.
const getExportDetails = async (filters, user) => {
  const headers = await getList(filters, user);
  if (headers.length === 0) return [];

  const nomorList = headers.map((h) => h.Nomor);

  const [lines] = await pool.query(
    `SELECT 
        d.msod_nomor AS Nomor,
        d.msod_kode AS Kode,
        TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS Nama,
        d.msod_ukuran AS Ukuran,
        d.msod_jumlah AS Qty
     FROM tmutasistok_dtl d
     LEFT JOIN tbarangdc a ON a.brg_kode = d.msod_kode
     WHERE d.msod_nomor IN (?)
     ORDER BY d.msod_nomor, d.msod_kode, d.msod_ukuran`,
    [nomorList],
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

const getDetails = async (nomor) => {
  const query = `
    SELECT 
        d.msod_kode AS Kode,
        TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS Nama,
        d.msod_ukuran AS Ukuran,
        d.msod_jumlah AS Qty
    FROM tmutasistok_dtl d
    LEFT JOIN tbarangdc a ON a.brg_kode = d.msod_kode
    WHERE d.msod_nomor = ?
    ORDER BY d.msod_kode, d.msod_ukuran;
    `;
  const [rows] = await pool.query(query, [nomor]);
  return rows;
};

const remove = async (nomor, user) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.query(
      `
        SELECT 
            h.mso_so_nomor, 
            IF(h.mso_so_nomor = "", "", IFNULL((SELECT inv_nomor FROM tinv_hdr v WHERE v.inv_nomor_so = h.mso_so_nomor LIMIT 1), "")) AS Invoice
        FROM tmutasistok_hdr h WHERE h.mso_nomor = ?
    `,
      [nomor],
    );

    if (rows.length === 0) throw new Error("Data tidak ditemukan.");
    const mutasi = rows[0];

    if (mutasi.Invoice)
      throw new Error("Sudah dibuat invoice. Tidak bisa dihapus.");
    if (nomor.substring(0, 3) !== user.cabang)
      throw new Error("Anda tidak berhak menghapus data milik cabang lain.");

    await connection.query("DELETE FROM tmutasistok_hdr WHERE mso_nomor = ?", [
      nomor,
    ]);

    await connection.commit();
    return { message: `Mutasi Stok ${nomor} berhasil dihapus.` };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

module.exports = {
  getCabangList,
  getList,
  getExportDetails,
  getDetails,
  remove,
};
