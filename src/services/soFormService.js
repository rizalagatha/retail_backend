const pool = require("../config/database");
const { format } = require("date-fns");
const { get } = require("../routes/salesCounterRoute");
const auditService = require("./auditService");
const { LHK_BORDIR_SQL } = require("./invoiceFormService");

// ===== KPR: SO jadi dasar invoice, wajib cek limit piutang + ACC =====
const KPR_GUDANG = "KPR";
// SO KPR bertanggal >= ini memakai alur baru. Geser di sini bila jadwal berubah.
const KPR_SO_MULAI_BERLAKU = "2026-12-10";
const KPR_JENIS_AUTH = "SO_KPR";

const isSoKprBerlaku = (gudangKode, tanggal) =>
  String(gudangKode || "").toUpperCase() === KPR_GUDANG &&
  String(tanggal || "") >= KPR_SO_MULAI_BERLAKU;

// Hitung ulang di server (jangan percaya footer.grandTotal dari client).
const hitungGrandTotalSo = (details, header, footer) => {
  const bruto = details.reduce(
    (s, it) =>
      s +
      (Number(it.jumlah) || 0) *
        ((Number(it.harga) || 0) - (Number(it.diskonRp) || 0)),
    0,
  );
  const diskonFaktur = Math.min(
    Math.max(Number(footer.diskonRp) || 0, 0),
    bruto,
  );
  const netto = bruto - diskonFaktur;
  const ppn = ((Number(header.ppnPersen) || 0) / 100) * netto;
  return Math.round(netto + ppn + (Number(footer.biayaKirim) || 0));
};

// Sama dengan getCustomerDebt di invoiceFormService.
const getPiutangCustomer = async (db, cusKode) => {
  const [rows] = await db.query(
    `SELECT IFNULL(SUM(h.ph_nominal - IFNULL(d.total_bayar, 0)), 0) AS totalDebt
       FROM tpiutang_hdr h
       LEFT JOIN (
         SELECT pd_ph_nomor, SUM(pd_kredit) AS total_bayar
           FROM tpiutang_dtl GROUP BY pd_ph_nomor
       ) d ON d.pd_ph_nomor = h.ph_nomor
      WHERE h.ph_cus_kode = ?`,
    [cusKode],
  );
  return Number(rows[0].totalDebt || 0);
};

// Nilai SO KPR lain milik customer yang masih aktif dan belum ditagih (sisa qty).
// Tanpa ini, customer bisa membuat banyak SO sekaligus dan limit tidak pernah tersentuh,
// karena piutang baru terbentuk saat invoice terbit.
const hitungSoKprTerbuka = async (db, cusKode, kecualiSoNomor) => {
  const [soRows] = await db.query(
    `SELECT so_nomor, so_ppn, so_disc FROM tso_hdr
      WHERE so_cus_kode = ? AND so_cab = ? AND so_aktif = 'Y' AND so_close = 0
        AND so_tanggal >= ? AND so_nomor <> ?`,
    [cusKode, KPR_GUDANG, KPR_SO_MULAI_BERLAKU, kecualiSoNomor || ""],
  );
  let total = 0;
  for (const so of soRows) {
    const [baris] = await db.query(
      `SELECT sod_idrec, sod_kode, sod_ukuran, sod_jumlah, sod_harga, sod_diskon
         FROM tso_dtl WHERE sod_so_nomor = ? ORDER BY sod_nourut`,
      [so.so_nomor],
    );
    const ditagih = await hitungQtyDitagihPerBaris(db, so.so_nomor, baris);
    let brutoPenuh = 0;
    let brutoSisa = 0;
    for (const b of baris) {
      const nilai = Number(b.sod_harga || 0) - Number(b.sod_diskon || 0);
      const qty = Number(b.sod_jumlah || 0);
      brutoPenuh += qty * nilai;
      brutoSisa += Math.max(0, qty - (ditagih.get(b.sod_idrec) || 0)) * nilai;
    }
    if (brutoSisa <= 0 || brutoPenuh <= 0) continue;
    const faktorDiskon =
      Math.max(0, brutoPenuh - Number(so.so_disc || 0)) / brutoPenuh;
    total += brutoSisa * faktorDiskon * (1 + Number(so.so_ppn || 0) / 100);
  }
  return Math.round(total);
};

// alasan: null = aman, "TANPA_LIMIT" / "OVER_LIMIT" = wajib ACC.
const cekLimitKpr = async (db, { cusKode, soNomor, grandTotal }) => {
  const [cus] = await db.query(
    "SELECT cus_limit FROM tcustomer WHERE cus_kode = ?",
    [cusKode],
  );
  const limit = Number(cus[0]?.cus_limit || 0);
  const piutang = await getPiutangCustomer(db, cusKode);
  const terbuka = await hitungSoKprTerbuka(db, cusKode, soNomor);
  const pemakaian = piutang + terbuka + grandTotal;
  let alasan = null;
  if (limit <= 0) alasan = "TANPA_LIMIT";
  else if (pemakaian > limit) alasan = "OVER_LIMIT";
  return { limit, piutang, terbuka, grandTotal, pemakaian, alasan };
};

/**
 * @description Membuat nomor SO baru (getmaxnomor).
 */
const generateNewSoNumber = async (connection, cabang, tanggal) => {
  const datePrefix = format(new Date(tanggal), "yyMM");
  const prefix = `${cabang}.SO.${datePrefix}`;
  const [rows] = await connection.query(
    `SELECT IFNULL(MAX(CAST(RIGHT(so_nomor, 4) AS UNSIGNED)), 0) AS maxNum
     FROM tso_hdr
     WHERE so_cab = ?
     AND so_nomor LIKE CONCAT(?, '%')`,
    [cabang, prefix], // cabang = "K07", prefix = "K07.SO.2511"
  );
  const nextNum = parseInt(rows[0].maxNum, 10) + 1;
  return `${prefix}.${String(10000 + nextNum).slice(1)}`;
};

/**
 * @description Menyimpan data SO (simpandata).
 */
