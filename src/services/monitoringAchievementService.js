const pool = require("../config/database");

// Helper untuk batas tanggal SARGable (inklusif awal bulan, eksklusif awal bulan berikutnya)
const getMonthDateBounds = (tahun, bulan) => {
  const y = Number(tahun);
  const m = Number(bulan);
  const pad = (n) => String(n).padStart(2, "0");
  const startDate = `${y}-${pad(m)}-01`;
  const nextYear = m === 12 ? y + 1 : y;
  const nextMonth = m === 12 ? 1 : m + 1;
  const nextMonthStart = `${nextYear}-${pad(nextMonth)}-01`;
  return { startDate, nextMonthStart };
};

// Helper function untuk mengambil sales data
const getSalesData = async (filters) => {
  const { tahun, bulan, cabang } = filters;
  const y = Number(tahun);
  const params = [];
  let query = `
    SELECT 
      tanggal, cabang, SUM(nominal) AS nominal
    FROM v_sales_harian
    WHERE tanggal >= ? AND tanggal < ?
  `;

  if (bulan) {
    const { startDate, nextMonthStart } = getMonthDateBounds(y, bulan);
    params.push(startDate, nextMonthStart);
  } else {
    params.push(`${y}-01-01`, `${y + 1}-01-01`);
  }

  if (cabang && cabang !== "ALL") {
    query += " AND cabang = ?";
    params.push(cabang);
  }
  query += " GROUP BY 1, 2";
  const [rows] = await pool.query(query, params);
  return rows;
};

const getTargetData = async (filters) => {
  const { tahun, bulan, cabang } = filters;
  let query = `
    SELECT 
      kode_gudang, nama_gudang, tahun, bulan, minggu, start_date, end_date, 
      SUM(target_omset) AS target,
      (1 + DATEDIFF(end_date, start_date)) AS jhari
    FROM kpi.ttarget_kaosan
    WHERE tahun = ?
  `;
  const params = [tahun];
  if (bulan) {
    query += " AND bulan = ?";
    params.push(bulan);
  }
  if (cabang && cabang !== "ALL") {
    query += " AND kode_gudang = ?";
    params.push(cabang);
  }
  query += " GROUP BY 1, 2, 3, 4, 5, 6, 7";
  const [rows] = await pool.query(query, params);
  return rows;
};

