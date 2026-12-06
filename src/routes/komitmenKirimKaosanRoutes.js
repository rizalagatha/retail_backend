const express = require("express");
const router = express.Router();
const komitmenKirimKaosanController = require("../controllers/komitmenKirimKaosanController");
const {
  verifyToken,
  checkPermission,
} = require("../middleware/authMiddleware");

const MENU_ID = 255; // Komitmen Kirim Kaosan (/gudang-dc/produksi/komitmen-kirim-kaosan)

router.get(
  "/browse",
  verifyToken,
  checkPermission(MENU_ID, "view"),
  komitmenKirimKaosanController.getBrowse,
);
router.get(
  "/rekap-per-week",
  verifyToken,
  checkPermission(MENU_ID, "view"),
  komitmenKirimKaosanController.getRekapPerWeek,
);

module.exports = router;
