const pool = require("../config/database");

const NAMA_BARANG_EXPR = `TRIM(CONCAT(
  IFNULL(a.brg_jeniskaos, ''), " ",
  IFNULL(a.brg_tipe, ''), " ",
  IFNULL(a.brg_lengan, ''), " ",
  IFNULL(a.brg_jeniskain, ''), " ",
  IFNULL(a.brg_warna, '')
))`;

/**
 * Helper internal untuk mengambil peta StokPareto & StokReal sekaligus
 * hanya untuk daftar kode barang yang sudah terfilter/ter-limit.
 */
const getStockMap = async (
  endDate,
  itemKodes,
  cabang = "ALL",
  perBranch = false,
) => {
  if (!itemKodes || itemKodes.length === 0) return new Map();

  const uniqueKodes = [...new Set(itemKodes)];
  const placeholders = uniqueKodes.map(() => "?").join(",");

  const params = [endDate, ...uniqueKodes];
  let cabFilter = "";

  if (!perBranch && cabang !== "ALL") {
    cabFilter = "AND m.mst_cab = ?";
    params.push(cabang);
  } else if (perBranch) {
    cabFilter =
      "AND m.mst_cab IN (SELECT gdg_kode FROM tgudang WHERE gdg_dc = 0 OR gdg_kode IN ('KPR', 'KON'))";
  }

  const query = `
    SELECT
      ${perBranch ? "m.mst_cab AS Cab," : ""}
      m.mst_brg_kode AS KODE,
      IFNULL(SUM(CASE WHEN m.mst_tanggal <= ? THEN m.mst_stok_in - m.mst_stok_out ELSE 0 END), 0) AS StokPareto,
      IFNULL(SUM(m.mst_stok_in - m.mst_stok_out), 0) AS StokReal
    FROM tmasterstok m
    WHERE m.mst_aktif = 'Y'
      AND m.mst_brg_kode IN (${placeholders})
      ${cabFilter}
    GROUP BY ${perBranch ? "m.mst_cab," : ""} m.mst_brg_kode
  `;

  const [rows] = await pool.query(query, params);
  const map = new Map();

  for (const r of rows) {
    const key = perBranch ? `${r.Cab}::${r.KODE}` : r.KODE;
    map.set(key, {
      StokPareto: Number(r.StokPareto || 0),
      StokReal: Number(r.StokReal || 0),
    });
  }

  return map;
};

/**
 * Mengambil data Laporan Pareto Barang Terjual.
 */
