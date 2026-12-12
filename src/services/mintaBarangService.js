const pool = require("../config/database");

// Satu sumber filter untuk getList & getExportDetails supaya export selalu
// sama dengan data di halaman.
const buildMintaFilter = ({
  startDate,
  endDate,
  cabang,
  jenisPermintaan,
  statusClosing,
}) => {
  // Aman untuk DATE maupun DATETIME, dan tetap bisa memakai index
  const params = [startDate, endDate];
  let where =
    "WHERE h.mt_tanggal >= ? AND h.mt_tanggal < DATE_ADD(?, INTERVAL 1 DAY)";

  if (cabang !== "ALL") {
    where += " AND h.mt_cab = ?";
    params.push(cabang ?? ""); // kosong => tidak ada hasil, bukan semua cabang
  }
  if (jenisPermintaan === "manual") where += ' AND h.mt_otomatis = "N"';
  else if (jenisPermintaan === "otomatis") where += ' AND h.mt_otomatis = "Y"';

  if (statusClosing === "N" || statusClosing === "Y") {
    where += " AND h.mt_closing = ?";
    params.push(statusClosing);
  }

  return { where, params };
};

const getList = async (filters) => {
  const { where, params } = buildMintaFilter(filters);

  // 1. Ambil header permintaan barang terlebih dahulu
  const [headerRows] = await pool.query(
    `
    SELECT 
      h.mt_nomor AS Nomor,
      h.mt_tanggal AS Tanggal,
      h.mt_so AS NoSO,
      h.mt_cus AS KdCus,
      c.cus_nama AS Customer,
      h.mt_ket AS Keterangan,
      h.mt_otomatis AS Otomatis,
      h.user_create AS Created,
      h.mt_closing AS Closing
    FROM tmintabarang_hdr h
    LEFT JOIN tcustomer c ON c.cus_kode = h.mt_cus
    ${where}
    ORDER BY h.mt_nomor DESC
    `,
    params,
  );

  if (headerRows.length === 0) return [];

  const mtNomors = headerRows.map((h) => h.Nomor);

  // 2. Ambil data PL, SJ direct, dan total qty minta secara paralel (batch IN)
  const [[plRows], [sjDirectRows], [mtDtlRows]] = await Promise.all([
    pool.query(
      `
      SELECT pl_mt_nomor, pl_nomor, pl_tanggal, pl_sj_nomor
      FROM tpacking_list_hdr
      WHERE pl_mt_nomor IN (?)
      `,
      [mtNomors],
    ),
    pool.query(
      `
      SELECT sj_mt_nomor, sj_nomor
      FROM tdc_sj_hdr
      WHERE sj_mt_nomor IN (?)
      `,
      [mtNomors],
    ),
    pool.query(
      `
      SELECT mtd_nomor, SUM(mtd_jumlah) AS qty_minta
      FROM tmintabarang_dtl
      WHERE mtd_nomor IN (?)
      GROUP BY mtd_nomor
      `,
      [mtNomors],
    ),
  ]);

  const plMap = new Map();
  const plSjMap = new Map();
  for (const pl of plRows) {
    if (!plMap.has(pl.pl_mt_nomor)) {
      plMap.set(pl.pl_mt_nomor, pl);
    }
    if (
      pl.pl_sj_nomor &&
      pl.pl_sj_nomor.trim() !== "" &&
      !plSjMap.has(pl.pl_mt_nomor)
    ) {
      plSjMap.set(pl.pl_mt_nomor, pl.pl_sj_nomor);
    }
  }

  const sjDirectMap = new Map();
  for (const sj of sjDirectRows) {
    if (sj.sj_nomor && !sjDirectMap.has(sj.sj_mt_nomor)) {
      sjDirectMap.set(sj.sj_mt_nomor, sj.sj_nomor);
    }
  }

  const mtDtlMap = new Map();
  for (const d of mtDtlRows) {
    mtDtlMap.set(d.mtd_nomor, Number(d.qty_minta || 0));
  }

  // Resolve NoSJ per dokumen & kumpulkan daftar unik NoSJ
  const resolvedSjPerMt = new Map();
  const uniqueSjSet = new Set();
  for (const h of headerRows) {
    const noSj = plSjMap.get(h.Nomor) || sjDirectMap.get(h.Nomor) || "";
    resolvedSjPerMt.set(h.Nomor, noSj);
    if (noSj) uniqueSjSet.add(noSj);
  }

  // 3. Ambil header SJ (TglSJ, TerimaSJ) & total kirim SJ secara paralel
  const sjInfoMap = new Map();
  const sjDtlMap = new Map();
  const uniqueTerimaSet = new Set();

  if (uniqueSjSet.size > 0) {
    const sjNomors = [...uniqueSjSet];
    const [[sjHdrRows], [sjDtlRows]] = await Promise.all([
      pool.query(
        `
        SELECT sj_nomor, sj_tanggal, sj_noterima
        FROM tdc_sj_hdr
        WHERE sj_nomor IN (?)
        `,
        [sjNomors],
      ),
      pool.query(
        `
        SELECT sjd_nomor, SUM(sjd_jumlah) AS total_kirim
        FROM tdc_sj_dtl
        WHERE sjd_nomor IN (?)
        GROUP BY sjd_nomor
        `,
        [sjNomors],
      ),
    ]);

    for (const sj of sjHdrRows) {
      if (!sjInfoMap.has(sj.sj_nomor)) {
        sjInfoMap.set(sj.sj_nomor, sj);
        if (sj.sj_noterima && sj.sj_noterima.trim() !== "") {
          uniqueTerimaSet.add(sj.sj_noterima);
        }
      }
    }

    for (const d of sjDtlRows) {
      sjDtlMap.set(d.sjd_nomor, Number(d.total_kirim || 0));
    }
  }

  // 4. Ambil header & total qty Terima SJ secara paralel
  const trmHdrMap = new Map();
  const trmDtlMap = new Map();

  if (uniqueTerimaSet.size > 0) {
    const terimaNomors = [...uniqueTerimaSet];
    const [[trmHdrRows], [trmDtlRows]] = await Promise.all([
      pool.query(
        `
        SELECT tj_nomor, tj_tanggal
        FROM ttrm_sj_hdr
        WHERE tj_nomor IN (?)
        `,
        [terimaNomors],
      ),
      pool.query(
        `
        SELECT tjd_nomor, SUM(tjd_jumlah) AS qty_terima
        FROM ttrm_sj_dtl
        WHERE tjd_nomor IN (?)
        GROUP BY tjd_nomor
        `,
        [terimaNomors],
      ),
    ]);

    for (const trm of trmHdrRows) {
      if (!trmHdrMap.has(trm.tj_nomor)) {
        trmHdrMap.set(trm.tj_nomor, trm.tj_tanggal);
      }
    }

    for (const td of trmDtlRows) {
      trmDtlMap.set(td.tjd_nomor, Number(td.qty_terima || 0));
    }
  }

  // 5. Gabungkan hasil di memori
  return headerRows.map((h) => {
    const pl = plMap.get(h.Nomor);
    const noSj = resolvedSjPerMt.get(h.Nomor) || "";
    const sjInfo = noSj ? sjInfoMap.get(noSj) : null;
    const terimaSj = sjInfo?.sj_noterima || "";
    const hasMtDtl = mtDtlMap.has(h.Nomor);
    const qtyMinta = hasMtDtl ? mtDtlMap.get(h.Nomor) : 0;

    return {
      Nomor: h.Nomor,
      Tanggal: h.Tanggal,
      NoSO: h.NoSO,
      NoPL: pl?.pl_nomor ?? "",
      TglPL: pl?.pl_tanggal ?? null,
      NoSJ: noSj,
      TglSJ: sjInfo?.sj_tanggal ?? null,
      TerimaSJ: terimaSj,
      TglTerima: terimaSj ? (trmHdrMap.get(terimaSj) ?? null) : null,
      TotalMinta: hasMtDtl ? qtyMinta : 1,
      TotalKirimSJ: noSj ? (sjDtlMap.get(noSj) ?? 0) : 0,
      QtyMinta: qtyMinta,
      QtyTerima: terimaSj ? (trmDtlMap.get(terimaSj) ?? 0) : 0,
      KdCus: h.KdCus,
      Customer: h.Customer,
      Keterangan: h.Keterangan,
      Otomatis: h.Otomatis,
      Created: h.Created,
      Closing: h.Closing,
    };
  });
};

