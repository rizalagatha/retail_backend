const pool = require("../config/database");

// Breakdown per bulan: satu baris per cabang per bulan, untuk bulanDari s.d bulanSampai (1-12)
// pada tahun yang sama. Satu bulan = bulanDari === bulanSampai.
const getList = async ({ tahun, bulanDari, bulanSampai }) => {
  const query = `
        WITH 
        -- [BASE 1] Penjualan Bersih (Disinkronkan 100% dengan Laporan Monitoring)
        V_Nominal AS (
            -- 1. Ambil Qty dari tinv_dtl (karena v_sales_harian tidak punya Qty)
            SELECT 
                h.inv_cab AS cabang, YEAR(h.inv_tanggal) AS tahun, MONTH(h.inv_tanggal) AS bulan,
                SUM(d.invd_jumlah) AS jumlah, 0 AS nominal
            FROM tinv_hdr h
            JOIN tinv_dtl d ON h.inv_nomor = d.invd_inv_nomor
            WHERE h.inv_sts_pro = 0
            GROUP BY 1, 2, 3

            UNION ALL

            -- 2. Ambil Omset Kotor dari v_sales_harian
            SELECT 
                cabang, YEAR(tanggal) AS tahun, MONTH(tanggal) AS bulan,
                0 AS jumlah, SUM(nominal) AS nominal
            FROM v_sales_harian
            GROUP BY 1, 2, 3

            UNION ALL

            -- 3. Kurangi Biaya Platform / Fee Marketplace (Minus)
            SELECT 
                inv_cab AS cabang, YEAR(inv_tanggal) AS tahun, MONTH(inv_tanggal) AS bulan,
                0 AS jumlah, -SUM(COALESCE(inv_mp_biaya_platform, 0)) AS nominal
            FROM tinv_hdr
            WHERE inv_sts_pro = 0
            GROUP BY 1, 2, 3

            UNION ALL

            -- 4. Kurangi Retur Jual (Minus - Menggunakan Logika Akurat dari Monitoring)
            SELECT 
                rh.rj_cab AS cabang, YEAR(rh.rj_tanggal) AS tahun, MONTH(rh.rj_tanggal) AS bulan,
                0 AS jumlah,
                -SUM(
                    CASE 
                        WHEN rh.rj_jenis = 'N' THEN (
                            SELECT GREATEST(0, 
                                IFNULL(SUM(rd.rjd_jumlah * (rd.rjd_harga - rd.rjd_diskon)), 0) - 
                                IFNULL((SELECT SUM(inv_rj_rp) FROM tinv_hdr WHERE inv_rj_nomor = rh.rj_nomor), 0)
                            )
                            FROM trj_dtl rd WHERE rd.rjd_nomor = rh.rj_nomor
                        )
                        WHEN rh.rj_jenis = 'Y' THEN (
                            SELECT IFNULL(SUM(rfd_refund), 0) 
                            FROM trefund_dtl 
                            WHERE rfd_notrs = rh.rj_inv
                        )
                        ELSE 0
                    END
                ) AS nominal
            FROM trj_hdr rh
            GROUP BY 1, 2, 3
        ),
        
        -- Gabungkan semua angka di atas berdasarkan Cabang, Tahun, dan Bulan
        V_Nominal_Agg AS (
            SELECT cabang, tahun, bulan, SUM(jumlah) as jumlah, SUM(nominal) as nominal
            FROM V_Nominal
            GROUP BY cabang, tahun, bulan
        ),

        -- [BASE 2] Target Omset (kpi.ttarget_kaosan)
        TargetData AS (
            SELECT kode_gudang AS cabang, tahun, bulan, SUM(target_omset) AS target
            FROM kpi.ttarget_kaosan
            GROUP BY kode_gudang, tahun, bulan
        ),

        -- =========================================================
        -- BREAKDOWN PER BULAN (satu query untuk seluruh bulan 1-12)
        -- =========================================================
        Months AS (
            SELECT 1 AS bulan UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4
            UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8
            UNION ALL SELECT 9 UNION ALL SELECT 10 UNION ALL SELECT 11 UNION ALL SELECT 12
        ),
        AllBranches AS (
            SELECT gdg_kode AS cabang, gdg_nama FROM tgudang
        ),
        -- Grid cabang x 12 bulan, supaya kumulatif benar walau ada bulan tanpa transaksi
        Grid AS (
            SELECT b.cabang, b.gdg_nama, m.bulan
            FROM AllBranches b CROSS JOIN Months m
        ),
        -- Tahun berjalan: aktual + target per bulan
        Cur AS (
            SELECT g.cabang, g.gdg_nama, g.bulan,
                   IFNULL(n.jumlah, 0) AS jumlah,
                   IFNULL(n.nominal, 0) AS nominal,
                   IFNULL(t.target, 0) AS target
            FROM Grid g
            LEFT JOIN V_Nominal_Agg n ON n.cabang = g.cabang AND n.tahun = ? AND n.bulan = g.bulan
            LEFT JOIN TargetData t ON t.cabang = g.cabang AND t.tahun = ? AND t.bulan = g.bulan
        ),
        -- Tahun lalu: aktual per bulan
        Prev AS (
            SELECT g.cabang, g.bulan,
                   IFNULL(n.jumlah, 0) AS jumlah,
                   IFNULL(n.nominal, 0) AS nominal
            FROM Grid g
            LEFT JOIN V_Nominal_Agg n ON n.cabang = g.cabang AND n.tahun = ? - 1 AND n.bulan = g.bulan
        ),
        Calc AS (
            SELECT c.*,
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
            LEFT JOIN Prev py ON py.cabang = k.cabang AND py.bulan = k.bulan
            LEFT JOIN Prev pd ON pd.cabang = k.cabang AND pd.bulan = 12 AND k.bulan = 1
        )

        -- Hanya bulan dalam rentang, dan hanya cabang yang punya data pada bulan itu
        SELECT * FROM Final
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
    tahun, // Cur: aktual tahun berjalan
    tahun, // Cur: target tahun berjalan
    tahun, // Prev: aktual tahun lalu (tahun - 1)
    tahun, // Final: kolom tahun
    bulanDari,
    bulanSampai, // WHERE rentang bulan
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

  // Jika user bukan KDC, batasi hanya untuk cabangnya sendiri
  if (user.cabang !== "KDC") {
    query += " AND h.inv_cab = ?";
    params.push(user.cabang);
  }

  query += " ORDER BY kode";
  const [rows] = await pool.query(query, params);

  // Tambahkan opsi "ALL" jika user adalah KDC
  if (user.cabang === "KDC") {
    return [{ kode: "ALL", nama: "Semua Cabang" }, ...rows];
  }
  return rows;
};

module.exports = {
  getList,
  getDynamicCabangOptions,
};
