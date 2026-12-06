const perencanaanProduksiService = require("../services/perencanaanProduksiService");
const templateKeteranganSpkService = require("../services/templateKeteranganSpkService");

// Ganti fungsi getPriorityList dengan ini
const getPriorityList = async (req, res) => {
  try {
    const filters = {
      kategori: req.query.kategori,
      keyword: req.query.keyword,
      page: req.query.page || 1,
      itemsPerPage: req.query.itemsPerPage || 50,
    };

    const result = await perencanaanProduksiService.getPriorityData(filters);
    res.json({ success: true, data: result.data, summary: result.summary });
  } catch (error) {
    console.error("Error in getPriorityList:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

const getStoreDetails = async (req, res) => {
  try {
    const { kode, ukuran } = req.query;
    if (!kode || !ukuran) {
      return res
        .status(400)
        .json({ success: false, message: "Kode dan ukuran diperlukan." });
    }

    const data = await perencanaanProduksiService.getStoreDetails(kode, ukuran);
    res.json({ success: true, data });
  } catch (error) {
    console.error("Error in getStoreDetails:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

const generateBulkSpk = async (req, res) => {
  try {
    const { items } = req.body;
    if (!items || items.length === 0) {
      return res
        .status(400)
        .json({ success: false, message: "Tidak ada data SPK yang dikirim." });
    }

    const result = await perencanaanProduksiService.generateBulkSpk(
      items,
      req.user,
    );
    res.json({ success: true, message: result.message });
  } catch (error) {
    console.error("Error in generateBulkSpk:", error);
    res
      .status(500)
      .json({ success: false, message: "Gagal memproses SPK Masal." });
  }
};

const getKepentinganOptions = async (req, res) => {
  try {
    const data = await perencanaanProduksiService.getKepentinganOptions();
    res.json({ success: true, data });
  } catch (error) {
    console.error("Error in getKepentinganOptions:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

const getDatelineRange = async (req, res) => {
  try {
    const { kepentingan, joKode } = req.query;
    if (!kepentingan || !joKode) {
      return res.status(400).json({
        success: false,
        message: "Kepentingan dan joKode diperlukan.",
      });
    }
    const range = await perencanaanProduksiService.getDatelineRange(
      kepentingan,
      joKode,
    );
    res.json({ success: true, ...range });
  } catch (error) {
    console.error("Error in getDatelineRange:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

const spkBeredarDetail = async (req, res) => {
  try {
    const { kode, ukuran } = req.query;
    if (!kode || !ukuran) {
      return res
        .status(400)
        .json({ message: "Parameter kode dan ukuran wajib diisi." });
    }
    const data = await perencanaanProduksiService.getSpkBeredarDetail(
      kode,
      ukuran,
    );
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const kirimError = (res, error, label) => {
  console.error(`Error in ${label}:`, error);
  res
    .status(error.status || 500)
    .json({ success: false, message: error.message });
};

const getTemplateKet = async (req, res) => {
  try {
    const data = await templateKeteranganSpkService.getList();
    res.json({ success: true, data });
  } catch (error) {
    kirimError(res, error, "getTemplateKet");
  }
};

const getTemplateKetOpsi = async (req, res) => {
  try {
    const data = await templateKeteranganSpkService.getOpsi();
    res.json({ success: true, data });
  } catch (error) {
    kirimError(res, error, "getTemplateKetOpsi");
  }
};

const testTemplateKet = async (req, res) => {
  try {
    const data = await templateKeteranganSpkService.testMatch(req.body || {});
    res.json({ success: true, data });
  } catch (error) {
    kirimError(res, error, "testTemplateKet");
  }
};

const saveTemplateKet = async (req, res) => {
  try {
    const result = await templateKeteranganSpkService.saveTemplate(
      req.body,
      req.params.id,
      req.user.kode,
    );
    res.json({ success: true, message: "Template tersimpan.", data: result });
  } catch (error) {
    kirimError(res, error, "saveTemplateKet");
  }
};

const urutTemplateKet = async (req, res) => {
  try {
    await templateKeteranganSpkService.urutkan(req.body.ids, req.user.kode);
    res.json({ success: true, message: "Urutan tersimpan." });
  } catch (error) {
    kirimError(res, error, "urutTemplateKet");
  }
};

const deleteTemplateKet = async (req, res) => {
  try {
    await templateKeteranganSpkService.deleteTemplate(Number(req.params.id));
    res.json({ success: true, message: "Template dihapus." });
  } catch (error) {
    kirimError(res, error, "deleteTemplateKet");
  }
};

module.exports = {
  getPriorityList,
  getStoreDetails,
  generateBulkSpk,
  getKepentinganOptions,
  getDatelineRange,
  spkBeredarDetail,
  getTemplateKet,
  getTemplateKetOpsi,
  testTemplateKet,
  saveTemplateKet,
  urutTemplateKet,
  deleteTemplateKet,
};
