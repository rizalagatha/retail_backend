const service = require("../services/laporanPenjualanJasaService");

const getRekap = async (req, res) => {
  try {
    const data = await service.getRekap(req.query, req.user);
    res.json(data);
  } catch (error) {
    res.status(error.status || 500).json({ message: error.message });
  }
};

const getDetail = async (req, res) => {
  try {
    const data = await service.getDetail(req.query, req.user);
    res.json(data);
  } catch (error) {
    res.status(error.status || 500).json({ message: error.message });
  }
};

const getCabangOptions = async (req, res) => {
  try {
    const data = await service.getCabangOptions(req.user);
    res.json(data);
  } catch (error) {
    res.status(error.status || 500).json({ message: error.message });
  }
};

module.exports = {
  getRekap,
  getDetail,
  getCabangOptions,
};