const getList = async (filters) => {
  const { startDate, endDate, cabang, kategori, limit, search, isExport } =
    filters;

  const shouldExport = isExport === true || isExport === "true";

  // Jika export dan ALL cabang, jalankan query per cabang
  if (shouldExport && cabang === "ALL") {
    return await getListPerCabang(filters);
  }

  const params = [cabang === "ALL" ? "ALL" : cabang, startDate, endDate];
  let branchFilter = "";
  let categoryFilter = "";
  let searchFilter = "";

  if (cabang !== "ALL") {
    branchFilter = "AND h.inv_nomor LIKE CONCAT(?, '%')";
    params.push(cabang);
  }

  if (kategori && kategori !== "ALL") {
    categoryFilter = "AND a.brg_ktgp = ?";
    params.push(kategori);
  }

  if (search) {
    const searchTerm = `%${search}%`;
    searchFilter = `
      AND (
        a.brg_kode LIKE ?
        OR ${NAMA_BARANG_EXPR} LIKE ?
      )
    `;
    params.push(searchTerm, searchTerm);
  }

  params.push(parseInt(limit, 10) || 20);

  // Tahap 1: Agregasi penjualan & ambil Top N terlebih dahulu tanpa menyentuh tmasterstok
  const salesQuery = `
    SELECT
      ? AS Cab,
      a.brg_kode AS KODE,
      a.brg_ktgp AS KTGPRODUK,
      a.brg_ktg AS KTGBRG,
      ${NAMA_BARANG_EXPR} AS NAMA,

      SUM(CASE WHEN d.invd_ukuran = 'XS' THEN d.invd_jumlah ELSE 0 END) AS XS,
      SUM(CASE WHEN d.invd_ukuran = 'S' THEN d.invd_jumlah ELSE 0 END) AS S,
      SUM(CASE WHEN d.invd_ukuran = 'M' THEN d.invd_jumlah ELSE 0 END) AS M,
      SUM(CASE WHEN d.invd_ukuran = 'L' THEN d.invd_jumlah ELSE 0 END) AS L,
      SUM(CASE WHEN d.invd_ukuran = 'XL' THEN d.invd_jumlah ELSE 0 END) AS XL,
      SUM(CASE WHEN d.invd_ukuran = '2XL' THEN d.invd_jumlah ELSE 0 END) AS \`2XL\`,
      SUM(CASE WHEN d.invd_ukuran = '3XL' THEN d.invd_jumlah ELSE 0 END) AS \`3XL\`,
      SUM(CASE WHEN d.invd_ukuran = '4XL' THEN d.invd_jumlah ELSE 0 END) AS \`4XL\`,
      SUM(CASE WHEN d.invd_ukuran = '5XL' THEN d.invd_jumlah ELSE 0 END) AS \`5XL\`,
      SUM(CASE WHEN d.invd_ukuran = 'ALLSIZE' THEN d.invd_jumlah ELSE 0 END) AS ALLSIZE,
      SUM(CASE WHEN d.invd_ukuran = 'OVERSIZE' THEN d.invd_jumlah ELSE 0 END) AS OVERSIZE,
      SUM(CASE WHEN d.invd_ukuran = 'JUMBO' THEN d.invd_jumlah ELSE 0 END) AS JUMBO,

      SUM(d.invd_jumlah) AS TOTAL,
      SUM((IFNULL(d.invd_harga, 0) - IFNULL(d.invd_diskon, 0)) * IFNULL(d.invd_jumlah, 0)) AS NOMINAL_SALES
    FROM tinv_hdr h
    INNER JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
    INNER JOIN tbarangdc a ON a.brg_kode = d.invd_kode
    WHERE h.inv_sts_pro = 0
      AND h.inv_tanggal BETWEEN ? AND ?
      AND a.brg_logstok = 'Y'
      AND a.brg_kode != '2500053'
      ${branchFilter}
      ${categoryFilter}
      ${searchFilter}
    GROUP BY
      a.brg_kode,
      a.brg_ktgp,
      a.brg_ktg,
      a.brg_jeniskaos,
      a.brg_tipe,
      a.brg_lengan,
      a.brg_jeniskain,
      a.brg_warna
    ORDER BY TOTAL DESC
    LIMIT ?
  `;

  const [salesRows] = await pool.query(salesQuery, params);
  if (salesRows.length === 0) return [];

  // Tahap 2: Ambil stok dalam 1 batch query khusus untuk Top N barang hasil di atas
  const stockMap = await getStockMap(
    endDate,
    salesRows.map((r) => r.KODE),
    cabang,
    false,
  );

  return salesRows.map((row) => {
    const stock = stockMap.get(row.KODE) || { StokPareto: 0, StokReal: 0 };
    return {
      ...row,
      StokPareto: stock.StokPareto,
      StokReal: stock.StokReal,
    };
  });
};

/**
 * Mengambil data Top N gabungan per cabang dalam 2 query (menggantikan loop per cabang).
 */
