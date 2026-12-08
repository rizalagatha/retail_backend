const pool = require("../config/database");
const { format } = require("date-fns");
const sharp = require("sharp");
const fs = require("fs");
const path = require("path");

const findById = async (nomor) => {
  const connection = await pool.getConnection();
  try {
    const headerQuery = `
            SELECT 
                sd_nomor as nomor, sd_so_nomor AS soNomor, sd_so_lineid AS soLineIds, sd_tanggal as tanggal, sd_datekerja as tglPengerjaan,
                sd_dateline as datelineCustomer, sd_sal_kode as salesKode, sal_nama as salesNama,
                sd_cus_kode as customerKode, sd_customer as customerNama, cus_alamat as customerAlamat,
                (SELECT IFNULL(CONCAT(y.clh_level, ' - ', v.level_nama), '') 
                 FROM tcustomer_level_history y 
                 LEFT JOIN tcustomer_level v ON v.level_kode=y.clh_level 
                 WHERE y.clh_cus_kode=h.sd_cus_kode 
                 ORDER BY y.clh_tanggal DESC, y.clh_level DESC 
                 LIMIT 1) as customerLevel,
                sd_jo_kode as jenisOrderKode, jo_nama as jenisOrderNama, sd_nama as namaDtf, sd_kain as kain,
                sd_finishing as finishing, sd_desain as desain, sd_workshop as workshopKode,
                pab_nama as workshopNama, 
                sd_ket as keterangan, h.user_create as user,
                sd_trial_ref as refTrial,
                sd_accdp as dpAuthApprover, sd_auth_nomor as dpAuthNomor
            FROM tsodtf_hdr h
            LEFT JOIN kencanaprint.tsales s ON h.sd_sal_kode = s.sal_kode
            LEFT JOIN tcustomer c ON h.sd_cus_kode = c.cus_kode
            LEFT JOIN kencanaprint.tjenisorder jo ON h.sd_jo_kode = jo.jo_kode
            LEFT JOIN kencanaprint.tpabrik p ON h.sd_workshop = p.pab_kode
            WHERE sd_nomor = ?`;

    const [headerRows] = await connection.query(headerQuery, [nomor]);
    if (headerRows.length === 0) return null;

    const header = headerRows[0];

    header.imageUrl = findImageFile(nomor);

    const detailsUkuranQuery = `
    SELECT 
      sdd_nama_barang AS namaBarang,
      sdd_ukuran AS ukuran,
      sdd_jumlah AS jumlah,
      sdd_harga AS harga
    FROM tsodtf_dtl
      WHERE sdd_nomor = ?
      ORDER BY sdd_nourut
    `;
    const [detailsUkuranRows] = await connection.query(detailsUkuranQuery, [
      nomor,
    ]);

    const detailsTitikQuery =
      "SELECT sdd2_ket as keterangan, sdd2_size as sizeCetak, sdd2_warna as warna, sdd2_panjang as panjang, sdd2_lebar as lebar FROM tsodtf_dtl2 WHERE sdd2_nomor = ? ORDER BY sdd2_nourut";
    const [detailsTitikRows] = await connection.query(detailsTitikQuery, [
      nomor,
    ]);

    return {
      header: header,
      detailsUkuran: detailsUkuranRows,
      detailsTitik: detailsTitikRows,
    };
  } finally {
    connection.release();
  }
};

/**
 * @description Membuat nomor SO baru (getmaxnomor versi Delphi).
 * @param {object} connection - Koneksi database yang sedang aktif (dalam transaksi).
 * @param {object} data - Data dari form (diperlukan untuk tanggal dan jenis order).
 * @param {object} user - Objek user dari token (diperlukan untuk kode cabang).
 * @returns {Promise<string>} Nomor SO DTF yang baru. Contoh: K01.SD.2509.0001
 */
const generateNewSoNumber = async (connection, data, user) => {
  const tanggal = new Date(data.header.tanggal);
  const branchCode = user.cabang;
  const orderType = data.header.jenisOrderKode;

  if (!branchCode || !orderType) {
    throw new Error(
      "Kode cabang dan jenis order harus ada untuk membuat nomor SO.",
    );
  }

  const datePrefix = format(tanggal, "yyMM"); // ex: "2511"
  const fullPrefix = `${branchCode}.${orderType}.${datePrefix}.`; // ex: "K01.SD.2511."
  const prefixLike = `${fullPrefix}%`;
  const totalLength = fullPrefix.length + 4; // ex: prefix length + 4 digits

  // Ambil max dari 4 digit paling kanan, hanya pada rows yang cocok prefix dan panjang total
  const query = `
    SELECT IFNULL(MAX(CAST(RIGHT(sd_nomor, 4) AS UNSIGNED)), 0) AS maxNum
    FROM tsodtf_hdr
    WHERE sd_nomor LIKE ?
      AND CHAR_LENGTH(sd_nomor) = ?
    FOR UPDATE;
  `;

  const [rows] = await connection.query(query, [prefixLike, totalLength]);
  const maxNum = rows[0] && rows[0].maxNum ? Number(rows[0].maxNum) : 0;
  const nextNum = maxNum + 1;

  // Jika ingin memaksa 4 digit (0001..9999)
  const sequentialPart = String(nextNum).padStart(4, "0");

  return `${fullPrefix}${sequentialPart}`;
};