const getDetails = async (nomor) => {
  const query = `
    SELECT 
        d.mtd_kode AS Kode,
        IFNULL(b.brgd_barcode, '') AS Barcode,
        TRIM(CONCAT(
            IFNULL(a.brg_jeniskaos, ''), ' ', 
            IFNULL(a.brg_tipe, ''), ' ', 
            IFNULL(a.brg_lengan, ''), ' ', 
            IFNULL(a.brg_jeniskain, ''), ' ', 
            IFNULL(a.brg_warna, '')
        )) AS Nama,
        d.mtd_ukuran AS Ukuran,
        IFNULL(b2.brgd_min, 0) AS StokMinimal,
        IFNULL(b2.brgd_max, 0) AS StokMaximal,
        d.mtd_jumlah AS Jumlah,
        IFNULL((
            SELECT SUM(i.sjd_jumlah) 
            FROM tdc_sj_dtl i
            WHERE i.sjd_kode = d.mtd_kode 
              AND i.sjd_ukuran = d.mtd_ukuran
              AND i.sjd_nomor = (
                  SELECT COALESCE(NULLIF(pl2.pl_sj_nomor, ''), sj3.sj_nomor)
                  FROM tmintabarang_hdr h2
                  LEFT JOIN tpacking_list_hdr pl2 ON pl2.pl_mt_nomor = h2.mt_nomor
                  LEFT JOIN tdc_sj_hdr sj3 ON sj3.sj_mt_nomor = h2.mt_nomor
                  WHERE h2.mt_nomor = d.mtd_nomor LIMIT 1
              )
        ), 0) AS SJ
    FROM tmintabarang_dtl d
    JOIN tmintabarang_hdr h ON h.mt_nomor = d.mtd_nomor
    LEFT JOIN tbarangdc a ON a.brg_kode = d.mtd_kode
    LEFT JOIN tbarangdc_dtl b ON b.brgd_kode = d.mtd_kode AND b.brgd_ukuran = d.mtd_ukuran
    LEFT JOIN tbarangdc_dtl2 b2 ON b2.brgd_kode = d.mtd_kode 
                               AND b2.brgd_ukuran = d.mtd_ukuran 
                               AND b2.brgd_cab = h.mt_cab
    WHERE d.mtd_nomor = ?
    ORDER BY d.mtd_kode, d.mtd_ukuran
    `;
  const [rows] = await pool.query(query, [nomor]);
  return rows;
};

