const express = require("express");
const router = express.Router();
const controller = require("../controllers/salesTargetController");
const {
  verifyToken,
  checkPermission,
} = require("../middleware/authMiddleware");

router.get(
  "/",
  verifyToken,
  checkPermission("509", "view"),
  controller.getList,
);
router.get(
  "/dynamic-cabang-options",
  verifyToken,
  controller.getDynamicCabangOptions,
);

module.exports = router;
