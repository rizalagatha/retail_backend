const pool = require("../config/database");
const { format, addDays } = require("date-fns");

// Helper untuk IDREC (Sama seperti Invoice/SO)
const generateIdRec = (cab, type) => {
  const timestamp = format(new Date(), "yyyyMMddHHmmssSSS");
  const random = Math.floor(Math.random() * 1000)
    .toString()
    .padStart(3, "0");
  return `${cab}${type}${timestamp}${random}`;
};

const savePeminjaman = async (data, user) => {
  const { header, items } = data;
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    // 1. Hitung Deadline Otomatis (Tgl Pinjam + 14 Hari)
    const tglPinjam = header.pj_tanggal || format(new Date(), "yyyy-MM-dd");
    const deadline = format(addDays(new Date(tglPinjam), 14), "yyyy-MM-dd");

    // 2. Generate Nomor Dokumen (Jika Baru)
    const nomor =
      header.pj_nomor || (await generatePjNomor(user.cabang, connection));

    // 3. Simpan Header dengan idrec
    const idrecHdr = header.idrec || generateIdRec(user.cabang, "PJH");
    const sqlHdr = `
            INSERT INTO tpeminjaman_hdr 
            (idrec, pj_nomor, pj_tanggal, pj_deadline, pj_cab, pj_nama, pj_ket, pj_status_acc, user_create, date_create)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'WAIT', ?, NOW())
            ON DUPLICATE KEY UPDATE pj_nama = VALUES(pj_nama), pj_ket = VALUES(pj_ket)
        `;
    await connection.query(sqlHdr, [
      idrecHdr,
      nomor,
      tglPinjam,
      deadline,
      user.cabang,
      header.pj_nama,
      header.pj_ket,
      user.kode,
    ]);

    // 4. Simpan Detail dengan idrec per baris
    if (items && items.length > 0) {
      // Hapus detail lama jika mode edit (hanya jika masih WAIT)
      await connection.query(
        "DELETE FROM tpeminjaman_dtl WHERE pjd_nomor = ?",
        [nomor],
      );

      for (const item of items) {
        const idrecDtl = generateIdRec(user.cabang, "PJD");
        const sqlDtl = `
                    INSERT INTO tpeminjaman_dtl (idrec, pjd_nomor, pjd_kode, pjd_ukuran, pjd_qty, pjd_qty_kembali)
                    VALUES (?, ?, ?, ?, ?, 0)
                `;
        await connection.query(sqlDtl, [
          idrecDtl,
          nomor,
          item.kode,
          item.ukuran,
          item.jumlah,
        ]);
      }
    }

    await connection.commit();
    return { message: "Peminjaman berhasil disimpan.", nomor: nomor };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

// Satu sumber filter untuk getList & getExportDetails.
// Alias wajib: h = tpeminjaman_hdr
const buildPeminjamanFilter = ({ startDate, endDate, cabang }, user) => {
  // Predikat tanggal aman untuk DATE maupun DATETIME
  const clauses = [
    "h.pj_tanggal >= ?",
    "h.pj_tanggal < DATE_ADD(?, INTERVAL 1 DAY)",
  ];
  const params = [startDate, endDate];

  // Non-KDC dipaksa ke cabangnya sendiri; KDC boleh pilih cabang atau ALL
  const cab = user?.cabang === "KDC" ? cabang : user?.cabang;
  if (cab !== "ALL") {
    clauses.push("h.pj_cab = ?");
    params.push(cab ?? ""); // kosong => tidak ada hasil, bukan semua cabang
  }

  return { where: clauses.join(" AND "), params };
};

const getList = async (filters, user) => {
  const { where, params } = buildPeminjamanFilter(filters, user);

  const query = `
        SELECT 
            h.idrec, 
            h.pj_nomor AS nomor, 
            h.pj_tanggal AS tanggal, 
            h.pj_deadline AS deadline, 
            h.pj_cab AS store,
            h.pj_nama AS pic, 
            h.pj_ket AS keterangan,
            h.pj_status_acc AS statusEdit, 
            h.pj_status_kembali AS statusKembali, 
            h.user_create AS userCreate,
            k.pk_nomor AS noKembali,
            k.pk_tanggal AS tanggalKembali,
            k.pk_ket AS keteranganKembali,
            
            (SELECT SUM(pjd_qty) FROM tpeminjaman_dtl WHERE pjd_nomor = h.pj_nomor) AS totalQty,

            -- Total Nominal (Qty x Harga Barang)
            IFNULL((
                SELECT SUM(d.pjd_qty * IFNULL(b.brgd_harga, 0)) 
                FROM tpeminjaman_dtl d 
                LEFT JOIN tbarangdc_dtl b ON d.pjd_kode = b.brgd_kode AND d.pjd_ukuran = b.brgd_ukuran 
                WHERE d.pjd_nomor = h.pj_nomor
            ), 0) AS totalNominal

        FROM tpeminjaman_hdr h
        LEFT JOIN tpengembalian_hdr k ON k.pk_ref_pinjam = h.pj_nomor
        WHERE ${where}
        ORDER BY h.pj_nomor DESC`;

  const [rows] = await pool.query(query, params);
  return rows;
};

const getDetail = async (nomor) => {
  const query = `
        SELECT 
            d.pjd_kode AS kode, 
            TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS nama,
            d.pjd_ukuran AS ukuran, 
            d.pjd_qty AS jumlah
        FROM tpeminjaman_dtl d
        LEFT JOIN tbarangdc a ON d.pjd_kode = a.brg_kode
        WHERE d.pjd_nomor = ?`;

  const [rows] = await pool.query(query, [nomor]);
  return rows;
};

// Helper internal untuk nomor dokumen (PJ.CAB.YYMM.XXXX)
async function generatePjNomor(cab, conn) {
  const prefix = `PJ.${cab}.${format(new Date(), "yyMM")}.`;
  const [rows] = await conn.query(
    "SELECT MAX(pj_nomor) as last FROM tpeminjaman_hdr WHERE pj_nomor LIKE ?",
    [prefix + "%"],
  );
  const lastNo = rows[0].last ? parseInt(rows[0].last.split(".").pop()) : 0;
  return prefix + (lastNo + 1).toString().padStart(4, "0");
}

const getExportDetails = async (filters, user) => {
  const { where, params } = buildPeminjamanFilter(filters, user);

  const query = `
        SELECT 
            h.pj_nomor AS 'Nomor',
            h.pj_tanggal AS 'Tanggal Pinjam',
            h.pj_deadline AS 'Deadline',
            h.pj_cab AS 'Store',
            h.pj_nama AS 'PIC Peminjam',
            h.pj_ket AS 'Keterangan',
            h.pj_status_acc AS 'Status ACC',
            h.pj_status_kembali AS 'Sudah Kembali',
            k.pk_nomor AS 'No Pengembalian',
            k.pk_tanggal AS 'Tgl Kembali',
            d.pjd_kode AS 'Kode Barang',
            TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS 'Nama Barang',
            d.pjd_ukuran AS 'Ukuran',
            d.pjd_qty AS 'Jumlah',
            IFNULL(b.brgd_harga, 0) AS 'Harga',
            (d.pjd_qty * IFNULL(b.brgd_harga, 0)) AS 'Nominal'
        FROM tpeminjaman_hdr h
        INNER JOIN tpeminjaman_dtl d ON d.pjd_nomor = h.pj_nomor
        LEFT JOIN tpengembalian_hdr k ON k.pk_ref_pinjam = h.pj_nomor
        LEFT JOIN tbarangdc a ON a.brg_kode = d.pjd_kode
        LEFT JOIN tbarangdc_dtl b ON b.brgd_kode = d.pjd_kode AND b.brgd_ukuran = d.pjd_ukuran
        WHERE ${where}
        ORDER BY h.pj_nomor, d.pjd_kode, d.pjd_ukuran`;

  const [rows] = await pool.query(query, params);
  return rows;
};

module.exports = { savePeminjaman, getList, getDetail, getExportDetails };