// Fungsi utama untuk menyimpan data
const save = async (data, user) => {
  const { header, footer, details, dps, isNew, tipeKunjungan, adjustmentLogs } =
    data;
  // --- VALIDASI TANGGAL SERVER (SO) ---
  if (isNew) {
    const serverDate = format(new Date(), "yyyy-MM-dd");
    if (header.tanggal !== serverDate) {
      throw new Error(
        `Gagal Simpan: Tanggal SO (${header.tanggal}) harus hari ini (${serverDate}).`,
      );
    }
  }
  // ------------------------------------------------
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // Validasi hadiah gratis: di Surat Pesanan hanya promo Free Short Pant Kiddify (KF1)
    const hadiahSo = (details || []).filter((d) => d.isFreeGift);
    if (hadiahSo.length > 0) {
      // require di dalam fungsi untuk menghindari circular import antar service
      const {
        validateKf1FreeGift,
        PROMO_KF1,
      } = require("./invoiceFormService");
      const hadiah = hadiahSo[0];
      if (!PROMO_KF1.giftKodes.includes(String(hadiah.kode || "").trim())) {
        throw new Error(
          "Hadiah gratis di Surat Pesanan hanya untuk promo Free Short Pant Kiddify (KF1).",
        );
      }

      // Edit SO: hadiah yang sudah tercatat tidak dicek ulang masa promo & stoknya
      let hadiahSudahTercatat = false;
      if (!isNew && header.nomor) {
        const [ada] = await connection.query(
          `SELECT 1
             FROM tso_dtl
            WHERE sod_so_nomor = ? AND sod_kode = ? AND sod_ukuran = ?
              AND sod_is_free_gift = 'Y'
            LIMIT 1`,
          [header.nomor, hadiah.kode, hadiah.ukuran || ""],
        );
        hadiahSudahTercatat = ada.length > 0;
      }

      await validateKf1FreeGift(
        connection,
        details,
        header.gudang?.kode,
        { ...header, diskonPersen2: footer?.diskonPersen2 },
        { hadiahSudahTercatat },
      );
    }

    // SO yang sudah punya invoice aktif: hanya boleh menambah baris baru
    let modeTambah = false;
    let barisLama = [];
    if (!isNew && header.nomor) {
      const [kunci] = await connection.query(
        "SELECT so_close, so_cus_kode, so_ppn, so_disc1, so_disc2 FROM tso_hdr WHERE so_nomor = ? FOR UPDATE",
        [header.nomor],
      );
      const [sudahInvoice] = await connection.query(
        "SELECT inv_nomor FROM tinv_hdr WHERE inv_nomor_so = ? AND inv_sts_pro = 0 LIMIT 1",
        [header.nomor],
      );
      modeTambah = sudahInvoice.length > 0;
      if (modeTambah) {
        if (Number(kunci[0]?.so_close || 0) !== 0) {
          throw new Error(
            `SO ${header.nomor} sudah ditutup dan tidak bisa diubah.`,
          );
        }
        const hdrLama = kunci[0];
        if (
          String(header.customer?.kode ?? "")
            .trim()
            .toUpperCase() !==
          String(hdrLama.so_cus_kode ?? "")
            .trim()
            .toUpperCase()
        ) {
          throw new Error(
            "Customer tidak boleh diganti karena SO sudah punya invoice.",
          );
        }
        if (Number(header.ppnPersen || 0) !== Number(hdrLama.so_ppn || 0)) {
          throw new Error(
            "PPN tidak boleh diubah karena SO sudah punya invoice.",
          );
        }
        if (
          Math.abs(
            Number(footer.diskonPersen1 || 0) - Number(hdrLama.so_disc1 || 0),
          ) > 0.001 ||
          Math.abs(
            Number(footer.diskonPersen2 || 0) - Number(hdrLama.so_disc2 || 0),
          ) > 0.001
        ) {
          throw new Error(
            "Diskon % tidak boleh diubah karena SO sudah punya invoice.",
          );
        }
        const [lama] = await connection.query(
          `SELECT sod_idrec, sod_kode, sod_ukuran, sod_jumlah, sod_harga, sod_diskon,
                  sod_custom, sod_sd_nomor, sod_scanned
             FROM tso_dtl WHERE sod_so_nomor = ? ORDER BY sod_nourut`,
          [header.nomor],
        );
        barisLama = lama;
      }
    }

    let soNomor = header.nomor;
    let idrec;

    // --- 1. LOGIKA PENENTUAN STATUS (FIXED) ---
    // Pastikan status punya nilai default 'PASIF' jika undefined
    const statusRaw = header.statusSo || "PASIF";

    // Tentukan status akhir ('Y' atau 'N')
    // Jika Marketplace -> Selalu 'Y'
    // Jika statusRaw 'AKTIF' -> 'Y'
    // Selain itu -> 'N'
    // --- KPR: tentukan SO aktif atau pasif menunggu ACC ---
    let finalAktifStatus = "Y";
    let kprInfo = null;
    if (isSoKprBerlaku(header.gudang?.kode, header.tanggal)) {
      let aktifLama = null;
      let nominalAcc = 0;
      if (!isNew && header.nomor) {
        const [lama] = await connection.query(
          "SELECT so_aktif FROM tso_hdr WHERE so_nomor = ? FOR UPDATE",
          [header.nomor],
        );
        aktifLama = lama[0]?.so_aktif ?? null;
        const [auths] = await connection.query(
          `SELECT o_status, o_nominal FROM totorisasi
            WHERE o_transaksi = ? AND o_jenis = ? ORDER BY o_created DESC`,
          [header.nomor, KPR_JENIS_AUTH],
        );
        if (auths.some((a) => a.o_status === "P")) {
          throw new Error(
            `SO ${header.nomor} sedang menunggu ACC dan tidak bisa diubah.`,
          );
        }
        nominalAcc = Number(
          auths.find((a) => a.o_status === "Y")?.o_nominal || 0,
        );
      }

      const grandTotal = hitungGrandTotalSo(details, header, footer);
      const cek = await cekLimitKpr(connection, {
        cusKode: header.customer.kode,
        soNomor: header.nomor || "",
        grandTotal,
      });

      // SO yang sudah di-ACC dan nilainya tidak naik tidak perlu ACC ulang
      const sudahAcc =
        aktifLama === "Y" && nominalAcc > 0 && grandTotal <= nominalAcc;
      const perluAcc = !!cek.alasan && !sudahAcc;

      if (perluAcc && modeTambah) {
        throw new Error(
          "SO ini sudah punya invoice dan perubahan membuat nilainya melewati limit piutang. Buat SO baru atau kurangi nilai.",
        );
      }
      finalAktifStatus = perluAcc ? "N" : "Y";
      kprInfo = { ...cek, perluAcc, nominal: grandTotal };
    }

    // --- 2. QUERY HEADER ---
    if (isNew) {
      soNomor = await generateNewSoNumber(
        connection,
        header.gudang.kode,
        header.tanggal,
      );
      idrec = `${header.gudang.kode}SO${format(
        new Date(),
        "yyyyMMddHHmmssSSS",
      )}`;

      const insertHeaderQuery = `
          INSERT INTO tso_hdr (
            so_idrec, so_nomor, so_tanggal, so_dateline, so_pen_nomor, so_top, so_ppn,
            so_disc, so_disc1, so_disc2, so_bkrm, so_dp, so_cus_kode, so_cus_level,
            so_is_marketplace, so_mp_nomor_pesanan, so_mp_resi,
            so_accdp, so_ket, so_aktif, so_sc, 
            so_jenisorder, so_namadtf, 
            so_pro_nomor, so_pro_nama,
            so_mem_hp, so_mem_nama, so_mem_alamat, so_mem_gender, so_mem_usia, so_mem_referensi, 
            so_cab, user_create, date_create
           )
          VALUES (
            ?, ?, ?, ?, ?, ?, ?, 
            ?, ?, ?, ?, ?, ?, ?, 
            ?, ?, ?, 
            ?, ?, ?, ?, 
            ?, ?, 
            ?, ?, 
            ?, ?, ?, ?, ?, ?,
            ?, ?, NOW()
          )
        `;

      await connection.query(insertHeaderQuery, [
        idrec, // 1. so_idrec
        soNomor, // 2. so_nomor
        header.tanggal, // 3. so_tanggal
        header.dateline, // 4. so_dateline
        header.isMarketplace ? "" : header.penawaran || "", // 5. so_pen_nomor
        header.isMarketplace ? 0 : header.top || 0, // 6. so_top
        header.ppnPersen || 0, // 7. so_ppn
        footer.diskonRp || 0, // 8. so_disc

        footer.diskonPersen1 || 0, // 9. so_disc1
        footer.diskonPersen2 || 0, // 10. so_disc2
        footer.biayaKirim || 0, // 11. so_bkrm
        header.isMarketplace ? 0 : footer.totalDp || 0, // 12. so_dp
        header.customer.kode, // 13. so_cus_kode
        header.level, // 14. so_cus_level
        header.isMarketplace ? "Y" : "N", // 15. so_is_marketplace
        header.mpNomorPesanan || "", // 16. so_mp_nomor_pesanan
        header.mpResi || "", // 17. so_mp_resi
        footer.pinTanpaDp || "", // 18. so_accdp
        header.keterangan || "", // 19. so_ket
        finalAktifStatus, // 20. so_aktif (FIXED)
        header.salesCounter, // 21. so_sc
        header.jenisOrderKode ? String(header.jenisOrderKode) : null, // 22. so_jenisorder
        header.namaDtf ? String(header.namaDtf) : null, // 23. so_namadtf
        header.nomorPromo || "", // 24. so_pro_nomor
        header.namaPromo || "", // 25. so_pro_nama

        // --- [BARU] ---
        header.memberHp || "", // 26. so_mem_hp
        header.memberNama || "", // 27. so_mem_nama
        header.memberAlamat || "", // 28. so_mem_alamat
        header.memberGender || "", // 29. so_mem_gender
        header.memberUsia || "", // 30. so_mem_usia
        header.memberReferensi || "", // 31. so_mem_referensi

        header.gudang.kode, // 32. so_cab
        user.kode, // 33. user_create
      ]);
    } else {
      const [idrecRows] = await connection.query(
        "SELECT so_idrec FROM tso_hdr WHERE so_nomor = ?",
        [soNomor],
      );
      if (idrecRows.length === 0)
        throw new Error("Nomor SO untuk diupdate tidak ditemukan.");
      idrec = idrecRows[0].so_idrec;

      if (modeTambah) {
        // Hanya field yang ikut berubah saat baris bertambah
        await connection.query(
          `UPDATE tso_hdr SET
             so_dateline = ?, so_accdp = ?, so_ket = ?,
             so_disc = ?, so_disc1 = ?, so_disc2 = ?, so_dp = ?,
             user_modified = ?, date_modified = NOW()
           WHERE so_nomor = ?`,
          [
            header.dateline,
            footer.pinTanpaDp || "",
            header.keterangan || "",
            footer.diskonRp || 0,
            footer.diskonPersen1 || 0,
            footer.diskonPersen2 || 0,
            header.isMarketplace ? 0 : footer.totalDp || 0,
            user.kode,
            soNomor,
          ],
        );
      } else {
        const updateHeaderQuery = `
        UPDATE tso_hdr SET
          so_cus_kode = ?, so_pen_nomor = ?, so_cus_level = ?, so_tanggal = ?, 
          so_dateline = ?, so_top = ?, so_ppn = ?, so_accdp = ?, so_ket = ?,
          so_jenisorder = ?, so_namadtf = ?, 
          so_is_marketplace = ?, so_mp_nomor_pesanan = ?, so_mp_resi = ?,
          so_disc = ?, so_disc1 = ?, so_disc2 = ?, so_bkrm = ?, so_dp = ?, 
          so_aktif = ?, so_sc = ?, 
          so_pro_nomor = ?, so_pro_nama = ?,
          so_mem_hp = ?, so_mem_nama = ?, so_mem_alamat = ?, so_mem_gender = ?, so_mem_usia = ?, so_mem_referensi = ?,
          user_modified = ?, date_modified = NOW()
        WHERE so_nomor = ?
      `;

        await connection.query(updateHeaderQuery, [
          header.customer.kode,
          header.isMarketplace ? "" : header.penawaran || "",
          header.level,
          header.tanggal,
          header.dateline,
          header.isMarketplace ? 0 : header.top || 0,
          header.ppnPersen || 0,
          footer.pinTanpaDp || "",
          header.keterangan || "",
          header.jenisOrderKode || header.jenisOrder || null,
          header.namaDtf || null,
          header.isMarketplace ? "Y" : "N",
          header.mpNomorPesanan || "",
          header.mpResi || "",
          footer.diskonRp || 0,
          footer.diskonPersen1 || 0,
          footer.diskonPersen2 || 0,
          footer.biayaKirim || 0,
          header.isMarketplace ? 0 : footer.totalDp || 0,
          finalAktifStatus, // (FIXED)
          header.salesCounter,
          header.nomorPromo || "",
          header.namaPromo || "",

          // --- [BARU] ---
          header.memberHp || "",
          header.memberNama || "",
          header.memberAlamat || "",
          header.memberGender || "",
          header.memberUsia || "",
          header.memberReferensi || "",

          user.kode,
          soNomor,
        ]);
      }
    }

    // ========================================================================
    // [BARU] CATAT KUNJUNGAN CUSTOMER (Mencegah Duplikasi)
    // ========================================================================
    if (
      tipeKunjungan &&
      (tipeKunjungan === "STORE" || tipeKunjungan === "WA")
    ) {
      try {
        await connection.query(
          `INSERT IGNORE INTO tkunjungan_customer 
           (tanggal, cabang, cus_kode, tipe_kunjungan, sumber_dokumen, nomor_dokumen, user_create) 
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            header.tanggal,
            user.cabang,
            header.customer.kode,
            tipeKunjungan,
            "SO",
            soNomor,
            user.kode,
          ],
        );
      } catch (visitError) {
        console.warn("Gagal mencatat kunjungan SO:", visitError.message);
      }
    }

    // ========================================================================
    // [BARU] DETEKSI ANOMALI: UMUR PENAWARAN > 20 HARI
    // ========================================================================
    if (header.penawaran) {
      // 1. Ambil tanggal Penawaran dari database
      const [penRows] = await connection.query(
        "SELECT pen_tanggal FROM tpenawaran_hdr WHERE pen_nomor = ?",
        [header.penawaran],
      );

      if (penRows.length > 0) {
        const tglPenawaran = new Date(penRows[0].pen_tanggal);
        const tglSo = new Date(header.tanggal);

        // 2. Hitung selisih hari
        const selisihWaktu = tglSo.getTime() - tglPenawaran.getTime();
        const selisihHari = Math.floor(selisihWaktu / (1000 * 3600 * 24));

        // 3. Jika lebih dari 20 hari, lempar log ke Audit Trail
        if (selisihHari > 20) {
          // Siapkan mock req object agar logActivity tidak error
          const mockReq = {
            user: user,
            headers: {
              "user-agent": "System Background Process",
              "x-forwarded-for": "127.0.0.1",
            },
            socket: { remoteAddress: "127.0.0.1" },
          };

          const pesanAnomali = `Peringatan: SO dibuat dari Penawaran (${header.penawaran}) yang berumur ${selisihHari} hari. (Batas wajar: 20 hari)`;

          // Kita gunakan Prefix ACTION "ANOMALY_" agar tertangkap filter Audit
          auditService.logActivity(
            mockReq,
            "ANOMALY_SO", // Action
            "SURAT PESANAN", // Module
            soNomor, // Target ID
            {
              penawaran: header.penawaran,
              tgl_penawaran: penRows[0].pen_tanggal,
            }, // Old Data (Info penawaran)
            { so: soNomor, tgl_so: header.tanggal }, // New Data (Info SO)
            pesanAnomali, // Note
          );
        }
      }
    }
    // ========================================================================
    // --- 3. PROSES DETAIL (DELETE & INSERT) ---
    // ========================================================================
    let barisUntukInsert = details;
    let nourutAwal = 0;
    if (modeTambah) {
      const ditagihMap = await hitungQtyDitagihPerBaris(
        connection,
        soNomor,
        barisLama,
      );
      const detailPerId = new Map(
        details.filter((d) => d.dbLineId).map((d) => [d.dbLineId, d]),
      );
      const hapusIds = [];
      const ubahList = [];

      for (const lama of barisLama) {
        const label = `${lama.sod_kode} ${lama.sod_ukuran || ""}`.trim();
        const qtyLama = Number(lama.sod_jumlah);
        const ditagih = ditagihMap.get(lama.sod_idrec) || 0;
        const terhubungProduksi =
          lama.sod_custom === "Y" ||
          lama.sod_kode === "CUSTOM" ||
          !!lama.sod_sd_nomor;
        const kini = detailPerId.get(lama.sod_idrec);

        // --- Baris dihapus ---
        if (!kini) {
          if (terhubungProduksi) {
            throw new Error(
              `Baris ${label} terhubung ke custom/SO DTF dan tidak boleh dihapus karena SO sudah punya invoice.`,
            );
          }
          if (ditagih > 0) {
            throw new Error(
              `Baris ${label} sudah ditagih ${ditagih} pcs dan tidak boleh dihapus.`,
            );
          }
          if (
            (await qtyMutasiPesanan(
              connection,
              soNomor,
              lama.sod_kode,
              lama.sod_ukuran,
            )) > 0
          ) {
            throw new Error(
              `Baris ${label} sudah dimutasi ke stok pesanan. Batalkan mutasi dulu sebelum menghapus.`,
            );
          }
          hapusIds.push(lama.sod_idrec);
          continue;
        }

        // Custom/SO DTF: perilaku lama (tidak ikut diubah)
        if (terhubungProduksi) continue;

        const kodeSama =
          (kini.kode || "") === lama.sod_kode &&
          (kini.ukuran || "") === (lama.sod_ukuran || "");
        const hargaSama = Number(kini.harga || 0) === Number(lama.sod_harga);
        const diskonSama =
          Math.abs(Number(kini.diskonRp || 0) - Number(lama.sod_diskon || 0)) <
          1;
        const qtyKini = Number(kini.jumlah || 0);

        if (kodeSama && hargaSama && diskonSama && qtyKini === qtyLama) {
          continue; // tidak berubah
        }

        // --- Baris sudah pernah ditagih: hanya qty yang boleh berubah ---
        if (ditagih > 0) {
          if (!kodeSama || !hargaSama || !diskonSama) {
            throw new Error(
              `Kode, ukuran, harga, dan diskon baris ${label} tidak boleh diubah karena sudah ditagih.`,
            );
          }
          if (ditagih >= qtyLama) {
            throw new Error(
              `Baris ${label} sudah ditagih penuh dan tidak boleh diubah.`,
            );
          }
          if (qtyKini < ditagih) {
            throw new Error(
              `Qty baris ${label} tidak boleh di bawah qty yang sudah ditagih (${ditagih}).`,
            );
          }
        }

        if (qtyKini <= 0) {
          throw new Error(
            `Qty baris ${label} harus lebih dari 0. Hapus baris jika dibatalkan.`,
          );
        }
        if (
          (await qtyMutasiPesanan(
            connection,
            soNomor,
            lama.sod_kode,
            lama.sod_ukuran,
          )) > 0
        ) {
          throw new Error(
            `Baris ${label} sudah dimutasi ke stok pesanan. Batalkan mutasi dulu sebelum mengubah.`,
          );
        }
        ubahList.push({
          id: lama.sod_idrec,
          kini,
          kodeBerubah: !kodeSama,
          lama,
        });
      }

      // nourut baru dihitung SEBELUM hapus supaya idrec baris baru tidak menabrak
      const [mx] = await connection.query(
        "SELECT IFNULL(MAX(sod_nourut), 0) AS maks FROM tso_dtl WHERE sod_so_nomor = ?",
        [soNomor],
      );
      nourutAwal = Number(mx[0].maks);

      if (hapusIds.length > 0) {
        await connection.query(
          "DELETE FROM tso_dtl WHERE sod_so_nomor = ? AND sod_idrec IN (?)",
          [soNomor, hapusIds],
        );
      }
      for (const { id, kini, kodeBerubah, lama } of ubahList) {
        await connection.query(
          `UPDATE tso_dtl
              SET sod_kode = ?, sod_ukuran = ?, sod_jumlah = ?, sod_harga = ?,
                  sod_disc = ?, sod_diskon = ?, sod_scanned = ?
            WHERE sod_so_nomor = ? AND sod_idrec = ?`,
          [
            kini.kode,
            kini.ukuran || "",
            Number(kini.jumlah || 0),
            Number(kini.harga || 0),
            Number(kini.diskonPersen || 0),
            Number(kini.diskonRp || 0),
            kodeBerubah ? 0 : Number(lama.sod_scanned || 0),
            soNomor,
            id,
          ],
        );
      }
      barisUntukInsert = details.filter((d) => !d.dbLineId);
    } else {
      await connection.query("DELETE FROM tso_dtl WHERE sod_so_nomor = ?", [
        soNomor,
      ]);
    }

    // [PENTING] Helper untuk membersihkan karakter 4-byte (emoji) agar MySQL tidak crash
    const stripEmojis = (str) => {
      if (typeof str !== "string" || !str) return str;
      return str.replace(/[\u{10000}-\u{10FFFF}]/gu, "");
    };

    // AMBIL SEMUA TOTAL MUTASI IN DI AWAL (Biar cepat dan adil)
    const miTracker = {};
    const [miRowsTotal] = await connection.query(
      `
      SELECT md.mid_kode, md.mid_ukuran, SUM(md.mid_jumlah) AS mi_qty 
      FROM tmutasiin_dtl md 
      JOIN tmutasiin_hdr mh ON mh.mi_nomor = md.mid_nomor 
      WHERE mh.mi_so_nomor = ?
      GROUP BY md.mid_kode, md.mid_ukuran
    `,
      [soNomor],
    );

    miRowsTotal.forEach((r) => {
      miTracker[`${r.mid_kode}_${r.mid_ukuran}`] = Number(r.mi_qty);
    });

    for (const [i, item] of barisUntukInsert.entries()) {
      const index = nourutAwal + i;
      const kodeBarang = item.kode || (item.isCustomOrder ? "CUSTOM" : "");
      const isCustom = item.isCustomOrder ? "Y" : "N";

      let customData = null;
      if (item.isCustomOrder) {
        if (item.sod_custom_data) {
          customData =
            typeof item.sod_custom_data === "string"
              ? item.sod_custom_data
              : JSON.stringify(item.sod_custom_data);
        } else {
          customData = JSON.stringify({
            ukuranKaos: item.ukuranKaos || [],
            titikCetak: item.titikCetak || [],
            sourceItems: item.sourceItems || [],
          });
        }
      }

      // 👈 PENYUSUTAN MUTASI IN DARI SCANNED SECARA BERGILIRAN
      const miKey = `${kodeBarang}_${item.ukuran || ""}`;
      let scannedFromFrontend = Number(item.sod_scanned || 0);
      let pureScanned = 0;

      if (miTracker[miKey] && miTracker[miKey] > 0) {
        if (miTracker[miKey] >= scannedFromFrontend) {
          miTracker[miKey] -= scannedFromFrontend;
          pureScanned = 0;
        } else {
          pureScanned = scannedFromFrontend - miTracker[miKey];
          miTracker[miKey] = 0;
        }
      } else {
        pureScanned = scannedFromFrontend;
      }

      const sodIdrec = `${idrec}${String(index + 1).padStart(3, "0")}`;

      await connection.query(
        `INSERT INTO tso_dtl 
        (sod_idrec, sod_so_nomor, sod_kode, sod_ph_nomor, sod_sd_nomor, sod_ukuran, sod_jumlah, sod_scanned, sod_harga, sod_disc, sod_diskon, sod_nourut, sod_custom, sod_custom_nama, sod_custom_data, sod_is_free_gift)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          sodIdrec,
          soNomor,
          kodeBarang,
          item.noPengajuanHarga || "",
          item.noSoDtf || "",
          item.ukuran || "",
          item.jumlah || 0,
          pureScanned,
          item.harga || 0,
          item.diskonPersen || 0,
          item.diskonRp || 0,
          index + 1,
          isCustom,
          stripEmojis(item.sod_custom_nama || item.nama || null),
          stripEmojis(customData),
          item.isFreeGift ? "Y" : "N",
        ],
      );
    }

    // ========================================================================
    // --- 4. SIMPAN OTORISASI (PIN) ---
    // ========================================================================

    const nomorAuthLama = header.nomorAuth || header.referensiAuth;

    if (nomorAuthLama && nomorAuthLama.includes("AUTH")) {
      // ============================================================
      // SKENARIO 1: UPDATE TRANSAKSI RIIL PADA AUTH DARI HP MANAGER
      // ============================================================
      // [FIX] Isi o_transaksi dengan soNomor, JANGAN ubah o_nomor agar
      // identitas AUTH tetap terjaga untuk audit laporan.
      await connection.query(
        `UPDATE totorisasi 
         SET o_transaksi = ? 
         WHERE o_nomor = ?`,
        [soNomor, nomorAuthLama],
      );
    } else {
      // ============================================================
      // SKENARIO 2: PIN MANUAL / EDIT SO
      // ============================================================

      // A. Backup & Clean data lama
      const [existingAuths] = await connection.query(
        "SELECT o_jenis, o_barcode, o_pin FROM totorisasi WHERE o_nomor = ? AND o_transaksi = ?",
        [soNomor, soNomor],
      );

      await connection.query(
        "DELETE FROM totorisasi WHERE o_nomor = ? AND o_transaksi = ?",
        [soNomor, soNomor],
      );

      const getPinToUse = (jenis, barcodeOrKode, pinBaru) => {
        if (pinBaru) return pinBaru;
        const old = existingAuths.find(
          (a) =>
            a.o_jenis === jenis &&
            (barcodeOrKode ? a.o_barcode === barcodeOrKode : true),
        );
        return old ? old.o_pin : null;
      };

      const processedBarcodes = new Set();

      // [FIX] Update semua query INSERT di bawah agar o_transaksi berisi soNomor

      // 1. Otorisasi Per ITEM
      for (const item of details) {
        if (item.diskonPersen > 0 || item.diskonRp > 0) {
          const itemCode = item.barcode || item.kode || "";
          if (processedBarcodes.has(itemCode)) continue;

          const pinToUse = getPinToUse("DISKON ITEM", itemCode, item.pin);
          if (pinToUse) {
            await connection.query(
              'INSERT INTO totorisasi (o_nomor, o_transaksi, o_jenis, o_barcode, o_created, o_pin, o_nominal) VALUES (?, ?, "DISKON ITEM", ?, NOW(), ?, ?)',
              [soNomor, soNomor, itemCode, pinToUse, item.diskonPersen], // o_transaksi diisi soNomor
            );
            processedBarcodes.add(itemCode);
          }
        }
      }

      // 2. Otorisasi DISKON FAKTUR 1
      if (footer.diskonPersen1 > 0 || footer.diskonRp > 0) {
        const pinToUse = getPinToUse("DISKON FAKTUR", null, footer.pinDiskon1);
        if (pinToUse) {
          await connection.query(
            'INSERT INTO totorisasi (o_nomor, o_transaksi, o_jenis, o_created, o_pin, o_nominal) VALUES (?, ?, "DISKON FAKTUR", NOW(), ?, ?)',
            [soNomor, soNomor, pinToUse, footer.diskonPersen1], // o_transaksi diisi soNomor
          );
        }
      }

      // 3. Otorisasi DISKON FAKTUR 2
      if (footer.diskonPersen2 > 0) {
        const pinToUse = getPinToUse(
          "DISKON FAKTUR 2",
          null,
          footer.pinDiskon2,
        );
        if (pinToUse) {
          await connection.query(
            'INSERT INTO totorisasi (o_nomor, o_transaksi, o_jenis, o_created, o_pin, o_nominal) VALUES (?, ?, "DISKON FAKTUR 2", NOW(), ?, ?)',
            [soNomor, soNomor, pinToUse, footer.diskonPersen2],
          );
        }
      }

      // 4. Otorisasi TANPA DP
      if (footer.belumDibayar > 0 && footer.pinTanpaDp) {
        const pinToUse = getPinToUse("TANPA DP", null, footer.pinTanpaDp);
        if (pinToUse) {
          await connection.query(
            'INSERT INTO totorisasi (o_nomor, o_transaksi, o_jenis, o_created, o_pin, o_nominal) VALUES (?, ?, "TANPA DP", NOW(), ?, ?)',
            [soNomor, soNomor, pinToUse, footer.belumDibayar],
          );
        }
      }
    }

    // --- 5. UPDATE SETORAN DP (Hanya yang dikirim dari Frontend) ---
    if (dps && dps.length > 0) {
      const noSetoran = dps.map((dp) => dp.nomor);
      await connection.query(
        "UPDATE tsetor_hdr SET sh_so_nomor = ? WHERE sh_nomor IN (?)",
        [soNomor, noSetoran],
      );
    }

    // ========================================================================
    // --- SIMPAN ADJUSMENT LOG (RIWAYAT QTY) ---
    // ========================================================================
    if (adjustmentLogs && adjustmentLogs.length > 0) {
      for (const log of adjustmentLogs) {
        await connection.query(
          `INSERT INTO tso_adj_log (adj_so_nomor, adj_kode, adj_ukuran, adj_qty, adj_type, adj_user, adj_reason, adj_date)
           VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
          [
            soNomor,
            log.kode,
            log.ukuran,
            log.qty,
            log.type,
            user.kode,
            log.reason,
          ],
        );
      }
    }

    await connection.commit();
    return {
      message: kprInfo?.perluAcc
        ? `Surat Pesanan ${soNomor} tersimpan dan menunggu ACC.`
        : `Surat Pesanan ${soNomor} berhasil disimpan.`,
      nomor: soNomor,
      kpr: kprInfo,
    };
  } catch (error) {
    await connection.rollback();
    console.error("Save SO Error:", error);
    throw new Error(`Gagal menyimpan Surat Pesanan: ${error.message}`);
  } finally {
    connection.release();
  }
};

// Qty yang sudah ditagih per baris SO (invoice aktif). Aturan alokasi SAMA dengan
// alokasiBarisSo di invoiceFormService: penunjuk invd_sod_idrec dulu, invoice lama
// (tanpa penunjuk) dibagi per kode+ukuran sesuai urutan baris.
// baris: array urut sod_nourut berisi { sod_idrec, sod_kode, sod_ukuran, sod_jumlah }
const hitungQtyDitagihPerBaris = async (db, soNomor, baris) => {
  const [linkedRows] = await db.query(
    `SELECT d.invd_sod_idrec AS idrec, SUM(d.invd_jumlah) AS qty
       FROM tinv_dtl d
       JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
      WHERE h.inv_nomor_so = ? AND h.inv_sts_pro = 0
        AND d.invd_sod_idrec <> ''
      GROUP BY d.invd_sod_idrec`,
    [soNomor],
  );
  const [legacyRows] = await db.query(
    `SELECT d.invd_kode AS kode, d.invd_ukuran AS ukuran, SUM(d.invd_jumlah) AS qty
       FROM tinv_dtl d
       JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
      WHERE h.inv_nomor_so = ? AND h.inv_sts_pro = 0
        AND d.invd_sod_idrec = ''
      GROUP BY d.invd_kode, d.invd_ukuran`,
    [soNomor],
  );
  const linkedMap = new Map(linkedRows.map((r) => [r.idrec, Number(r.qty)]));
  const legacyPool = new Map(
    legacyRows.map((r) => [`${r.kode}||${r.ukuran}`, Number(r.qty)]),
  );

  const hasil = new Map();
  for (const b of baris) {
    const qtySo = Number(b.sod_jumlah || 0);
    const linked = linkedMap.get(b.sod_idrec) || 0;
    const key = `${b.sod_kode}||${b.sod_ukuran}`;
    const legacyAvail = legacyPool.get(key) || 0;
    const legacyPakai = Math.min(legacyAvail, Math.max(0, qtySo - linked));
    legacyPool.set(key, legacyAvail - legacyPakai);
    hasil.set(b.sod_idrec, linked + legacyPakai);
  }
  return hasil;
};

// Qty baris yang sudah dimutasi ke stok pesanan (sama dengan mutatedQty di getSoForEdit)
const qtyMutasiPesanan = async (db, soNomor, kode, ukuran) => {
  const [so] = await db.query(
    `SELECT IFNULL(SUM(mst_stok_in - mst_stok_out), 0) AS qty
       FROM tmasterstokso
      WHERE mst_aktif = 'Y' AND mst_nomor_so = ?
        AND mst_brg_kode = ? AND mst_ukuran = ?`,
    [soNomor, kode, ukuran || ""],
  );
  const [mi] = await db.query(
    `SELECT IFNULL(SUM(md.mid_jumlah), 0) AS qty
       FROM tmutasiin_dtl md
       JOIN tmutasiin_hdr mh ON mh.mi_nomor = md.mid_nomor
      WHERE mh.mi_so_nomor = ? AND md.mid_kode = ? AND md.mid_ukuran = ?`,
    [soNomor, kode, ukuran || ""],
  );
  return Math.max(Number(so[0].qty || 0), Number(mi[0].qty || 0));
};

/**
 * @description Memuat semua data untuk mode Ubah (loaddataall).
 */
const getSoForEdit = async (nomor) => {
  const connection = await pool.getConnection();
  try {
    const [invoiceRows] = await connection.query(
      "SELECT inv_nomor FROM tinv_hdr WHERE inv_nomor_so = ? AND inv_sts_pro = 0", // <--- UBAH JADI 0
      [nomor],
    );
    const isInvoiced = invoiceRows.length > 0;

    const [sisaRows] = await connection.query(
      `SELECT
         IFNULL((SELECT SUM(sod_jumlah) FROM tso_dtl WHERE sod_so_nomor = ?), 0) AS qtySo,
         IFNULL((SELECT SUM(d.invd_jumlah)
                   FROM tinv_dtl d
                   JOIN tinv_hdr x ON x.inv_nomor = d.invd_inv_nomor
                  WHERE x.inv_nomor_so = ? AND x.inv_sts_pro = 0), 0) AS qtyInv`,
      [nomor, nomor],
    );
    const masihAdaSisaTagih =
      Number(sisaRows[0].qtySo) > Number(sisaRows[0].qtyInv);

    // 2. Ambil data Header Utama & Detail Item dalam satu query
    const mainQuery = `
  SELECT 
      h.*, d.*, 
      d.sod_idrec AS dbLineId,
      d.sod_scanned AS scannedQty,
      d.sod_is_free_gift AS isFreeGiftRaw,
      GREATEST(
        IFNULL((
          SELECT SUM(m.mst_stok_in - m.mst_stok_out)
          FROM tmasterstokso m 
          WHERE m.mst_aktif='Y' 
            AND m.mst_cab = h.so_cab
            AND m.mst_brg_kode = d.sod_kode 
            AND m.mst_ukuran = d.sod_ukuran
            AND m.mst_nomor_so = h.so_nomor
        ), 0),
        IFNULL((
          SELECT SUM(md.mid_jumlah)
          FROM tmutasiin_dtl md
          JOIN tmutasiin_hdr mh ON mh.mi_nomor = md.mid_nomor
          WHERE mh.mi_so_nomor = h.so_nomor
            AND md.mid_kode = d.sod_kode
            AND md.mid_ukuran = d.sod_ukuran
        ), 0)
      ) AS mutatedQty,
      h.so_pro_nomor, 
      h.so_pro_nama,
      c.cus_nama, c.cus_alamat, c.cus_kota, c.cus_telp,
      DATE_FORMAT(c.cus_tgllahir, '%d-%m-%Y') AS tgllahir,
      b.brgd_barcode,
      l.level_nama,
      g.gdg_kode,
      g.gdg_nama,
      a.brg_ktgp,
      CONCAT(h.so_cus_level, ' - ', l.level_nama) AS xLevel,
      COALESCE(
        NULLIF(TRIM(CONCAT(
          COALESCE(a.brg_jeniskaos, ''), ' ',
          COALESCE(a.brg_tipe, ''), ' ',
          COALESCE(a.brg_lengan, ''), ' ',
          COALESCE(a.brg_jeniskain, ''), ' ',
          COALESCE(a.brg_warna, '')
      )), ''),
      f.sd_nama,
      d.sod_custom_nama
      ) AS NamaBarang,
      (d.sod_jumlah * (d.sod_harga - d.sod_diskon)) AS total,
      IFNULL((
        SELECT SUM(m.mst_stok_in - m.mst_stok_out)
        FROM tmasterstok m 
        WHERE m.mst_aktif='Y' 
          AND m.mst_cab = h.so_cab
          AND m.mst_brg_kode = d.sod_kode 
          AND m.mst_ukuran = d.sod_ukuran
      ), 0) AS Stok
  FROM tso_hdr h
  JOIN tso_dtl d ON d.sod_so_nomor = h.so_nomor
  LEFT JOIN tbarangdc a ON a.brg_kode = d.sod_kode
  LEFT JOIN tsodtf_hdr f ON f.sd_nomor = d.sod_kode
  LEFT JOIN tbarangdc_dtl b ON b.brgd_kode = d.sod_kode AND b.brgd_ukuran = d.sod_ukuran
  LEFT JOIN tcustomer c ON c.cus_kode = h.so_cus_kode
  LEFT JOIN tcustomer_level l ON l.level_kode = h.so_cus_level
  LEFT JOIN tgudang g ON g.gdg_kode = h.so_cab
  WHERE h.so_nomor = ?
  ORDER BY d.sod_nourut
`;

    const [mainRows] = await connection.query(mainQuery, [nomor]);

    if (mainRows.length === 0) {
      console.error(`❌ SO ${nomor} not found`);
      throw new Error(`Surat Pesanan dengan nomor ${nomor} tidak ditemukan.`);
    }

    const ditagihMap = isInvoiced
      ? await hitungQtyDitagihPerBaris(connection, nomor, mainRows)
      : new Map();

    // =========================================================================
    // [LOGIKA BARU MUTASI IN]: Kumpulkan Total Mutasi In lalu distribusikan
    // secara adil ke baris yang cocok (untuk mencegah double-count baris duplikat)
    // =========================================================================
    const [miRows] = await connection.query(
      `
      SELECT md.mid_kode, md.mid_ukuran, SUM(md.mid_jumlah) AS mi_qty 
      FROM tmutasiin_dtl md 
      JOIN tmutasiin_hdr mh ON mh.mi_nomor = md.mid_nomor 
      WHERE mh.mi_so_nomor = ?
      GROUP BY md.mid_kode, md.mid_ukuran
    `,
      [nomor],
    );

    const miTracker = {};
    miRows.forEach((r) => {
      miTracker[`${r.mid_kode}_${r.mid_ukuran}`] = Number(r.mi_qty);
    });
    // =========================================================================

    const dpQuery = `
        SELECT 
            h.sh_nomor AS nomor,
            DATE_FORMAT(h.sh_tanggal, '%d-%m-%Y') AS tanggal,
            IF(h.sh_jenis=0, "TUNAI", IF(h.sh_jenis=1, "TRANSFER", "GIRO")) AS jenis,
            h.sh_nominal AS nominal,
            IF(j.jur_no IS NULL, "BELUM", "SUDAH") AS posting
        FROM tsetor_hdr h
        LEFT JOIN finance.tjurnal j ON j.jur_nomor = h.sh_nomor
        WHERE h.sh_otomatis = "N" AND h.sh_so_nomor = ?
    `;
    const [dpRows] = await connection.query(dpQuery, [nomor]);

    // Ambil riwayat log qty
    const logQuery = `
        SELECT 
            l.adj_id AS id,
            l.adj_kode AS kode,
            l.adj_ukuran AS ukuran,
            l.adj_qty AS qty,
            l.adj_type AS type,
            l.adj_user AS user,
            l.adj_reason AS reason,
            DATE_FORMAT(l.adj_date, '%Y-%m-%d %H:%i:%s') AS timestamp,
            TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS nama
        FROM tso_adj_log l
        LEFT JOIN tbarangdc a ON a.brg_kode = l.adj_kode
        WHERE l.adj_so_nomor = ?
        ORDER BY l.adj_date DESC
    `;
    const [logRows] = await connection.query(logQuery, [nomor]);

    const firstRow = mainRows[0];

    // Format tanggal dengan proper handling
    const formatDate = (v) => {
      if (!v) return null;

      const d = new Date(v);
      if (isNaN(d.getTime())) return null;

      const yyyy = d.getFullYear();
      const mm = String(d.getMonth() + 1).padStart(2, "0");
      const dd = String(d.getDate()).padStart(2, "0");

      return `${yyyy}-${mm}-${dd}`;
    };

    const [accKpr] = await pool.query(
      `SELECT o_status, o_approver FROM totorisasi
        WHERE o_transaksi = ? AND o_jenis = 'SO_KPR' ORDER BY o_created DESC LIMIT 1`,
      [firstRow.so_nomor],
    );
    const statusAccKpr = accKpr[0]
      ? { P: "MENUNGGU", Y: "ACC", N: "DITOLAK" }[accKpr[0].o_status] || null
      : null;

    const headerData = {
      nomor: firstRow.so_nomor,
      tanggal: formatDate(firstRow.so_tanggal),
      nomorPromo: firstRow.so_pro_nomor || "",
      namaPromo: firstRow.so_pro_nama || "",
      dateline: formatDate(firstRow.so_dateline),
      penawaran: firstRow.so_pen_nomor || "",
      keterangan: firstRow.so_ket || "",
      salesCounter: firstRow.so_sc || "",
      gudang: {
        kode: firstRow.gdg_kode || "",
        nama: firstRow.gdg_nama || "",
      },
      customer: {
        kode: firstRow.so_cus_kode || "",
        nama: firstRow.cus_nama || "",
        alamat: firstRow.cus_alamat || "",
        kota: firstRow.cus_kota || "",
        telp: firstRow.cus_telp || "",
      },
      levelKode: String(firstRow.so_cus_level || ""),
      levelNama: firstRow.level_nama || "",
      level: firstRow.xLevel || "",
      top: Number(firstRow.so_top || 0),
      ppnPersen: Number(firstRow.so_ppn || 0),
      statusSo: firstRow.so_aktif === "Y" ? "AKTIF" : "PASIF",
      statusAccKpr,
      approverKpr: accKpr[0]?.o_approver || null,
      canEdit: !isInvoiced && statusAccKpr !== "MENUNGGU",
      hanyaTambah: isInvoiced && Number(firstRow.so_close || 0) === 0,
      masihAdaSisaTagih,
      so_is_marketplace: firstRow.so_is_marketplace === "Y",
      so_mp_nomor_pesanan: firstRow.so_mp_nomor_pesanan || "",
      so_mp_resi: firstRow.so_mp_resi || "",
      so_accdp: firstRow.so_accdp || "",

      // --- [BARU] Mapping data member ---
      memberHp: firstRow.so_mem_hp || "",
      memberNama: firstRow.so_mem_nama || "",
      memberAlamat: firstRow.so_mem_alamat || "",
      memberGender: firstRow.so_mem_gender || "",
      memberUsia: firstRow.so_mem_usia || "",
      memberReferensi: firstRow.so_mem_referensi || "",
    };

    const itemsData = mainRows.map((row, index) => {
      // 👈 LOGIKA DISTRIBUSI READY (SCAN + MUTASI IN)
      const key = `${row.sod_kode}_${row.sod_ukuran}`;
      let finalScanned = Number(row.scannedQty || 0);

      // Jika ada titipan Mutasi In, isikan ke baris ini sampai penuh
      if (miTracker[key] && miTracker[key] > 0) {
        const kapasitasBaris = Number(row.sod_jumlah || 0) - finalScanned;
        if (kapasitasBaris > 0) {
          const added = Math.min(kapasitasBaris, miTracker[key]);
          finalScanned += added;
          miTracker[key] -= added; // Kurangi sisa untuk baris kembar berikutnya
        }
      }

      const item = {
        kode: row.sod_kode || "",
        nama: row.NamaBarang || "",
        ukuran: row.sod_ukuran || "",
        stok: Number(row.Stok || 0),
        jumlah: Number(row.sod_jumlah || 0),
        sod_scanned: finalScanned,
        mutatedQty: Number(row.mutatedQty || 0),
        isMutated: Number(row.mutatedQty || 0) > 0,
        harga: Number(row.sod_harga || 0),
        diskonPersen: Number(row.sod_disc || 0),
        diskonRp: Number(row.sod_diskon || 0),
        total: Number(row.total || 0),
        barcode: row.brgd_barcode || "",
        noSoDtf: row.sod_sd_nomor || "",
        noPengajuanHarga: row.sod_ph_nomor || "",
        kategori: row.brg_ktgp || "",
        sod_custom: row.sod_custom,
        sod_custom_data: row.sod_custom_data,
        isFreeGift: row.sod_is_free_gift === "Y",
        dbLineId: row.dbLineId || "",
        qtyDb: Number(row.sod_jumlah || 0),
        qtyDitagih: ditagihMap.get(row.sod_idrec) || 0,
      };
      return item;
    });

    const footerData = {
      diskonRp: Number(firstRow.so_disc || 0),
      diskonPersen1: Number(firstRow.so_disc1 || 0),
      diskonPersen2: Number(firstRow.so_disc2 || 0),
      biayaKirim: Number(firstRow.so_bkrm || 0),
    };

    const responseData = {
      headerData,
      itemsData,
      dpItemsData: dpRows,
      footerData,
      adjustmentLogsData: logRows,
    };

    return responseData;
  } catch (error) {
    console.error("💥 Error in getSoForEdit:", error);
    console.error("📍 Error details:", {
      message: error.message,
      stack: error.stack,
      nomor: nomor,
    });
    throw error;
  } finally {
    connection.release();
  }
};

/**
 * @description Mencari Penawaran yang valid (belum jadi SO, belum di-close).
 */
const searchAvailablePenawaran = async (filters) => {
  const { cabang, customerKode, term } = filters;
  const searchTerm = `%${term}%`;

  let customerFilter = "";
  let params = [cabang];

  if (customerKode) {
    customerFilter = " AND h.pen_cus_kode = ? ";
    params.push(customerKode);
  }

  params.push(searchTerm, searchTerm);

  const query = `
        SELECT 
            h.pen_nomor AS nomor,
            h.pen_tanggal AS tanggal,
            h.pen_cus_kode AS kdcus,
            c.cus_nama AS customer,
            v.level_nama AS level,
            c.cus_alamat AS alamat,
            h.pen_ket AS keterangan
        FROM tpenawaran_hdr h
        LEFT JOIN tcustomer c ON c.cus_kode = h.pen_cus_kode
        LEFT JOIN tcustomer_level v ON v.level_kode = h.pen_cus_level
        WHERE h.pen_alasan = ""
          AND h.pen_cab = ?
          ${customerFilter}
          AND h.pen_nomor NOT IN (SELECT so_pen_nomor FROM tso_hdr WHERE so_pen_nomor <> "")
          AND (h.pen_nomor LIKE ? OR c.cus_nama LIKE ?)
        ORDER BY h.pen_nomor DESC
    `;
  const [rows] = await pool.query(query, [
    cabang,
    customerKode,
    searchTerm,
    searchTerm,
  ]);
  return rows;
};

/**
 * @description Mengambil semua data dari Penawaran (DAN CUSTOMER) untuk diimpor ke SO.
 */
const getPenawaranDetailsForSo = async (nomor, cabang) => {
  const connection = await pool.getConnection();
  try {
    // 1. DEFINISIKAN QUERY HEADER [PENTING!]
    const headerQuery = `
      SELECT h.*, 
             DATE_FORMAT(h.pen_tanggal, '%Y-%m-%d') as pen_tanggal_db,
             h.pen_promo_nomor, h.pen_nama_dtf,
             c.cus_kode, c.cus_nama, c.cus_alamat, c.cus_kota, c.cus_telp, 
             c.cus_top AS customer_top, c.cus_franchise,
             lvl.level_nama, lvl.level_kode,
             rule.level_nominal, rule.level_diskon, rule.level_diskon2
      FROM tpenawaran_hdr h
      LEFT JOIN tcustomer c ON c.cus_kode = h.pen_cus_kode
      LEFT JOIN (
          SELECT v.clh_cus_kode, v.clh_level AS level_kode, l.level_nama
          FROM tcustomer_level_history v
          LEFT JOIN tcustomer_level l ON l.level_kode = v.clh_level
          WHERE v.clh_cus_kode = (SELECT pen_cus_kode FROM tpenawaran_hdr WHERE pen_nomor = ?)
          ORDER BY v.clh_tanggal DESC LIMIT 1
      ) lvl ON lvl.clh_cus_kode = c.cus_kode
      LEFT JOIN tcustomer_level rule ON rule.level_kode = lvl.level_kode
      WHERE h.pen_nomor = ?
    `;

    // Ambil data header
    const [headerRows] = await connection.query(headerQuery, [nomor, nomor]);
    if (headerRows.length === 0) throw new Error("Penawaran tidak ditemukan.");
    const penHeader = headerRows[0];

    // DEFINISIKAN FORMAT TANGGAL
    const formattedTanggal = penHeader.pen_tanggal_db;

    // Gunakan cabang dari parameter, jika kosong ambil dari cabang asli penawaran
    const activeBranch = cabang || penHeader.pen_cab;

    // 2. Ambil Detail dengan Kategori & Stok yang diperbaiki
    const [detailRows] = await connection.query(
      `
          SELECT d.*, 
            d.pend_ph_nomor AS noPengajuanHarga,
            IF(d.pend_custom = 'Y', d.pend_custom_nama,
                COALESCE(
                  NULLIF(TRIM(CONCAT(
                    COALESCE(a.brg_jeniskaos,''),' ',COALESCE(a.brg_tipe,''),' ',
                    COALESCE(a.brg_lengan,''),' ',COALESCE(a.brg_jeniskain,''),' ',
                    COALESCE(a.brg_warna,'')
                  )), ''),
                  pbd.pbd_deskripsi
                )) AS nama_barang,

            IF(d.pend_custom = 'Y', 'PESANAN', IFNULL(a.brg_ktgp, 'REGULER')) AS kategori,
            b.brgd_barcode AS barcode,

            IFNULL((
                SELECT SUM(m.mst_stok_in - m.mst_stok_out)
                FROM tmasterstok m
                WHERE m.mst_aktif = "Y" AND m.mst_cab = ?
                  AND m.mst_brg_kode = COALESCE(phs.phs_kode, d.pend_kode)
                  AND TRIM(m.mst_ukuran) = TRIM(d.pend_ukuran)
            ), 0) AS stok,

            -- override kode dengan versi TERKINI dari PH
            COALESCE(phs.phs_kode, d.pend_kode) AS pend_kode,

            -- override harga dengan versi TERKINI dari PH: harga dasar size ini +
            -- semua biaya tambahan/bordir/dtf milik PH-nya (sama basis dengan
            -- getPriceProposalDetailsForSo). Untuk item non-PH (pend_ph_nomor
            -- kosong), phs pasti tidak match -> fallback ke d.pend_harga asli.
            CASE
              WHEN phs.phs_kode IS NOT NULL THEN
                phs.phs_harga
                  + IFNULL(t.tambahan, 0)
                  + IFNULL(brd.bordir, 0)
                  + IFNULL(dt.dtf, 0)
              ELSE d.pend_harga
            END AS pend_harga

      FROM tpenawaran_dtl d
      LEFT JOIN tpengajuanharga_size phs
        ON d.pend_ph_nomor <> ''
      AND phs.phs_nomor = d.pend_ph_nomor
      AND phs.phs_size = d.pend_ukuran
      LEFT JOIN tbarangdc a ON a.brg_kode = COALESCE(phs.phs_kode, d.pend_kode)
      LEFT JOIN tbarangdc_dtl b ON b.brgd_kode = COALESCE(phs.phs_kode, d.pend_kode) AND b.brgd_ukuran = d.pend_ukuran
      LEFT JOIN tpengajuanharga_barang_draft pbd
        ON pbd.pbd_nomor = d.pend_ph_nomor
      AND pbd.pbd_kode_barang_draft = COALESCE(phs.phs_kode, d.pend_kode)
      LEFT JOIN (SELECT pht_nomor, SUM(pht_harga) AS tambahan FROM tpengajuanharga_tambahan GROUP BY pht_nomor) t 
        ON t.pht_nomor = d.pend_ph_nomor
      LEFT JOIN (SELECT phb_nomor, phb_rpbordir AS bordir FROM tpengajuanharga_bordir GROUP BY phb_nomor) brd 
        ON brd.phb_nomor = d.pend_ph_nomor
      LEFT JOIN (SELECT phd_nomor, phd_rpdtf AS dtf FROM tpengajuanharga_dtf GROUP BY phd_nomor) dt 
        ON dt.phd_nomor = d.pend_ph_nomor
      WHERE d.pend_nomor = ?
      ORDER BY d.pend_nourut
    `,
      [activeBranch, nomor],
    );

    // =======================================================================
    // --- [BARU] EKSTRAKSI DISKON MURNI AGAR SO TIDAK DOUBLE MAPS ---
    // =======================================================================
    let totalBrutoDiscountable = 0;
    detailRows.forEach((d) => {
      const isJasaMurni =
        d.pend_kode.toUpperCase().startsWith("JASA") ||
        d.pend_kode.toUpperCase().startsWith("JS");
      const isPengajuan = !!d.pend_ph_nomor;

      if (!isJasaMurni && !isPengajuan) {
        // Ambil harga asli sebelum dipotong diskon
        totalBrutoDiscountable += d.pend_jumlah * d.pend_harga;
      }
    });

    const combinedDisc = Number(penHeader.pen_disc) || 0;
    const p2 = Number(penHeader.pen_disc2) || 0;

    let baseDisc = combinedDisc;
    if (p2 > 0 && p2 < 100 && combinedDisc > 0) {
      // Aljabar: Mengembalikan nilai diskon murni (misal 25.000) yang sudah tercampur 5% Maps
      baseDisc = Math.max(
        0,
        Math.round(
          (combinedDisc - (p2 / 100) * totalBrutoDiscountable) / (1 - p2 / 100),
        ),
      );
    }

    // Simpan ke properti baru khusus untuk dibaca halaman SO
    penHeader.pen_diskon_murni = baseDisc;
    // =======================================================================

    // 3. Ambil Rincian DP yang sudah ada di Penawaran
    const [dpRows] = await connection.query(
      `
      SELECT sk.sh_nomor AS nomor, 
             DATE_FORMAT(sk.sh_tanggal, '%d-%m-%Y') AS tanggal,
             CASE WHEN sk.sh_jenis = 0 THEN 'TUNAI' WHEN sk.sh_jenis = 1 THEN 'TRANSFER' ELSE 'GIRO' END AS jenis, 
             sk.sh_nominal AS nominal, 'BELUM' as posting, '' as fsk
      FROM tpenawaran_dp link
      JOIN tsetor_hdr sk ON sk.sh_nomor = link.pnd_nomor_dp
      WHERE link.pnd_nomor_pen = ?
    `,
      [nomor],
    );

    return {
      header: penHeader,
      pen_tanggal: formattedTanggal,
      details: detailRows,
      dps: dpRows,
      customer: {
        kode: penHeader.cus_kode,
        nama: penHeader.cus_nama,
        level_kode: penHeader.level_kode,
        level_nama: penHeader.level_nama,
        top: penHeader.customer_top,
        alamat: penHeader.cus_alamat,
        kota: penHeader.cus_kota,
        telp: penHeader.cus_telp,
        franchise: penHeader.cus_franchise,
      },
    };
  } finally {
    connection.release();
  }
};

const getDefaultDiscount = async (
  levelKode,
  total,
  gudang,
  hasPin,
  hasAcc,
  penawaran,
) => {
  let discount = 0;

  // 1️⃣ Jika sudah ada PIN / ACC / Penawaran → TIDAK pakai diskon otomatis
  if (hasPin || hasAcc === "Y" || penawaran) {
    return { discount: 0 };
  }

  // 2️⃣ Jika level mulai dengan '5' → tidak dapat diskon otomatis
  if (String(levelKode).startsWith("5")) {
    return { discount: 0 };
  }

  // 3️⃣ Gudang KDC-K04 → tidak dapat diskon otomatis
  if (gudang.includes("KDC-K04")) {
    return { discount: 0 };
  }

  // 4️⃣ Gudang KPR → FIX 15%
  if (gudang === "KPR") {
    return { discount: 15 };
  }

  // 5️⃣ Ambil data level
  const q = "SELECT * FROM tcustomer_level WHERE level_kode = ?";
  const [rows] = await pool.query(q, [String(levelKode).charAt(0)]);

  if (rows.length === 0) {
    return { discount: 0 };
  }

  const levelData = rows[0];

  // 6️⃣ Level 8 → langsung pakai level_diskon
  if (String(levelKode).startsWith("8")) {
    return { discount: levelData.level_diskon };
  }

  // 7️⃣ Level normal: pakai dua threshold
  if (total >= levelData.level_nominal) {
    discount = levelData.level_diskon;
  } else if (total >= levelData.level_nominal2) {
    discount = levelData.level_diskon2;
  } else {
    discount = 0;
  }

  return { discount };
};

const searchAvailableSetoran = async (filters) => {
  const { cabang, customerKode, soNomor, term } = filters;
  const searchTerm = `%${term}%`;
  const query = `
        SELECT x.Nomor, x.Tanggal, x.Jenis, x.Posting, x.Fsk, x.Nominal 
        FROM (
            SELECT 
                h.sh_nomor AS Nomor, h.sh_tanggal AS Tanggal, 
                IF(h.sh_jenis=0, "TUNAI", IF(h.sh_jenis=1, "TRANSFER", "GIRO")) AS Jenis, 
                h.sh_nominal AS Nominal,
                IFNULL((SELECT SUM(d.sd_bayar) FROM tsetor_dtl d WHERE d.sd_sh_nomor = h.sh_nomor), 0) AS Terpakai,
                IF(j.jur_no IS NULL, "BELUM", "SUDAH") AS Posting,
                IF(f.fskd_nomor IS NULL, "N", "Y") AS fsk
            FROM tsetor_hdr h
            LEFT JOIN tform_setorkasir_dtl f ON f.fskd_sh_nomor = h.sh_nomor
            LEFT JOIN finance.tjurnal j ON j.jur_nomor = h.sh_nomor
            WHERE h.sh_otomatis = "N" 
              AND (h.sh_so_nomor = "" OR h.sh_so_nomor = ?) 
              AND j.jur_no IS NULL
              AND h.sh_cab = ? AND h.sh_cus_kode = ?
              AND h.sh_nomor LIKE ?
              AND h.sh_is_locked = 'N'
        ) x 
        WHERE (x.Nominal - x.Terpakai) > 0
    `;
  const [rows] = await pool.query(query, [
    soNomor,
    cabang,
    customerKode,
    searchTerm,
  ]);
  return rows;
};

/**
 * @description Membuat nomor Setoran DP baru (getmaxdp versi Delphi).
 */
const generateNewDpNumber = async (connection, cabang, tanggal) => {
  // Format tanggal ke 'yymm'
  const datePrefix = format(new Date(tanggal), "yyMM");

  // Buat prefix lengkap, contoh: K01.STR.2509
  const prefix = `${cabang}.STR.${datePrefix}`;

  // Query versi baru: pakai sh_cab + LIKE prefix
  const query = `
        SELECT IFNULL(MAX(CAST(RIGHT(sh_nomor, 4) AS UNSIGNED)), 0) AS lastNum
        FROM tsetor_hdr
        WHERE sh_cab = ?
          AND sh_nomor LIKE CONCAT(?, '%')
    `;

  const [rows] = await connection.query(query, [cabang, prefix]);

  const lastNum = parseInt(rows[0].lastNum, 10);
  const newNum = lastNum + 1;

  // Format nomor urut menjadi 4 digit dengan padding nol
  const sequentialPart = String(newNum).padStart(4, "0");

  return `${prefix}.${sequentialPart}`;
};

/**
 * @description Menyimpan data DP baru.
 */
const saveNewDp = async (dpData, user) => {
  const {
    customerKode,
    tanggal,
    jenis,
    nominal,
    keterangan,
    bankData,
    giroData,
    nomorSo, // DP SELALU UNTUK SO
  } = dpData;

  // --- VALIDASI TANGGAL SERVER (DP) ---
  const serverDate = format(new Date(), "yyyy-MM-dd");
  if (tanggal !== serverDate) {
    throw new Error(
      `Gagal Simpan: Tanggal DP (${tanggal}) harus hari ini (${serverDate}).`,
    );
  }
  // ------------------------------------------------

  const soNomor = nomorSo || "";

  const connection = await pool.getConnection();
  await connection.beginTransaction();

  try {
    const cabang = user.cabang;

    // =========================================================
    // [BARU] AMBIL SESI KASIR AKTIF
    // =========================================================
    const [sesiRows] = await connection.query(
      "SELECT sesi_id FROM tkasir_sesi WHERE cabang = ? AND status IN ('OPEN', 'PAUSED') ORDER BY waktu_buka DESC LIMIT 1",
      [cabang],
    );
    const activeSesiId = sesiRows.length > 0 ? sesiRows[0].sesi_id : null;
    // =========================================================

    // 1. Buat nomor setoran: K06.STR.2512.0001
    const datePrefix = format(new Date(tanggal), "yyMM");
    const prefix = `${cabang}.STR.${datePrefix}`;

    const [maxRows] = await connection.query(
      `SELECT IFNULL(MAX(CAST(RIGHT(sh_nomor, 4) AS UNSIGNED)), 0) AS maxNum
       FROM tsetor_hdr
       WHERE sh_cab = ?
         AND sh_nomor LIKE CONCAT(?, '%')`,
      [cabang, prefix],
    );

    const lastNum = parseInt(maxRows[0].maxNum, 10);
    const nextNum = lastNum + 1;
    const sequentialPart = String(nextNum).padStart(4, "0");
    const dpNomor = `${prefix}.${sequentialPart}`;

    // 2. siapkan sh_idrec (supaya mirip Delphi: K06SHyyyymmdd...)
    const idrec = `${cabang}SH${format(new Date(), "yyyyMMddHHmmssSSS")}`;

    // 3. Tentukan jenis
    let jenisNum;
    let finalKeterangan = keterangan || "DP";

    if (jenis === "TUNAI") {
      jenisNum = 0;
    } else if (jenis === "TRANSFER") {
      jenisNum = 1;
    } else if (jenis === "QRIS") {
      jenisNum = 1; // Paksa ke 1 agar muncul di Delphi Finance
      finalKeterangan = `PEMBAYARAN QRIS - ${finalKeterangan}`; // Tambahkan marker di keterangan
    } else {
      jenisNum = 2; // GIRO
    }

    let query, params;

    if (jenis === "TUNAI") {
      query = `
        INSERT INTO tsetor_hdr (
          sh_idrec, sh_nomor, sh_cus_kode, sh_tanggal, sh_jenis, sh_nominal,
          sh_ket, sh_cab, sh_sesi_id, sh_so_nomor, sh_otomatis, user_create, date_create
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'N', ?, NOW()
        )
      `;
      // Jumlah ? = 11.
      params = [
        idrec,
        dpNomor,
        customerKode,
        tanggal,
        jenisNum,
        nominal,
        keterangan || "",
        cabang,
        activeSesiId, // INI BENAR
        soNomor,
        user.kode,
      ];
    } else if (jenis === "TRANSFER" || jenis === "QRIS") {
      query = `
        INSERT INTO tsetor_hdr (
          sh_idrec, sh_nomor, sh_cus_kode, sh_tanggal, sh_jenis, sh_nominal,
          sh_akun, sh_norek, sh_tgltransfer, sh_ket, sh_so_nomor, sh_cab, sh_sesi_id, sh_otomatis, user_create, date_create
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'N', ?, NOW()
        )
      `;
      // [PERBAIKAN] Jumlah tanda tanya (?) saya tambah jadi 14.
      // Sebelumnya ada sh_sesi_id di nama kolom, tapi tanda tanyanya kurang.

      params = [
        idrec,
        dpNomor,
        customerKode,
        tanggal,
        jenisNum,
        nominal,
        bankData?.akun || "",
        bankData?.norek || "",
        bankData?.tglTransfer || tanggal,
        finalKeterangan,
        soNomor,
        cabang,
        activeSesiId, // [SUDAH MASUK]
        user.kode,
      ];
    } else if (jenis === "GIRO") {
      query = `
        INSERT INTO tsetor_hdr (
          sh_idrec, sh_nomor, sh_cus_kode, sh_tanggal, sh_jenis, sh_nominal,
          sh_giro, sh_tglgiro, sh_tempogiro, sh_ket, sh_cab, sh_sesi_id, sh_so_nomor, sh_otomatis, user_create, date_create
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'N', ?, NOW()
        )
      `;
      // [PERBAIKAN] Jumlah tanda tanya (?) saya tambah jadi 14.

      params = [
        idrec,
        dpNomor,
        customerKode,
        tanggal,
        jenisNum,
        nominal,
        giroData?.noGiro || "",
        giroData?.tglGiro || tanggal,
        giroData?.tglJatuhTempo || tanggal,
        keterangan || "",
        cabang,
        activeSesiId, // [SUDAH MASUK]
        soNomor,
        user.kode,
      ];
    } else {
      throw new Error("Jenis DP tidak dikenal.");
    }

    // 4. Simpan HEADER DP (tanpa detail dulu)
    await connection.query(query, params);

    // ❌ TIDAK ADA insert tsetor_dtl di sini.
    // DP baru akan dibuat "terpakai" saat:
    // - Invoice saveData → insert tsetor_dtl (sd_ket = 'DP LINK DARI INV')
    // - Form Setoran manual → insert tsetor_dtl pembayaran invoice

    await connection.commit();

    return {
      success: true,
      message: `Setoran DP ${dpNomor} berhasil disimpan.`,
      newDp: { nomor: dpNomor, jenis, nominal, posting: "BELUM" },
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

/**
 * Rename file bukti ulasan Google Maps (promo wajib review) dari lokasi
 * temp multer ke folder permanen, dinamai sesuai nomor SO — pola sama
 * dengan renameProposalImage di priceProposalFormService.
 */
const renameReviewProofImage = async (tempFilePath, nomor) => {
  return new Promise((resolve, reject) => {
    const fs = require("fs");
    const path = require("path");
    if (!fs.existsSync(tempFilePath)) {
      console.error("Source file does not exist:", tempFilePath);
      return reject(new Error("File sumber tidak ditemukan."));
    }
    const finalFileName = `${nomor}${path.extname(tempFilePath)}`;
    const folderPath = path.join(
      process.cwd(),
      "public",
      "images",
      "review-proof",
    );
    try {
      fs.mkdirSync(folderPath, { recursive: true });
    } catch (mkdirError) {
      console.error("Error creating directory:", mkdirError);
      return reject(new Error("Gagal membuat direktori bukti ulasan."));
    }
    const finalPath = path.join(folderPath, finalFileName);
    fs.rename(tempFilePath, finalPath, (err) => {
      if (err) {
        fs.copyFile(tempFilePath, finalPath, (copyErr) => {
          if (copyErr) {
            console.error("Gagal copy file:", copyErr);
            return reject(
              new Error("Gagal memproses file bukti: " + copyErr.message),
            );
          }
          fs.unlink(tempFilePath, () => {});
          resolve(finalPath);
        });
      } else {
        resolve(finalPath);
      }
    });
  });
};

/**
 * @description Mencari rekening bank yang tersedia untuk cabang tertentu.
 */
const searchRekening = async (filters) => {
  const { cabang, term } = filters;
  const searchTerm = `%${term || ""}%`;
  const query = `
        SELECT 
            rek_kode AS kode,
            rek_nama AS nama,
            rek_rekening AS rekening
        FROM finance.trekening 
        WHERE rek_kaosan LIKE ? 
          AND (rek_kode LIKE ? OR rek_nama LIKE ?)
    `;
  const [rows] = await pool.query(query, [
    `%${cabang}%`,
    searchTerm,
    searchTerm,
  ]);
  return rows;
};

/**
 * Mengubah angka menjadi format teks Rupiah.
 * Contoh: 12345 -> "dua belas ribu tiga ratus empat puluh lima"
 */
function terbilang(n) {
  if (n === null || n === undefined || isNaN(n)) return "Nol";
  n = Math.floor(Math.abs(n));

  const ang = [
    "",
    "satu",
    "dua",
    "tiga",
    "empat",
    "lima",
    "enam",
    "tujuh",
    "delapan",
    "sembilan",
    "sepuluh",
    "sebelas",
  ];

  const terbilangRecursive = (num) => {
    if (num < 12) return ang[num];
    if (num < 20) return terbilangRecursive(num - 10) + " belas";
    if (num < 100)
      return (
        (ang[Math.floor(num / 10)] || "") +
        " puluh " +
        terbilangRecursive(num % 10)
      );
    if (num < 200) return "seratus " + terbilangRecursive(num - 100);
    if (num < 1000)
      return (
        terbilangRecursive(Math.floor(num / 100)) +
        " ratus " +
        terbilangRecursive(num % 100)
      );
    if (num < 2000) return "seribu " + terbilangRecursive(num - 1000);
    if (num < 1000000)
      return (
        terbilangRecursive(Math.floor(num / 1000)) +
        " ribu " +
        terbilangRecursive(num % 1000)
      );
    if (num < 1000000000)
      return (
        terbilangRecursive(Math.floor(num / 1000000)) +
        " juta " +
        terbilangRecursive(n % 1000000)
      );
    // Bisa ditambahkan Miliar, Triliun, dst.
    return "angka terlalu besar";
  };

  return terbilangRecursive(n).replace(/\s+/g, " ").trim();
}

/**
 * Helper untuk membuat huruf pertama menjadi kapital.
 * Contoh: "dua belas ribu" -> "Dua belas ribu"
 */
const capitalize = (s) =>
  s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : "";

/**
 * @description Mengambil semua data yang diperlukan untuk mencetak Cash Receipt (DP).
 */
const getDataForDpPrint = async (nomorSetoran) => {
  const query = `
        SELECT 
            h.sh_nomor, h.sh_tanggal, h.sh_nominal, h.sh_ket, h.sh_jenis,
            IF(h.sh_jenis=0, 'TUNAI', IF(h.sh_jenis=1, 'TRANSFER', 'GIRO')) AS jenis_pembayaran,
            c.cus_nama, c.cus_alamat, c.cus_kota, c.cus_telp,
            h.sh_so_nomor,
            IFNULL(r.rek_nama, '') AS nama_akun, 
            IFNULL(r.rek_rekening, '') AS no_rekening,
            DATE_FORMAT(h.sh_tgltransfer, "%d-%m-%Y") AS tgl_transfer,
            h.user_create,
            -- AMBIL DARI TABEL GUDANG
            g.gdg_inv_nama AS perush_nama,
            g.gdg_inv_alamat AS perush_alamat,
            g.gdg_inv_telp AS perush_telp
        FROM tsetor_hdr h
        LEFT JOIN tcustomer c ON c.cus_kode = h.sh_cus_kode
        LEFT JOIN finance.trekening r ON r.rek_kode = h.sh_akun
        -- JOIN KE GUDANG BERDASARKAN CABANG DOKUMEN
        LEFT JOIN tgudang g ON g.gdg_kode = h.sh_cab
        WHERE h.sh_nomor = ?
    `;
  const [rows] = await pool.query(query, [nomorSetoran]);
  if (rows.length === 0) return null;

  const data = rows[0];

  const nominal = parseFloat(data.sh_nominal);
  if (!isNaN(nominal)) {
    data.terbilang = capitalize(terbilang(nominal)) + " Rupiah";
  } else {
    data.terbilang = "Nominal tidak valid";
  }

  return data;
};

const findByBarcode = async (barcode, gudang) => {
  const query = `
        SELECT
            d.brgd_barcode AS barcode,
            d.brgd_kode AS kode,
            TRIM(CONCAT(h.brg_jeniskaos, " ", h.brg_tipe, " ", h.brg_lengan, " ", h.brg_jeniskain, " ", h.brg_warna)) AS nama,
            d.brgd_ukuran AS ukuran,
            d.brgd_harga AS harga,
            d.brgd_hrg3 AS harga3,
            h.brg_ktgp AS kategori,
            
            IFNULL((
                SELECT SUM(m.mst_stok_in - m.mst_stok_out) 
                FROM tmasterstok m 
                WHERE m.mst_aktif = 'Y' 
                  AND m.mst_cab = ? 
                  AND m.mst_brg_kode = d.brgd_kode 
                  AND m.mst_ukuran = d.brgd_ukuran
            ), 0) AS stok

        FROM tbarangdc_dtl d
        LEFT JOIN tbarangdc h ON h.brg_kode = d.brgd_kode
        WHERE h.brg_aktif = 0 
          AND h.brg_logstok <> 'N'
          AND d.brgd_barcode = ?;
    `;

  // Parameter 'gudang' sekarang digunakan untuk subquery stok
  const [rows] = await pool.query(query, [gudang, barcode]);

  if (rows.length === 0) {
    throw new Error("Barcode tidak ditemukan atau barang tidak aktif.");
  }
  return rows[0];
};

const searchJenisOrder = async (term = "") => {
  const query = `
    SELECT 
      jo_kode AS kode, 
      jo_nama AS nama
    FROM kencanaprint.tjenisorder
    WHERE jo_divisi = 3
      AND (jo_kode LIKE ? OR jo_nama LIKE ?)
    ORDER BY jo_nama
  `;
  const searchTerm = `%${term || ""}%`;
  const [rows] = await pool.query(query, [searchTerm, searchTerm]);
  return rows;
};

const hitungHarga = async ({ jenis, ukuran, titik, items }) => {
  const factor = jenis === "CUSTOM" ? 1.15 : 1; // markup contoh 15% utk custom
  const hasil = items.map((it) => ({
    ...it,
    harga: Math.round((it.harga || 0) * factor + titik * 5000),
    total:
      (it.jumlah || 0) * Math.round((it.harga || 0) * factor + titik * 5000),
  }));
  return hasil;
};

const calculateHargaCustom = async (form) => {
  const totalJumlah = form.detailsUkuran.reduce(
    (a, b) => a + (b.jumlah || 0),
    0,
  );
  const hargaPerCm = 500; // contoh hitungan awal per cm
  let totalHarga = 0;

  for (const titik of form.detailsTitik) {
    const area = (titik.panjang || 0) * (titik.lebar || 0);
    totalHarga += area * hargaPerCm;
  }

  return {
    totalJumlah,
    totalHarga,
  };
};

const deleteDp = async (nomorSetoran) => {
  const connection = await pool.getConnection();
  await connection.beginTransaction();
  try {
    const [terpakai] = await connection.query(
      "SELECT 1 FROM tsetor_dtl WHERE sd_sh_nomor = ? AND IFNULL(sd_inv, '') <> '' LIMIT 1",
      [nomorSetoran],
    );
    if (terpakai.length > 0) {
      throw new Error(
        `DP ${nomorSetoran} sudah terpakai oleh invoice dan tidak bisa dihapus.`,
      );
    }
    await connection.query(
      "UPDATE tsetor_hdr SET sh_so_nomor = '' WHERE sh_nomor = ?",
      [nomorSetoran],
    );
    // 1. Hapus detail setoran jika ada
    await connection.query("DELETE FROM tsetor_dtl WHERE sd_sh_nomor = ?", [
      nomorSetoran,
    ]);

    // 2. Hapus header setoran
    const [result] = await connection.query(
      "DELETE FROM tsetor_hdr WHERE sh_nomor = ? AND sh_otomatis = 'N'",
      [nomorSetoran],
    );

    if (result.affectedRows === 0) {
      throw new Error("DP tidak ditemukan atau tidak bisa dihapus.");
    }

    await connection.commit();
    return { success: true, message: `DP ${nomorSetoran} berhasil dihapus.` };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

/**
 * @description Mengecek apakah semua item Custom di SO sudah di-LHK.
 */
const checkLhkStatus = async (soNomor) => {
  try {
    const query = `
      SELECT 
          (SELECT COUNT(DISTINCT sod_sd_nomor) 
           FROM tso_dtl 
           WHERE sod_so_nomor = ? 
             AND sod_sd_nomor IS NOT NULL 
             AND sod_sd_nomor != '') AS total_dtf,
             
          (SELECT COUNT(DISTINCT lhk.nomor_dtf) 
           FROM (
               -- Ambil dari DB Retail (Lokal) menggunakan kolom 'sodtf'
               SELECT sodtf AS nomor_dtf FROM tdtf
               UNION ALL
               -- Ambil dari DB Pabrik menggunakan kolom 'spk_nomor'
               SELECT spk_nomor AS nomor_dtf FROM kencanaprint.tdtf
               UNION ALL
               -- Mutasi Bordir (GP014 -> GP010) yang qty-nya sudah sama dengan SO DTF
               ${LHK_BORDIR_SQL}
           ) lhk 
           JOIN tso_dtl dd ON lhk.nomor_dtf = dd.sod_sd_nomor 
           WHERE dd.sod_so_nomor = ?) AS total_lhk,
           
          (SELECT COUNT(*) 
           FROM tso_dtl 
           WHERE sod_so_nomor = ? 
             AND sod_custom = 'Y' 
             AND (sod_sd_nomor IS NULL OR sod_sd_nomor = '')) AS unlinked_custom
    `;

    const [rows] = await pool.query(query, [soNomor, soNomor, soNomor]);
    const data = rows[0];

    const totalDtf = Number(data.total_dtf);
    const totalLhk = Number(data.total_lhk);
    const unlinkedCustom = Number(data.unlinked_custom);

    // Jika ada Custom yang belum dibikinkan SO DTF, pasti gagal
    if (unlinkedCustom > 0) {
      return {
        isReady: false,
        reason: "Ada barang Custom yang belum dibuatkan SO DTF.",
      };
    }

    // Jika jumlah SO DTF yang dibuat lebih banyak dari LHK yang beres, pasti gagal
    if (totalDtf > 0 && totalLhk < totalDtf) {
      return {
        isReady: false,
        reason: "Ada SO DTF yang belum diselesaikan (LHK).",
      };
    }

    // Aman, bisa lanjut
    return { isReady: true };
  } catch (error) {
    console.error("checkLhkStatus error:", error);
    throw new Error("Gagal memeriksa status LHK di database.");
  }
};

module.exports = {
  save,
  getSoForEdit,
  getPenawaranDetailsForSo,
  searchAvailablePenawaran,
  getDefaultDiscount,
  searchAvailableSetoran,
  generateNewDpNumber,
  saveNewDp,
  renameReviewProofImage,
  searchRekening,
  getDataForDpPrint,
  findByBarcode,
  searchJenisOrder,
  hitungHarga,
  calculateHargaCustom,
  deleteDp,
  checkLhkStatus,
};
