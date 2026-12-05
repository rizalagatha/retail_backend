const dashboardService = require("../services/dashboardService");
const changelogs = require("../config/changelog");

const getTodayStats = async (req, res) => {
  try {
    // Memanggil service untuk mendapatkan statistik hari ini
    const data = await dashboardService.getTodayStats(req.user);
    res.json(data);
  } catch (error) {
    console.error("Error in getTodayStats controller:", error);
    res.status(500).json({ message: error.message });
  }
};

const getSalesChartData = async (req, res) => {
  try {
    // Memanggil service untuk mendapatkan data grafik
    const data = await dashboardService.getSalesChartData(req.query, req.user);
    res.json(data);
  } catch (error) {
    console.error("Error in getSalesChartData controller:", error);
    res.status(500).json({ message: error.message });
  }
};

const getCabangOptions = async (req, res) => {
  try {
    const data = await dashboardService.getCabangOptions(req.user);
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getRecentTransactions = async (req, res) => {
  try {
    const data = await dashboardService.getRecentTransactions(req.user);
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getPendingActions = async (req, res) => {
  try {
    const data = await dashboardService.getPendingActions(req.user);
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getTopSellingProducts = async (req, res) => {
  try {
    // Ambil parameter cabang dari URL (misal: /dashboard/top-products?cabang=K01)
    const branchFilter = req.query.cabang || "";

    // Kirim user dan filter cabang ke service
    const data = await dashboardService.getTopSellingProducts(
      req.user,
      branchFilter,
    );

    res.json(data);
  } catch (error) {
    console.error("Error getTopSellingProducts:", error);
    res.status(500).json({ message: error.message });
  }
};

const getSalesTargetSummary = async (req, res) => {
  try {
    const data = await dashboardService.getSalesTargetSummary(req.user);
    res.json(data);
  } catch (error) {
    console.error("Error in getSalesTargetSummary controller:", error);
    res.status(500).json({ message: error.message });
  }
};

const getBranchPerformance = async (req, res) => {
  try {
    const data = await dashboardService.getBranchPerformance(req.user);
    res.json(data);
  } catch (error) {
    console.error("Error in getBranchPerformance controller:", error);
    res.status(500).json({ message: error.message });
  }
};

const getStagnantStockSummary = async (req, res) => {
  try {
    const data = await dashboardService.getStagnantStockSummary(req.user);
    res.json(data);
  } catch (error) {
    console.error("Error in getStagnantStockSummary controller:", error);
    res.status(500).json({ message: error.message });
  }
};

const getTotalSisaPiutang = async (req, res) => {
  try {
    const data = await dashboardService.getTotalSisaPiutang(req.user);
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getPiutangPerCabang = async (req, res) => {
  try {
    const data = await dashboardService.getPiutangPerCabang(req.user);
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getPiutangPerInvoice = async (req, res) => {
  try {
    // [PERBAIKAN] Kirim req.query.cabang ke service
    const data = await dashboardService.getPiutangPerInvoice(
      req.user,
      req.query.cabang,
    );
    res.json(data);
  } catch (error) {
    console.error("Error in getPiutangPerInvoice controller:", error);
    res
      .status(500)
      .json({ message: "Gagal mengambil data breakdown invoice." });
  }
};

const getTotalStok = async (req, res) => {
  try {
    const data = await dashboardService.getTotalStock(req.user);
    res.json(data);
  } catch (error) {
    console.error("Error in getTotalStok controller:", error);
    res.status(500).json({ message: error.message });
  }
};

const getTotalStokPerCabang = async (req, res) => {
  try {
    const data = await dashboardService.getStockPerCabang(req.user);
    res.json(data);
  } catch (error) {
    console.error("Error in getTotalStokPerCabang controller:", error);
    res.status(500).json({ message: error.message });
  }
};

const getItemSalesTrend = async (req, res) => {
  try {
    // 1. Tangkap parameter dari URL
    const isExport = req.query.export === "true";
    const cabang = req.query.cabang || "ALL"; // [BARU] Ambil filter cabang

    // 2. Teruskan ke Service dalam bentuk objek filter
    const data = await dashboardService.getItemSalesTrend(req.user, {
      isExport,
      cabang,
    });

    res.json(data);
  } catch (error) {
    console.error("Error Trend Penjualan:", error);
    res.status(500).json({ message: "Gagal memuat trend barang." });
  }
};

const getAppChangelog = async (req, res) => {
  try {
    const formattedLog = Object.entries(changelogs).map(([version, data]) => {
      // Cek Format: Apakah 'data' itu Array (format lama) atau Object (format baru)?
      const isNewFormat = !Array.isArray(data);

      return {
        version: version,
        // Jika format baru, ambil .date. Jika lama, set strip '-'
        date: isNewFormat ? data.date : "-",

        // Jika format baru, ambil .changes. Jika lama, ambil data langsung
        changes: isNewFormat ? data.changes : data,

        // Logika pewarnaan tipe update
        type: version.endsWith(".0") ? "major" : "patch",
      };
    });

    // Urutkan dari versi terbaru ke terlama
    formattedLog.sort((a, b) =>
      b.version.localeCompare(a.version, undefined, { numeric: true }),
    );

    res.json(formattedLog);
  } catch (error) {
    console.error("Error in getAppChangelog controller:", error);
    res.status(500).json({ message: "Gagal memuat riwayat update." });
  }
};

const getStockAlerts = async (req, res) => {
  try {
    const data = await dashboardService.getStockAlerts(req.user);
    res.json(data);
  } catch (error) {
    console.error("Error getting stock alerts:", error);
    res.status(500).json({ message: "Gagal mengambil data notifikasi stok." });
  }
};

const getStokKosong = async (req, res) => {
  try {
    // 1. Tangkap parameter 'page' dan 'limit' dari query URL frontend
    const { q, cabang, export: isExportParam, page, limit } = req.query;

    // Ubah string 'true' dari axios menjadi nilai boolean
    const isExport = isExportParam === "true";

    // 2. Oper parameter tambahan tersebut ke service
    const result = await dashboardService.getStokKosongReguler(
      req.user,
      q,
      cabang,
      isExport,
      page,
      limit,
    );

    res.json(result);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getParetoStockHealth = async (req, res) => {
  try {
    // Panggil Service
    await dashboardService.getParetoStockHealth(req, res);
  } catch (error) {
    // [LOGGING LENGKAP]
    console.error("🔥 [ERROR DASHBOARD] getParetoStockHealth Failed:");
    console.error("------------------------------------------------");
    console.error("Message :", error.message);
    console.error("SQL     :", error.sql); // Menampilkan query yang bermasalah (jika ada)
    console.error("Stack   :", error.stack);
    console.error("------------------------------------------------");

    // Jangan kirim error mentah ke frontend untuk keamanan, kirim pesan umum
    if (!res.headersSent) {
      res.status(500).json({
        message:
          "Gagal memuat data kesehatan stok. Cek log server untuk detail.",
      });
    }
  }
};

const getParetoDetails = async (req, res) => {
  try {
    // Memanggil service yang menangani req, res langsung (sesuai kode service sebelumnya)
    await dashboardService.getParetoDetails(req, res);
  } catch (error) {
    console.error("Error getParetoDetails:", error);
    if (!res.headersSent) {
      res.status(500).json({ message: "Gagal mengambil detail pareto" });
    }
  }
};

const getShipmentSchedules = async (req, res) => {
  try {
    const data = await dashboardService.getShipmentSchedules(req.user);
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: "Gagal memuat jadwal kirim" });
  }
};

const createShipmentSchedule = async (req, res) => {
  try {
    // Validasi: Hanya user KDC yang boleh input
    if (req.user.cabang !== "KDC") {
      return res
        .status(403)
        .json({ message: "Hanya Pusat (KDC) yang bisa input jadwal" });
    }

    const result = await dashboardService.saveShipmentSchedule(
      req.body,
      req.user,
    );
    res.status(201).json(result);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

const updateStatus = async (req, res) => {
  try {
    const { id, status } = req.body;
    // Hanya user KDC (Warehouse) yang boleh mengubah status
    if (req.user.cabang !== "KDC") {
      return res.status(403).json({ message: "Akses ditolak" });
    }
    const result = await dashboardService.updateShipmentStatus(id, status);
    res.json(result);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getMasterJadwal = async (req, res) => {
  const data = await dashboardService.getMasterJadwalRutin();
  res.json(data);
};

const getCashflowSummary = async (req, res) => {
  try {
    // Ambil 'date' dari query string (?date=...)
    const targetDate = req.query.date;
    const data = await dashboardService.getCashflowSummary(
      req.user,
      targetDate,
    );
    res.json(data);
  } catch (error) {
    console.error("Error Cashflow:", error);
    res.status(500).json({ message: "Gagal memuat ringkasan cashflow." });
  }
};

const getBranchInfo = async (req, res) => {
  try {
    // Mengambil parameter cabang dari URL (:cabang)
    const { cabang } = req.params;

    if (!cabang) {
      return res.status(400).json({ message: "Kode cabang tidak disertakan." });
    }

    const data = await dashboardService.getBranchInfo(cabang);
    res.json(data);
  } catch (error) {
    console.error("Error in getBranchInfo controller:", error);
    res.status(500).json({ message: error.message });
  }
};

const getBordirSchedules = async (req, res) => {
  try {
    const data = await dashboardService.getBordirSchedules(req.query); // <-- Pastikan req.query masuk
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: "Gagal memuat jadwal bordir." });
  }
};

const saveBordirSchedule = async (req, res) => {
  try {
    const result = await dashboardService.updateBordirSchedule(
      req.body,
      req.user,
    );
    res.json(result);
  } catch (error) {
    res.status(500).json({ message: "Gagal menyimpan jadwal bordir." });
  }
};

const getLowStockSales = async (req, res) => {
  try {
    const isExport = req.query.export === "true";
    const cabang = req.query.cabang || "ALL";
    const period = req.query.period || "3m"; // Default 3 bulan

    const data = await dashboardService.getLowStockSales(req.user, {
      isExport,
      cabang,
      period,
    });
    res.json(data);
  } catch (error) {
    console.error("Error getLowStockSales:", error);
    res
      .status(500)
      .json({ message: "Gagal memuat data penjualan stok tipis." });
  }
};

const getSeasonalSales = async (req, res) => {
  try {
    const isExport = req.query.export === "true";
    const cabang = req.query.cabang || "ALL";
    const period = req.query.period || "1m"; // Default 1 bulan

    const data = await dashboardService.getSeasonalSales(req.user, {
      isExport,
      cabang,
      period,
    });
    res.json(data);
  } catch (error) {
    console.error("Error getSeasonalSales:", error);
    res.status(500).json({ message: "Gagal memuat data penjualan sesional." });
  }
};

const getAgenda = async (req, res) => {
  try {
    const data = await dashboardService.getAgendaDateline(req.user);
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getDeadStockSummary = async (req, res, next) => {
  try {
    const cabang = req.query.cabang || "ALL";
    const data = await dashboardService.getDeadStockSummary(req.user, {
      cabang,
    });
    res.json(data);
  } catch (error) {
    next(error);
  }
};

const getDeadStockChart = async (req, res, next) => {
  try {
    const data = await dashboardService.getDeadStockChart(req.user, {
      cabang: req.query.cabang || "ALL",
    });
    res.json(data);
  } catch (error) {
    next(error);
  }
};

const getDeadStockSalesPie = async (req, res, next) => {
  try {
    const data = await dashboardService.getDeadStockSalesPie(req.user, {
      cabang: req.query.cabang || "ALL",
    });
    res.json(data);
  } catch (error) {
    next(error);
  }
};

const getDeadStockSalesDetail = async (req, res, next) => {
  try {
    const data = await dashboardService.getDeadStockSalesDetail(req.user, {
      cabang: req.query.cabang || "ALL",
      tipe: req.query.tipe || "bergerak",
    });
    res.json(data);
  } catch (error) {
    next(error);
  }
};

const getSpkPendingApproval = async (req, res, next) => {
  try {
    const data = await dashboardService.getSpkPendingApproval({
      startDate: req.query.startDate,
      endDate: req.query.endDate,
    });
    res.json(data);
  } catch (error) {
    next(error);
  }
};

const getAutoMintaAnalytics = async (req, res) => {
  try {
    const data = await dashboardService.getAutoMintaAnalytics(
      req.user,
      req.query,
    );
    res.json(data);
  } catch (error) {
    console.error("Error in getAutoMintaAnalytics controller:", error);
    res
      .status(500)
      .json({ message: "Gagal memuat analitik permintaan otomatis." });
  }
};

const getRealStockList = async (req, res, next) => {
  try {
    // Teruskan req.query (bisa berisi search, cabang, dll) ke service
    const data = await dashboardService.getRealStockList(req.user, req.query);
    res.json(data);
  } catch (error) {
    console.error("Error in getRealStockList controller:", error);
    res.status(500).json({ message: "Gagal mengambil data stok real." });
  }
};

const getStokKosongFastMoving = async (req, res) => {
  try {
    const filters = {
      cabang: req.query.cabang || "ALL",
      page: req.query.page || 1,
      limit: req.query.limit || 50,
      exportAll: req.query.export === "true",
    };
    const data = await dashboardService.getStokKosongFastMoving(
      req.user,
      filters,
    );
    res.json({ success: true, data });
  } catch (error) {
    console.error("Error in getStokKosongFastMoving:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

const getProduksiTerlambat = async (req, res) => {
  try {
    const data = await dashboardService.getProduksiTerlambat();
    res.json(data);
  } catch (error) {
    console.error("Error getProduksiTerlambat:", error);
    res
      .status(500)
      .json({ message: "Gagal mengambil data produksi terlambat." });
  }
};

const getTargetAchievementSummary = async (req, res) => {
  try {
    const userWithOverride = {
      ...req.user,
      cabangOverride: req.query.cabang || null,
    };
    const periode =
      req.query.bulan && req.query.tahun
        ? { bulan: Number(req.query.bulan), tahun: Number(req.query.tahun) }
        : {};
    const data = await dashboardService.getTargetAchievementSummary(
      userWithOverride,
      periode,
    );
    res.json(data);
  } catch (error) {
    console.error("Error getTargetAchievementSummary:", error);
    res
      .status(500)
      .json({ message: "Gagal mengambil ringkasan target achievement." });
  }
};

const getWorkSummary = async (req, res) => {
  try {
    const userWithOverride = {
      ...req.user,
      cabangOverride: req.query.cabang || null,
    };
    const periode =
      req.query.bulan && req.query.tahun
        ? { bulan: Number(req.query.bulan), tahun: Number(req.query.tahun) }
        : {};
    const data = await dashboardService.getWorkSummary(
      userWithOverride,
      periode,
    );
    res.json(data);
  } catch (error) {
    console.error("Error getWorkSummary:", error);
    res.status(500).json({ message: "Gagal mengambil ringkasan pekerjaan." });
  }
};

const getWorkSummaryDetail = async (req, res) => {
  const { key } = req.params;
  const page = Number(req.query.page) || 1;
  const limit = Number(req.query.limit) || 30;
  const userWithOverride = {
    ...req.user,
    cabangOverride: req.query.cabang || null,
  };
  const periode =
    req.query.bulan && req.query.tahun
      ? { bulan: Number(req.query.bulan), tahun: Number(req.query.tahun) }
      : {};

  try {
    if (key === "produksi_terlambat") {
      const isKDC = req.user.cabang === "KDC";
      const effectiveCabang = isKDC
        ? req.query.cabang || null
        : req.user.cabang;
      const resolvedPeriode = dashboardService.resolvePeriodeRange
        ? dashboardService.resolvePeriodeRange(periode)
        : periode; // fallback aman kalau helper belum di-export
      const all = await dashboardService.getProduksiTerlambat(
        effectiveCabang,
        resolvedPeriode,
      );
      const mapped = all.map((r) => ({
        nomor: r.nomor,
        tanggal: r.tanggal,
        dateline: r.dateline,
        customer: r.nama,
        nominal: r.nilai,
      }));
      const start = (page - 1) * limit;
      return res.json(mapped.slice(start, start + limit));
    }

    if (key === "minta_barang_belum_diproses") {
      return res.json(
        await dashboardService.getMintaBarangDetailList(
          userWithOverride,
          periode,
          page,
          limit,
        ),
      );
    }
    if (
      key === "penawaran_belum_follow_up" ||
      key === "penawaran_closing" ||
      key.startsWith("penawaran_close_")
    ) {
      return res.json(
        await dashboardService.getPenawaranDetailList(
          key,
          userWithOverride,
          periode,
          page,
          limit,
        ),
      );
    }
    if (key === "customer_baru") {
      return res.json(
        await dashboardService.getCustomerBaruDetailList(
          userWithOverride,
          periode,
          page,
          limit,
        ),
      );
    }
    if (key === "repeat_order") {
      return res.json(
        await dashboardService.getRepeatOrderDetailList(
          userWithOverride,
          periode,
          page,
          limit,
        ),
      );
    }
    if (key === "pengajuan_harga_open") {
      return res.json(
        await dashboardService.getPengajuanHargaDetailList(
          userWithOverride,
          periode,
          page,
          limit,
        ),
      );
    }
    if (key === "pet_dtf_panjang") {
      return res.json(
        await dashboardService.getPetDtfDetailList(
          userWithOverride,
          periode,
          page,
          limit,
        ),
      );
    }
    if (key === "retur_jual") {
      return res.json(
        await dashboardService.getReturDetailList(
          userWithOverride,
          periode,
          page,
          limit,
        ),
      );
    }
    if (key === "refund_approve") {
      return res.json(
        await dashboardService.getRefundDetailList(
          userWithOverride,
          periode,
          page,
          limit,
        ),
      );
    }
    if (key === "peminjaman_belum_kembali") {
      return res.json(
        await dashboardService.getPeminjamanDetailList(
          userWithOverride,
          periode,
          page,
          limit,
        ),
      );
    }
    if (key === "stok_minus") {
      return res.json(
        await dashboardService.getStokMinusDetailList(
          userWithOverride,
          page,
          limit,
        ),
      );
    }
    res.json(
      await dashboardService.getSuratPesananDetailList(
        key,
        userWithOverride,
        periode,
        page,
        limit,
      ),
    );
  } catch (error) {
    console.error("Error getWorkSummaryDetail:", error);
    res
      .status(500)
      .json({ message: error.message || "Gagal mengambil detail." });
  }
};

module.exports = {
  getTodayStats,
  getSalesChartData,
  getCabangOptions,
  getRecentTransactions,
  getPendingActions,
  getTopSellingProducts,
  getSalesTargetSummary,
  getBranchPerformance,
  getStagnantStockSummary,
  getTotalSisaPiutang,
  getPiutangPerCabang,
  getPiutangPerInvoice,
  getTotalStok,
  getTotalStokPerCabang,
  getItemSalesTrend,
  getAppChangelog,
  getStockAlerts,
  getStokKosong,
  getParetoStockHealth,
  getParetoDetails,
  getShipmentSchedules,
  createShipmentSchedule,
  updateStatus,
  getMasterJadwal,
  getCashflowSummary,
  getBranchInfo,
  getBordirSchedules,
  saveBordirSchedule,
  getLowStockSales,
  getSeasonalSales,
  getAgenda,
  getDeadStockSummary,
  getDeadStockChart,
  getDeadStockSalesPie,
  getDeadStockSalesDetail,
  getSpkPendingApproval,
  getAutoMintaAnalytics,
  getRealStockList,
  getStokKosongFastMoving,
  getProduksiTerlambat,
  getTargetAchievementSummary,
  getWorkSummary,
  getWorkSummaryDetail,
};