// Helper function untuk mengambil target & realisasi harian
const getDailyData = async (filters) => {
  const { tahun, bulan, cabang } = filters;
  const { startDate, nextMonthStart } = getMonthDateBounds(tahun, bulan);
  const isSingleCabang = cabang !== "ALL";

  const query = `
    WITH DateRange AS (
      SELECT DISTINCT tg2 AS tanggal
      FROM kpi.tanggal 
      WHERE th = ? AND bl = ? AND tg2 <= CURDATE()
    ),
    DailySales AS (
      SELECT tanggal, SUM(nominal) AS omset 
      FROM v_sales_harian 
      WHERE tanggal >= ? AND tanggal < ?
        ${isSingleCabang ? "AND cabang = ?" : ""}
      GROUP BY tanggal
    ),
    TargetAggregated AS (
      SELECT 
        tahun, bulan, start_date, end_date,
        SUM(target_omset) AS target_total,
        1 + DATEDIFF(end_date, start_date) AS jhari,
        SUM(target_omset) / (1 + DATEDIFF(end_date, start_date)) AS target_harian
      FROM kpi.ttarget_kaosan
      WHERE tahun = ? AND bulan = ?
        ${isSingleCabang ? "AND kode_gudang = ?" : ""}
      GROUP BY tahun, bulan, start_date, end_date
    ),
    MonthlyTarget AS (
      SELECT SUM(target_total) AS bulan_total FROM TargetAggregated
    ),
    DailyTargets AS (
      SELECT t.tanggal, SUM(ta.target_harian) AS target
      FROM DateRange t
      INNER JOIN TargetAggregated ta 
        ON t.tanggal BETWEEN ta.start_date AND ta.end_date
      GROUP BY t.tanggal
    ),

    -- Pra-agregasi Retur Jual per hari (menghindari correlated subquery per tanggal)
    ReturDtl AS (
      SELECT
        rd.rjd_nomor,
        SUM(rd.rjd_jumlah * (rd.rjd_harga - rd.rjd_diskon)) AS bruto
      FROM trj_dtl rd
      JOIN trj_hdr rh ON rh.rj_nomor = rd.rjd_nomor
      WHERE rh.rj_jenis = 'N'
        AND rh.rj_tanggal >= ? AND rh.rj_tanggal < ?
        ${isSingleCabang ? "AND rh.rj_cab = ?" : ""}
      GROUP BY rd.rjd_nomor
    ),
    InvReturPotong AS (
      SELECT
        h.inv_rj_nomor,
        SUM(h.inv_rj_rp) AS potong
      FROM tinv_hdr h
      WHERE h.inv_rj_nomor IN (
        SELECT DISTINCT rh.rj_nomor
        FROM trj_hdr rh
        WHERE rh.rj_jenis = 'N'
          AND rh.rj_tanggal >= ? AND rh.rj_tanggal < ?
          ${isSingleCabang ? "AND rh.rj_cab = ?" : ""}
      )
      GROUP BY h.inv_rj_nomor
    ),
    RefundDtl AS (
      SELECT
        rf.rfd_notrs,
        SUM(rf.rfd_refund) AS refund
      FROM trefund_dtl rf
      WHERE rf.rfd_notrs IN (
        SELECT DISTINCT rh.rj_inv
        FROM trj_hdr rh
        WHERE rh.rj_jenis = 'Y'
          AND rh.rj_tanggal >= ? AND rh.rj_tanggal < ?
          ${isSingleCabang ? "AND rh.rj_cab = ?" : ""}
      )
      GROUP BY rf.rfd_notrs
    ),
    DailyRetur AS (
      SELECT
        DATE(rh.rj_tanggal) AS tanggal,
        SUM(
          CASE
            WHEN rh.rj_jenis = 'N' THEN GREATEST(0, COALESCE(rd.bruto, 0) - COALESCE(irp.potong, 0))
            WHEN rh.rj_jenis = 'Y' THEN COALESCE(rf.refund, 0)
            ELSE 0
          END
        ) AS retur_jual
      FROM trj_hdr rh
      LEFT JOIN ReturDtl rd ON rd.rjd_nomor = rh.rj_nomor AND rh.rj_jenis = 'N'
      LEFT JOIN InvReturPotong irp ON irp.inv_rj_nomor = rh.rj_nomor AND rh.rj_jenis = 'N'
      LEFT JOIN RefundDtl rf ON rf.rfd_notrs = rh.rj_inv AND rh.rj_jenis = 'Y'
      WHERE rh.rj_tanggal >= ? AND rh.rj_tanggal < ?
        ${isSingleCabang ? "AND rh.rj_cab = ?" : ""}
      GROUP BY DATE(rh.rj_tanggal)
    ),

    -- Pra-agregasi Biaya Platform per hari
    DailyFees AS (
      SELECT
        DATE(inv_tanggal) AS tanggal,
        SUM(COALESCE(inv_mp_biaya_platform, 0)) AS biaya_platform
      FROM tinv_hdr
      WHERE inv_tanggal >= ? AND inv_tanggal < ?
        ${isSingleCabang ? "AND inv_cab = ?" : ""}
      GROUP BY DATE(inv_tanggal)
    ),

    -- Pra-agregasi Open SO per hari (1x scan + NOT EXISTS)
    OpenSO AS (
      SELECT
        DATE(h.so_tanggal) AS so_date,
        SUM(d.sod_jumlah * d.sod_harga) AS total_so
      FROM tso_hdr h
      JOIN tso_dtl d ON d.sod_so_nomor = h.so_nomor
      WHERE h.so_aktif = 'Y'
        AND h.so_close = 0
        AND h.so_tanggal < ?
        ${isSingleCabang ? "AND h.so_cab = ?" : ""}
        AND NOT EXISTS (
          SELECT 1
          FROM tinv_hdr inv
          WHERE inv.inv_nomor_so = h.so_nomor
        )
      GROUP BY DATE(h.so_tanggal)
    ),

    -- Pra-agregasi Sisa Piutang per hari
    CleanPiutang AS (
      SELECT 
        h.inv_nomor,
        DATE(h.inv_tanggal) AS inv_date,
        GREATEST(SUM(pd.pd_debet - pd.pd_kredit), 0) AS sisa
      FROM tinv_hdr h
      JOIN tpiutang_hdr ph ON ph.ph_inv_nomor = h.inv_nomor
      JOIN tpiutang_dtl pd ON pd.pd_ph_nomor = ph.ph_nomor
      WHERE h.inv_tanggal < ?
        ${isSingleCabang ? "AND h.inv_cab = ?" : ""}
      GROUP BY h.inv_nomor, DATE(h.inv_tanggal)
      HAVING sisa > 0 
    ),
    DailyPiutang AS (
      SELECT inv_date, SUM(sisa) AS sisa
      FROM CleanPiutang
      GROUP BY inv_date
    )

    SELECT 
      ? AS kode_cabang,
      ${
        !isSingleCabang
          ? "'ALL TOKO' AS nama_cabang"
          : "(SELECT gdg_nama FROM tgudang WHERE gdg_kode = ? LIMIT 1) AS nama_cabang"
      },
      LEFT(DAYNAME(dr.tanggal), 3) AS hari,
      dr.tanggal,
      IFNULL(ds.omset, 0) AS omset,
      IFNULL(dt.target, 0) AS target,
      (SELECT bulan_total FROM MonthlyTarget LIMIT 1) AS target_bulanan,
      IFNULL(drt.retur_jual, 0) AS retur_jual,
      IFNULL(df.biaya_platform, 0) AS biaya_platform,

      -- 1. Open SO (Per Hari Ini)
      IFNULL(so_day.total_so, 0) AS so_open_today,

      -- 2. Open SO (30 Hari Terakhir)
      (
        SELECT IFNULL(SUM(s.total_so), 0)
        FROM OpenSO s
        WHERE s.so_date BETWEEN DATE_SUB(dr.tanggal, INTERVAL 29 DAY) AND dr.tanggal
      ) AS so_open_30days,

      -- 3. Open SO (Akumulasi)
      (
        SELECT IFNULL(SUM(s.total_so), 0)
        FROM OpenSO s
        WHERE s.so_date <= dr.tanggal
      ) AS so_open_accum,

      -- 4. Sisa Piutang (Hari Ini)
      IFNULL(dp_day.sisa, 0) AS piutang_today,

      -- 5. Sisa Piutang (30 Hari)
      (
        SELECT IFNULL(SUM(dp.sisa), 0)
        FROM DailyPiutang dp
        WHERE dp.inv_date BETWEEN DATE_SUB(dr.tanggal, INTERVAL 29 DAY) AND dr.tanggal
      ) AS piutang_30days,

      -- 6. Sisa Piutang (Akumulasi)
      (
        SELECT IFNULL(SUM(dp.sisa), 0)
        FROM DailyPiutang dp
        WHERE dp.inv_date <= dr.tanggal
      ) AS piutang_accum

    FROM DateRange dr
    LEFT JOIN DailySales ds ON dr.tanggal = ds.tanggal
    LEFT JOIN DailyTargets dt ON dr.tanggal = dt.tanggal
    LEFT JOIN DailyRetur drt ON dr.tanggal = drt.tanggal
    LEFT JOIN DailyFees df ON dr.tanggal = df.tanggal
    LEFT JOIN OpenSO so_day ON dr.tanggal = so_day.so_date
    LEFT JOIN DailyPiutang dp_day ON dr.tanggal = dp_day.inv_date
    ORDER BY dr.tanggal;
  `;

  const cabParam = isSingleCabang ? [cabang] : [];
  const params = [
    tahun,
    bulan, // DateRange
    startDate,
    nextMonthStart,
    ...cabParam, // DailySales
    tahun,
    bulan,
    ...cabParam, // TargetAggregated
    startDate,
    nextMonthStart,
    ...cabParam, // ReturDtl
    startDate,
    nextMonthStart,
    ...cabParam, // InvReturPotong
    startDate,
    nextMonthStart,
    ...cabParam, // RefundDtl
    startDate,
    nextMonthStart,
    ...cabParam, // DailyRetur
    startDate,
    nextMonthStart,
    ...cabParam, // DailyFees
    nextMonthStart,
    ...cabParam, // OpenSO
    nextMonthStart,
    ...cabParam, // CleanPiutang
    cabang, // SELECT kode_cabang
    ...cabParam, // SELECT nama_cabang
  ];

  const [rows] = await pool.query(query, params);

  const uniqueRows = [];
  const seenDates = new Set();
  let cumulativeSales = 0;

  for (const row of rows) {
    const dateKey = row.tanggal.toISOString();
    if (!seenDates.has(dateKey)) {
      seenDates.add(dateKey);
      const nettoHariIni =
        row.omset - (row.retur_jual || 0) - (row.biaya_platform || 0);
      cumulativeSales += nettoHariIni;

      uniqueRows.push({
        ...row,
        nama_cabang: cabang === "ALL" ? "ALL TOKO" : row.nama_cabang,
        total_omset: cumulativeSales,
        ach:
          row.target_bulanan > 0
            ? (cumulativeSales / row.target_bulanan) * 100
            : 0,
        so_open_today: Number(row.so_open_today),
        so_open_30days: Number(row.so_open_30days),
        so_open_accum: Number(row.so_open_accum),
        piutang_today: Number(row.piutang_today),
        piutang_30days: Number(row.piutang_30days),
        piutang_accum: Number(row.piutang_accum),
      });
    }
  }

  return uniqueRows;
};