const getCabangList = async (user) => {
  let query;
  let params = [];

  if (user.cabang === "KDC") {
    query = `SELECT gdg_kode as kode, gdg_nama as nama FROM tgudang WHERE gdg_dc IN (0, 3) ORDER BY gdg_kode`;
  } else {
    query = `SELECT gdg_kode as kode, gdg_nama as nama FROM tgudang WHERE gdg_kode = ? ORDER BY gdg_kode`;
    params.push(user.cabang);
  }

  const [rows] = await pool.query(query, params);

  if (user.cabang === "KDC") {
    return [{ kode: "ALL", nama: "SEMUA CABANG" }, ...rows];
  }

  return rows;
};

const remove = async (nomor, user) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.query(
      "SELECT mt_otomatis, (SELECT sj_nomor FROM tdc_sj_hdr WHERE sj_mt_nomor = mt_nomor LIMIT 1) AS NoSJ, mt_closing FROM tmintabarang_hdr WHERE mt_nomor = ?",
      [nomor],
    );
    if (rows.length === 0) {
      throw new Error("Data tidak ditemukan.");
    }
    const item = rows[0];

    if (item.mt_otomatis === "Y") {
      throw new Error("Permintaan Otomatis tidak bisa dihapus.");
    }
    if (item.NoSJ) {
      throw new Error("Sudah dibuatkan SJ, tidak bisa dihapus.");
    }
    if (user.cabang !== nomor.substring(0, 3)) {
      throw new Error(
        `Anda tidak berhak menghapus data milik cabang ${nomor.substring(
          0,
          3,
        )}.`,
      );
    }
    if (item.mt_closing === "Y") {
      throw new Error("Transaksi sudah Closing, tidak bisa dihapus.");
    }

    await connection.query("DELETE FROM tmintabarang_hdr WHERE mt_nomor = ?", [
      nomor,
    ]);
    await connection.commit();

    return { message: `Permintaan Barang ${nomor} berhasil dihapus.` };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

