const pool = require("../config/database");

const getCabangList = async (user) => {
  let query = "";
  const params = [];
  if (user.cabang === "KDC") {
    // Logika dari Delphi: KDC bisa melihat semua cabang non-pusat
    query =
      'SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang WHERE gdg_kode NOT IN ("KBS","KPS") ORDER BY gdg_kode';
  } else {
    // Cabang biasa hanya melihat dirinya sendiri
    query =
      "SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang WHERE gdg_kode = ? ORDER BY gdg_kode";
    params.push(user.cabang);
  }
  const [rows] = await pool.query(query, params);
  return rows;
};

// Satu sumber filter untuk getList & getExportDetails.
// Alias wajib: h = tsetor_hdr, c = tcustomer
const buildSetoranFilter = ({ startDate, endDate, cabang, search }, user) => {
  // Non-KDC dipaksa ke cabangnya sendiri; KDC boleh memilih cabang
  const cab = user?.cabang === "KDC" ? cabang : user?.cabang;
  const term = `%${search ?? ""}%`;

  return {
    // Predikat tanggal aman untuk DATE maupun DATETIME
    where: `h.sh_cab = ?
      AND h.sh_tanggal >= ?
      AND h.sh_tanggal < DATE_ADD(?, INTERVAL 1 DAY)
      AND (
            h.sh_nomor LIKE ?
        OR  c.cus_nama LIKE ?
        OR  c.cus_kode LIKE ?
        OR  h.sh_so_nomor LIKE ?
        OR  h.sh_ket LIKE ?
      )`,
    params: [cab ?? "", startDate, endDate, term, term, term, term, term], // cab kosong => tidak ada hasil
  };
};

const getList = async (filters, user) => {
  const { where, params } = buildSetoranFilter(filters, user);

  const query = `
    SELECT 
        h.sh_nomor AS Nomor,
        h.sh_tanggal AS Tanggal, 
        CASE 
            WHEN h.sh_jenis = 0 THEN "TUNAI"
            -- Jika jenis 1 tapi ada kata QRIS di keterangan, tampilkan QRIS
            WHEN h.sh_jenis = 1 AND h.sh_ket LIKE '%QRIS%' THEN "QRIS" 
            WHEN h.sh_jenis = 1 THEN "TRANSFER"
            WHEN h.sh_jenis = 3 THEN "QRIS" -- Tetap ada untuk jaga-jaga data lama
            ELSE "GIRO"
        END AS JenisBayar,
        h.sh_nominal AS Nominal,
        IFNULL(SUM(d.sd_bayar), 0) AS diBayarkan,
        (h.sh_nominal - IFNULL(SUM(d.sd_bayar), 0)) AS Sisa,
        IF(j.jur_no IS NULL, "BELUM", "SUDAH") AS Posting,
        h.sh_so_nomor AS NoSO,
        h.sh_akun AS Akun,
        h.sh_norek AS NoRekening,
        r.rek_nama AS NamaBank,
        h.sh_tgltransfer AS TglTransfer, 
        h.sh_giro AS NoGiro,
        h.sh_tglgiro AS TglGiro, 
        h.sh_tempogiro AS TglJatuhTempo,
        c.cus_kode AS KdCus,
        c.cus_nama AS Customer,
        c.cus_alamat AS Alamat,
        c.cus_kota AS Kota,
        c.cus_telp AS Telepon,
        h.sh_ket AS Keterangan, 
        IF(h.sh_otomatis = "Y", "YA", "") AS Otomatis,
        h.sh_closing AS Closing,
        h.user_create AS UserCreate,
        h.date_create AS DateCreate,
        h.user_modified AS UserModified,
        h.date_modified AS DateModified
    FROM tsetor_hdr h
    LEFT JOIN tsetor_dtl d ON d.sd_sh_nomor = h.sh_nomor
    LEFT JOIN tcustomer c ON c.cus_kode = h.sh_cus_kode
    LEFT JOIN finance.trekening r ON r.rek_kode = h.sh_akun
    LEFT JOIN finance.tjurnal j ON j.jur_nomor = h.sh_nomor
    WHERE ${where}
    GROUP BY h.sh_nomor
    ORDER BY h.sh_tanggal DESC, h.sh_nomor DESC;
  `;

  const [rows] = await pool.query(query, params);
  return rows;
};

