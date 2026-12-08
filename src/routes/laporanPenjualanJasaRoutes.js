const express = require("express");
const router = express.Router();
const controller = require("../controllers/laporanPenjualanJasaController");
const {
  verifyToken,
  checkPermission,
} = require("../middleware/authMiddleware");

const MENU_ID = "708";

router.get(
  "/cabang/options",
  verifyToken,
  checkPermission(MENU_ID, "view"),
  controller.getCabangOptions,
);
router.get(
  "/rekap",
  verifyToken,
  checkPermission(MENU_ID, "view"),
  controller.getRekap,
);
router.get(
  "/detail",
  verifyToken,
  checkPermission(MENU_ID, "view"),
  controller.getDetail,
);

module.exports = router;
