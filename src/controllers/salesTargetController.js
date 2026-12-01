const service = require("../services/salesTargetService");

const getList = async (req, res) => {
  try {
    const tahun = parseInt(req.query.tahun, 10);
    const bulanDari = parseInt(req.query.bulanDari ?? req.query.bulan, 10);
    const bulanSampai = parseInt(req.query.bulanSampai ?? req.query.bulan, 10);

    if (!Number.isInteger(tahun)) {
      return res.status(400).json({ message: "Parameter tahun tidak valid." });
    }
    if (
      !Number.isInteger(bulanDari) ||
      !Number.isInteger(bulanSampai) ||
      bulanDari < 1 ||
      bulanDari > 12 ||
      bulanSampai < 1 ||
      bulanSampai > 12
    ) {
      return res
        .status(400)
        .json({ message: "Parameter bulan harus antara 1 sampai 12." });
    }
    if (bulanDari > bulanSampai) {
      return res
        .status(400)
        .json({
          message: "Bulan awal tidak boleh lebih besar dari bulan akhir.",
        });
    }

    const data = await service.getList({ tahun, bulanDari, bulanSampai });
    res.json(data);
  } catch (error) {
    console.error("Error getting sales vs target list:", error);
    res.status(500).json({ message: "Gagal mengambil data laporan." });
  }
};

const getDynamicCabangOptions = async (req, res) => {
  try {
    const data = await service.getDynamicCabangOptions(req.query, req.user);
    res.json(data);
  } catch (error) {
    console.error("Error getting dynamic cabang options:", error);
    res.status(500).json({ message: "Gagal mengambil data cabang." });
  }
};

module.exports = {
  getList,
  getDynamicCabangOptions,
};
