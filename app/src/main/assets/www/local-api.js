/* Khenambay · server lokal di dalam aplikasi Android.
   Dipakai hanya di aplikasi (index-app.html). Semua rute API PHP yang dibutuhkan pendata dan investor
   dijalankan di HP, dengan database IndexedDB, jadi aplikasi tidak perlu XAMPP, alamat IP, atau port.

   Keamanan dibuat sama dengan versi PHP:
   - kata sandi: PBKDF2-SHA256 (WebCrypto), tidak pernah disimpan polos
   - token sesi disimpan sebagai hash SHA-256, punya masa berlaku per peran
   - Google Authenticator (TOTP RFC 6238) untuk pendata, satu kode tidak bisa dipakai dua kali
   - data diri investor (KYC) dan berkasnya dienkripsi AES-256-GCM; kuncinya CryptoKey yang tidak bisa diekspor
   - kunci 15 menit setelah 5 kali salah kata sandi
   Admin DPMPTSP tetap hanya lewat website di komputer. */
(function () {
  'use strict';
  const JAM = 3600, HARI = 86400;
  const S_MENUNGGU = 'Menunggu verifikasi', S_TERBIT = 'Terbit';
  const SESSION_TTL = { investor: 7 * HARI, pendata: 30 * HARI };
  const LOGIN_MAX_FAIL = 5, LOGIN_WINDOW = 15 * 60, TICKET_TTL = 5 * 60, RESET_TTL = 15 * 60, CODE_MAX_TRY = 5, RESET_MAX_SEND = 3;
  const ADMIN_PC_ONLY = 'Akun admin hanya bisa dipakai dari komputer (website di PC atau laptop), bukan dari HP.';
  const COMMON_PW = ['password', '12345678', '123456789', 'qwerty123', 'password1', 'admin123', 'jayapura', 'indonesia', '11111111', 'abc12345'];
  const PBKDF2_ITER = 60000;
  const enc = new TextEncoder(), dec = new TextDecoder();
  const now = () => Date.now() / 1000;

  class HttpErr extends Error { constructor(msg, status = 400, code) { super(msg); this.status = status; this.code = code; } }
  const fail = (m, s = 400, c) => { throw new HttpErr(m, s, c); };

  // ---------------------------------------------------------------- penyimpanan
  let dbp = null;
  function idb() {
    return dbp || (dbp = new Promise((res, rej) => {
      const r = indexedDB.open('khenambay-server', 1);
      r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('kv'); d.createObjectStore('blob'); };
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    }));
  }
  async function kvGet(store, k) { const d = await idb(); return new Promise((res, rej) => { const q = d.transaction(store).objectStore(store).get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }
  async function kvPut(store, k, v) { const d = await idb(); return new Promise((res, rej) => { const t = d.transaction(store, 'readwrite'); t.objectStore(store).put(v, k); t.oncomplete = () => res(); t.onerror = () => rej(t.error); }); }
  async function kvDel(store, k) { const d = await idb(); return new Promise((res, rej) => { const t = d.transaction(store, 'readwrite'); t.objectStore(store).delete(k); t.oncomplete = () => res(); t.onerror = () => rej(t.error); }); }

  /** Seluruh tabel kecil disimpan sebagai satu dokumen; foto dan berkas KYC disimpan terpisah di 'blob'. */
  let DB = null, key = null, ready = null;
  const save = () => kvPut('kv', 'db', DB);

  // ---------------------------------------------------------------- kriptografi
  const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const b64 = (buf) => { let s = ''; const a = new Uint8Array(buf); for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode(...a.subarray(i, i + 0x8000)); return btoa(s); };
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const rnd = (n) => crypto.getRandomValues(new Uint8Array(n));
  const hex = (buf) => Array.from(new Uint8Array(buf), (x) => x.toString(16).padStart(2, '0')).join('');
  const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', typeof s === 'string' ? enc.encode(s) : s));

  async function pwHash(pw) {
    const salt = rnd(16);
    const k = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITER }, k, 256);
    return `pbkdf2$${PBKDF2_ITER}$${b64(salt)}$${b64(bits)}`;
  }
  async function pwVerify(pw, stored) {
    const [alg, it, s, h] = String(stored || '').split('$');
    if (alg !== 'pbkdf2') return false;
    const k = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
    const bits = b64(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unb64(s), iterations: +it }, k, 256));
    let diff = bits.length ^ h.length; for (let i = 0; i < Math.min(bits.length, h.length); i++) diff |= bits.charCodeAt(i) ^ h.charCodeAt(i);
    return diff === 0;
  }
  async function sealBytes(bytes) {
    const iv = rnd(12);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
    const out = new Uint8Array(12 + ct.byteLength); out.set(iv); out.set(new Uint8Array(ct), 12); return out;
  }
  async function unsealBytes(buf) {
    const a = new Uint8Array(buf);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: a.subarray(0, 12) }, key, a.subarray(12)));
  }
  const seal = async (s) => 'KB1' + b64(await sealBytes(enc.encode(s)));
  const unseal = async (s) => (s && s.startsWith('KB1') ? dec.decode(await unsealBytes(unb64(s.slice(3)))) : null);

  // ---------------------------------------------------------------- TOTP (Google Authenticator)
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  function b32enc(bytes) { let bits = '', out = ''; for (const b of bytes) bits += b.toString(2).padStart(8, '0'); for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)]; return out; }
  function b32dec(s) { let bits = ''; for (const c of s.toUpperCase().replace(/[^A-Z2-7]/g, '')) bits += B32.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return new Uint8Array(out); }
  async function totpAt(secret, step) {
    const k = await crypto.subtle.importKey('raw', b32dec(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const msg = new DataView(new ArrayBuffer(8)); msg.setUint32(0, Math.floor(step / 2 ** 32)); msg.setUint32(4, step >>> 0);
    const h = new Uint8Array(await crypto.subtle.sign('HMAC', k, msg.buffer));
    const o = h[19] & 15;
    const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
    return String(n % 1e6).padStart(6, '0');
  }
  async function totpCheck(secret, code, last = 0) {
    code = String(code || '').replace(/\D/g, ''); if (code.length !== 6) return null;
    const st0 = Math.floor(now() / 30);
    for (const d of [0, -1, 1]) { const st = st0 + d; if (st <= last) continue; if (await totpAt(secret, st) === code) return st; }
    return null;
  }
  const totpUri = (secret, email) => { const iss = 'Khenambay DPMPTSP'; return `otpauth://totp/${encodeURIComponent(iss + ':' + email)}?secret=${secret}&issuer=${encodeURIComponent(iss)}&algorithm=SHA1&digits=6&period=30`; };

  // ---------------------------------------------------------------- data awal (sama dengan app/schema.php)
  /* Data potensi nyata Kabupaten Jayapura dari sumber publik (sama dengan app/schema.php). Sumber ada di field 'sumber'.
     Nilai investasi, IRR, dan balik modal dikosongkan karena tidak ada di sumber publik. */
  const SEED_POTENSI = () => [
    ["Terbit", 3, 518400, {"nama": "Kawasan Logistik Pendukung Pelabuhan Peti Kemas Depapre", "sektor": "Industri & Logistik", "distrik": "Depapre", "kampung": "Depapre", "lat": -2.47, "lon": 140.37, "akurasi": 5, "luas": 74, "satuan": "ha", "produksi": "", "lahan": "Aset pemerintah", "adat": "", "musyawarah": "", "infra": ["Dermaga", "Jalan aspal", "Listrik PLN", "Sinyal 4G"], "nilai": null, "irr": null, "payback": null, "kontak": "DPMPTSP Kabupaten Jayapura", "catatan": "Pelabuhan di Teluk Tanah Merah dibangun Kemenhub 2015–2020 (APBN ±Rp175 miliar), melayani tol laut sejak 2021, dan disiapkan menjadi hub Indonesia Timur. Kebutuhan lahan 74 ha, baru 24,83 ha dibebaskan; reklamasi ±15,67 ha. Peluang: pergudangan, depo peti kemas, dan jasa logistik. Nilai investasi belum dikaji.", "sumber": "Setkab RI, 12 Jan 2022 — setkab.go.id/pemerintah-siapkan-pelabuhan-depapre-jayapura-jadi-hub-indonesia-timur", "pendata": "Selvi Wally", "fotoContoh": 2}],
    ["Terbit", 2, 777600, {"nama": "Pengembangan Budidaya Ikan Air Tawar Danau Sentani", "sektor": "Perikanan", "distrik": "Sentani Timur", "kampung": "Nolokla", "lat": -2.588, "lon": 140.596, "akurasi": 5, "luas": 149.76, "satuan": "ha", "produksi": "±90 ton/tahun (2023)", "lahan": "Tanah adat", "adat": "Ondoafi kampung setempat", "musyawarah": "Belum dimulai", "infra": ["Jalan aspal", "Listrik PLN", "Sinyal 4G"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Kelautan dan Perikanan Kab. Jayapura", "catatan": "Saat ini 542 unit keramba (8,71 ha) dengan produksi ±90 ton/tahun (nila, mujair, mas, gurame). Kawasan budidaya yang bisa dikembangkan 149,76 ha, baru ±6% termanfaatkan. Kelompok keramba nila dan bioflok di Kampung Nolokla sudah berjalan. Nilai investasi belum dikaji.", "sumber": "ANTARA Papua, 2 Apr 2023 — papua.antaranews.com/berita/701292", "pendata": "Yakob Tokoro", "fotoContoh": 2}],
    ["Terbit", 2, 1036800, {"nama": "Pengolahan Ikan Tangkap Ekspor (Tuna, Cakalang, Ekor Kuning)", "sektor": "Perikanan", "distrik": "Demta", "kampung": "Demta", "lat": -2.38, "lon": 140.13, "akurasi": 5, "luas": 320, "satuan": "ton", "produksi": "320 ton ekspor (2022)", "lahan": "Tanah adat", "adat": "Ondoafi kampung setempat", "musyawarah": "Belum dimulai", "infra": ["Jalan aspal", "Listrik PLN"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Kelautan dan Perikanan Kab. Jayapura", "catatan": "Ikan tangkap dari Distrik Demta dan Depapre diekspor ke Hong Kong dan Jepang lewat Banyuwangi: 112 ton (Agu–Des 2021) dan 320 ton (2022). Peluang: cold storage dan pengolahan lokal agar ekspor langsung dari Jayapura. Nilai investasi belum dikaji.", "sumber": "ANTARA Papua, 2 Apr 2023 — papua.antaranews.com/berita/701292", "pendata": "Selvi Wally", "fotoContoh": 2}],
    ["Terbit", 2, 1296000, {"nama": "Hilirisasi Kakao Lembah Grime (Genyem)", "sektor": "Perkebunan", "distrik": "Nimboran", "kampung": "Genyem", "lat": -2.64, "lon": 140.16, "akurasi": 5, "luas": null, "satuan": "ha", "produksi": "", "lahan": "Tanah adat", "adat": "Ondoafi Genyem", "musyawarah": "Belum dimulai", "infra": ["Jalan aspal", "Listrik PLN"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Perkebunan dan Peternakan Kab. Jayapura", "catatan": "Sentra kakao rakyat di Kemtuk, Kemtuk Gresi, Namblong, dan Nimboran. Pemkab membangun fasilitas pengering, gudang, dan jalan produksi; ±10 ton biji kakao dikirim ke Surabaya (Mei 2024). Kerja sama dengan Kedutaan Norwegia dan IDH untuk meningkatkan produksi (Nov 2024). Pemkab mendorong investasi pengolahan kakao. Luas kebun dan nilai investasi belum tersedia di sumber publik.", "sumber": "ANTARA Papua, 23 Mei 2024 (berita/721710); 4 Nov 2024 (berita/731361); Koran Jakarta/ANTARA, 16 Sep 2025", "pendata": "Markus Yoku", "fotoContoh": 2}],
    ["Terbit", 2, 1555200, {"nama": "Kebun Kopi dan Vanili Rakyat Jalur Suma–Sawoi", "sektor": "Perkebunan", "distrik": "Kemtuk Gresi", "kampung": "Bring", "lat": -2.692, "lon": 140.195, "akurasi": 5, "luas": null, "satuan": "ha", "produksi": "", "lahan": "Tanah adat", "adat": "Pemilik hak ulayat setempat", "musyawarah": "Belum dimulai", "infra": ["Jalan tanah"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Perkebunan dan Peternakan Kab. Jayapura", "catatan": "Pemkab membangun jalan produksi ±12 km (Suma–Bring, Bring–Yangsu, Yangsu–Sawoi) senilai Rp20 miliar untuk petani kopi, vanili, dan kakao di wilayah Genyem. Peluang: kemitraan pembelian dan pengolahan vanili serta kopi. Luas kebun dan nilai investasi belum tersedia di sumber publik.", "sumber": "ANTARA Papua, 26 Feb 2024 — papua.antaranews.com/berita/717189", "pendata": "Markus Yoku", "fotoContoh": 2}],
    ["Terbit", 2, 1814400, {"nama": "Pengolahan Sagu dan Desa Wisata Yoboi", "sektor": "Pertanian", "distrik": "Sentani", "kampung": "Yoboi", "lat": -2.586, "lon": 140.477, "akurasi": 5, "luas": 3302, "satuan": "ha", "produksi": "", "lahan": "Tanah adat", "adat": "Ondoafi Yoboi", "musyawarah": "Belum dimulai", "infra": ["Jalan aspal", "Listrik PLN", "Sinyal 4G"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Perkebunan dan Peternakan Kab. Jayapura", "catatan": "Hutan sagu ±3.302 ha di enam distrik (Sentani 1.964,5 ha; Sentani Timur 473 ha; Demta 374,6 ha; Unurum Guay 277,3 ha; Waibu 138,9 ha; Sentani Barat 74,6 ha). Kampung Yoboi ditetapkan desa wisata (2021) dan meraih ADWI 2022; FAO merencanakan bantuan alat pengolahan sagu skala besar. Peluang: pengolahan tepung sagu dan produk turunannya. Nilai investasi belum dikaji.", "sumber": "ANTARA Papua, 19 Feb 2024 — papua.antaranews.com/berita/716778 (data Bappeda Jayapura 2019)", "pendata": "Yakob Tokoro", "fotoContoh": 2}],
    ["Terbit", 2, 2073600, {"nama": "Ekowisata Kampung Tablanusu", "sektor": "Pariwisata", "distrik": "Depapre", "kampung": "Tablanusu", "lat": -2.445, "lon": 140.29, "akurasi": 5, "luas": null, "satuan": "unit", "produksi": "", "lahan": "Tanah adat", "adat": "Ondoafi Tablanusu", "musyawarah": "Belum dimulai", "infra": ["Dermaga", "Air bersih"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Kebudayaan dan Pariwisata Kab. Jayapura", "catatan": "Kampung pesisir di Distrik Depapre: snorkeling dan menyelam, jelajah hutan, peninggalan Perang Dunia II, dan pulau kecil dengan anggrek endemik. Pengunjung menginap di rumah warga. Kampung menjalankan adat sasi dan tiyatiki untuk menjaga ikan. Akses: ±2 jam dari Sentani ke Depapre, lalu perahu ±20 menit. Peluang: homestay dan jasa wisata berbasis kampung. Nilai investasi belum dikaji.", "sumber": "utiket.com — Tablanusu Village, Jayapura", "pendata": "Selvi Wally", "fotoContoh": 2}],
    ["Terbit", 1, 2332800, {"nama": "Peternakan Sapi, Kambing, dan Unggas Wilayah Pembangunan III", "sektor": "Peternakan", "distrik": "Nimbokrang", "kampung": "Nimbokrang", "lat": -2.684, "lon": 140.01, "akurasi": 5, "luas": null, "satuan": "ekor", "produksi": "", "lahan": "Milik pribadi", "adat": "", "musyawarah": "", "infra": ["Jalan aspal", "Listrik PLN"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Perkebunan dan Peternakan Kab. Jayapura", "catatan": "Pemkab menetapkan Wilayah Pembangunan III (Lembah Grimenawa: Kemtuk, Kemtuk Gresi, Gresi Selatan, Nimboran, Nimbokrang, Namblong) sebagai sentra pertanian, perkebunan rakyat, dan peternakan sapi, kambing, serta unggas. Populasi ternak dan nilai investasi belum tersedia di sumber publik.", "sumber": "Koran Jakarta/ANTARA, 16 Sep 2025 — Kepala DPMPTSP Kab. Jayapura Alex Rumbobiar", "pendata": "Markus Yoku", "fotoContoh": 2}],
    ["Terbit", 1, 2592000, {"nama": "Pertanian Pangan Padi Ladang, Jagung, dan Hortikultura", "sektor": "Pertanian", "distrik": "Nimbokrang", "kampung": "Benyom", "lat": -2.7, "lon": 139.98, "akurasi": 5, "luas": null, "satuan": "ha", "produksi": "", "lahan": "Milik pribadi", "adat": "", "musyawarah": "", "infra": ["Jalan aspal", "Listrik PLN"], "nilai": null, "irr": null, "payback": null, "kontak": "DPMPTSP Kabupaten Jayapura", "catatan": "Wilayah Pembangunan III disebut Kepala DPMPTSP sebagai \"lumbung pangan Jayapura\", dengan padi ladang, jagung, dan hortikultura memakai teknologi tepat guna. Peluang: agropolitan di wilayah Grime. Luas lahan dan nilai investasi belum tersedia di sumber publik.", "sumber": "Koran Jakarta/ANTARA, 16 Sep 2025 — Kepala DPMPTSP Kab. Jayapura Alex Rumbobiar", "pendata": "Markus Yoku", "fotoContoh": 2}],
    ["Menunggu verifikasi", 1, 7200, {"nama": "Pusat Industri Kakao Kampung Yahim", "sektor": "Perkebunan", "distrik": "Sentani", "kampung": "Yahim", "lat": -2.57, "lon": 140.5, "akurasi": 5, "luas": null, "satuan": "ton", "produksi": "6 ton/hari (menurut pemberitaan, perlu dicek)", "lahan": "Tanah adat", "adat": "Ondoafi Yahim", "musyawarah": "Belum dimulai", "infra": ["Jalan aspal", "Listrik PLN", "Sinyal 4G"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Perkebunan dan Peternakan Kab. Jayapura", "catatan": "Bupati mewacanakan Kampung Yahim sebagai pusat industri kakao (Mei 2022). Pemberitaan menyebut produksi \"enam ton dalam sehari\"; angka ini perlu dicek ulang ke Dinas Perkebunan. Petani muda dilatih menjadi \"dokter coklat\".", "sumber": "ANTARA Papua, 14 Mei 2022 — papua.antaranews.com/berita/683273", "pendata": "Markus Yoku", "fotoContoh": 2}],
    ["Menunggu verifikasi", 1, 21600, {"nama": "Perikanan Tangkap Ikan Endemik Danau Sentani", "sektor": "Perikanan", "distrik": "Sentani", "kampung": "Yobeh", "lat": -2.598, "lon": 140.505, "akurasi": 5, "luas": 8922.8, "satuan": "ton", "produksi": "±1.823,52 ton/tahun", "lahan": "Tanah adat", "adat": "Ondoafi kampung setempat", "musyawarah": "Belum dimulai", "infra": ["Jalan aspal", "Listrik PLN"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Kelautan dan Perikanan Kab. Jayapura", "catatan": "Sekitar 892 nelayan dengan 405 perahu tanpa motor menangkap ±1.823,52 ton/tahun dari potensi 8.922,8 ton/tahun. Ada 16 jenis ikan, 9 di antaranya endemik (ikan pelangi Sentani, gete-gete, sembilang, gabus). Peluang: pengolahan dan pemasaran ikan, dengan tetap menjaga ikan endemik.", "sumber": "ANTARA Papua, 2 Apr 2023 — papua.antaranews.com/berita/701292", "pendata": "Yakob Tokoro", "fotoContoh": 0}],
    ["Terbit", 2, 2851200, {"nama": "Pangkalan Pendaratan Ikan Depapre: Perikanan Tangkap Pelagis Besar", "sektor": "Perikanan", "distrik": "Depapre", "kampung": "Waiya", "lat": -2.476, "lon": 140.362, "akurasi": 5, "luas": 44876.5, "satuan": "ton", "produksi": "Potensi lestari ±44.876,5 ton/tahun", "lahan": "Aset pemerintah", "adat": "", "musyawarah": "", "infra": ["Dermaga", "Jalan aspal", "Listrik PLN"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Kelautan dan Perikanan Kab. Jayapura", "catatan": "PPI di Kampung Waiya milik Pemprov Papua (DKP Provinsi bersama DKP Kabupaten Jayapura) direhabilitasi untuk pendaratan dan lelang ikan. Potensi lestari laut Kabupaten Jayapura ±44.876,5 ton/tahun; sekitar 40% ikan pelagis besar (tuna, layaran). Tahun 2024 pemkab memberi 8 kapal 2–3 GT kepada kelompok nelayan. Peluang: es, cold storage, dan pengolahan hasil tangkapan. Nilai investasi belum dikaji.", "sumber": "ANTARA Papua, 21 Okt 2024 — papua.antaranews.com/berita/730445", "pendata": "Selvi Wally", "fotoContoh": 2}],
    ["Terbit", 2, 3110400, {"nama": "Kebun Kopi Rakyat Kampung Yanbra", "sektor": "Perkebunan", "distrik": "Kemtuk Gresi", "kampung": "Yanbra", "lat": -2.672, "lon": 140.212, "akurasi": 5, "luas": 7, "satuan": "ha", "produksi": "", "lahan": "Milik pribadi", "adat": "", "musyawarah": "", "infra": ["Jalan tanah"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Perkebunan dan Peternakan Kab. Jayapura", "catatan": "Lahan kopi milik petani seluas 7 ha siap panen raya (Juni 2023). Sebanyak 20 petani dilatih 15 hari bersama peneliti Uncen, didampingi Forum Perempuan Kreatif dan Pengusaha Papua (FPKP2); pemerintah memberi bantuan mesin. Peluang: pembelian dan pengolahan kopi pascapanen. Nilai investasi belum dikaji.", "sumber": "ANTARA Papua, 19 Mei 2023 — papua.antaranews.com/berita/703605", "pendata": "Markus Yoku", "fotoContoh": 2}],
    ["Terbit", 2, 3369600, {"nama": "Sawah Padi Lembah Grimenawa (Beras Namblong)", "sektor": "Pertanian", "distrik": "Namblong", "kampung": "Sumbe", "lat": -2.603, "lon": 140.098, "akurasi": 5, "luas": 300, "satuan": "ha", "produksi": "", "lahan": "Tanah adat", "adat": "Pemilik hak ulayat setempat", "musyawarah": "Belum dimulai", "infra": ["Jalan aspal"], "nilai": null, "irr": null, "payback": null, "kontak": "DPMPTSP Kabupaten Jayapura", "catatan": "Sekitar 300 ha sawah di Lembah Grimenawa dengan beras lokal yang dikenal sebagai \"Beras Namblong\". Bupati Jayapura menanam padi di Kampung Sumbe (April 2025) untuk mendukung swasembada pangan. Peluang: penggilingan, pengeringan, dan pemasaran beras lokal. Nilai investasi belum dikaji.", "sumber": "BSIP Pertanian Papua, 17 Apr 2025 — papua.bsip.pertanian.go.id (Bupati Jayapura menanam padi di Kampung Sumbe)", "pendata": "Markus Yoku", "fotoContoh": 2}],
    ["Terbit", 1, 3628800, {"nama": "Penggemukan Sapi Kelompok Peternak OAP Lembah Grime", "sektor": "Peternakan", "distrik": "Kemtuk", "kampung": "", "lat": -2.625, "lon": 140.262, "akurasi": 5, "luas": 20, "satuan": "ekor", "produksi": "", "lahan": "Milik pribadi", "adat": "", "musyawarah": "", "infra": ["Jalan aspal"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Perkebunan dan Peternakan Kab. Jayapura", "catatan": "Sebanyak 20 ekor sapi dibagikan kepada lima kelompok peternak orang asli Papua di Distrik Gresi Selatan, Kemtuk, dan Nimboran (November 2023). Peluang: pakan, bibit, dan pemasaran daging sapi lokal. Nilai investasi belum dikaji.", "sumber": "ANTARA Papua, 7 Nov 2023 — papua.antaranews.com/berita/711516", "pendata": "Markus Yoku", "fotoContoh": 2}],
    ["Terbit", 1, 3888000, {"nama": "Peternakan Babi Rakyat Sentani dan Waibu", "sektor": "Peternakan", "distrik": "Sentani", "kampung": "", "lat": -2.575, "lon": 140.488, "akurasi": 5, "luas": null, "satuan": "ekor", "produksi": "", "lahan": "Milik pribadi", "adat": "", "musyawarah": "", "infra": ["Jalan aspal", "Listrik PLN"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Perkebunan dan Peternakan Kab. Jayapura", "catatan": "Peternakan babi rakyat tersebar di Sentani, Sentani Timur, Waibu, dan Sentani Barat. Status darurat ASF di Kabupaten Jayapura sudah dicabut; dinas membagikan disinfektan gratis dan menganjurkan vaksin hog cholera sejak umur nol bulan (Oktober 2024). Peluang: pakan, bibit unggul, dan layanan kesehatan hewan. Populasi dan nilai investasi belum tersedia di sumber publik.", "sumber": "ANTARA Papua, 15 Okt 2024 — papua.antaranews.com/berita/730177", "pendata": "Yakob Tokoro", "fotoContoh": 2}],
    ["Terbit", 2, 4147200, {"nama": "Wisata Bukit Tungkuwiri (Bukit Teletubbies)", "sektor": "Pariwisata", "distrik": "Waibu", "kampung": "Doyo Lama", "lat": -2.592, "lon": 140.405, "akurasi": 5, "luas": null, "satuan": "unit", "produksi": "", "lahan": "Tanah adat", "adat": "Ondoafi Doyo Lama", "musyawarah": "Belum dimulai", "infra": ["Jalan aspal", "Sinyal 4G"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Kebudayaan dan Pariwisata Kab. Jayapura", "catatan": "Bukit di Kampung Doyo Lama dengan pemandangan Danau Sentani, ramai saat libur. Tiket masuk mulai Rp10.000 per kendaraan, jalur trekking ringan ke puncak. Peluang: fasilitas pengunjung, kios, dan pemandu wisata bersama warga. Nilai investasi belum dikaji.", "sumber": "ANTARA Papua, 23 Apr 2023 (berita/702357); RRI, 22 Sep 2026 — rri.co.id/en/tourism/2747043", "pendata": "Yakob Tokoro", "fotoContoh": 2}],
    ["Terbit", 2, 4406400, {"nama": "Kawasan Festival Danau Sentani, Khalkote", "sektor": "Pariwisata", "distrik": "Sentani Timur", "kampung": "", "lat": -2.598, "lon": 140.575, "akurasi": 5, "luas": null, "satuan": "unit", "produksi": "", "lahan": "Tanah adat", "adat": "Ondoafi kampung setempat", "musyawarah": "Belum dimulai", "infra": ["Jalan aspal", "Listrik PLN", "Sinyal 4G"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Kebudayaan dan Pariwisata Kab. Jayapura", "catatan": "Kawasan Khalkote menjadi tuan rumah Festival Danau Sentani; FDS ke-13 (Juli 2023) bertema \"Sagu adalah Hidupku\" dan dibuka Menparekraf. Peluang: penginapan, kuliner, dan paket wisata danau di luar masa festival. Nilai investasi belum dikaji.", "sumber": "ANTARA Papua, 5 Jul 2023 — papua.antaranews.com/berita/705513", "pendata": "Yakob Tokoro", "fotoContoh": 2}],
    ["Terbit", 2, 4665600, {"nama": "Industri Pengolahan Kakao Kampung Hanggai Hamong", "sektor": "Industri & Logistik", "distrik": "Namblong", "kampung": "Hanggai Hamong", "lat": -2.618, "lon": 140.06, "akurasi": 5, "luas": 5, "satuan": "ha", "produksi": "", "lahan": "Tanah adat", "adat": "Ondoafi Hanggai Hamong", "musyawarah": "Belum dimulai", "infra": ["Jalan aspal"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Perindustrian dan Perdagangan Kab. Jayapura", "catatan": "Industri kakao di lahan 5 ha diresmikan Pangdam XVII/Cenderawasih dan Bupati Jayapura (Desember 2022) sebagai percontohan kerja sama Kodam, pemkab, dan masyarakat. Kampung ini unggul dalam kakao. Kapasitas olah belum tersedia di sumber publik. Peluang: mesin fermentasi, pengeringan, dan pengolahan biji kakao.", "sumber": "ANTARA, 7 Des 2022 — papuatengah.antaranews.com/berita/24483", "pendata": "Markus Yoku", "fotoContoh": 2}],
    ["Terbit", 1, 4924800, {"nama": "Pengembangan Bandara Sentani sebagai Pintu Internasional", "sektor": "Industri & Logistik", "distrik": "Sentani", "kampung": "Sentani Kota", "lat": -2.577, "lon": 140.516, "akurasi": 5, "luas": null, "satuan": "unit", "produksi": "", "lahan": "Aset pemerintah", "adat": "", "musyawarah": "", "infra": ["Jalan aspal", "Listrik PLN", "Sinyal 4G"], "nilai": null, "irr": null, "payback": null, "kontak": "DPMPTSP Kabupaten Jayapura", "catatan": "Pemkab Jayapura mendorong Bandara Sentani melayani rute internasional untuk menambah PAD; Angkasa Pura menyatakan siap bila syarat teknis, keamanan, dan regulasi terpenuhi (Januari 2026). Peluang: kargo udara, pergudangan, dan layanan pendukung bandara. Nilai investasi belum dikaji.", "sumber": "RRI, 21 Jan 2026 — rri.co.id/en/archipelago/2121598", "pendata": "Markus Yoku", "fotoContoh": 2}],
    ["Menunggu verifikasi", 1, 36000, {"nama": "Budidaya Rumput Laut Pesisir Depapre", "sektor": "Perikanan", "distrik": "Depapre", "kampung": "", "lat": -2.465, "lon": 140.345, "akurasi": 5, "luas": null, "satuan": "ha", "produksi": "", "lahan": "Tanah adat", "adat": "Ondoafi kampung setempat", "musyawarah": "Belum dimulai", "infra": ["Dermaga"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Kelautan dan Perikanan Kab. Jayapura", "catatan": "DKP Kabupaten Jayapura menetapkan zona laut Depapre untuk perikanan tangkap, ekowisata bahari, dan rumput laut (April 2025). Luas lokasi budidaya belum tersedia di sumber publik.", "sumber": "ANTARA Papua, 3 Apr 2025 — papua.antaranews.com/berita/740741", "pendata": "Selvi Wally", "fotoContoh": 0}],
    ["Menunggu verifikasi", 1, 50400, {"nama": "Wisata Alam Kali Makhanuay", "sektor": "Pariwisata", "distrik": "Sentani", "kampung": "", "lat": -2.553, "lon": 140.515, "akurasi": 5, "luas": null, "satuan": "unit", "produksi": "", "lahan": "Tanah adat", "adat": "Pemilik hak ulayat setempat", "musyawarah": "Belum dimulai", "infra": ["Jalan aspal"], "nilai": null, "irr": null, "payback": null, "kontak": "Dinas Kebudayaan dan Pariwisata Kab. Jayapura", "catatan": "Wisata sungai di Sentani yang ramai saat libur Lebaran 2023, dikelola Bartho Ongge. Tiket Rp10.000 untuk motor dan Rp20.000 untuk mobil. Peluang: fasilitas pengunjung dan kuliner.", "sumber": "ANTARA Papua, 23 Apr 2023 — papua.antaranews.com/berita/702357", "pendata": "Yakob Tokoro", "fotoContoh": 2}],
  ];
  const SEED_USERS = [
    ['admin@jayapurakab.go.id', 'admin123', 'admin', 'Yohana Mebri', 'Verifikator DPMPTSP', '', ''],
    ['fauzandano6@gmail.com', 'pendata123', 'pendata', 'Markus Yoku', 'Pendata lapangan', '', 'Nimboran'],
    ['selvi@jayapurakab.go.id', 'pendata123', 'pendata', 'Selvi Wally', 'Pendata lapangan', '', 'Depapre'],
    ['investor@demo.id', 'investor123', 'investor', 'Daniel Tanaka', 'PT Samudra Biru Nusantara · Jakarta', '0812-4800-1100', ''],
    ['kenji@demo.id', 'investor123', 'investor', 'Kenji Morita', 'Kyoto Fisheries Co. · Jepang', '+81 75 555 0142', ''],
    ['baru@demo.id', 'investor123', 'investor', 'Rahel Ohee', '', '0821-9900-3311', ''],
  ];
  const SEED_MINAT = [
    ['seed-03', 'Daniel Tanaka', 'PT Samudra Biru Nusantara · Jakarta', 'daniel@samudrabiru.co.id', 'Rp 10–20 M', 'Kami tertarik membangun cold storage dan unit pengolahan tuna di Depapre/Demta. Mohon info pasokan listrik dan jadwal kunjungan lokasi.', 'Baru', 3 * JAM],
    ['seed-02', 'Kenji Morita', 'Kyoto Fisheries Co. · Jepang', 'k.morita@kyotofish.jp', '> Rp 20 M', 'Interested in a joint venture for tilapia farming and export processing.', 'Baru', 20 * JAM],
    ['seed-04', 'Pieter de Vries', 'Green Cacao B.V. · Belanda', 'pieter@greencacao.nl', 'Rp 10–20 M', 'Kami mencari pemasok biji kakao fermentasi bersertifikat.', 'Pertemuan', 4 * HARI],
    ['seed-05', 'Maria Wenda', 'CV Kopi Lembah Grime · Jayapura', '0812-4800-1122', '< Rp 10 M', 'Ingin bermitra dengan petani kopi Gresi Selatan.', 'Dihubungi', 2 * HARI],
  ];
  const SEED_KYC = {
    'investor@demo.id': ['Terverifikasi', { jenis: 'badan', nama: 'Daniel Tanaka', idJenis: 'KTP', idNomor: '3171061507850004', tempatLahir: 'Jakarta', tglLahir: '1985-07-15', kewarganegaraan: 'Indonesia', alamat: 'Jl. Senopati No. 18, Kebayoran Baru, Jakarta Selatan', telepon: '0812-4800-1100', jabatan: 'Direktur Pengembangan Usaha', usahaNama: 'PT Samudra Biru Nusantara', usahaBentuk: 'PT', nib: '9120001234567', npwp: '0123456789012345', usahaAlamat: 'Gedung Samudra Lt. 5, Jakarta', situs: 'samudrabiru.co.id', sektor: ['Perikanan'], nilai: 'Rp 10–20 M', dana: 'Modal sendiri' }],
    'kenji@demo.id': ['Menunggu', { jenis: 'asing', nama: 'Kenji Morita', idJenis: 'Paspor', idNomor: 'TK8812045', tempatLahir: 'Kyoto', tglLahir: '1979-03-02', kewarganegaraan: 'Jepang', alamat: '2-14 Shimogyo-ku, Kyoto, Japan', telepon: '+81 75 555 0142', jabatan: 'Managing Director', usahaNama: 'Kyoto Fisheries Co., Ltd.', usahaBentuk: 'PMA', nib: '9120007654321', npwp: '', usahaAlamat: 'Kyoto, Jepang (rencana PT PMA di Jayapura)', situs: 'kyotofish.jp', sektor: ['Perikanan'], nilai: '> Rp 20 M', dana: 'Modal sendiri' }],
  };

  async function install() {
    const t = now();
    DB = { v: 4, seq: 0, users: [], sessions: [], fails: [], tickets: [], resets: [], potensi: [], minat: [], kyc: [], files: [], geo: {}, audit: [] };
    for (const [email, pw, role, nama, perusahaan, telepon, distrik] of SEED_USERS) {
      DB.users.push({ id: ++DB.seq, email, password: await pwHash(pw), role, nama, perusahaan, telepon, distrik, created_at: t, totp_secret: null, totp_on: 0, totp_last: 0 });
    }
    SEED_POTENSI().forEach(([status, level, age, data], i) => {
      DB.potensi.push({ id: 'seed-' + String(i + 1).padStart(2, '0'), data, version: 1, status, level, catatan: null, created_at: t - age, updated_at: t - age, updated_by: 'seed' });
    });
    const demo = DB.users.find((u) => u.email === 'investor@demo.id');
    SEED_MINAT.forEach(([pid, nama, perusahaan, kontak, nilai, pesan, status, age], k) => {
      const i = 138 + k;
      DB.minat.push({ id: 'minat-seed-' + i, kode: 'MIN-2026-' + String(i).padStart(4, '0'), potensi_id: pid, nama, perusahaan, kontak, nilai, pesan, status, created_at: t - age, user_id: nama === 'Daniel Tanaka' ? demo.id : null });
    });
    for (const [email, [status, data]] of Object.entries(SEED_KYC)) {
      const u = DB.users.find((x) => x.email === email);
      const ok = status === 'Terverifikasi';
      DB.kyc.push({ user_id: u.id, data: await seal(JSON.stringify(data)), status, alasan: null, id_hash: await idHash(data.idNomor), submitted_at: t - 2 * HARI, reviewed_at: ok ? t - HARI : null, reviewed_by: ok ? 'Yohana Mebri' : null });
      for (const jenis of ['identitas', 'selfie', ...(data.jenis === 'badan' ? ['nib', 'npwp'] : [])]) {
        try { const r = await fetch(`database/contoh/${jenis}-contoh.jpg`); if (r.ok) await saveKycFile(u.id, jenis, new Uint8Array(await r.arrayBuffer()), 'image/jpeg'); } catch { /* contoh berkas tidak wajib */ }
      }
    }
    await save();
  }

  /** Versi 2 -> 3: tambahkan data potensi baru tanpa menghapus akun, kata sandi, sesi, atau data yang sudah diisi. */
  async function upgrade() {
    const t = now();
    SEED_POTENSI().forEach(([status, level, age, data], i) => {
      const id = 'seed-' + String(i + 1).padStart(2, '0');
      if (!DB.potensi.some((p) => p.id === id)) DB.potensi.push({ id, data, version: 1, status, level, catatan: null, created_at: t - age, updated_at: t - age, updated_by: 'seed' });
    });
    DB.v = 3;
    await save();
  }
  /** Versi 3 -> 4: email login pendata diganti; kata sandi, Google Authenticator, dan data tetap. */
  async function upgrade4() {
    const lama = DB.users.find((u) => u.email === 'markus@jayapurakab.go.id');
    if (lama && !DB.users.some((u) => u.email === 'fauzandano6@gmail.com')) lama.email = 'fauzandano6@gmail.com';
    DB.v = 4;
    await save();
  }

  async function init() {
    let k = await kvGet('kv', 'key');
    if (!k) { k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']); await kvPut('kv', 'key', k); }
    key = k;
    DB = await kvGet('kv', 'db');
    if (DB && DB.v === 2) await upgrade();      // pembaruan aplikasi: akun, kata sandi, dan data yang sudah diisi tetap ada
    if (DB && DB.v === 3) await upgrade4();
    if (!DB || DB.v !== 4) await install();   // versi 4: 22 data potensi nyata + email pendata baru
  }
  const boot = () => ready || (ready = init());

  // ---------------------------------------------------------------- bantuan
  const str = (v, max = 2000) => (typeof v === 'string' ? v : v == null ? '' : String(v)).slice(0, max);
  const userPublic = (u) => ({ id: u.id, email: u.email, role: u.role, nama: u.nama, perusahaan: u.perusahaan, telepon: u.telepon, distrik: u.distrik });
  const idHash = (n) => sha256('khenambay|' + String(n || '').replace(/[^\p{L}\p{N}_]/gu, '').toUpperCase());
  function audit(aksi, target = '', detail = '', u = null) {
    DB.audit.unshift({ t: now(), user_id: u?.id ?? null, nama: u?.nama ?? null, role: u?.role ?? null, aksi, target: String(target).slice(0, 120), detail: String(detail).slice(0, 400), ip: 'aplikasi' });
    DB.audit.length = Math.min(DB.audit.length, 300);
  }
  function passwordProblem(pw, email = '') {
    if (pw.length < 8) return 'Kata sandi minimal 8 karakter';
    if (pw.length > 128) return 'Kata sandi terlalu panjang';
    if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return 'Kata sandi harus berisi huruf dan angka';
    const low = pw.toLowerCase();
    if (COMMON_PW.includes(low) || (email && low === email.split('@')[0].toLowerCase())) return 'Kata sandi terlalu mudah ditebak. Pakai gabungan kata dan angka yang tidak umum';
    return null;
  }
  async function newSession(u) {
    const tok = b64u(rnd(32));
    DB.sessions.push({ token: await sha256(tok), user_id: u.id, created_at: now(), last_seen: now() });
    return tok;
  }
  async function currentUser(token) {
    if (!token) return null;
    const h = await sha256(token);
    const s = DB.sessions.find((x) => x.token === h); if (!s) return null;
    const u = DB.users.find((x) => x.id === s.user_id); if (!u) return null;
    if (now() - s.created_at > (SESSION_TTL[u.role] || HARI)) { DB.sessions = DB.sessions.filter((x) => x !== s); return null; }
    s.last_seen = now();
    return u;
  }
  async function need(token, ...roles) {
    const u = await currentUser(token);
    if (!u) fail('Silakan masuk dulu', 401);
    if (u.role === 'admin') fail(ADMIN_PC_ONLY, 403, 'admin_pc_only');
    if (roles.length && !roles.includes(u.role)) fail('Akun Anda tidak punya akses ke fitur ini', 403);
    return u;
  }
  function kycStatus(uid) {
    const r = DB.kyc.find((x) => x.user_id === uid);
    if (!r) return { status: 'Belum' };
    return { status: r.status, alasan: r.alasan, dikirim: r.submitted_at, ditinjau: r.reviewed_at };
  }
  async function finishLogin(u, how) {
    DB.fails = DB.fails.filter((f) => f.k !== 'e:' + u.email);
    const token = await newSession(u);
    audit('login', u.email, how + ' · aplikasi Android', u);
    return { token, user: userPublic(u), kyc: u.role === 'investor' ? kycStatus(u.id) : null };
  }
  function rate(k, max, win) {
    DB.fails = DB.fails.filter((f) => !(f.k === k && f.t < now() - win));
    if (DB.fails.filter((f) => f.k === k).length >= max) return false;
    DB.fails.push({ k, t: now() }); return true;
  }
  async function newTicket(uid, kind) {
    const t = b64u(rnd(24));
    DB.tickets = DB.tickets.filter((x) => now() - x.created_at <= TICKET_TTL);
    DB.tickets.push({ id: await sha256(t), user_id: uid, kind, created_at: now(), tries: 0 });
    return t;
  }
  async function takeTicket(ticket, kind) {
    const h = await sha256(str(ticket, 100));
    const r = DB.tickets.find((x) => x.id === h && x.kind === kind);
    if (!r || now() - r.created_at > TICKET_TTL) fail('Waktu verifikasi habis. Masukkan email dan kata sandi lagi.', 401, 'ticket_expired');
    if (r.tries >= CODE_MAX_TRY) { DB.tickets = DB.tickets.filter((x) => x !== r); fail('Terlalu banyak kode salah. Ulangi dari awal.', 429, 'ticket_locked'); }
    return r;
  }
  function ticketWrong(t) {
    t.tries++;
    const left = CODE_MAX_TRY - t.tries;
    fail('Kode salah' + (left > 0 ? `. Sisa ${left} percobaan.` : '. Ulangi dari awal.'), 401, 'otp_wrong');
  }
  const totpSecret = async (u) => (u.totp_secret ? await unseal(u.totp_secret) : null);

  // ---------------------------------------------------------------- potensi
  const PRIVATE_FIELDS = ['kontak', 'pendata', 'fotoContoh'], FINANCE_FIELDS = ['irr', 'payback'];
  async function potDict(r, withPhotos = false) {
    const photos = (await kvGet('blob', 'ph:' + r.id)) || [];
    const o = { id: r.id, data: { ...r.data }, version: r.version, status: r.status, level: r.level, catatan: r.catatan, createdAt: r.created_at, updatedAt: r.updated_at, updatedBy: r.updated_by, photoCount: photos.length };
    if (withPhotos) { o.photos = photos; o.docs = (await kvGet('blob', 'dk:' + r.id)) || []; }
    return o;
  }
  function visibleFor(item, u) {
    if (u && u.role === 'pendata') return item;
    if (item.status !== S_TERBIT) return null;
    const d = { ...item.data };
    delete item.docs;   // dokumen pendukung hanya untuk petugas
    PRIVATE_FIELDS.forEach((k) => delete d[k]);
    if (!u || item.level < 4) FINANCE_FIELDS.forEach((k) => delete d[k]);
    return { ...item, data: d, catatan: null, updatedBy: null };
  }

  // ---------------------------------------------------------------- KYC
  const KYC_JENIS = ['identitas', 'selfie', 'nib', 'npwp', 'akta'];
  function sniff(a) {
    if (a[0] === 0xff && a[1] === 0xd8 && a[2] === 0xff) return 'image/jpeg';
    if (a[0] === 0x89 && a[1] === 0x50 && a[2] === 0x4e && a[3] === 0x47) return 'image/png';
    if (a[0] === 0x25 && a[1] === 0x50 && a[2] === 0x44 && a[3] === 0x46) return 'application/pdf';
    if (dec.decode(a.subarray(0, 4)) === 'RIFF' && dec.decode(a.subarray(8, 12)) === 'WEBP') return 'image/webp';
    return null;
  }
  async function saveKycFile(uid, jenis, raw, mime) {
    const fid = hex(rnd(16));
    for (const old of DB.files.filter((f) => f.user_id === uid && f.jenis === jenis)) await kvDel('blob', 'kyc:' + old.id);
    DB.files = DB.files.filter((f) => !(f.user_id === uid && f.jenis === jenis));
    await kvPut('blob', 'kyc:' + fid, await sealBytes(raw));
    DB.files.push({ id: fid, user_id: uid, jenis, mime, size: raw.length, sha256: await sha256(raw), created_at: now() });
    return fid;
  }
  const KODE_PROV = ['11', '12', '13', '14', '15', '16', '17', '18', '19', '21', '31', '32', '33', '34', '35', '36', '51', '52', '53', '61', '62', '63', '64', '65', '71', '72', '73', '74', '75', '76', '81', '82', '91', '92', '93', '94', '95', '96'];
  function validDate(s) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ''); if (!m) return null; const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])); return d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? m : null; }
  function nikCheck(nik, tgl) {
    if (!/^\d{16}$/.test(nik)) return 'NIK harus 16 angka';
    if (!KODE_PROV.includes(nik.slice(0, 2))) return 'Kode provinsi pada NIK tidak dikenal';
    let dd = +nik.slice(6, 8); const mm = +nik.slice(8, 10), yy = +nik.slice(10, 12);
    if (dd > 40) dd -= 40;
    const m = validDate(tgl); if (!m) return 'Tanggal lahir tidak valid';
    if (dd !== +m[3] || mm !== +m[2] || yy !== +m[1] % 100) return 'Tanggal lahir tidak cocok dengan NIK';
    return null;
  }
  function umur(tgl) { const m = validDate(tgl); if (!m) return null; const b = new Date(+m[1], +m[2] - 1, +m[3]); return Math.floor((Date.now() - b) / (365 * 864e5)); }
  function kycValidate(d) {
    for (const k of ['jenis', 'nama', 'idJenis', 'idNomor', 'tempatLahir', 'tglLahir', 'kewarganegaraan', 'alamat', 'telepon', 'nilai', 'dana']) if (!str(d[k]).trim()) return 'Lengkapi semua isian wajib';
    if (!['perorangan', 'asing', 'badan'].includes(d.jenis)) return 'Jenis investor tidak dikenal';
    const u = umur(d.tglLahir);
    if (u === null) return 'Tanggal lahir tidak valid';
    if (u < 17 || u > 100) return 'Umur penanggung jawab harus 17 tahun atau lebih';
    if (d.idJenis === 'KTP') { const p = nikCheck(str(d.idNomor).replace(/\D/g, ''), d.tglLahir); if (p) return p; }
    else if (d.idJenis === 'Paspor') { if (!/^[A-Za-z0-9]{6,9}$/.test(d.idNomor)) return 'Nomor paspor harus 6–9 huruf/angka'; }
    else return 'Jenis identitas harus KTP atau Paspor';
    if (!/^\+?[\d\s-]{8,18}$/.test(d.telepon)) return 'Nomor HP tidak valid';
    if (d.jenis === 'badan') for (const [k, l] of Object.entries({ usahaNama: 'nama badan usaha', usahaBentuk: 'bentuk badan usaha', nib: 'NIB', npwp: 'NPWP badan usaha', jabatan: 'jabatan' })) if (!str(d[k]).trim()) return 'Isi ' + l;
    if (d.nib && !/^\d{13}$/.test(str(d.nib).replace(/\D/g, ''))) return 'NIB harus 13 angka';
    if (d.npwp && !/^\d{15,16}$/.test(str(d.npwp).replace(/\D/g, ''))) return 'NPWP harus 15 atau 16 angka';
    return null;
  }
  const kycFiles = (uid) => DB.files.filter((f) => f.user_id === uid).map(({ id, jenis, mime, size, created_at }) => ({ id, jenis, mime, size, created_at }));

  // ---------------------------------------------------------------- rute
  const R = {};
  R['GET ping'] = () => { if (!navigator.onLine) fail('Tidak ada sinyal', 503); return { ok: true, time: now(), lokal: true }; };

  R['POST auth/login'] = async (b) => {
    const email = str(b.email, 160).trim().toLowerCase();
    const since = now() - LOGIN_WINDOW;
    DB.fails = DB.fails.filter((f) => f.t >= since);
    const mine = DB.fails.filter((f) => f.k === 'e:' + email);
    if (mine.length >= LOGIN_MAX_FAIL) {
      const wait = Math.max(1, Math.floor((mine[0].t + LOGIN_WINDOW - now()) / 60) + 1);
      fail(`Terlalu banyak percobaan masuk. Demi keamanan, coba lagi dalam ${wait} menit.`, 429, 'locked');
    }
    const u = DB.users.find((x) => x.email === email);
    if (!u || !(await pwVerify(str(b.password, 128), u.password))) {
      DB.fails.push({ k: 'e:' + email, t: now() });
      const left = LOGIN_MAX_FAIL - DB.fails.filter((f) => f.k === 'e:' + email).length;
      audit('login_gagal', email);
      let msg = 'Email atau kata sandi salah';
      if (left > 0 && left <= 2) msg += `. Sisa ${left} percobaan sebelum dikunci 15 menit.`;
      fail(msg, 401);
    }
    if (b.role && b.role !== u.role) {
      const label = { admin: 'admin DPMPTSP', pendata: 'pendata lapangan', investor: 'investor' }[u.role];
      fail(`Akun ini terdaftar sebagai ${label}. Masuk lewat pilihan peran yang sesuai.`, 403);
    }
    if (u.role === 'admin') fail(ADMIN_PC_ONLY, 403, 'admin_pc_only');
    DB.fails = DB.fails.filter((f) => f.k !== 'e:' + email);
    if (u.role === 'pendata') {
      const pub = { nama: u.nama, role: u.role, email: u.email };
      if (u.totp_on === 1) return { need_otp: true, ticket: await newTicket(u.id, 'otp'), user: pub };
      const secret = b32enc(rnd(20));
      u.totp_secret = await seal(secret); u.totp_on = 0;
      return { setup_otp: true, ticket: await newTicket(u.id, 'setup'), secret, uri: totpUri(secret, u.email), user: pub };
    }
    return finishLogin(u, 'kata sandi');
  };
  R['POST auth/otp'] = async (b) => {
    const t = await takeTicket(b.ticket, 'otp');
    const u = DB.users.find((x) => x.id === t.user_id);
    const sec = u ? await totpSecret(u) : null;
    if (!sec) fail('Google Authenticator belum aktif untuk akun ini');
    const st = await totpCheck(sec, b.kode, u.totp_last);
    if (st === null) { audit('otp_salah', u.email, '', u); ticketWrong(t); }
    u.totp_last = st;
    DB.tickets = DB.tickets.filter((x) => x !== t);
    return finishLogin(u, 'kata sandi + Google Authenticator');
  };
  R['POST auth/otp-setup'] = async (b) => {
    const t = await takeTicket(b.ticket, 'setup');
    const u = DB.users.find((x) => x.id === t.user_id);
    const sec = u ? await totpSecret(u) : null;
    if (!sec) fail('Ulangi dari awal');
    const st = await totpCheck(sec, b.kode);
    if (st === null) ticketWrong(t);
    u.totp_on = 1; u.totp_last = st;
    DB.tickets = DB.tickets.filter((x) => x !== t);
    audit('authenticator_aktif', u.email, '', u);
    return finishLogin(u, 'aktivasi Google Authenticator');
  };
  R['POST auth/register'] = async (b) => {
    const email = str(b.email).trim().toLowerCase(), nama = str(b.nama).trim(), pw = str(b.password);
    if (!nama || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail('Isi nama dan email yang benar');
    const p = passwordProblem(pw, email); if (p) fail(p);
    if (DB.users.some((x) => x.email === email)) fail('Email ini sudah terdaftar. Silakan masuk.', 409);
    const u = { id: ++DB.seq, email, password: await pwHash(pw), role: 'investor', nama: nama.slice(0, 120), perusahaan: str(b.perusahaan, 160), telepon: str(b.telepon, 40), distrik: '', created_at: now(), totp_secret: null, totp_on: 0, totp_last: 0 };
    DB.users.push(u);
    audit('daftar_investor', email, '', u);
    return { token: await newSession(u), user: userPublic(u), kyc: kycStatus(u.id) };
  };
  R['GET auth/me'] = async (b, q, tok) => { const u = await need(tok); return { user: userPublic(u), kyc: u.role === 'investor' ? kycStatus(u.id) : null }; };
  R['POST auth/logout'] = async (b, q, tok) => { if (tok) { const h = await sha256(tok); DB.sessions = DB.sessions.filter((s) => s.token !== h); } return { ok: true }; };
  R['POST auth/logout-semua'] = async (b, q, tok) => { const u = await need(tok); const n = DB.sessions.filter((s) => s.user_id === u.id).length; DB.sessions = DB.sessions.filter((s) => s.user_id !== u.id); audit('keluar_semua_perangkat', u.email, n + ' sesi', u); return { ok: true, sesi: n }; };
  R['POST auth/sandi'] = async (b, q, tok) => {
    const u = await need(tok);
    const lama = str(b.lama, 128), baru = str(b.baru);
    if (!(await pwVerify(lama, u.password))) { audit('ganti_sandi_gagal', u.email, '', u); fail('Kata sandi lama salah'); }
    const p = passwordProblem(baru, u.email); if (p) fail(p);
    if (baru === lama) fail('Kata sandi baru harus berbeda dari yang lama');
    u.password = await pwHash(baru);
    const h = await sha256(tok); DB.sessions = DB.sessions.filter((s) => s.user_id !== u.id || s.token === h);
    audit('ganti_sandi', u.email, '', u);
    return { ok: true };
  };
  R['POST auth/lupa'] = async (b) => {
    const email = str(b.email, 160).trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail('Tulis email yang benar');
    if (!rate('r:' + email, RESET_MAX_SEND, RESET_TTL)) fail('Kode sudah dikirim beberapa kali. Tunggu 15 menit lalu coba lagi.', 429, 'reset_limit');
    const res = { ok: true, pesan: 'Bila email terdaftar sebagai investor, kode 6 angka sudah dikirim. Cek kotak masuk atau folder spam.' };
    const u = DB.users.find((x) => x.email === email && x.role === 'investor');
    if (u) {
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1e6).padStart(6, '0');
      DB.resets.forEach((r) => { if (r.email === email) r.used = 1; });
      DB.resets.push({ id: ++DB.seq, email, code_hash: await pwHash(code), created_at: now(), tries: 0, used: 0 });
      audit('reset_diminta', email, 'mode demo aplikasi', u);
      // Aplikasi tanpa server email: kode ditampilkan di layar (mode demo), sama seperti website saat SMTP belum diatur.
      Object.assign(res, { demo: true, demo_kode: code, catatan: 'Mode demo aplikasi: belum tersambung ke server email, jadi kode ditampilkan di layar.' });
    }
    return res;
  };
  R['POST auth/reset'] = async (b) => {
    const email = str(b.email, 160).trim().toLowerCase(), baru = str(b.baru);
    const r = DB.resets.filter((x) => x.email === email && !x.used).pop();
    if (!r || now() - r.created_at > RESET_TTL) fail('Kode sudah kedaluwarsa. Minta kode baru.', 400, 'code_expired');
    if (r.tries >= CODE_MAX_TRY) fail('Terlalu banyak kode salah. Minta kode baru.', 429, 'code_locked');
    if (!(await pwVerify(str(b.kode).replace(/\D/g, ''), r.code_hash))) { r.tries++; fail(`Kode salah. Sisa ${Math.max(0, CODE_MAX_TRY - r.tries)} percobaan.`, 400, 'code_wrong'); }
    const u = DB.users.find((x) => x.email === email && x.role === 'investor');
    if (!u) fail('Akun tidak ditemukan', 404);
    const p = passwordProblem(baru, email); if (p) fail(p);
    u.password = await pwHash(baru);
    DB.resets.forEach((x) => { if (x.email === email) x.used = 1; });
    DB.sessions = DB.sessions.filter((s) => s.user_id !== u.id);
    audit('reset_sandi', email, 'lewat kode email', u);
    return { ok: true };
  };
  R['POST auth/reset-otp'] = async (b) => {
    const email = str(b.email, 160).trim().toLowerCase();
    if (!rate('rt:' + email, CODE_MAX_TRY, RESET_TTL)) fail('Terlalu banyak percobaan. Tunggu 15 menit.', 429, 'reset_limit');
    const u = DB.users.find((x) => x.email === email && x.role === 'pendata');
    const sec = u ? await totpSecret(u) : null;
    if (!u || u.totp_on !== 1 || !sec) fail('Akun belum mengaktifkan Google Authenticator. Hubungi admin DPMPTSP untuk reset kata sandi.', 400, 'no_totp');
    const st = await totpCheck(sec, b.kode, u.totp_last);
    if (st === null) fail('Kode Google Authenticator salah', 400, 'otp_wrong');
    const p = passwordProblem(str(b.baru), email); if (p) fail(p);
    u.password = await pwHash(str(b.baru)); u.totp_last = st;
    DB.sessions = DB.sessions.filter((s) => s.user_id !== u.id);
    audit('reset_sandi', email, 'lewat Google Authenticator', u);
    return { ok: true };
  };

  R['POST sync'] = async (b, q, tok) => {
    const u = await need(tok, 'pendata');
    const results = [];
    for (const it of b.items || []) {
      const pid = str(it.id, 64), data = it.data;
      const photos = (it.photos || []).slice(0, 3);
      const docs = [];
      for (const f of (it.docs || []).slice(0, 3)) {
        const m = /^data:([\w/+.-]+);base64,(.+)$/s.exec(f?.url || ''); if (!m) fail('Lampiran dokumen tidak terbaca');
        const raw = unb64(m[2]); const mime = sniff(raw); if (!mime) fail('Dokumen harus PDF atau foto JPG/PNG/WebP');
        if (raw.length > 4 * 1024 * 1024) fail('Dokumen terlalu besar (maks. 4 MB)');
        docs.push({ name: str(f.name, 80) || 'dokumen', type: mime, size: raw.length, url: `data:${mime};base64,${m[2]}` });
      }
      if (!pid || !data || typeof data !== 'object' || !str(data.nama).trim()) { results.push({ id: pid, error: 'Data tidak lengkap' }); continue; }
      data.tambahan = (Array.isArray(data.tambahan) ? data.tambahan : []).slice(0, 10)
        .map((x) => ({ k: str(x && x.k).slice(0, 40).trim(), v: str(x && x.v).slice(0, 200).trim() })).filter((x) => x.k && x.v);
      const r = DB.potensi.find((x) => x.id === pid), t = now();
      if (!r) {
        data.pendata = u.nama;
        DB.potensi.push({ id: pid, data, version: 1, status: S_MENUNGGU, level: 1, catatan: null, created_at: t, updated_at: t, updated_by: 'pendata' });
        await kvPut('blob', 'ph:' + pid, photos); await kvPut('blob', 'dk:' + pid, docs);
        results.push({ id: pid, ok: true, version: 1, status: S_MENUNGGU });
      } else if (it.force || r.version === +(it.baseVersion ?? -1)) {
        Object.assign(r, { data, version: r.version + 1, status: S_MENUNGGU, catatan: null, updated_at: t, updated_by: 'pendata' });
        if (photos.length) await kvPut('blob', 'ph:' + pid, photos);
        if (docs.length) await kvPut('blob', 'dk:' + pid, docs);
        results.push({ id: pid, ok: true, version: r.version, status: S_MENUNGGU });
      } else {
        results.push({ id: pid, conflict: true, server: await potDict(r) });
      }
    }
    return { results };
  };
  R['GET potensi'] = async (b, q, tok) => {
    const u = await currentUser(tok);
    const items = [];
    for (const r of [...DB.potensi].sort((x, y) => y.updated_at - x.updated_at)) { const x = visibleFor(await potDict(r), u); if (x) items.push(x); }
    return { items, time: now(), role: u?.role || 'tamu' };
  };
  R['GET potensi/:id'] = async (b, q, tok, pid) => {
    const r = DB.potensi.find((x) => x.id === pid);
    const item = r ? visibleFor(await potDict(r, true), await currentUser(tok)) : null;
    if (!item) fail('Data tidak ditemukan', 404);
    return item;
  };

  const minatDict = (r) => ({ ...r, potensiId: r.potensi_id, createdAt: r.created_at });
  R['GET minat/saya'] = async (b, q, tok) => { const u = await need(tok, 'investor'); return { items: DB.minat.filter((m) => m.user_id === u.id).sort((x, y) => y.created_at - x.created_at).map(minatDict) }; };
  R['POST minat'] = async (b, q, tok) => {
    const u = await need(tok, 'investor');
    const mid = str(b.id, 64);
    if (!mid || !b.potensiId) fail('Peluang wajib dipilih');
    if (kycStatus(u.id).status !== 'Terverifikasi') fail('Data diri Anda belum diverifikasi DPMPTSP. Lengkapi verifikasi data diri sebelum mengajukan minat.', 403, 'kyc_required');
    const old = DB.minat.find((m) => m.id === mid); if (old) return { ok: true, kode: old.kode, id: mid };
    const kode = 'MIN-2026-' + String(DB.minat.length + 138).padStart(4, '0');
    DB.minat.push({ id: mid, kode, potensi_id: str(b.potensiId, 64), nama: (str(b.nama).trim() || u.nama).slice(0, 120), perusahaan: str(b.perusahaan || u.perusahaan, 160),
      kontak: (str(b.kontak).trim() || u.email).slice(0, 160), nilai: str(b.nilai, 40), pesan: str(b.pesan, 2000), status: 'Baru', created_at: now(), user_id: u.id });
    return { ok: true, kode, id: mid };
  };

  R['GET kyc'] = async (b, q, tok) => {
    const u = await need(tok, 'investor');
    const r = DB.kyc.find((x) => x.user_id === u.id);
    const d = r?.data ? JSON.parse(await unseal(r.data) || '{}') : {};
    return { status: kycStatus(u.id), data: d, files: kycFiles(u.id) };
  };
  R['POST kyc'] = async (b, q, tok) => {
    const u = await need(tok, 'investor');
    const d = {};
    for (const [k, v] of Object.entries(b.data || {})) d[k] = typeof v === 'string' ? v.trim().slice(0, 300) : v;
    d.sektor = (Array.isArray(d.sektor) ? d.sektor : []).map((x) => str(x, 30)).slice(0, 6);
    if (!b.setuju) fail('Centang pernyataan dan persetujuan pemrosesan data pribadi');
    const p = kycValidate(d); if (p) fail(p);
    const r = DB.kyc.find((x) => x.user_id === u.id);
    if (r && ['Menunggu', 'Terverifikasi'].includes(r.status)) fail('Data Anda sedang ditinjau atau sudah terverifikasi', 409);
    const ih = await idHash(d.idNomor);
    if (DB.kyc.some((x) => x.id_hash === ih && x.user_id !== u.id && x.status !== 'Ditolak')) { audit('kyc_identitas_ganda', u.id, '', u); fail('Nomor identitas ini sudah dipakai akun lain. Hubungi DPMPTSP bila ini keliru.', 409); }
    for (const [jenis, url] of Object.entries(b.files || {})) {
      if (!KYC_JENIS.includes(jenis) || typeof url !== 'string' || !url) continue;
      const m = /^data:([\w/+.-]+);base64,(.+)$/s.exec(url); if (!m) fail(`Berkas ${jenis} tidak terbaca`);
      let raw; try { raw = unb64(m[2]); } catch { fail(`Berkas ${jenis} rusak`); }
      const mime = sniff(raw); if (!mime) fail(`Berkas ${jenis} harus foto JPG/PNG/WebP atau PDF`);
      if (raw.length > 4 * 1024 * 1024) fail(`Berkas ${jenis} terlalu besar (maks. 4 MB)`);
      await saveKycFile(u.id, jenis, raw, mime);
    }
    const have = DB.files.filter((f) => f.user_id === u.id).map((f) => f.jenis);
    const missing = ['identitas', 'selfie', ...(d.jenis === 'badan' ? ['nib', 'npwp'] : [])].filter((x) => !have.includes(x)).sort();
    if (missing.length) { const L = { identitas: 'foto KTP/paspor', selfie: 'swafoto dengan identitas', nib: 'dokumen NIB', npwp: 'kartu NPWP' }; fail('Unggah ' + missing.map((x) => L[x]).join(', ')); }
    const blob = await seal(JSON.stringify(d)), t = now();
    if (r) Object.assign(r, { data: blob, status: 'Menunggu', alasan: null, id_hash: ih, submitted_at: t, reviewed_at: null, reviewed_by: null });
    else DB.kyc.push({ user_id: u.id, data: blob, status: 'Menunggu', alasan: null, id_hash: ih, submitted_at: t, reviewed_at: null, reviewed_by: null });
    Object.assign(u, { nama: d.nama.slice(0, 120), telepon: d.telepon.slice(0, 40), perusahaan: (d.usahaNama || u.perusahaan || '').slice(0, 160) });
    audit('kyc_dikirim', u.id, d.jenis, u);
    return { ok: true, status: kycStatus(u.id) };
  };

  // Nama tempat dari koordinat: langsung ke OpenStreetMap dari HP, hasilnya disimpan di perangkat.
  R['GET geo/reverse'] = async (b, q, tok) => {
    await need(tok, 'pendata');
    const lat = parseFloat(q.get('lat')), lon = parseFloat(q.get('lon'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) fail('Koordinat tidak valid');
    const k = lat.toFixed(4) + ',' + lon.toFixed(4);
    if (DB.geo[k]) return { ...DB.geo[k], cache: true };
    let j = null;
    try {
      const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 7000);
      const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&zoom=18&addressdetails=1&accept-language=id`, { signal: ctl.signal, headers: { Accept: 'application/json' } });
      clearTimeout(tm); if (r.ok) j = await r.json();
    } catch { j = null; }
    if (!j || !j.address) fail('Nama tempat belum bisa dibaca (tidak ada internet)', 502, 'geo_offline');
    const a = j.address, pick = (ks) => { for (const x of ks) if (a[x]) return String(a[x]); return ''; };
    const res = { jalan: pick(['road', 'pedestrian', 'footway', 'path', 'track']), kampung: pick(['village', 'hamlet', 'suburb', 'neighbourhood', 'quarter', 'isolated_dwelling']),
      distrik: pick(['city_district', 'municipality', 'district', 'subdistrict', 'town']), kabupaten: pick(['county', 'regency', 'city']),
      provinsi: pick(['state', 'province', 'region']), negara: pick(['country']), label: String(j.display_name || ''), sumber: 'osm' };
    if (res.kabupaten && !/^(kabupaten|kota)\b/i.test(res.kabupaten)) res.kabupaten = 'Kabupaten ' + res.kabupaten;
    DB.geo[k] = res;
    return res;
  };

  const ADMIN_ONLY = () => fail(ADMIN_PC_ONLY, 403, 'admin_pc_only');
  ['GET minat', 'POST reset', 'GET admin/kyc', 'GET admin/kyc/:id', 'POST admin/kyc/:id', 'GET admin/audit',
   'POST potensi/:id/verifikasi', 'POST potensi/:id/level', 'POST potensi/:id/ubah', 'POST minat/:id/status'].forEach((k) => { R[k] = ADMIN_ONLY; });

  function route(method, p) {
    if (R[method + ' ' + p]) return [R[method + ' ' + p], []];
    for (const k of Object.keys(R)) {
      const [m, pat] = k.split(' ');
      if (m !== method || !pat.includes(':')) continue;
      const re = new RegExp('^' + pat.replace(/:\w+/g, '([^/]+)') + '$');
      const mm = re.exec(p); if (mm) return [R[k], mm.slice(1).map(decodeURIComponent)];
    }
    return [null, []];
  }

  // antrean agar dua permintaan tidak mengubah database bersamaan
  let chain = Promise.resolve();
  async function request(path, opts = {}) {
    const run = async () => {
      await boot();
      const [p, qs] = path.replace(/^\/api\//, '').split('?');
      const method = (opts.method || 'GET').toUpperCase();
      const [fn, params] = route(method, p);
      if (!fn) fail('Alamat API tidak ditemukan', 404);
      const body = opts.body ? JSON.parse(JSON.stringify(opts.body)) : {};
      const out = await fn(body, new URLSearchParams(qs || ''), opts.token || '', ...params);
      if (method !== 'GET' || p === 'potensi' || p.startsWith('auth/')) await save();
      return JSON.parse(JSON.stringify(out));
    };
    const res = chain.then(run, run);
    chain = res.catch(() => {});
    return res;
  }

  /** Berkas KYC milik investor yang sedang masuk, sebagai Blob (dibuka dari layar verifikasi data diri). */
  async function file(fid, token) {
    await boot();
    const u = await need(token, 'investor');
    const f = DB.files.find((x) => x.id === fid && x.user_id === u.id);
    if (!f) fail('Berkas tidak ditemukan', 404);
    const raw = await unsealBytes(await kvGet('blob', 'kyc:' + fid));
    return new Blob([raw], { type: f.mime });
  }

  /** Hapus seluruh data di HP dan kembali ke data contoh. */
  async function resetAll() { await boot(); for (const f of DB.files) await kvDel('blob', 'kyc:' + f.id); for (const p of DB.potensi) { await kvDel('blob', 'ph:' + p.id); await kvDel('blob', 'dk:' + p.id); } await install(); }

  window.KLocal = { request, file, resetAll, ready: boot, _totpAt: totpAt };
  boot().catch((e) => console.error('[khenambay] server lokal gagal disiapkan', e));
})();