const getListPerCabang = async (filters) => {
  const { startDate, endDate, kategori, limit, search } = filters;
  const finalLimit = parseInt(limit, 10) || 50;

  const params = [startDate, endDate];
  let categoryFilter = "";
  let searchFilter = "";

  if (kategori && kategori !== "ALL") {
    categoryFilter = "AND a.brg_ktgp = ?";
    params.push(kategori);
  }

  if (search) {
    const searchTerm = `%${search}%`;
    searchFilter = `
      AND (
        a.brg_kode LIKE ?
        OR ${NAMA_BARANG_EXPR} LIKE ?
      )
    `;
    params.push(searchTerm, searchTerm);
  }

  params.push(finalLimit);

  const query = `
    SELECT
      g.gdg_kode AS Cab,
      a.brg_kode AS KODE,
      a.brg_ktgp AS KTGPRODUK,
      a.brg_ktg AS KTGBRG,
      ${NAMA_BARANG_EXPR} AS NAMA,

      SUM(CASE WHEN d.invd_ukuran = 'XS' THEN d.invd_jumlah ELSE 0 END) AS XS,
      SUM(CASE WHEN d.invd_ukuran = 'S' THEN d.invd_jumlah ELSE 0 END) AS S,
      SUM(CASE WHEN d.invd_ukuran = 'M' THEN d.invd_jumlah ELSE 0 END) AS M,
      SUM(CASE WHEN d.invd_ukuran = 'L' THEN d.invd_jumlah ELSE 0 END) AS L,
      SUM(CASE WHEN d.invd_ukuran = 'XL' THEN d.invd_jumlah ELSE 0 END) AS XL,
      SUM(CASE WHEN d.invd_ukuran = '2XL' THEN d.invd_jumlah ELSE 0 END) AS \`2XL\`,
      SUM(CASE WHEN d.invd_ukuran = '3XL' THEN d.invd_jumlah ELSE 0 END) AS \`3XL\`,
      SUM(CASE WHEN d.invd_ukuran = '4XL' THEN d.invd_jumlah ELSE 0 END) AS \`4XL\`,
      SUM(CASE WHEN d.invd_ukuran = '5XL' THEN d.invd_jumlah ELSE 0 END) AS \`5XL\`,
      SUM(CASE WHEN d.invd_ukuran = 'ALLSIZE' THEN d.invd_jumlah ELSE 0 END) AS ALLSIZE,
      SUM(CASE WHEN d.invd_ukuran = 'OVERSIZE' THEN d.invd_jumlah ELSE 0 END) AS OVERSIZE,
      SUM(CASE WHEN d.invd_ukuran = 'JUMBO' THEN d.invd_jumlah ELSE 0 END) AS JUMBO,

      SUM(d.invd_jumlah) AS TOTAL,
      SUM((IFNULL(d.invd_harga, 0) - IFNULL(d.invd_diskon, 0)) * IFNULL(d.invd_jumlah, 0)) AS NOMINAL_SALES
    FROM tinv_hdr h
    INNER JOIN tgudang g
      ON g.gdg_kode = LEFT(h.inv_nomor, 3)
      AND (g.gdg_dc = 0 OR g.gdg_kode IN ('KPR', 'KON'))
    INNER JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
    INNER JOIN tbarangdc a ON a.brg_kode = d.invd_kode
    WHERE h.inv_sts_pro = 0
      AND h.inv_tanggal BETWEEN ? AND ?
      AND a.brg_logstok = 'Y'
      AND a.brg_kode != '2500053'
      ${categoryFilter}
      ${searchFilter}
    GROUP BY
      g.gdg_kode,
      a.brg_kode,
      a.brg_ktgp,
      a.brg_ktg,
      a.brg_jeniskaos,
      a.brg_tipe,
      a.brg_lengan,
      a.brg_jeniskain,
      a.brg_warna
    ORDER BY TOTAL DESC
    LIMIT ?
  `;

  const [rows] = await pool.query(query, params);
  if (rows.length === 0) return [];

  const stockMap = await getStockMap(
    endDate,
    rows.map((r) => r.KODE),
    "ALL",
    true,
  );

  return rows.map((row) => {
    const stock = stockMap.get(`${row.Cab}::${row.KODE}`) || {
      StokPareto: 0,
      StokReal: 0,
    };
    return {
      ...row,
      StokPareto: stock.StokPareto,
      StokReal: stock.StokReal,
    };
  });
};

/**
 * Mengambil opsi cabang untuk filter Pareto.
 */
const getCabangOptions = async (user) => {
  let query;
  const params = [];

  if (user.cabang === "KDC") {
    query = `
      SELECT * FROM (
        (SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang WHERE gdg_dc = 0 OR gdg_kode IN ('KPR', 'KON'))
        UNION ALL
        SELECT 'ALL' AS kode, 'SEMUA CABANG' AS nama
      ) x ORDER BY kode
    `;
  } else {
    query =
      "SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang WHERE gdg_kode = ?";
    params.push(user.cabang);
  }

  const [rows] = await pool.query(query, params);
  return rows;
};

