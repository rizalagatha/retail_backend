const pool = require("../config/database");

// Breakdown per bulan: satu baris per cabang per bulan, untuk bulanDari s.d bulanSampai (1-12)
// pada tahun yang sama. Satu bulan = bulanDari === bulanSampai.
const getList = async ({ tahun, bulanDari, bulanSampai }) => {
  const yearNum = Number(tahun);
  const startMonth = Number(bulanDari);
  const endMonth = Number(bulanSampai);

  // Batas tanggal SARGable (tahun-1 s.d. tahun berjalan) agar index tanggal terpakai
  const prevYearStart = `${yearNum - 1}-01-01`;
  const nextYearStart = `${yearNum + 1}-01-01`;

  const query = `
    WITH
    -- Pra-agregasi Qty Invoice (hanya 2 tahun relevan)
    InvQty AS (
      SELECT
        d.invd_inv_nomor,
        SUM(d.invd_jumlah) AS qty
      FROM tinv_dtl d
      JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
      WHERE h.inv_sts_pro = 0
        AND h.inv_tanggal >= ?
        AND h.inv_tanggal < ?
      GROUP BY d.invd_inv_nomor
    ),

    -- Pra-agregasi Retur Jenis 'N'
    ReturDtl AS (
      SELECT
        rd.rjd_nomor,
        SUM(rd.rjd_jumlah * (rd.rjd_harga - rd.rjd_diskon)) AS bruto
      FROM trj_dtl rd
      JOIN trj_hdr rh ON rh.rj_nomor = rd.rjd_nomor
      WHERE rh.rj_jenis = 'N'
        AND rh.rj_tanggal >= ?
        AND rh.rj_tanggal < ?
      GROUP BY rd.rjd_nomor
    ),

    InvReturPotong AS (
      SELECT
        h.inv_rj_nomor,
        SUM(h.inv_rj_rp) AS potong
      FROM tinv_hdr h
      JOIN trj_hdr rh ON rh.rj_nomor = h.inv_rj_nomor
      WHERE rh.rj_jenis = 'N'
        AND rh.rj_tanggal >= ?
        AND rh.rj_tanggal < ?
      GROUP BY h.inv_rj_nomor
    ),

    -- Pra-agregasi Refund Jenis 'Y'
    RefundDtl AS (
      SELECT
        rf.rfd_notrs,
        SUM(rf.rfd_refund) AS refund
      FROM trefund_dtl rf
      JOIN trj_hdr rh ON rh.rj_inv = rf.rfd_notrs
      WHERE rh.rj_jenis = 'Y'
        AND rh.rj_tanggal >= ?
        AND rh.rj_tanggal < ?
      GROUP BY rf.rfd_notrs
    ),

    -- [BASE 1] Penjualan Bersih (Disinkronkan 100% dengan Laporan Monitoring)
    V_Nominal AS (
      -- 1 & 3. Gabungan Qty dari tinv_dtl & Biaya Platform dari tinv_hdr (1x scan tinv_hdr)
      SELECT
        h.inv_cab AS cabang,
        YEAR(h.inv_tanggal) AS tahun,
        MONTH(h.inv_tanggal) AS bulan,
        SUM(COALESCE(q.qty, 0)) AS jumlah,
        -SUM(COALESCE(h.inv_mp_biaya_platform, 0)) AS nominal
      FROM tinv_hdr h
      LEFT JOIN InvQty q ON q.invd_inv_nomor = h.inv_nomor
      WHERE h.inv_sts_pro = 0
        AND h.inv_tanggal >= ?
        AND h.inv_tanggal < ?
      GROUP BY 1, 2, 3

      UNION ALL

      -- 2. Omset Kotor dari v_sales_harian
      SELECT
        cabang,
        YEAR(tanggal) AS tahun,
        MONTH(tanggal) AS bulan,
        0 AS jumlah,
        SUM(nominal) AS nominal
      FROM v_sales_harian
      WHERE tanggal >= ?
        AND tanggal < ?
      GROUP BY 1, 2, 3

      UNION ALL

      -- 4. Kurangi Retur Jual (tanpa correlated subquery per baris)
      SELECT
        rh.rj_cab AS cabang,
        YEAR(rh.rj_tanggal) AS tahun,
        MONTH(rh.rj_tanggal) AS bulan,
        0 AS jumlah,
        -SUM(
          CASE
            WHEN rh.rj_jenis = 'N' THEN GREATEST(0, COALESCE(rd.bruto, 0) - COALESCE(irp.potong, 0))
            WHEN rh.rj_jenis = 'Y' THEN COALESCE(rf.refund, 0)
            ELSE 0
          END
        ) AS nominal
      FROM trj_hdr rh
      LEFT JOIN ReturDtl rd ON rd.rjd_nomor = rh.rj_nomor AND rh.rj_jenis = 'N'
      LEFT JOIN InvReturPotong irp ON irp.inv_rj_nomor = rh.rj_nomor AND rh.rj_jenis = 'N'
      LEFT JOIN RefundDtl rf ON rf.rfd_notrs = rh.rj_inv AND rh.rj_jenis = 'Y'
      WHERE rh.rj_tanggal >= ?
        AND rh.rj_tanggal < ?
      GROUP BY 1, 2, 3
    ),

    -- Gabungkan semua angka berdasarkan Cabang, Tahun, dan Bulan
    V_Nominal_Agg AS (
      SELECT
        cabang,
        tahun,
        bulan,
        SUM(jumlah) AS jumlah,
        SUM(nominal) AS nominal
      FROM V_Nominal
      GROUP BY cabang, tahun, bulan
    ),

    -- [BASE 2] Target Omset (khusus tahun berjalan)
    TargetData AS (
      SELECT
        kode_gudang AS cabang,
        bulan,
        SUM(target_omset) AS target
      FROM kpi.ttarget_kaosan
      WHERE tahun = ?
      GROUP BY kode_gudang, bulan
    ),

    -- =========================================================
    -- BREAKDOWN PER BULAN (satu query untuk seluruh bulan 1-12)
    -- =========================================================
    Months AS (
      SELECT 1 AS bulan UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4
      UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8
      UNION ALL SELECT 9 UNION ALL SELECT 10 UNION ALL SELECT 11 UNION ALL SELECT 12
    ),
    Grid AS (
      SELECT b.gdg_kode AS cabang, b.gdg_nama, m.bulan
      FROM tgudang b
      CROSS JOIN Months m
    ),
    Cur AS (
      SELECT
        g.cabang,
        g.gdg_nama,
        g.bulan,
        IFNULL(n.jumlah, 0) AS jumlah,
        IFNULL(n.nominal, 0) AS nominal,
        IFNULL(t.target, 0) AS target
      FROM Grid g
      LEFT JOIN V_Nominal_Agg n
        ON n.cabang = g.cabang AND n.tahun = ? AND n.bulan = g.bulan
      LEFT JOIN TargetData t
        ON t.cabang = g.cabang AND t.bulan = g.bulan
    ),
    Calc AS (
      SELECT
        c.*,
        SUM(c.nominal) OVER (PARTITION BY c.cabang ORDER BY c.bulan) AS kum_nominal,
        SUM(c.target)  OVER (PARTITION BY c.cabang ORDER BY c.bulan) AS kum_target,
        SUM(c.target)  OVER (PARTITION BY c.cabang) AS target_tahun,
        LAG(c.jumlah)  OVER (PARTITION BY c.cabang ORDER BY c.bulan) AS jumlah_lalu,
        LAG(c.nominal) OVER (PARTITION BY c.cabang ORDER BY c.bulan) AS nominal_lalu
      FROM Cur c
    ),
    Final AS (
      SELECT
        ? AS tahun,
        k.bulan AS bulan,
        k.cabang AS kode_cabang,
        k.gdg_nama AS nama_cabang,

        k.jumlah AS qty_bulan_ini,
        k.nominal AS nominal_bulan_ini,
        k.target AS target_bulan_ini,

        -- Bulan Lalu: bulan sebelumnya; untuk Januari = Desember tahun lalu
        COALESCE(k.jumlah_lalu, pd.jumlah, 0) AS qty_bulan_lalu,
        COALESCE(k.nominal_lalu, pd.nominal, 0) AS nominal_bulan_lalu,

        k.kum_nominal AS realisasi_kumulatif,
        k.kum_target AS target_kumulatif,

        IFNULL(py.nominal, 0) AS realisasi_bulan_ini_thn_lalu,

        k.target_tahun AS target_akhir_tahun,
        k.kum_nominal AS realisasi_akhir_tahun
      FROM Calc k
      LEFT JOIN V_Nominal_Agg py
        ON py.cabang = k.cabang AND py.tahun = ? - 1 AND py.bulan = k.bulan
      LEFT JOIN V_Nominal_Agg pd
        ON pd.cabang = k.cabang AND pd.tahun = ? - 1 AND pd.bulan = 12 AND k.bulan = 1
    )

    SELECT *
    FROM Final
    WHERE bulan BETWEEN ? AND ?
      AND (
        nominal_bulan_ini > 0 OR
        target_bulan_ini > 0 OR
        nominal_bulan_lalu > 0 OR
        realisasi_kumulatif > 0
      )
    ORDER BY bulan, kode_cabang;
  `;

  const params = [
    prevYearStart,
    nextYearStart, // InvQty
    prevYearStart,
    nextYearStart, // ReturDtl
    prevYearStart,
    nextYearStart, // InvReturPotong
    prevYearStart,
    nextYearStart, // RefundDtl
    prevYearStart,
    nextYearStart, // V_Nominal: tinv_hdr
    prevYearStart,
    nextYearStart, // V_Nominal: v_sales_harian
    prevYearStart,
    nextYearStart, // V_Nominal: trj_hdr
    yearNum, // TargetData: tahun
    yearNum, // Cur: tahun
    yearNum, // Final: kolom tahun
    yearNum, // Final: py (tahun - 1)
    yearNum, // Final: pd (tahun - 1)
    startMonth,
    endMonth,
  ];

  const [rows] = await pool.query(query, params);
  return rows;
};

const getDynamicCabangOptions = async (filters, user) => {
  const { startDate, endDate } = filters;
  let query = `
    SELECT DISTINCT
      h.inv_cab AS kode,
      g.gdg_nama AS nama
    FROM tinv_hdr h
    JOIN tgudang g ON h.inv_cab = g.gdg_kode
    WHERE h.inv_tanggal BETWEEN ? AND ?
  `;
  const params = [startDate, endDate];

  if (user.cabang !== "KDC") {
    query += " AND h.inv_cab = ?";
    params.push(user.cabang);
  }

  query += " ORDER BY kode";
  const [rows] = await pool.query(query, params);

  if (user.cabang === "KDC") {
    return [{ kode: "ALL", nama: "Semua Cabang" }, ...rows];
  }
  return rows;
};

module.exports = {
  getList,
  getDynamicCabangOptions,
};
