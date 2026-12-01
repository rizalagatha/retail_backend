const service = require("../services/salesTargetService");

const getList = async (req, res) => {
  try {
    const tahun = Number(req.query.tahun);
    const bulanDari = Number(req.query.bulanDari ?? req.query.bulan);
    const bulanSampai = Number(req.query.bulanSampai ?? req.query.bulan);

    const validBulan = (b) => Number.isInteger(b) && b >= 1 && b <= 12;
    if (!tahun || !bulanDari || !bulanSampai) {
      return res.status(400).json({
        message: "Parameter tahun, bulanDari, dan bulanSampai diperlukan.",
      });
    }
    if (
      !Number.isInteger(tahun) ||
      !validBulan(bulanDari) ||
      !validBulan(bulanSampai)
    ) {
      return res
        .status(400)
        .json({ message: "Parameter tahun atau bulan tidak valid." });
    }
    if (bulanDari > bulanSampai) {
      return res.status(400).json({
        message: "Bulan 'Dari' tidak boleh lebih besar dari bulan 'Sampai'.",
      });
    }

    const data = await service.getList({ tahun, bulanDari, bulanSampai });
    res.json(data);
  } catch (error) {
    console.error("Error in getList controller for Sales vs Target:", error);
    res.status(500).json({ message: error.message });
  }
};

const getDynamicCabangOptions = async (req, res) => {
  try {
    const data = await service.getDynamicCabangOptions(req.query, req.user);
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
  getList,
  getDynamicCabangOptions,
};