const getExportDetails = async (filters) => {
  const { where, params } = buildMintaFilter(filters);

  // 1. Header: sekali per dokumen, persis sama dengan yang tampil di halaman
  const headers = await getList(filters);
  if (headers.length === 0) return [];

  const headerMap = new Map(headers.map((h) => [h.Nomor, h]));
  const uniqueSjNomors = [
    ...new Set(
      headers.map((h) => h.NoSJ).filter((sj) => sj && sj.trim() !== ""),
    ),
  ];

  // 2. Ambil detail barang & agregasi detail SJ secara paralel (tanpa correlated subquery)
  const [[lines], [sjDtlRows]] = await Promise.all([
    pool.query(
      `
      SELECT 
        d.mtd_nomor AS Nomor,
        d.mtd_kode AS KodeBarang,
        IFNULL(TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)), d.mtd_kode) AS NamaBarang,
        d.mtd_ukuran AS Ukuran,
        d.mtd_jumlah AS JumlahMinta
      FROM tmintabarang_hdr h
      JOIN tmintabarang_dtl d ON d.mtd_nomor = h.mt_nomor
      LEFT JOIN tbarangdc a ON a.brg_kode = d.mtd_kode
      ${where}
      ORDER BY h.mt_nomor, d.mtd_kode
      `,
      params,
    ),
    uniqueSjNomors.length > 0
      ? pool.query(
          `
          SELECT sjd_nomor, sjd_kode, sjd_ukuran, SUM(sjd_jumlah) AS jumlah_sj
          FROM tdc_sj_dtl
          WHERE sjd_nomor IN (?)
          GROUP BY sjd_nomor, sjd_kode, sjd_ukuran
          `,
          [uniqueSjNomors],
        )
      : Promise.resolve([[]]),
  ]);

  const sjQtyMap = new Map();
  for (const s of sjDtlRows) {
    sjQtyMap.set(
      `${s.sjd_nomor}||${s.sjd_kode}||${s.sjd_ukuran}`,
      Number(s.jumlah_sj || 0),
    );
  }

  return lines.map((l) => {
    const h = headerMap.get(l.Nomor) || {};
    const jumlahSj = h.NoSJ
      ? (sjQtyMap.get(`${h.NoSJ}||${l.KodeBarang}||${l.Ukuran}`) ?? 0)
      : 0;

    return {
      Nomor: l.Nomor,
      Tanggal: h.Tanggal,
      NoSO: h.NoSO,
      NoPL: h.NoPL,
      TglPL: h.TglPL,
      NoSJ: h.NoSJ,
      TglSJ: h.TglSJ,
      TerimaSJ: h.TerimaSJ,
      TglTerima: h.TglTerima,
      Customer: h.Customer,
      KodeBarang: l.KodeBarang,
      NamaBarang: l.NamaBarang,
      Ukuran: l.Ukuran,
      JumlahMinta: l.JumlahMinta,
      JumlahSJ: jumlahSj,
    };
  });
};

// A. Cek apakah ada alokasi tertunda untuk cabang ini
const getPendingAlokasi = async (cabang) => {
  const query = `
    SELECT 
        a.id, 
        a.tanggal, 
        a.cabang, 
        a.kode, 
        a.ukuran, 
        a.urgensi, 
        a.qty_kebutuhan, 
        a.qty_alokasi,
        TRIM(CONCAT(
            IFNULL(b.brg_jeniskaos, ''), ' ', 
            IFNULL(b.brg_tipe, ''), ' ', 
            IFNULL(b.brg_lengan, ''), ' ', 
            IFNULL(b.brg_jeniskain, ''), ' ', 
            IFNULL(b.brg_warna, '')
        )) AS nama
    FROM tminta_alokasi a
    JOIN tbarangdc b ON a.kode = b.brg_kode
    WHERE a.cabang = ? AND a.status = 'PENDING'
  `;
  const [rows] = await pool.query(query, [cabang]);
  return rows;
};

// B. Ambil data spesifik untuk dipopulate ke form
const getAlokasiDetail = async (cabang) => {
  const [rows] = await pool.query(
    `SELECT a.*, TRIM(CONCAT(b.brg_jeniskaos, ' ', b.brg_tipe, ' ', b.brg_lengan, ' ', b.brg_jeniskain, ' ', b.brg_warna)) as nama 
     FROM tminta_alokasi a
     JOIN tbarangdc b ON a.kode = b.brg_kode
     WHERE a.cabang = ? AND a.status = 'PENDING'`,
    [cabang],
  );
  return rows;
};

// C. Update status setelah user submit dokumen
const updateAlokasiStatus = async (nomorAlokasi, status) => {
  await pool.query("UPDATE tminta_alokasi SET status = ? WHERE id IN (?)", [
    status,
    nomorAlokasi,
  ]);
};

module.exports = {
  getList,
  getDetails,
  getCabangList,
  remove,
  getExportDetails,
  getPendingAlokasi,
  getAlokasiDetail,
  updateAlokasiStatus,
};