const getDetails = async (nomor, user) => {
  const cab = user?.cabang ?? "";
  const query = `
    SELECT 
      d.sd_tanggal AS TglBayar,
      d.sd_inv AS Invoice,
      ph.ph_tanggal AS TglInvoice,
      ph.ph_top AS Top,
      DATE_FORMAT(DATE_ADD(ph.ph_tanggal, INTERVAL ph.ph_top DAY), "%d/%m/%Y") AS JatuhTempo,
      ph.ph_nominal AS Nominal,
      d.sd_bayar AS Bayar,
      d.sd_ket AS Keterangan
    FROM tsetor_dtl d
    LEFT JOIN tsetor_hdr h ON h.sh_nomor = d.sd_sh_nomor
    LEFT JOIN tpiutang_dtl pd ON pd.pd_sd_angsur = d.sd_angsur AND d.sd_angsur <> ""
    LEFT JOIN tpiutang_hdr ph ON ph.ph_nomor = pd.pd_ph_nomor
    WHERE d.sd_sh_nomor = ?
      AND (? = 'KDC' OR h.sh_cab = ?)
    ORDER BY d.sd_nourut, d.sd_angsur;
  `;
  const [rows] = await pool.query(query, [nomor, cab, cab]);
  return rows;
};

const remove = async (nomor, user) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.query(
      `SELECT sh_otomatis, sh_closing, sh_so_nomor, 
        (SELECT COUNT(*) FROM finance.tjurnal WHERE jur_nomor = sh_nomor) > 0 AS isPosted 
        FROM tsetor_hdr WHERE sh_nomor = ?`,
      [nomor],
    );
    if (rows.length === 0) throw new Error("Data tidak ditemukan.");
    const setoran = rows[0];

    // Migrasi validasi dari Delphi
    if (setoran.sh_otomatis === "Y")
      throw new Error("Setoran Otomatis tidak bisa dihapus.");
    if (nomor.substring(0, 3) !== user.cabang)
      throw new Error(
        `Anda tidak berhak menghapus data milik cabang ${nomor.substring(
          0,
          3,
        )}.`,
      );
    if (setoran.isPosted)
      throw new Error("Pembayaran ini sudah di-Posting oleh Finance.");
    if (setoran.sh_closing === "Y")
      throw new Error("Data setoran sudah Closing.");
    if (setoran.sh_so_nomor)
      throw new Error(`Sudah di-link ke No. SO: ${setoran.sh_so_nomor}.`);

    // Hapus data
    await connection.query("DELETE FROM tsetor_hdr WHERE sh_nomor = ?", [
      nomor,
    ]);

    await connection.commit();
    return { message: `Setoran ${nomor} berhasil dihapus.` };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

// Detail untuk export: dokumen dari getList (filter, urutan, dan kolom identik
// dengan halaman), lalu baris pembayaran diambil dengan satu query ringan.
const getExportDetails = async (filters, user) => {
  const headers = await getList(filters, user);
  if (headers.length === 0) return [];

  const [lines] = await pool.query(
    `SELECT
        d.sd_sh_nomor AS Nomor,
        d.sd_tanggal AS TglBayar,
        d.sd_inv AS Invoice,
        ph.ph_tanggal AS TglInvoice,
        DATE_FORMAT(DATE_ADD(ph.ph_tanggal, INTERVAL ph.ph_top DAY), "%d/%m/%Y") AS JatuhTempo,
        ph.ph_nominal AS NominalInvoice,
        d.sd_bayar AS Bayar,
        d.sd_ket AS KeteranganDetail
     FROM tsetor_dtl d
     LEFT JOIN tpiutang_dtl pd ON pd.pd_sd_angsur = d.sd_angsur AND d.sd_angsur <> ""
     LEFT JOIN tpiutang_hdr ph ON ph.ph_nomor = pd.pd_ph_nomor
     WHERE d.sd_sh_nomor IN (?)
     ORDER BY d.sd_sh_nomor, d.sd_nourut, d.sd_angsur`,
    [headers.map((h) => h.Nomor)],
  );

  const byDoc = new Map();
  for (const line of lines) {
    if (!byDoc.has(line.Nomor)) byDoc.set(line.Nomor, []);
    byDoc.get(line.Nomor).push(line);
  }

  // Urutan dokumen mengikuti getList; dokumen tanpa baris pembayaran tidak ikut (sama seperti sebelumnya)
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