const getWeeklyData = async (filters) => {
  const { tahun, bulan, cabang } = filters;
  const { startDate, nextMonthStart } = getMonthDateBounds(tahun, bulan);
  const isSingleCabang = cabang !== "ALL";

  const query = `
    WITH TargetWeekly AS (
      SELECT
        tahun, bulan, minggu, kode_gudang,
        SUM(target_omset) AS target,
        start_date, end_date
      FROM kpi.ttarget_kaosan
      WHERE tahun = ? AND bulan = ?
        ${isSingleCabang ? "AND kode_gudang = ?" : ""}
      GROUP BY tahun, bulan, minggu, kode_gudang, start_date, end_date
    ),
    SalesDaily AS (
      SELECT tanggal, cabang, SUM(nominal) AS nominal
      FROM v_sales_harian
      WHERE tanggal >= ? AND tanggal < ?
        ${isSingleCabang ? "AND cabang = ?" : ""}
      GROUP BY tanggal, cabang
    ),
    FeesDaily AS (
      SELECT
        DATE(inv_tanggal) AS tanggal,
        inv_cab AS cabang,
        SUM(COALESCE(inv_mp_biaya_platform, 0)) AS fee
      FROM tinv_hdr
      WHERE inv_tanggal >= ? AND inv_tanggal < ?
        ${isSingleCabang ? "AND inv_cab = ?" : ""}
      GROUP BY DATE(inv_tanggal), inv_cab
    ),
    WeeklySalesAgg AS (
      SELECT
        t.minggu,
        t.kode_gudang,
        SUM(s.nominal) AS nominal
      FROM TargetWeekly t
      JOIN SalesDaily s
        ON s.cabang = t.kode_gudang AND s.tanggal BETWEEN t.start_date AND t.end_date
      GROUP BY t.minggu, t.kode_gudang
    ),
    WeeklyFeesAgg AS (
      SELECT
        t.minggu,
        t.kode_gudang,
        SUM(f.fee) AS fee
      FROM TargetWeekly t
      JOIN FeesDaily f
        ON f.cabang = t.kode_gudang AND f.tanggal BETWEEN t.start_date AND t.end_date
      GROUP BY t.minggu, t.kode_gudang
    ),
    WeeklySummary AS (
      SELECT 
        t.minggu, 
        t.kode_gudang AS kode_cabang,
        g.gdg_nama AS nama_cabang,
        (IFNULL(ws.nominal, 0) - IFNULL(wf.fee, 0)) AS nominal,
        IFNULL(t.target, 0) AS target
      FROM TargetWeekly t
      JOIN tgudang g ON t.kode_gudang = g.gdg_kode
      LEFT JOIN WeeklySalesAgg ws
        ON ws.kode_gudang = t.kode_gudang AND ws.minggu = t.minggu
      LEFT JOIN WeeklyFeesAgg wf
        ON wf.kode_gudang = t.kode_gudang AND wf.minggu = t.minggu
    )
    SELECT
      kode_cabang,
      nama_cabang,
      SUM(CASE WHEN minggu = 1 THEN nominal ELSE 0 END) AS nominal_w1,
      SUM(CASE WHEN minggu = 1 THEN target ELSE 0 END) AS target_w1,
      SUM(CASE WHEN minggu = 2 THEN nominal ELSE 0 END) AS nominal_w2,
      SUM(CASE WHEN minggu = 2 THEN target ELSE 0 END) AS target_w2,
      SUM(CASE WHEN minggu = 3 THEN nominal ELSE 0 END) AS nominal_w3,
      SUM(CASE WHEN minggu = 3 THEN target ELSE 0 END) AS target_w3,
      SUM(CASE WHEN minggu = 4 THEN nominal ELSE 0 END) AS nominal_w4,
      SUM(CASE WHEN minggu = 4 THEN target ELSE 0 END) AS target_w4,
      SUM(CASE WHEN minggu = 5 THEN nominal ELSE 0 END) AS nominal_w5,
      SUM(CASE WHEN minggu = 5 THEN target ELSE 0 END) AS target_w5,
      SUM(nominal) AS total_nominal,
      SUM(target) AS total_target
    FROM WeeklySummary
    GROUP BY kode_cabang, nama_cabang
    HAVING total_nominal > 0 OR total_target > 0
    ORDER BY kode_cabang;
  `;

  const cabParam = isSingleCabang ? [cabang] : [];
  const params = [
    tahun,
    bulan,
    ...cabParam, // TargetWeekly
    startDate,
    nextMonthStart,
    ...cabParam, // SalesDaily
    startDate,
    nextMonthStart,
    ...cabParam, // FeesDaily
  ];

  const [rows] = await pool.query(query, params);
  return rows;
};