const getKategoriOptions = async () => {
  const [rows] = await pool.query(
    "SELECT DISTINCT brg_ktgp FROM tbarangdc WHERE brg_ktgp <> '' ORDER BY brg_ktgp",
  );
  return ["ALL", ...rows.map((r) => r.brg_ktgp)];
};

/**
 * Mengambil data khusus untuk kebutuhan Export Excel multi-sheet Per Cabang.
 */
const getDataForPerCabangExport = async (filters) => {
  const { startDate, endDate, kategori, search } = filters;
  const limit = parseInt(filters.limit, 10) || 50;

  // 1. Ambil Data Pareto Gabungan (Top N Barang Unik) untuk basis Sheet 1
  const combinedPareto = await getList({
    startDate,
    endDate,
    cabang: "ALL",
    kategori,
    limit,
    search,
    isExport: false,
  });

  if (combinedPareto.length === 0) {
    return { sheet1Data: [], perBranchTopSheets: [] };
  }

  const combinedMap = new Map(combinedPareto.map((item) => [item.KODE, item]));
  const paretoItemKodes = combinedPareto.map((item) => item.KODE);

  const paramsDetail = [startDate, endDate, ...paretoItemKodes];
  let catFilter = "";
  if (kategori && kategori !== "ALL") {
    catFilter = "AND a.brg_ktgp = ?";
    paramsDetail.push(kategori);
  }

  // 2. Breakdown Penjualan per Cabang HANYA untuk barang yang masuk combinedPareto
  const queryBreakdown = `
    SELECT
      LEFT(h.inv_nomor, 3) AS Cab,
      d.invd_kode AS KODE,
      a.brg_ktgp AS KTGPRODUK,
      ${NAMA_BARANG_EXPR} AS NAMA,
      SUM(d.invd_jumlah) AS TOTAL,
      SUM((IFNULL(d.invd_harga, 0) - IFNULL(d.invd_diskon, 0)) * IFNULL(d.invd_jumlah, 0)) AS NOMINAL_SALES
    FROM tinv_hdr h
    INNER JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
    INNER JOIN tbarangdc a ON a.brg_kode = d.invd_kode
    WHERE h.inv_sts_pro = 0
      AND h.inv_tanggal BETWEEN ? AND ?
      AND d.invd_kode IN (${paretoItemKodes.map(() => "?").join(",")})
      AND a.brg_logstok = 'Y'
      AND a.brg_kode != '2500053'
      ${catFilter}
    GROUP BY
      Cab,
      d.invd_kode,
      a.brg_ktgp,
      a.brg_jeniskaos,
      a.brg_tipe,
      a.brg_lengan,
      a.brg_jeniskain,
      a.brg_warna
    ORDER BY Cab ASC, TOTAL DESC
  `;

  const [breakdownRows] = await pool.query(queryBreakdown, paramsDetail);

  const sheet1Data = breakdownRows.map((bd) => {
    const totalData = combinedMap.get(bd.KODE);
    return {
      Cab: bd.Cab,
      KODE: bd.KODE,
      KTGPRODUK: bd.KTGPRODUK,
      NAMA: bd.NAMA,
      TOTAL: bd.TOTAL,
      NOMINAL_SALES: bd.NOMINAL_SALES,
      StokPareto: totalData ? totalData.StokPareto : 0,
      StokReal: totalData ? totalData.StokReal : 0,
    };
  });

  // 3. Ambil Data TOP 20 Barang Terlaris Masing-Masing Cabang sekaligus dalam 1 query
  const topPerBranchParams = [startDate, endDate];
  let topCatFilter = "";
  if (kategori && kategori !== "ALL") {
    topCatFilter = "AND a.brg_ktgp = ?";
    topPerBranchParams.push(kategori);
  }

  const queryTopPerBranch = `
    WITH BranchSales AS (
      SELECT
        g.gdg_kode AS Cab,
        g.gdg_nama AS nama_cabang,
        a.brg_kode AS KODE,
        a.brg_ktgp AS KTGPRODUK,
        a.brg_ktg AS KTGBRG,
        ${NAMA_BARANG_EXPR} AS NAMA,

        SUM(CASE WHEN d.invd_ukuran = 'XS' THEN d.invd_jumlah ELSE 0 END) AS XS,
        SUM(CASE WHEN d.invd_ukuran = 'S' THEN d.invd_jumlah ELSE 0 END) AS S,
        SUM(CASE WHEN d.invd_ukuran = 'M' THEN d.invd_jumlah ELSE 0 END) AS M,
        SUM(CASE WHEN d.invd_ukuran = 'L' THEN d.invd_jumlah ELSE 0 END) AS L,
        SUM(CASE WHEN d.invd_ukuran = 'XL' THEN d.invd_jumlah ELSE 0 END) AS XL,
        SUM(CASE WHEN d.invd_ukuran = '2XL' THEN d.invd_jumlah ELSE 0 END) AS \`2XL\`,
        SUM(CASE WHEN d.invd_ukuran = '3XL' THEN d.invd_jumlah ELSE 0 END) AS \`3XL\`,
        SUM(CASE WHEN d.invd_ukuran = '4XL' THEN d.invd_jumlah ELSE 0 END) AS \`4XL\`,
        SUM(CASE WHEN d.invd_ukuran = '5XL' THEN d.invd_jumlah ELSE 0 END) AS \`5XL\`,
        SUM(CASE WHEN d.invd_ukuran = 'ALLSIZE' THEN d.invd_jumlah ELSE 0 END) AS ALLSIZE,
        SUM(CASE WHEN d.invd_ukuran = 'OVERSIZE' THEN d.invd_jumlah ELSE 0 END) AS OVERSIZE,
        SUM(CASE WHEN d.invd_ukuran = 'JUMBO' THEN d.invd_jumlah ELSE 0 END) AS JUMBO,

        SUM(d.invd_jumlah) AS TOTAL,
        SUM((IFNULL(d.invd_harga, 0) - IFNULL(d.invd_diskon, 0)) * IFNULL(d.invd_jumlah, 0)) AS NOMINAL_SALES,
        ROW_NUMBER() OVER (PARTITION BY g.gdg_kode ORDER BY SUM(d.invd_jumlah) DESC) AS rn
      FROM tinv_hdr h
      INNER JOIN tgudang g
        ON g.gdg_kode = LEFT(h.inv_nomor, 3)
        AND (g.gdg_dc = 0 OR g.gdg_kode IN ('KPR', 'KON'))
      INNER JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
      INNER JOIN tbarangdc a ON a.brg_kode = d.invd_kode
      WHERE h.inv_sts_pro = 0
        AND h.inv_tanggal BETWEEN ? AND ?
        AND a.brg_logstok = 'Y'
        AND a.brg_kode != '2500053'
        ${topCatFilter}
      GROUP BY
        g.gdg_kode,
        g.gdg_nama,
        a.brg_kode,
        a.brg_ktgp,
        a.brg_ktg,
        a.brg_jeniskaos,
        a.brg_tipe,
        a.brg_lengan,
        a.brg_jeniskain,
        a.brg_warna
    )
    SELECT *
    FROM BranchSales
    WHERE rn <= 20
    ORDER BY Cab ASC, TOTAL DESC
  `;

  const [topPerBranchRows] = await pool.query(
    queryTopPerBranch,
    topPerBranchParams,
  );

  const branchStockMap = await getStockMap(
    endDate,
    topPerBranchRows.map((r) => r.KODE),
    "ALL",
    true,
  );

  const branchGroupMap = new Map();
  for (const row of topPerBranchRows) {
    const { nama_cabang, rn, ...itemFields } = row;
    const stock = branchStockMap.get(`${row.Cab}::${row.KODE}`) || {
      StokPareto: 0,
      StokReal: 0,
    };

    if (!branchGroupMap.has(row.Cab)) {
      branchGroupMap.set(row.Cab, {
        kode_cabang: row.Cab,
        nama_cabang,
        data: [],
      });
    }

    branchGroupMap.get(row.Cab).data.push({
      ...itemFields,
      StokPareto: stock.StokPareto,
      StokReal: stock.StokReal,
    });
  }

  return {
    sheet1Data,
    perBranchTopSheets: Array.from(branchGroupMap.values()),
  };
};

module.exports = {
  getList,
  getListPerCabang,
  getCabangOptions,
  getKategoriOptions,
  getDataForPerCabangExport,
};