const create = async (data, user) => {
  const connection = await pool.getConnection();
  await connection.beginTransaction();
  try {
    // Dapatkan nomor baru
    const newNomor = await generateNewSoNumber(connection, data, user);

    // 2. Generate IDREC Header (Penting untuk sistem legacy/trigger)
    // Format: CAB + 'SD' + Timestamp (yyyyMMddHHmmssSSS)
    const headerIdRec = `${user.cabang}SD${format(
      new Date(),
      "yyyyMMddHHmmssSSS",
    )}`;

    const header = data.header;

    // Insert header
    const headerQuery = `
      INSERT INTO tsodtf_hdr (
        sd_idrec, sd_nomor, sd_tanggal, sd_datekerja, sd_dateline,
        sd_cus_kode, sd_customer, sd_sal_kode, sd_jo_kode,
        sd_so_nomor, sd_so_lineid, sd_nama, sd_kain, sd_finishing,
        sd_desain, sd_workshop, sd_ket, sd_cab, user_create, date_create,
        sd_trial_ref, sd_accdp, sd_auth_nomor
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, ?, ?)
    `;
    await connection.query(headerQuery, [
      headerIdRec,
      newNomor,
      header.tanggal,
      header.tglPengerjaan,
      header.datelineCustomer,
      header.customerKode,
      header.customerNama,
      header.salesKode,
      header.jenisOrderKode,
      header.soNomor,
      Array.isArray(header.soLineIds) && header.soLineIds.length > 0
        ? header.soLineIds.join(",")
        : null,
      header.namaDtf,
      header.kain,
      header.finishing,
      header.desain,
      header.workshopKode,
      header.keterangan,
      user.cabang,
      user.kode,
      header.refTrial || null,
      header.dpAuthApprover || null, // [BARU] sd_accdp
      header.dpAuthNomor || null, // [BARU] sd_auth_nomor
    ]);

    // [BARU] Link balik request otorisasi ke nomor SD final — sama persis
    // pola soFormService.save "SKENARIO 1": saat request otorisasi diajukan
    // (sebelum SO DTF ini punya nomor final), field `transaksi` yang dikirim
    // ke totorisasi masih placeholder ("DRAFT SO DTF"). Setelah dapat nomor
    // asli, update o_transaksi supaya audit trail-nya nunjuk ke dokumen yang benar.
    if (header.dpAuthNomor && header.dpAuthNomor.includes("AUTH")) {
      await connection.query(
        `UPDATE totorisasi SET o_transaksi = ? WHERE o_nomor = ?`,
        [newNomor, header.dpAuthNomor],
      );
    }

    // 4. Insert Detail Ukuran (Tambahkan sdd_idrec)
    // Format IDREC Detail: CAB + 'DT' + Timestamp + Index (agar unik per baris)
    const timestamp = format(new Date(), "yyyyMMddHHmmssSSS");

    // Insert detail ukuran
    for (const [index, detail] of data.detailsUkuran.entries()) {
      const detailIdRec = `${user.cabang}DT${timestamp}${index}`;
      await connection.query(
        `INSERT INTO tsodtf_dtl 
          (sdd_idrec, sdd_nomor, sdd_ukuran, sdd_jumlah, sdd_harga, sdd_nourut, sdd_nama_barang)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          detailIdRec,
          newNomor,
          detail.ukuran,
          detail.jumlah ?? 0,
          detail.harga ?? 0,
          index + 1,
          detail.namaBarang,
        ],
      );
    }

    // Insert detail titik
    for (const [index, detail] of data.detailsTitik.entries()) {
      const detailTitikIdRec = `${user.cabang}DT2${timestamp}${index}`;
      await connection.query(
        `INSERT INTO tsodtf_dtl2
      (sdd2_idrec, sdd2_nomor, sdd2_ket, sdd2_size, sdd2_warna, sdd2_panjang, sdd2_lebar, sdd2_nourut)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          detailTitikIdRec,
          newNomor,
          detail.keterangan,
          detail.sizeCetak,
          detail.warna || null,
          detail.panjang,
          detail.lebar,
          index + 1,
        ],
      );
    }

    // [FIX] Target baris SPESIFIK via sod_idrec, bukan blast semua custom di SO ini.
    // Fallback ke perilaku lama (semua custom) HANYA kalau soLineId kosong — jaga
    // kompatibilitas untuk alur lama/refSo tanpa lineId.
    if (header.soNomor) {
      await connection.query(
        `UPDATE tso_hdr SET so_dipakai_dtf = 'Y' WHERE so_nomor = ?`,
        [header.soNomor],
      );

      // [FIX] soLineIds sekarang array — bisa berisi banyak baris (1 per ukuran)
      const lineIds = Array.isArray(header.soLineIds)
        ? header.soLineIds.filter(Boolean)
        : [];

      if (lineIds.length > 0) {
        // Link SEMUA baris custom yang sudah ada — TIDAK menimpa sod_jumlah/sod_custom_data
        // (data per-ukuran di tiap baris sudah benar sejak "Input Jenis Order"), cukup
        // update kode (jadi nomor SD, bukan literal 'CUSTOM') + sod_sd_nomor.
        const placeholders = lineIds.map(() => "?").join(",");
        await connection.query(
          `UPDATE tso_dtl 
       SET sod_kode = ?, sod_sd_nomor = ?
       WHERE sod_idrec IN (${placeholders}) AND sod_so_nomor = ? AND sod_custom = 'Y'`,
          [newNomor, newNomor, ...lineIds, header.soNomor],
        );
      } else {
        // Tidak ada baris custom sama sekali — tambah baris baru (kasus SO isinya barang reguler polos)
        const [maxRow] = await connection.query(
          `SELECT IFNULL(MAX(sod_nourut), 0) AS maxNourut FROM tso_dtl WHERE sod_so_nomor = ?`,
          [header.soNomor],
        );
        let nourut = maxRow[0].maxNourut;
        const soDtlTimestamp = format(new Date(), "yyyyMMddHHmmssSSS");
        const cabangSo = header.soNomor.substring(0, 3);

        for (const [idx, detail] of data.detailsUkuran.entries()) {
          nourut += 1;
          const sodIdrec = `${cabangSo}SOD${soDtlTimestamp}${idx}`;
          const customDataJson = JSON.stringify({
            ukuranKaos: [
              {
                ukuran: detail.ukuran,
                jumlah: detail.jumlah,
                harga: detail.harga,
              },
            ],
            titikCetak: data.detailsTitik.map((t) => ({
              keterangan: t.keterangan,
              sizeCetak: t.sizeCetak,
              panjang: t.panjang,
              lebar: t.lebar,
            })),
            sourceItems: [],
          });

          await connection.query(
            `INSERT INTO tso_dtl
          (sod_idrec, sod_so_nomor, sod_kode, sod_ukuran, sod_jumlah, sod_harga, sod_disc, sod_diskon, sod_nourut, sod_custom, sod_custom_nama, sod_custom_data, sod_sd_nomor, sod_scanned, sod_is_free_gift)
         VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, 'Y', ?, ?, ?, 0, 'N')`,
            // [FIX] sod_kode = newNomor (nomor SD), bukan literal 'CUSTOM'
            [
              sodIdrec,
              header.soNomor,
              newNomor,
              detail.ukuran,
              detail.jumlah,
              detail.harga,
              nourut,
              header.namaDtf,
              customDataJson,
              newNomor,
            ],
          );
        }
      }
    }

    await connection.commit();

    // Ambil data lengkap
    const [createdHeader] = await connection.query(
      `SELECT *, sales.sal_nama, j.jo_nama, p.pab_nama
       FROM tsodtf_hdr h
       LEFT JOIN kencanaprint.tsales sales ON h.sd_sal_kode = sales.sal_kode
       LEFT JOIN kencanaprint.tjenisorder j ON h.sd_jo_kode = j.jo_kode
       LEFT JOIN kencanaprint.tpabrik p ON h.sd_workshop = p.pab_kode
       WHERE sd_nomor = ?`,
      [newNomor],
    );

    return {
      message: `Data berhasil disimpan dengan nomor: ${newNomor}`,
      header: createdHeader[0],
    };
  } catch (error) {
    await connection.rollback();
    console.error("Error in create SO DTF service:", error);
    throw new Error("Gagal menyimpan data SO DTF baru.");
  } finally {
    connection.release();
  }
};