const getMonthlyData = async (filters) => {
  const { tahun, bulan, cabang } = filters;
  const { startDate, nextMonthStart } = getMonthDateBounds(tahun, bulan);
  const isSingleCabang = cabang !== "ALL";

  const query = `
    WITH MonthlySales AS (
      SELECT 
        cabang, 
        SUM(nominal) AS nominal 
      FROM v_sales_harian
      WHERE tanggal >= ? AND tanggal < ?
        ${isSingleCabang ? "AND cabang = ?" : ""}
      GROUP BY cabang
    ),
    MonthlyTargets AS (
      SELECT 
        kode_gudang AS cabang, 
        SUM(target_omset) AS target
      FROM kpi.ttarget_kaosan
      WHERE tahun = ? AND bulan = ?
        ${isSingleCabang ? "AND kode_gudang = ?" : ""}
      GROUP BY kode_gudang
    ),
    MonthlyFees AS (
      SELECT
        inv_cab AS cabang,
        SUM(COALESCE(inv_mp_biaya_platform, 0)) AS total_fee
      FROM tinv_hdr
      WHERE inv_tanggal >= ? AND inv_tanggal < ?
        ${isSingleCabang ? "AND inv_cab = ?" : ""}
      GROUP BY inv_cab
    ),
    RelevantBranches AS (
      SELECT cabang FROM MonthlySales
      UNION
      SELECT cabang FROM MonthlyTargets
    )
    SELECT
      ? AS tahun,
      ? AS bulan,
      rb.cabang AS kode_cabang,
      g.gdg_nama AS nama_cabang,
      (IFNULL(ms.nominal, 0) - IFNULL(mf.total_fee, 0)) AS nominal,
      IFNULL(mt.target, 0) AS target
    FROM RelevantBranches rb
    JOIN tgudang g ON rb.cabang = g.gdg_kode
    LEFT JOIN MonthlySales ms ON rb.cabang = ms.cabang
    LEFT JOIN MonthlyTargets mt ON rb.cabang = mt.cabang
    LEFT JOIN MonthlyFees mf ON rb.cabang = mf.cabang
    ${isSingleCabang ? "WHERE rb.cabang = ?" : ""}
    ORDER BY rb.cabang;
  `;

  const cabParam = isSingleCabang ? [cabang] : [];
  const params = [
    startDate,
    nextMonthStart,
    ...cabParam, // MonthlySales
    tahun,
    bulan,
    ...cabParam, // MonthlyTargets
    startDate,
    nextMonthStart,
    ...cabParam, // MonthlyFees
    tahun,
    bulan,
    ...cabParam, // SELECT & WHERE Utama
  ];

  const [rows] = await pool.query(query, params);

  return rows.map((row) => ({
    ...row,
    ach: row.target > 0 ? (row.nominal / row.target) * 100 : 0,
  }));
};

