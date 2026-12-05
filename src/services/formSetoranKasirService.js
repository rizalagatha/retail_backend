const pool = require("../config/database");

const getCabangList = async (user) => {
  let query = "";
  const params = [];
  if (user.cabang === "KDC") {
    query =
      'SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang WHERE gdg_kode NOT IN ("KBS","KPS") ORDER BY gdg_kode';
  } else {
    query =
      "SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang WHERE gdg_kode = ? ORDER BY gdg_kode";
    params.push(user.cabang);
  }
  const [rows] = await pool.query(query, params);
  return rows;
};

// Satu sumber filter untuk getList & getExportDetails.
// Alias wajib: h = tform_setorkasir_hdr
const buildFskFilter = ({ startDate, endDate, cabang }, user) => {
  // Non-KDC dipaksa ke cabangnya sendiri; KDC boleh memilih cabang
  const cab = user?.cabang === "KDC" ? cabang : user?.cabang;

  return {
    // Predikat tanggal aman untuk DATE maupun DATETIME
    where: `LEFT(h.fsk_nomor, 3) = ?
      AND h.fsk_tanggal >= ?
      AND h.fsk_tanggal < DATE_ADD(?, INTERVAL 1 DAY)`,
    params: [cab ?? "", startDate, endDate], // cab kosong => tidak ada hasil
  };
};

const getList = async (filters, user) => {
  const { where, params } = buildFskFilter(filters, user);
  const query = `
        SELECT 
            h.fsk_nomor AS Nomor,
            h.fsk_tanggal AS TglSetor,
            h.fsk_tanggalv AS TglVerifikasi,
            h.user_create AS Created,
            h.fsk_userv AS Verified,
            h.fsk_closing AS Closing
        FROM tform_setorkasir_hdr h
        WHERE ${where}
        ORDER BY h.fsk_tanggal, h.fsk_nomor;
    `;
  const [rows] = await pool.query(query, params);
  return rows;
};

const getDetails = async (nomor, user) => {
  const cab = user?.cabang ?? "";
  const query = `
        SELECT 
            d.fskd2_jenis AS Jenis,
            d.fskd2_nominal AS NominalSetor,
            d.fskd2_nominalv AS NominalVerifikasi
        FROM tform_setorkasir_dtl2 d
        WHERE d.fskd2_nomor = ?
          AND (? = 'KDC' OR LEFT(d.fskd2_nomor, 3) = ?)
        ORDER BY d.fskd2_jenis;
    `;
  const [rows] = await pool.query(query, [nomor, cab, cab]);
  return rows;
};

const remove = async (nomor, user) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.query(
      `
            SELECT fsk_userv, fsk_closing FROM tform_setorkasir_hdr WHERE fsk_nomor = ?
        `,
      [nomor],
    );

    if (rows.length === 0) throw new Error("Data tidak ditemukan.");
    const setoran = rows[0];

    // --- VALIDASI PENTING ---
    if (setoran.fsk_userv) {
      throw new Error("Sudah di Verifikasi oleh Finance. Tidak bisa dihapus.");
    }
    if (nomor.substring(0, 3) !== user.cabang) {
      throw new Error(
        `Anda tidak berhak menghapus data milik cabang ${nomor.substring(
          0,
          3,
        )}.`,
      );
    }
    if (setoran.fsk_closing === "Y") {
      throw new Error("Sudah Closing. Tidak bisa dihapus.");
    }
    // --- AKHIR VALIDASI ---

    await connection.query(
      "DELETE FROM tform_setorkasir_hdr WHERE fsk_nomor = ?",
      [nomor],
    );

    await connection.commit();
    return { message: `Form Setoran Kasir ${nomor} berhasil dihapus.` };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

// [BARU] Ambil semua Header dari Server
const getExportHeaders = async (filters) => {
  const { startDate, endDate, cabang } = filters;

  const query = `
    SELECT
      h.fsk_nomor AS 'Nomor',
      h.fsk_tanggal AS 'TglSetor',
      h.fsk_tanggalv AS 'TglVerifikasi',
      h.user_create AS 'DibuatOleh',
      h.fsk_userv AS 'DiverifikasiOleh',
      h.fsk_closing AS 'Closing'
    FROM tform_setorkasir_hdr h
    WHERE 
      LEFT(h.fsk_nomor, 3) = ? 
      AND DATE(h.fsk_tanggal) BETWEEN ? AND ?
    ORDER BY h.fsk_tanggal DESC, h.fsk_nomor DESC;
  `;

  const [rows] = await pool.query(query, [cabang, startDate, endDate]);
  return rows;
};

// Detail untuk export: dokumen dari getList (filter, urutan, dan kolom identik
// dengan halaman), lalu baris setoran diambil dengan satu query ringan.
const getExportDetails = async (filters, user) => {
  const headers = await getList(filters, user);
  if (headers.length === 0) return [];

  const [lines] = await pool.query(
    `SELECT
        d.fskd2_nomor AS Nomor,
        d.fskd2_jenis AS Jenis,
        d.fskd2_nominal AS NominalSetor,
        d.fskd2_nominalv AS NominalVerifikasi
     FROM tform_setorkasir_dtl2 d
     WHERE d.fskd2_nomor IN (?)
     ORDER BY d.fskd2_nomor, d.fskd2_jenis`,
    [headers.map((h) => h.Nomor)],
  );

  const byDoc = new Map();
  for (const line of lines) {
    if (!byDoc.has(line.Nomor)) byDoc.set(line.Nomor, []);
    byDoc.get(line.Nomor).push(line);
  }

  // Urutan dokumen mengikuti getList; dokumen tanpa baris setoran tidak ikut (sama seperti sebelumnya)
  const result = [];
  for (const h of headers) {
    for (const line of byDoc.get(h.Nomor) ?? []) {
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
  getExportDetails,
};