const update = async (nomor, data, user) => {
  const connection = await pool.getConnection();
  await connection.beginTransaction();

  try {
    const header = data.header;
    const userKode = user ? user.kode : null;
    const timestamp = format(new Date(), "yyyyMMddHHmmssSSS");

    // 1️⃣ Ambil data lama untuk pengecekan Jenis Order & referensi SO
    const [existingRows] = await connection.query(
      "SELECT sd_jo_kode, sd_so_nomor, sd_so_lineid FROM tsodtf_hdr WHERE sd_nomor = ?",
      [nomor],
    );

    if (existingRows.length === 0)
      throw new Error("Data SO DTF tidak ditemukan.");

    const oldJoKode = existingRows[0].sd_jo_kode;
    const oldSo = existingRows[0].sd_so_nomor;
    const oldSoLineIds = (existingRows[0].sd_so_lineid || "")
      .split(",")
      .filter(Boolean);
    const newSo = header.soNomor || null;
    const newSoLineIds = Array.isArray(header.soLineIds)
      ? header.soLineIds.filter(Boolean)
      : [];

    // 2️⃣ Tentukan Nomor Final (Generate baru jika Jenis Order berubah)
    let finalNomor = nomor;
    const isOrderTypeChanged = oldJoKode !== header.jenisOrderKode;

    if (isOrderTypeChanged) {
      // Panggil fungsi generator nomor yang sudah ada
      finalNomor = await generateNewSoNumber(connection, data, user);
    }

    // 3️⃣ Update HEADER (Termasuk update sd_nomor jika berubah)
    const headerQuery = `
      UPDATE tsodtf_hdr SET 
        sd_nomor = ?, 
        sd_tanggal = ?, sd_datekerja = ?, sd_dateline = ?, sd_cus_kode = ?, sd_customer = ?, 
        sd_sal_kode = ?, sd_jo_kode = ?, sd_so_nomor = ?, sd_so_lineid = ?, sd_nama = ?, sd_kain = ?,
        sd_finishing = ?, sd_desain = ?, sd_workshop = ?, sd_ket = ?, 
        user_modified = ?, date_modified = NOW(),
        sd_trial_ref = ?, sd_accdp = ?, sd_auth_nomor = ?
      WHERE sd_nomor = ?
    `;

    await connection.query(headerQuery, [
      finalNomor,
      header.tanggal,
      header.tglPengerjaan,
      header.datelineCustomer,
      header.customerKode,
      header.customerNama,
      header.salesKode,
      header.jenisOrderKode,
      newSo,
      newSoLineIds.length > 0 ? newSoLineIds.join(",") : null,
      header.namaDtf,
      header.kain,
      header.finishing,
      header.desain,
      header.workshopKode,
      header.keterangan,
      userKode,
      header.refTrial || null,
      header.dpAuthApprover || null, // [BARU]
      header.dpAuthNomor || null, // [BARU]
      nomor,
    ]);

    // [BARU] Sama seperti create — link balik ke totorisasi kalau otorisasi
    // baru diajukan di sesi edit ini (dpAuthNomor masih format AUTH placeholder)
    if (header.dpAuthNomor && header.dpAuthNomor.includes("AUTH")) {
      await connection.query(
        `UPDATE totorisasi SET o_transaksi = ? WHERE o_nomor = ?`,
        [finalNomor, header.dpAuthNomor],
      );
    }

    // 4️⃣ Kelola DETAIL (Hapus pakai nomor LAMA, Insert pakai nomor BARU)
    // Hapus detail lama
    await connection.query("DELETE FROM tsodtf_dtl WHERE sdd_nomor = ?", [
      nomor,
    ]);
    await connection.query("DELETE FROM tsodtf_dtl2 WHERE sdd2_nomor = ?", [
      nomor,
    ]);

    // Insert Ukuran Baru
    const detailsUkuran = Array.isArray(data.detailsUkuran)
      ? data.detailsUkuran
      : [];
    for (const [i, det] of detailsUkuran.entries()) {
      const detailIdRec = `${user.cabang}DT${timestamp}${i}`;
      await connection.query(
        `INSERT INTO tsodtf_dtl (sdd_idrec, sdd_nomor, sdd_ukuran, sdd_jumlah, sdd_harga, sdd_nourut, sdd_nama_barang)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          detailIdRec,
          finalNomor,
          det.ukuran || "",
          det.jumlah ?? 0,
          det.harga ?? 0,
          i + 1,
          det.namaBarang || "",
        ],
      );
    }

    // Insert Titik Baru
    const detailsTitik = Array.isArray(data.detailsTitik)
      ? data.detailsTitik
      : [];
    for (const [i, det] of detailsTitik.entries()) {
      const detailTitikIdRec = `${user.cabang}DT2${timestamp}${i}`;
      await connection.query(
        `INSERT INTO tsodtf_dtl2 (sdd2_idrec, sdd2_nomor, sdd2_ket, sdd2_size, sdd2_warna, sdd2_panjang, sdd2_lebar, sdd2_nourut)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          detailTitikIdRec,
          finalNomor,
          det.keterangan || "",
          det.sizeCetak || "",
          det.warna || null,
          det.panjang ?? 0,
          det.lebar ?? 0,
          i + 1,
        ],
      );
    }

    // 5️⃣ Update Flag & Relasi SO Utama (Logic SO Lama vs Baru)
    // Jika ganti referensi SO atau ganti nomor SO DTF-nya
    // 5️⃣ Update Flag & Relasi SO Utama (Logic SO Lama vs Baru, presisi per baris)
    if (oldSo && (oldSo !== newSo || isOrderTypeChanged)) {
      const [sudahDiinvoice] = await connection.query(
        `SELECT d.invd_inv_nomor
           FROM tinv_dtl d
           JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
          WHERE h.inv_sts_pro = 0 AND h.inv_nomor_so = ? AND d.invd_sd_nomor = ?
          LIMIT 1`,
        [oldSo, nomor],
      );
      if (sudahDiinvoice.length > 0) {
        throw new Error(
          `SO DTF ${finalNomor} sudah ditagih di invoice ${sudahDiinvoice[0].invd_inv_nomor}. Tidak bisa dipindah atau dilepas dari SO ${oldSo}.`,
        );
      }
      await connection.query(
        "UPDATE tso_hdr SET so_dipakai_dtf = 'N' WHERE so_nomor = ?",
        [oldSo],
      );

      if (oldSoLineIds.length > 0) {
        const ph = oldSoLineIds.map(() => "?").join(",");
        await connection.query(
          `UPDATE tso_dtl SET sod_kode = 'CUSTOM', sod_sd_nomor = '' 
           WHERE sod_idrec IN (${ph}) AND sod_so_nomor = ? AND sod_custom = 'Y'`,
          [...oldSoLineIds, oldSo],
        );
      } else {
        await connection.query(
          "UPDATE tso_dtl SET sod_sd_nomor = '' WHERE sod_so_nomor = ? AND sod_custom = 'Y'",
          [oldSo],
        );
      }
    }

    if (newSo) {
      if (newSoLineIds.length > 0) {
        const ph = newSoLineIds.map(() => "?").join(",");
        await connection.query(
          `UPDATE tso_dtl SET sod_kode = ?, sod_sd_nomor = ? 
       WHERE sod_idrec IN (${ph}) AND sod_so_nomor = ? AND sod_custom = 'Y'`,
          [finalNomor, finalNomor, ...newSoLineIds, newSo],
        );
      } else {
        await connection.query(
          `UPDATE tso_dtl SET sod_kode = ?, sod_sd_nomor = ? 
            WHERE sod_so_nomor = ? AND sod_custom = 'Y'
              AND (IFNULL(sod_sd_nomor, '') = '' OR sod_sd_nomor = ?)`,
          [finalNomor, finalNomor, newSo, finalNomor],
        );
      }
      await connection.query(
        "UPDATE tso_hdr SET so_dipakai_dtf = 'Y' WHERE so_nomor = ?",
        [newSo],
      );
    }

    // 6️⃣ Logic Rename File Gambar jika nomor berubah
    if (isOrderTypeChanged) {
      try {
        const cabang = finalNomor.substring(0, 3);
        const folderPath = path.join(process.cwd(), "public", "images", cabang);
        const oldFile = path.join(folderPath, `${nomor}.jpg`);
        const newFile = path.join(folderPath, `${finalNomor}.jpg`);

        if (fs.existsSync(oldFile)) {
          fs.renameSync(oldFile, newFile);
        }
      } catch (imgErr) {
        console.error("Gagal rename gambar SO DTF:", imgErr.message);
        // Jangan throw error agar transaksi DB tetap sukses walau rename file gagal
      }
    }

    await connection.commit();

    // 7️⃣ Return Data Terbaru menggunakan finalNomor
    return await findById(finalNomor);
  } catch (err) {
    await connection.rollback();
    console.error("ERROR UPDATE SO DTF:", err);
    throw new Error("Gagal menyimpan perubahan: " + err.message);
  } finally {
    connection.release();
  }
};