const getYtdData = async (filters) => {
  const { tahun, cabang } = filters;
  const yearNum = Number(tahun);
  const yearStart = `${yearNum}-01-01`;
  const nextYearStart = `${yearNum + 1}-01-01`;
  const isSingleCabang = cabang !== "ALL";

  const query = `
    WITH TargetYtd AS (
      SELECT
        tahun, bulan, kode_gudang,
        SUM(target_omset) AS target
      FROM kpi.ttarget_kaosan
      WHERE tahun = ?
        ${isSingleCabang ? "AND kode_gudang = ?" : ""}
      GROUP BY tahun, bulan, kode_gudang
    ),
    SalesYtd AS (
      SELECT
        MONTH(tanggal) AS bulan,
        cabang,
        SUM(nominal) AS nominal
      FROM v_sales_harian
      WHERE tanggal >= ? AND tanggal < ?
        ${isSingleCabang ? "AND cabang = ?" : ""}
      GROUP BY MONTH(tanggal), cabang
    ),
    FeesYtd AS (
      SELECT
        MONTH(inv_tanggal) AS bulan,
        inv_cab AS cabang,
        SUM(COALESCE(inv_mp_biaya_platform, 0)) AS total_fee
      FROM tinv_hdr
      WHERE inv_tanggal >= ? AND inv_tanggal < ?
        ${isSingleCabang ? "AND inv_cab = ?" : ""}
      GROUP BY MONTH(inv_tanggal), inv_cab
    )
    SELECT
      t.tahun,
      t.bulan,
      t.kode_gudang AS kode_cabang,
      g.gdg_nama AS nama_cabang,
      (IFNULL(s.nominal, 0) - IFNULL(f.total_fee, 0)) AS nominal,
      IFNULL(t.target, 0) AS target,
      IF(IFNULL(t.target, 0) > 0, ((IFNULL(s.nominal, 0) - IFNULL(f.total_fee, 0)) / t.target) * 100, 0) AS ach
    FROM TargetYtd t
    JOIN tgudang g ON t.kode_gudang = g.gdg_kode
    LEFT JOIN SalesYtd s ON t.bulan = s.bulan AND t.kode_gudang = s.cabang
    LEFT JOIN FeesYtd f ON t.bulan = f.bulan AND t.kode_gudang = f.cabang
    ORDER BY t.bulan, t.kode_gudang;
  `;

  const cabParam = isSingleCabang ? [cabang] : [];
  const params = [
    yearNum,
    ...cabParam, // TargetYtd
    yearStart,
    nextYearStart,
    ...cabParam, // SalesYtd
    yearStart,
    nextYearStart,
    ...cabParam, // FeesYtd
  ];

  const [rows] = await pool.query(query, params);

  if (!isSingleCabang) {
    const aggregated = {};
    rows.forEach((row) => {
      if (!aggregated[row.bulan]) {
        aggregated[row.bulan] = {
          tahun: row.tahun,
          bulan: row.bulan,
          kode_cabang: "ALL",
          nama_cabang: "SEMUA TOKO",
          nominal: 0,
          target: 0,
        };
      }
      aggregated[row.bulan].nominal += row.nominal;
      aggregated[row.bulan].target += row.target;
    });
    return Object.values(aggregated).map((d) => ({
      ...d,
      ach: d.target > 0 ? (d.nominal / d.target) * 100 : 0,
    }));
  }

  return rows;
};

