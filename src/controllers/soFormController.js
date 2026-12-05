const soFormService = require("../services/soFormService");
const { format } = require("date-fns");
const mutasiStokService = require("../services/mutasiStokFormService");
const invoiceFormService = require("../services/invoiceFormService");
const offerFormService = require("../services/offerFormService");

const getForEdit = async (req, res) => {
  try {
    const { nomor } = req.params;
    const data = await soFormService.getSoForEdit(nomor);
    if (data) {
      res.json(data);
    } else {
      res.status(404).json({ message: "Data Surat Pesanan tidak ditemukan." });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const save = async (req, res) => {
  try {
    const payload = req.body;

    // Proses Simpan Utama
    const result = await soFormService.save(payload, req.user);

    res.status(payload.isNew ? 201 : 200).json(result);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

const searchPenawaran = async (req, res) => {
  try {
    const data = await soFormService.searchAvailablePenawaran(req.query);
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getPenawaranDetails = async (req, res) => {
  try {
    const { nomor } = req.params;
    const { cabang } = req.query;

    const result = await soFormService.getPenawaranDetailsForSo(nomor, cabang);

    // --- PERBAIKAN UTAMA: OVERRIDE TANGGAL UNTUK FRONTEND ---
    // Paksa tanggal penawaran menjadi tanggal hari ini agar sinkron di form SO.
    result.pen_tanggal = format(new Date(), "yyyy-MM-dd");

    res.json(result);
  } catch (error) {
    console.error("getPenawaranDetails Error:", error);
    res.status(500).json({ message: error.message });
  }
};

const getDefaultDiscount = async (req, res) => {
  try {
    const { level, total, gudang } = req.query;

    const levelStr = String(level || "");
    const levelCode = levelStr ? levelStr.split(" - ")[0] : "";

    const result = await soFormService.getDefaultDiscount(
      levelCode,
      total,
      gudang,
    );
    res.json(result);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const searchSetoran = async (req, res) => {
  try {
    const data = await soFormService.searchAvailableSetoran(req.query);
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const saveDp = async (req, res) => {
  try {
    const result = await soFormService.saveNewDp(req.body, req.user);
    res.status(201).json(result);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

const uploadReviewProof = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: "Tidak ada file yang diunggah." });
    }
    const { nomor } = req.params;
    await soFormService.renameReviewProofImage(req.file.path, nomor);
    res.json({ message: "Bukti ulasan berhasil diunggah." });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const searchRekening = async (req, res) => {
  try {
    const data = await soFormService.searchRekening(req.query);
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getDpPrintData = async (req, res) => {
  try {
    const { nomor } = req.params;
    const data = await soFormService.getDataForDpPrint(nomor);
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getByBarcode = async (req, res) => {
  try {
    const { barcode } = req.params;
    const { gudang } = req.query;
    if (!gudang) {
      return res.status(400).json({ message: "Parameter gudang diperlukan." });
    }
    const product = await soFormService.findByBarcode(barcode, gudang);
    res.json(product);
  } catch (error) {
    res.status(404).json({ message: error.message });
  }
};

const searchJenisOrder = async (req, res) => {
  try {
    const term = req.query.term || "";
    const result = await soFormService.searchJenisOrder(term);
    res.json(result);
  } catch (error) {
    console.error("searchJenisOrder error:", error);
    res.status(500).json({ message: error.message });
  }
};

const hitungHarga = async (req, res) => {
  try {
    const result = await soFormService.hitungHarga(req.body);
    res.json({ items: result });
  } catch (error) {
    console.error("hitungHarga error:", error);
    res.status(500).json({ message: error.message });
  }
};

const calculateHargaCustom = async (req, res) => {
  try {
    const result = await soFormService.calculateHargaCustom(req.body);
    res.json(result);
  } catch (error) {
    console.error("Error calculateHargaCustom:", error);
    res.status(500).json({ message: "Gagal menghitung harga custom" });
  }
};

const deleteDp = async (req, res) => {
  try {
    const { nomor } = req.body;
    const result = await soFormService.deleteDp(nomor);
    res.json(result);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

const checkLhkStatus = async (req, res) => {
  try {
    const { nomor } = req.params;
    const result = await soFormService.checkLhkStatus(nomor);
    res.json(result);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const autoMutasiScan = async (req, res) => {
  try {
    const { nomor_so, kode_barang, unit_serial } = req.body;

    if (!nomor_so || (!kode_barang && !unit_serial)) {
      return res.status(400).json({ message: "Parameter tidak lengkap." });
    }

    const result = await mutasiStokService.autoMutasiScan(req.body, req.user);
    res.json(result);
  } catch (error) {
    console.error("Controller Error (autoMutasiScan):", error);
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

const getFreeItemQuota = async (req, res) => {
  try {
    const { proNomor, cusKode } = req.query;
    const result = await invoiceFormService.checkFreeItemQuota(
      proNomor,
      cusKode,
    );
    res.json(result);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getOpenDocs = async (req, res) => {
  try {
    const { kode } = req.params;
    const { exclude } = req.query; // nomor penawaran sumber SO (jangan dihitung sebagai "open lain")
    const data = await offerFormService.getOpenDocsByCustomer(kode, exclude);
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
  getForEdit,
  save,
  searchPenawaran,
  getPenawaranDetails,
  getDefaultDiscount,
  searchSetoran,
  uploadReviewProof,
  saveDp,
  searchRekening,
  getDpPrintData,
  getByBarcode,
  searchJenisOrder,
  hitungHarga,
  calculateHargaCustom,
  deleteDp,
  checkLhkStatus,
  autoMutasiScan,
  getFreeItemQuota,
  getOpenDocs,
};