const searchSales = async (term, page, itemsPerPage) => {
  const searchTerm = `%${term || ""}%`;
  const offset = (page - 1) * itemsPerPage;

  // Query untuk mengambil data dengan limit dan offset
  const dataQuery = `
        SELECT 
            sal_kode AS kode, 
            sal_nama AS nama, 
            sal_alamat AS alamat 
        FROM kencanaprint.tsales
        WHERE sal_aktif = 'Y' 
          AND (sal_kode LIKE ? OR sal_nama LIKE ?)
        ORDER BY sal_nama
        LIMIT ? OFFSET ?
    `;

  // Query untuk menghitung total hasil pencarian
  const countQuery = `
        SELECT COUNT(*) as total
        FROM kencanaprint.tsales
        WHERE sal_aktif = 'Y'
          AND (sal_kode LIKE ? OR sal_nama LIKE ?)
    `;

  const [items] = await pool.query(dataQuery, [
    searchTerm,
    searchTerm,
    itemsPerPage,
    offset,
  ]);
  const [totalRows] = await pool.query(countQuery, [searchTerm, searchTerm]);

  // Kembalikan data dalam format yang diharapkan frontend
  return {
    items: items,
    total: totalRows[0].total,
  };
};

const searchJenisOrder = async (term) => {
  // Query ini meniru logika dari Delphi Anda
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

// service/soDtfFormService.js (revisi)
const searchJenisKain = async (term, page = 1, itemsPerPage = 10) => {
  // pastikan angka valid
  const pageNum = Number.isFinite(Number(page)) ? parseInt(page, 10) : 1;
  let limit = Number.isFinite(Number(itemsPerPage))
    ? parseInt(itemsPerPage, 10)
    : 10;

  // jika limit <= 0 atau = -1 => artinya "no limit"
  const noLimit = limit <= 0;

  // pastikan page minimal 1
  const safePage = Math.max(1, pageNum);

  // jika noLimit offset 0 (bukan digunakan)
  const offset = noLimit ? 0 : (safePage - 1) * limit;

  const searchTerm = `%${term || ""}%`;

  // WHERE clause
  const whereClause = `WHERE JenisKain LIKE ?`;

  // hitung total (tetap hitung semua matching rows)
  const countQuery = `SELECT COUNT(*) as total FROM tjeniskain ${whereClause}`;
  const [countRows] = await pool.query(countQuery, [searchTerm]);

  // bangun query data: kalau noLimit, jangan tambahkan LIMIT/OFFSET
  let dataQuery = `
    SELECT 
      JenisKain AS nama,
      Kode
    FROM tjeniskain
    ${whereClause}
    ORDER BY JenisKain
  `;

  let items;
  if (noLimit) {
    // ambil semua
    const [rows] = await pool.query(dataQuery, [searchTerm]);
    items = rows;
  } else {
    dataQuery += ` LIMIT ? OFFSET ?`;
    const [rows] = await pool.query(dataQuery, [searchTerm, limit, offset]);
    items = rows;
  }

  return { items, total: countRows[0].total };
};

const searchWorkshop = async (term) => {
  // Query ini meniru logika dari Delphi Anda
  const query = `
        SELECT 
            pab_kode AS kode, 
            pab_nama AS nama 
        FROM kencanaprint.tpabrik
        WHERE pab_kode <> 'P03'
          AND (pab_kode LIKE ? OR pab_nama LIKE ?)
        ORDER BY pab_nama
    `;
  const searchTerm = `%${term || ""}%`;
  const [rows] = await pool.query(query, [searchTerm, searchTerm]);
  return rows;
};

const getSisaKuota = async (cabang, tanggalKerja) => {
  // Query ini dipecah menjadi 3 sub-query yang lebih sederhana dan standar
  const query = `
        SELECT 
            (SELECT IFNULL(dq_kuota, 0) FROM tdtf_kuota WHERE dq_cab = ?) AS dq_kuota,

            (SELECT IFNULL(SUM(d.sdd_jumlah), 0) 
             FROM tsodtf_hdr h 
             LEFT JOIN tsodtf_dtl d ON d.sdd_nomor = h.sd_nomor 
             WHERE h.sd_jo_kode = 'SD' AND h.sd_cab = ? AND h.sd_datekerja = ?) AS jumlah,

            (SELECT IFNULL(COUNT(*), 0) 
             FROM tsodtf_hdr j 
             LEFT JOIN tsodtf_dtl2 i ON i.sdd2_nomor = j.sd_nomor 
             WHERE j.sd_jo_kode = 'SD' AND j.sd_cab = ? AND j.sd_datekerja = ?) AS titik
    `;

  // Parameter tetap sama, berjumlah 5
  const params = [cabang, cabang, tanggalKerja, cabang, tanggalKerja];
  const [rows] = await pool.query(query, params);

  if (rows.length > 0) {
    const { dq_kuota, jumlah, titik } = rows[0];
    // Kalkulasi akhir dilakukan di sini, lebih aman dan mudah dibaca
    const sisa = dq_kuota - jumlah * titik;
    return sisa;
  }

  return 0;
};

/**
 * @description Memproses gambar SO DTF: Konversi ke JPG, me-rename, dan memindahkan ke folder cabang.
 * @param {string} tempFilePath - Path file sementara dari multer.
 * @param {string} nomorSo - Nomor SO DTF final.
 * @returns {Promise<string>} Path final dari file yang sudah diproses (.jpg).
 */
const processSoDtfImage = async (tempFilePath, nomorSo) => {
  // 1. Pastikan file sumber ada
  if (!fs.existsSync(tempFilePath)) {
    throw new Error("File sumber sementara tidak ditemukan.");
  }

  // 2. Siapkan direktori & nama file (Paksa ekstensi .jpg)
  const cabang = nomorSo.substring(0, 3);
  const finalFileName = `${nomorSo}.jpg`; // Pasti .jpg

  // Path disimpan di public/images/cabang [cite: 2025-09-09]
  const branchFolderPath = path.join(process.cwd(), "public", "images", cabang);

  // 3. Buat folder cabang jika belum ada
  if (!fs.existsSync(branchFolderPath)) {
    fs.mkdirSync(branchFolderPath, { recursive: true });
  }

  const finalPath = path.join(branchFolderPath, finalFileName);

  try {
    // 4. PROSES KONVERSI: Gunakan Sharp untuk mengubah format ke JPG
    // .flatten() digunakan untuk memberi background putih jika asal file PNG transparan
    await sharp(tempFilePath)
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .toFormat("jpeg")
      .jpeg({ quality: 90 }) // Kualitas tinggi namun tetap efisien
      .toFile(finalPath);

    // 5. CLEANUP: Hapus file sementara (temp) dari multer
    if (fs.existsSync(tempFilePath)) {
      fs.unlinkSync(tempFilePath);
    }

    return finalPath;
  } catch (error) {
    // Jika gagal konversi, pastikan temp file tetap dihapus agar tidak menumpuk
    if (fs.existsSync(tempFilePath)) {
      fs.unlinkSync(tempFilePath);
    }
    console.error("Gagal memproses/konversi gambar ke JPG:", error);
    throw new Error("Gagal memproses gambar ke format JPG.");
  }
};

/**
 * @description Mengambil daftar master ukuran kaos dari database.
 * @returns {Promise<string[]>} Array berisi nama-nama ukuran.
 */
const getUkuranKaosList = async () => {
  // Query ini meniru logika dari Delphi
  const query = `
        SELECT Ukuran 
        FROM tUkuran 
        WHERE kategori = "" 
        ORDER BY kode
    `;
  const [rows] = await pool.query(query);
  // Ubah array of objects [{Ukuran: 'S'}] menjadi array of strings ['S']
  return rows.map((row) => row.Ukuran);
};

const getUkuranSodtfDetail = async (jenisOrder, ukuran) => {
  const query = `
        SELECT us_panjang AS panjang, us_lebar AS lebar 
        FROM tukuran_sodtf 
        WHERE us_jenis = ? AND us_ukuran = ?
    `;
  const [rows] = await pool.query(query, [jenisOrder, ukuran]);
  return rows.length > 0 ? rows[0] : null;
};

/**
 * @description Menghitung total harga DTG berdasarkan detail titik cetak dan total jumlah kaos.
 * @param {Array} detailsTitik - Array objek dari grid detail titik cetak.
 * @param {number} totalJumlahKaos - Total kuantitas kaos.
 * @returns {Promise<number>} Total harga DTG.
 */
const calculateDtgPrice = async (detailsTitik, totalJumlahKaos, namaBarang) => {
  let totalHarga = 0;

  // Deteksi warna kaos: Jika ada kata "PUTIH", berarti kaos terang.
  const isKaosPutih = namaBarang && namaBarang.toUpperCase().includes("PUTIH");

  // Ambil semua master harga DTG dari database
  const query = `
        SELECT us_ukuran, us_panjang, us_lebar, us_qty, us_promo, us_harga 
        FROM tukuran_sodtf 
        WHERE us_jenis = 'TG'
    `;
  const [rules] = await pool.query(query);

  for (const titik of detailsTitik) {
    let matchedRule = null;

    // 1. Jika user pilih ukuran baku (A3, A4, dll), pakai harga itu langsung
    if (titik.sizeCetak && titik.sizeCetak.toUpperCase() !== "CUSTOM") {
      matchedRule = rules.find((r) => r.us_ukuran === titik.sizeCetak);
    }
    // 2. Jika user pilih CUSTOM (ada input P dan L)
    else if (titik.panjang && titik.lebar) {
      const inputArea = parseFloat(titik.panjang) * parseFloat(titik.lebar);

      // --- FILTER BERDASARKAN WARNA KAOS ---
      let filteredRules = rules;
      if (isKaosPutih) {
        // Cari ukuran yang namanya ada kata TERANG atau PUTIH
        const rulesPutih = rules.filter(
          (r) =>
            r.us_ukuran.toUpperCase().includes("TERANG") ||
            r.us_ukuran.toUpperCase().includes("PUTIH"),
        );
        if (rulesPutih.length > 0) filteredRules = rulesPutih;
      } else {
        // Cari ukuran yang namanya ada kata GELAP atau WARNA
        const rulesWarna = rules.filter(
          (r) =>
            r.us_ukuran.toUpperCase().includes("GELAP") ||
            r.us_ukuran.toUpperCase().includes("WARNA"),
        );
        if (rulesWarna.length > 0) filteredRules = rulesWarna;
      }

      // --- CARI LUASAN TERDEKAT ---
      // Hitung luas (P x L) semua master harga, lalu urutkan dari yang terkecil ke terbesar
      const rulesWithArea = filteredRules
        .filter((r) => r.us_panjang && r.us_lebar)
        .map((r) => ({
          ...r,
          area: parseFloat(r.us_panjang) * parseFloat(r.us_lebar),
        }))
        .sort((a, b) => a.area - b.area);

      // Cari luasan master yang PERTAMA KALI mampu menampung luasan input user
      matchedRule = rulesWithArea.find((r) => r.area >= inputArea);

      // Jika input user SANGAT BESAR (melebihi ukuran maksimal di DB),
      // kita patok pakai harga ukuran yang paling besar.
      if (!matchedRule && rulesWithArea.length > 0) {
        matchedRule = rulesWithArea[rulesWithArea.length - 1];
      }
    }

    // --- TERAPKAN HARGA (Grosir vs Reguler) ---
    if (matchedRule) {
      if (totalJumlahKaos >= matchedRule.us_qty) {
        totalHarga += matchedRule.us_promo; // Harga promo/grosir
      } else {
        totalHarga += matchedRule.us_harga; // Harga reguler
      }
    }
  }

  return totalHarga;
};

const getSizeCetakList = async (jenisOrder) => {
  const query = `
        SELECT us_ukuran AS nama 
        FROM tukuran_sodtf 
        WHERE us_jenis = ? 
        ORDER BY us_ukuran
    `;
  const [rows] = await pool.query(query, [jenisOrder]);
  let results = rows.map((row) => row.nama);

  if (jenisOrder === "SD" || jenisOrder === "DP") {
    results.unshift("");
  }
  return results;
};

/**
 * @description Mengambil semua data yang diperlukan untuk mencetak satu SO DTF.
 * @param {string} nomor - Nomor SO DTF.
 * @returns {Promise<object|null>} Objek berisi semua data untuk dicetak.
 */
const getDataForPrint = async (nomor) => {
  // Query header SO-DTF
  const query = `
    SELECT 
        h.*, 
        g.pab_nama AS gdg_nama,
        o.jo_nama,
        s.sal_nama AS salesNama,
        DATE_FORMAT(h.date_create, "%d-%m-%Y %T") AS created,
        DATE_FORMAT(h.sd_dateline, "%Y-%m-%d") AS dateline,

        (SELECT CAST(GROUP_CONCAT(
          CONCAT(sdd2_nourut, ". ", sdd2_ket, 
            IF(sdd2_warna IS NOT NULL AND sdd2_warna <> '', CONCAT(" (", sdd2_warna, ")"), ""),
            ": P=", sdd2_panjang, "cm L=", sdd2_lebar, "cm")
          SEPARATOR '\\n') AS CHAR)
        FROM tsodtf_dtl2 
        WHERE sdd2_nomor = h.sd_nomor) AS titik,

        (SELECT SUM(sdd_jumlah) 
         FROM tsodtf_dtl WHERE sdd_nomor = h.sd_nomor) AS jumlah,

        (SELECT CAST(GROUP_CONCAT(CONCAT(sdd_ukuran, "=", sdd_jumlah) SEPARATOR ", ") AS CHAR)
         FROM tsodtf_dtl WHERE sdd_nomor = h.sd_nomor) AS ukuran

    FROM tsodtf_hdr h
    LEFT JOIN kencanaprint.tpabrik g ON g.pab_kode = h.sd_workshop
    LEFT JOIN kencanaprint.tjenisorder o ON h.sd_jo_kode = o.jo_kode
    LEFT JOIN kencanaprint.tsales s ON s.sal_kode = h.sd_sal_kode
    WHERE h.sd_nomor = ?
  `;

  const [rows] = await pool.query(query, [nomor]);
  if (!rows.length) return null;
  const data = rows[0];

  // --- DETAIL BARANG DARI DTF ---
  const detailQuery = `
    SELECT sdd_nama_barang AS nama, sdd_ukuran AS ukuran, sdd_jumlah AS jumlah
    FROM tsodtf_dtl
    WHERE sdd_nomor = ?
    ORDER BY sdd_nourut
  `;

  const [detailRows] = await pool.query(detailQuery, [nomor]);

  data.detailBarang = detailRows.map((r) => ({
    nama: r.nama,
    ukuran: `${r.ukuran}=${r.jumlah}`,
  }));

  // Image
  data.imageUrl = findImageFile(nomor);

  return data;
};

const findImageFile = (nomor) => {
  const cabang = nomor.substring(0, 3);
  const directoryPath = path.join(process.cwd(), "public", "images", cabang);

  if (!fs.existsSync(directoryPath)) {
    return null;
  }

  const files = fs.readdirSync(directoryPath);

  // Cari file yang namanya dimulai dengan nomor SO + titik
  const fileName = files.find((file) => file.startsWith(nomor + "."));

  if (fileName) {
    const imageUrl = `/images/${cabang}/${fileName}`;
    return imageUrl;
  }

  return null;
};

/**
 * Syarat SO boleh dipilih di SO DTF (dipakai query data DAN hitung total, jaga tetap satu):
 * 1. belum punya invoice aktif, ATAU
 * 2. masih punya baris custom yang belum terhubung ke SD, ATAU
 * 3. invoice masih parsial (qty yang sudah ditagih < qty SO)
 */
const SO_BOLEH_DIPAKAI_DTF_SQL = `
  (
    NOT EXISTS (
      SELECT 1 FROM tinv_hdr iv
      WHERE iv.inv_nomor_so = h.so_nomor AND iv.inv_sts_pro = 0
    )
    OR EXISTS (
      SELECT 1 FROM tso_dtl dk
      WHERE dk.sod_so_nomor = h.so_nomor AND dk.sod_custom = 'Y'
        AND IFNULL(dk.sod_sd_nomor, '') = ''
    )
    OR IFNULL((
      SELECT SUM(di.invd_jumlah)
      FROM tinv_hdr hi
      JOIN tinv_dtl di ON di.invd_inv_nomor = hi.inv_nomor
      WHERE hi.inv_sts_pro = 0 AND hi.inv_nomor_so = h.so_nomor
    ), 0) < IFNULL((
      SELECT SUM(ds.sod_jumlah) FROM tso_dtl ds WHERE ds.sod_so_nomor = h.so_nomor
    ), 0)
  )
`;

/**
 * Lookup daftar SO untuk dipilih di halaman SO DTF.
 */
const searchSoForDtf = async (term, cabang, page, itemsPerPage) => {
  const offset = (page - 1) * itemsPerPage;
  const searchTerm = `%${term || ""}%`;

  const dataQuery = `
    SELECT 
      h.so_nomor AS Nomor,
      h.so_tanggal AS Tanggal,
      c.cus_nama AS Customer,
      c.cus_alamat AS Alamat,
      c.cus_kota AS Kota,

      IFNULL(SUM(s.sh_nominal), 0) AS totalBayar,

      (
        SELECT SUM(d.sod_jumlah * (d.sod_harga - d.sod_diskon))
        FROM tso_dtl d
        WHERE d.sod_so_nomor = h.so_nomor
      ) AS totalSo

    FROM tso_hdr h
    LEFT JOIN tcustomer c ON c.cus_kode = h.so_cus_kode
    LEFT JOIN tsetor_hdr s ON s.sh_so_nomor = h.so_nomor

    WHERE h.so_cab = ?
      AND (h.so_nomor LIKE ? OR c.cus_nama LIKE ?)
      AND ${SO_BOLEH_DIPAKAI_DTF_SQL}

    GROUP BY h.so_nomor
    ORDER BY h.so_tanggal DESC
    LIMIT ? OFFSET ?
  `;

  const countQuery = `
    SELECT COUNT(*) AS total
    FROM (
      SELECT h.so_nomor
      FROM tso_hdr h
      LEFT JOIN tcustomer c ON c.cus_kode = h.so_cus_kode
      LEFT JOIN tsetor_hdr s ON s.sh_so_nomor = h.so_nomor
      WHERE h.so_cab = ?
        AND (h.so_nomor LIKE ? OR c.cus_nama LIKE ?)
        AND ${SO_BOLEH_DIPAKAI_DTF_SQL}
      GROUP BY h.so_nomor
    ) x
  `;

  const [rows] = await pool.query(dataQuery, [
    cabang,
    searchTerm,
    searchTerm,
    itemsPerPage,
    offset,
  ]);
  const [[count]] = await pool.query(countQuery, [
    cabang,
    searchTerm,
    searchTerm,
  ]);

  return { items: rows, total: count.total };
};

/**
 * Ambil detail lengkap 1 SO (header + item + DP), termasuk order custom JSON.
 */
const getSoDetailForDtf = async (nomor) => {
  // === HEADER ===
  const headerQuery = `
    SELECT 
      h.so_nomor AS nomor,
      h.so_tanggal AS tanggal,
      h.so_pen_nomor AS penawaran,
      h.so_ket AS keterangan,
      h.so_sc AS salesCounter,
      h.so_cus_kode AS customerKode,
      c.cus_nama AS customerNama,
      c.cus_alamat AS customerAlamat,
      c.cus_kota AS customerKota,
      c.cus_telp AS customerTelp,
      h.so_cus_level AS levelKode,
      l.level_nama AS levelNama,
      h.so_top AS top,
      h.so_ppn AS ppnPersen,
      h.so_aktif AS statusSo,
      h.so_jenisorder AS jenisOrderKode,
      jo.jo_nama AS jenisOrderNama,
      h.so_namadtf AS namaDtf,

      -- [BARU] Netto = subtotal item dikurangi diskon faktur (basis hitung minimal DP)
      (SELECT ROUND(
          SUM(dd.sod_jumlah * (dd.sod_harga - dd.sod_diskon)) - h.so_disc
      )
      FROM tso_dtl dd 
      WHERE dd.sod_so_nomor = h.so_nomor) AS soNetto,

      -- [BARU] Total DP yang sudah masuk untuk SO ini
      IFNULL((
        SELECT SUM(sh.sh_nominal) 
        FROM tsetor_hdr sh 
        WHERE sh.sh_so_nomor = h.so_nomor AND sh.sh_otomatis = 'N'
      ), 0) AS soDp,

      -- [BARU] Apakah SO ini SUDAH punya baris custom order / SO DTF (menentukan 50% vs 30%)
      (SELECT IF(EXISTS(
          SELECT 1 FROM tso_dtl dd2
          WHERE dd2.sod_so_nomor = h.so_nomor
            AND (dd2.sod_custom = 'Y' OR (dd2.sod_sd_nomor IS NOT NULL AND dd2.sod_sd_nomor <> ''))
      ), 1, 0)) AS soHasCustomOrDtf

    FROM tso_hdr h
    LEFT JOIN tcustomer c ON c.cus_kode = h.so_cus_kode
    LEFT JOIN tcustomer_level l ON l.level_kode = h.so_cus_level
    LEFT JOIN kencanaprint.tjenisorder jo ON jo.jo_kode = h.so_jenisorder
    WHERE h.so_nomor = ?
  `;
  const [headerRows] = await pool.query(headerQuery, [nomor]);
  if (headerRows.length === 0) return null;
  const header = headerRows[0];

  // === DETAIL ITEM ===
  const itemQuery = `
    SELECT 
      d.sod_idrec AS id,
      d.sod_kode AS kode,
      CASE
        WHEN d.sod_custom = 'Y' THEN d.sod_custom_nama
        ELSE TRIM(CONCAT(
          b.brg_jeniskaos, ' ', b.brg_tipe, ' ', b.brg_lengan, ' ', b.brg_jeniskain, ' ', b.brg_warna
        ))
      END AS nama,
      d.sod_ukuran AS ukuran,
      d.sod_jumlah AS jumlah,
      d.sod_harga AS harga,
      d.sod_disc AS diskonPersen,
      d.sod_diskon AS diskonRp,
      (d.sod_jumlah * (d.sod_harga - d.sod_diskon)) AS total,
      d.sod_custom,
      d.sod_custom_data,
      d.sod_custom_nama,
      d.sod_sd_nomor AS soDtfLinked  -- [BARU] nomor SO DTF yang sudah pakai baris ini, kalau ada
    FROM tso_dtl d
    LEFT JOIN tbarangdc b ON b.brg_kode = d.sod_kode
    WHERE d.sod_so_nomor = ?
    ORDER BY d.sod_nourut
  `;
  const [itemRows] = await pool.query(itemQuery, [nomor]);

  // === Parse JSON custom order ===
  const itemsParsed = itemRows.map((it) => {
    if (it.sod_custom === "Y" && it.sod_custom_data) {
      try {
        const parsed = JSON.parse(it.sod_custom_data);
        return {
          ...it,
          isCustomOrder: true,
          ukuranKaos: parsed.ukuranKaos || [],
          titikCetak: parsed.titikCetak || [],
          sourceItems: parsed.sourceItems || [],
        };
      } catch {
        return {
          ...it,
          isCustomOrder: true,
          ukuranKaos: [],
          titikCetak: [],
          sourceItems: [],
        };
      }
    }
    return { ...it, isCustomOrder: false };
  });

  return { header, items: itemsParsed };
};

module.exports = {
  findById,
  create,
  update,
  searchSales,
  searchJenisOrder,
  searchJenisKain,
  searchWorkshop,
  getSisaKuota,
  processSoDtfImage,
  getUkuranKaosList,
  getUkuranSodtfDetail,
  calculateDtgPrice,
  getSizeCetakList,
  getDataForPrint,
  searchSoForDtf,
  getSoDetailForDtf,
};