const getCabangOptions = async (user) => {
  let query;
  const params = [];

  if (user.cabang === "KDC") {
    query = `
      SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang
      UNION ALL 
      SELECT 'ALL' AS kode, 'ALL STORE' AS nama
      ORDER BY kode;
    `;
  } else {
    query =
      "SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang WHERE gdg_kode = ?";
    params.push(user.cabang);
  }

  const [rows] = await pool.query(query, params);
  return rows;
};

// Fungsi untuk menyimpan target (batch insert)
const saveTarget = async (payload, user) => {
  const { tahun, bulan, kode_gudang, targets } = payload;

  if (user.cabang !== "KDC" || user.kode !== "ADMIN") {
    throw new Error("Akses ditolak. Hanya atmin yang boleh input target.");
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [gudangRows] = await connection.query(
      "SELECT gdg_nama FROM tgudang WHERE gdg_kode = ?",
      [kode_gudang],
    );
    const nama_gudang = gudangRows.length > 0 ? gudangRows[0].gdg_nama : "";

    await connection.query(
      `DELETE FROM kpi.ttarget_kaosan 
       WHERE tahun = ? AND bulan = ? AND kode_gudang = ?`,
      [tahun, bulan, kode_gudang],
    );

    const rowsToInsert = (targets || [])
      .map((item) => ({
        nominal: parseFloat(item.nominal) || 0,
        minggu: item.minggu,
        startDate: item.start_date,
        endDate: item.end_date,
      }))
      .filter((item) => item.nominal !== 0)
      .map((item) => [
        tahun,
        bulan,
        item.minggu,
        kode_gudang,
        nama_gudang,
        item.nominal,
        item.startDate,
        item.endDate,
      ]);

    if (rowsToInsert.length > 0) {
      await connection.query(
        `INSERT INTO kpi.ttarget_kaosan 
          (tahun, bulan, minggu, kode_gudang, nama_gudang, target_omset, start_date, end_date)
         VALUES ?`,
        [rowsToInsert],
      );
    }

    await connection.commit();
    return { message: "Target berhasil disimpan." };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

const getTargetDetail = async (tahun, bulan, kode_gudang) => {
  const query = `
    SELECT minggu, target_omset AS nominal
    FROM kpi.ttarget_kaosan
    WHERE tahun = ? AND bulan = ? AND kode_gudang = ?
    ORDER BY minggu ASC
  `;
  const [rows] = await pool.query(query, [tahun, bulan, kode_gudang]);
  return rows;
};

module.exports = {
  getDailyData,
  getWeeklyData,
  getMonthlyData,
  getYtdData,
  getCabangOptions,
  saveTarget,
  getTargetDetail,
};
