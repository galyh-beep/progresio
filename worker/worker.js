/**
 * ============================================================================
 * PROGRESIO — Backend Cloudflare Workers (migrasi dari GAS Batch 2)
 * "Cerdas Mencatat, Fokus Melangkah Maju"
 * ============================================================================
 * Backend single-user (hanya Ardian) untuk PWA Progresio.
 * Menggantikan Code.gs (Google Apps Script) dengan kontrak API yang SAMA
 * PERSIS, supaya perubahan di PWA minimal: ganti base URL + ganti login
 * PIN menjadi "Masuk dengan Google" (ID token). GAS tetap jalan sebagai
 * fallback sampai Worker ini terbukti di akun Ardian.
 *
 * Arsitektur:
 *   PWA (origin allowlist) --HTTPS+JSON--> Worker ini --REST-->
 *   Google Sheets API (Progresio_DB) + Google Drive API (eviden)
 *   + Gemini API (otak AI server). Semua lewat service account.
 *
 * KEAMANAN — baca sebelum menyentuh file ini:
 *   - TIDAK ADA rahasia di file ini. Semua rahasia hidup sebagai Worker
 *     secrets (env): GEMINI_API_KEY, SA_CLIENT_EMAIL, SA_PRIVATE_KEY,
 *     SESSION_SECRET, TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET.
 *   - Nilai non-rahasia hidup sebagai [vars] di wrangler.toml:
 *     OWNER_EMAIL, GOOGLE_CLIENT_ID, SPREADSHEET_ID, DRIVE_ROOT_FOLDER_ID,
 *     ALLOWED_ORIGINS, MODEL_UTAMA, TELEGRAM_CHAT_ID.
 *   - Setiap request (kecuali ping & loginGoogle) wajib membawa token sesi
 *     di body JSON — token itu JWT HS256 yang diterbitkan Worker setelah
 *     verifikasi ID token Google (aud/iss/exp + email == OWNER_EMAIL).
 *   - CORS: hanya origin yang terdaftar di ALLOWED_ORIGINS yang di-echo.
 *     Tidak pernah "*".
 *   - PIN GAS TIDAK ADA di sini. Sesi 6 jam GAS diganti token sesi JWT 6 jam.
 *   - Log tidak pernah mencetak token, kunci, atau isi berkas.
 *
 * Batas paket Free (per docs Cloudflare 2026-11-25 — cek ulang saat deploy):
 *   100.000 request/hari · CPU 10 ms/request (fetch tidak dihitung) ·
 *   memori 128 MB · 50 subrequest/request · 6 koneksi simultan.
 *   Untuk single-user ini sangat longgar; yang mengikat adalah CPU 10 ms
 *   (jaga payload kecil) dan subrequest 50 (syncPush di-batch, lihat bawah).
 *
 * File pendamping: wrangler.toml, README.md (arsitektur + pemetaan aksi +
 * desain keamanan + rencana perubahan PWA), SETUP.md (checklist setup).
 * ============================================================================
 */
'use strict';

/* ============================ KONFIGURASI ================================= */
const NAMA_DB = 'Progresio_DB';
const NAMA_FOLDER_ROOT = 'Progresio_System';
// Urutan failover Gemini (keputusan Batch 1, 2026-11-22 — JANGAN diubah):
// utama paling lancar dulu; 3.8 terakhir (paling lambat & kuota paling kecil).
const AI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash'];
const MAKS_SPLIT_KEGIATAN = 5;        // satu pesan bisa dipecah sampai 5 kegiatan
const MAKS_BERKAS_PER_ENTRI = 20;
const MAKS_UKURAN_BERKAS = 10 * 1024 * 1024; // 10 MB per berkas eviden
const MAKS_FOTO_KE_GEMINI = 2;        // foto sebagai petunjuk AI, maks 2 (≤4 MB)
const MAKS_AKUN_TEPECAYA = 10;
const SESI_JAM = 6;                   // token sesi berlaku 6 jam
const TIMEOUT_GEMINI_MS = 30000;
const TIMEOUT_GOOGLE_MS = 30000;
const ZONA_WAKTU = 'Asia/Jakarta';
const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const DRIVE_BASE = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3/files';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
// Scope Drive PENUH (bukan drive.file): token SA harus bisa melihat pohon
// folder yang dibuat GAS atas nama pemilik — dengan drive.file, SA tidak
// melihat folder milik pengguna itu dan membangun pohon paralel sendiri
// (folder kegiatan jatuh di "Dibagikan kepada saya", bukan di Eviden_Kinerja).
// Ini TIDAK membuka seluruh Drive pemilik ke SA: SA tetap hanya bisa
// membuka berkas yang dibagikan kepadanya atau yang ia buat sendiri.
const SA_SCOPE = 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive';
// Batas verifikasi folder terbuka per panggilan (hemat subrequest).
const MAKS_CEK_FOLDER_TERBUKA = 40;
// Rate limit darurat per isolate (best-effort; lihat README soal binding).
const RATE_LIMIT_PER_MENIT = 120;

/* Nama sheet (tetap — jangan diganti, PWA & rumus bergantung padanya). */
const SHEET_PROFIL_ = 'Profil_Pegawai';
const SHEET_RHK_ = 'RHK_Config';
const SHEET_LOG_ = 'Log_Kerja';
const SHEET_DASH_ = 'Dashboard_Kalkulasi';
const SHEET_ARSIP_ = 'Arsip_Laporan';
const SHEET_SET_ = 'Pengaturan_Sistem';

const HEADER_PROFIL_ = ['Nama', 'NIP', 'Pangkat_Golongan', 'Jabatan',
  'Unit_Kerja', 'Nama_Atasan', 'NIP_Atasan', 'Jabatan_Atasan', 'Email',
  'Zona_Waktu', 'Diperbarui', 'Label_NIP', 'Unit_Organisasi', 'Nama_Sapaan'];
const HEADER_RHK_ = ['ID_RHK', 'Nama_RHK', 'Rencana_Aksi', 'Kata_Kunci',
  'Target_Kuantitas', 'Target_Waktu', 'Satuan', 'Aturan_Hitung',
  'Durasi_Standar_Menit', 'Akses_Eviden', 'Aktif', 'Diperbarui',
  'Kategori_Laporan', 'Output'];
/* Log_Kerja: kolom C–I adalah 7 kolom e-Kinerja PERSIS berurutan —
   Rencana Aksi | Tanggal | Jam Mulai | Jam Selesai | Uraian Pekerjaan |
   Realisasi | Link Bukti Dukung — siap salin ke e-Kinerja.
   Kolom A–B dan J–S adalah kolom internal Progresio. */
const HEADER_LOG_ = ['ID_Log', 'Timestamp', 'Rencana_Aksi', 'Tanggal',
  'Jam_Mulai', 'Jam_Selesai', 'Uraian_Pekerjaan', 'Realisasi',
  'Link_Bukti_Dukung', 'ID_RHK', 'Jumlah', 'Satuan', 'Durasi_Menit',
  'Folder_Eviden_ID', 'Folder_Eviden_URL', 'Akses_Eviden', 'Sumber',
  'Client_ID', 'Diperbarui', 'Mode_Kerja'];
const KOL_LOG_ = {};
HEADER_LOG_.forEach((h, i) => { KOL_LOG_[h] = i + 1; });
const HEADER_ARSIP_ = ['ID_Arsip', 'Bulan_Tahun', 'Tipe_Laporan', 'Judul',
  'URL_Google_Doc', 'URL_PDF', 'Jumlah_Entri', 'Waktu_Generate', 'Dibuat_Oleh'];
const HEADER_SET_ = ['Kunci', 'Nilai', 'Keterangan'];
const BULAN_ID_ = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
/* Nama folder bulan: "01 - Januari" ... "12 - Desember", supaya urutan
   abjad = urutan bulan. Folder lama bernama polos ("November") dipakai
   lagi (dan diganti namanya ke bentuk baru) bila sudah ada. */
function namaBulan_(i) { return String(i + 1).padStart(2, '0') + ' - ' + BULAN_ID_[i]; }
const TIPE_EVIDEN_BOLEH_ = ['image/', 'video/', 'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain'];
const FOLDER_MIME_ = 'application/vnd.google-apps.folder';

/* ============================ UTILITAS UMUM =============================== */
const te_ = new TextEncoder();
const td_ = new TextDecoder();

function b64urlEncode_(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function b64urlDecode_(str) {
  const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function b64urlJson_(obj) {
  return b64urlEncode_(te_.encode(JSON.stringify(obj)));
}
function jsonParseAman_(teks) {
  try { return JSON.parse(teks); } catch (e) { return null; }
}
function tidur_(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function stempel_() {
  // 'yyyy-MM-dd HH:mm:ss' Asia/Jakarta — tanpa library tanggal.
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONA_WAKTU, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const p = {};
  f.formatToParts(new Date()).forEach((x) => { p[x.type] = x.value; });
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}
function pad2_(n) { return String(n).padStart(2, '0'); }
/* Terima tanggal "YYYY-MM-DD" (format PWA) atau Date; kembalikan Date lokal. */
function parseTanggal_(v) {
  if (v instanceof Date) return v;
  const s = String(v || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}
function kunciTanggal_(v) {
  const d = parseTanggal_(v);
  if (!d) return '';
  return `${d.getFullYear()}-${pad2_(d.getMonth() + 1)}-${pad2_(d.getDate())}`;
}
/* Sel spreadsheet bisa berisi: string 'YYYY-MM-DD' (tulisan GAS/Worker),
   string 'DD/MM/YYYY' (tampilan lokal), atau nomor serial tanggal Sheets
   (bila selnya bertipe tanggal). Ketiganya dinormalisasi ke 'YYYY-MM-DD'. */
function parseTanggalSel_(v) {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'number' && isFinite(v) && v > 20000 && v < 80000) {
    // Serial Sheets: hari sejak 1899-12-30.
    const d = new Date(Math.round((v - 25569) * 86400 * 1000));
    return `${d.getUTCFullYear()}-${pad2_(d.getUTCMonth() + 1)}-${pad2_(d.getUTCDate())}`;
  }
  const s = String(v).trim();
  const mId = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (mId) return `${mId[3]}-${pad2_(mId[2])}-${pad2_(mId[1])}`;
  return kunciTanggal_(s);
}
function triwulanDari_(d) {
  const q = Math.floor(d.getMonth() / 3); // 0..3
  return { nomor: q + 1, romawi: ['I', 'II', 'III', 'IV'][q],
    folder: 'Triwulan ' + ['I', 'II', 'III', 'IV'][q] };
}
/* Jam diterima sebagai "HH:MM" atau "HH.MM" (format PWA); keluaran "HH:MM". */
function normalJam_(v) {
  if (v === null || v === undefined || v === '') return '';
  const s = String(v).trim().replace('.', ':');
  const m = s.match(/^(\d{1,2}):(\d{2})/);
  if (!m) return '';
  const h = Number(m[1]), mn = Number(m[2]);
  if (h > 23 || mn > 59) return '';
  return pad2_(h) + ':' + pad2_(mn);
}
function jamKeMenit_(jam) {
  const j = normalJam_(jam);
  if (!j) return null;
  const p = j.split(':');
  return Number(p[0]) * 60 + Number(p[1]);
}
/* Durasi SELALU dihitung ulang dari jam oleh kode — tidak pernah dipercaya
   dari AI maupun dari klien (aturan Batch 1). */
function hitungDurasiMenit_(mulai, selesai) {
  const a = jamKeMenit_(mulai), b = jamKeMenit_(selesai);
  if (a === null || b === null) return 0;
  return b > a ? b - a : 0;
}
function validasiJam_(mulai, selesai) {
  const a = jamKeMenit_(mulai), b = jamKeMenit_(selesai);
  if (a === null || b === null) return { ok: false, msg: 'Jam mulai & selesai wajib lengkap' };
  if (b <= a) return { ok: false, msg: 'Jam selesai harus setelah jam mulai' };
  if (b - a > 12 * 60) return { ok: false, msg: 'Durasi lebih dari 12 jam — periksa lagi jamnya' };
  return { ok: true, msg: '' };
}
function idBaru_(awalan) {
  return awalan + crypto.randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();
}
function bersihTeks_(v, maks) {
  const s = String(v === null || v === undefined ? '' : v).trim();
  return maks ? s.slice(0, maks) : s;
}
/* USER_ENTERED menafsir "=..." sebagai rumus — netralkan teks yang diawali
   operator rumus dengan penanda teks Sheets (apostrof, bukan bagian nilai). */
function amanSel_(v) {
  if (typeof v === 'string' && /^[=+\-@]/.test(v)) return "'" + v;
  return v;
}
function kolomHuruf_(n) {
  let s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
function bandingWaktu_(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

/* ====================== RESPON JSON + CORS ================================ */
/* CORS allowlist: env.ALLOWED_ORIGINS = daftar origin persis dipisah koma,
   mis. "https://galyh-beep.github.io,https://muse.ai". Hanya origin yang
   terdaftar yang di-echo; tidak pernah "*". Request tanpa header Origin
   (curl, server-ke-server) tidak butuh CORS dan tetap dilayani. */
function asalDiizinkan_(request, env) {
  const origin = request.headers.get('Origin') || '';
  if (!origin) return '';
  const daftar = String(env.ALLOWED_ORIGINS || '').split(',')
    .map((s) => s.trim()).filter(Boolean);
  return daftar.includes(origin) ? origin : '';
}
function headerCors_(request, env) {
  const h = { 'Vary': 'Origin' };
  const origin = asalDiizinkan_(request, env);
  if (origin) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Content-Type, Authorization';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}
function jsonOut_(obj, status, request, env) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headerCors_(request, env) },
  });
}
function hasilOk_(data, request, env) {
  return jsonOut_({ ok: true, ...(data || {}) }, 200, request, env);
}
function hasilGagal_(pesan, kode, request, env, status) {
  return jsonOut_({ ok: false, error: String(pesan || 'Gagal'), kode: kode || 'ERROR' },
    status || 200, request, env);
}

/* ================= RATE LIMIT DARURAT (per isolate, best-effort) ========== */
/* Bukan akuntansi akurat lintas lokasi — hanya penahan penyalahgunaan kasar
   untuk single-user. Jalur yang akurat adalah binding [[ratelimits]]
   (lihat wrangler.toml — opsional, ketersediaan di Free belum terkonfirmasi). */
const emberRate_ = new Map(); // ip -> {sisa, reset}
function rateLimitLolos_(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'tanpa-ip';
  const kini = Date.now();
  let e = emberRate_.get(ip);
  if (!e || kini > e.reset) { e = { sisa: RATE_LIMIT_PER_MENIT, reset: kini + 60000 }; emberRate_.set(ip, e); }
  if (e.sisa <= 0) return false;
  e.sisa -= 1;
  if (emberRate_.size > 1000) emberRate_.clear();
  return true;
}

/* ==================== SESI: JWT HS256 BUATAN SENDIRI ===================== */
/* Menggantikan PIN + sesi server-side GAS. Setelah login Google berhasil,
   Worker menerbitkan token sesi JWT (HS256, rahasia SESSION_SECRET) yang
   berlaku 6 jam. Token dibawa klien di body JSON (field "token") — sama
   seperti kontrak GAS — dan diverifikasi di sini pada setiap action.
   Logout bersifat klien (buang token); server tidak bisa mencabut JWT yang
   sudah terbit sebelum kedaluwarsanya — mitigasinya: umur pendek (6 jam)
   dan SESSION_SECRET bisa dirotasi (semua sesi lama langsung mati). */
async function kunciHmac_(env) {
  const rahasia = String(env.SESSION_SECRET || '');
  if (!rahasia) throw new Error('SESSION_SECRET belum diisi (Worker secret).');
  return crypto.subtle.importKey('raw', te_.encode(rahasia),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function buatTokenSesi_(env, email, sub) {
  const kini = Math.floor(Date.now() / 1000);
  const header = b64urlJson_({ alg: 'HS256', typ: 'JWT' });
  const payload = b64urlJson_({ email, sub, iat: kini, exp: kini + SESI_JAM * 3600 });
  const data = `${header}.${payload}`;
  const key = await kunciHmac_(env);
  const sig = await crypto.subtle.sign('HMAC', key, te_.encode(data));
  return { token: `${data}.${b64urlEncode_(sig)}`,
    berlakuSampai: new Date((kini + SESI_JAM * 3600) * 1000).toISOString() };
}
async function verifikasiTokenSesi_(env, token) {
  try {
    if (!token || typeof token !== 'string') return null;
    const bag = token.split('.');
    if (bag.length !== 3) return null;
    const key = await kunciHmac_(env);
    const ok = await crypto.subtle.verify('HMAC', key, b64urlDecode_(bag[2]),
      te_.encode(`${bag[0]}.${bag[1]}`));
    if (!ok) return null;
    const payload = JSON.parse(td_.decode(b64urlDecode_(bag[1])));
    if (!payload || !payload.email || !payload.exp) return null;
    if (payload.exp * 1000 <= Date.now()) return null; // kedaluwarsa
    const owner = String(env.OWNER_EMAIL || '').toLowerCase().trim();
    if (owner && String(payload.email).toLowerCase() !== owner) return null;
    if (env.OWNER_SUB && payload.sub !== env.OWNER_SUB) return null;
    return payload;
  } catch (e) { return null; }
}

/* ============ VERIFIKASI ID TOKEN GOOGLE ("Masuk dengan Google") ========== */
/* ID token adalah JWT RS256 dari Google. Verifikasi di server WAJIB:
   signature lewat JWKS resmi, lalu klaim aud/iss/exp, lalu email.
   Jangan pernah percaya payload JWT tanpa verifikasi signature — payload
   hanya base64 dan bisa dipalsukan siapa pun. Endpoint tokeninfo Google
   TIDAK dipakai (Google: hanya untuk debug, bisa di-throttle, tanpa SLA).
   Umur ID token Google ~1 jam; ID token BUKAN token sesi — ia hanya
   dipakai sekali saat login, lalu Worker menerbitkan token sesinya sendiri. */
let jwksCache_ = { keys: null, diambil: 0, maxAgeMs: 3600000 };
async function ambilJwks_() {
  const kini = Date.now();
  if (jwksCache_.keys && kini - jwksCache_.diambil < jwksCache_.maxAgeMs) return jwksCache_.keys;
  const resp = await fetch(JWKS_URL, { signal: AbortSignal.timeout(TIMEOUT_GOOGLE_MS) });
  if (!resp.ok) throw new Error('Gagal mengambil kunci publik Google (HTTP ' + resp.status + ').');
  const cc = resp.headers.get('Cache-Control') || '';
  const m = cc.match(/max-age=(\d+)/);
  const data = await resp.json();
  jwksCache_ = { keys: data.keys || [], diambil: kini,
    maxAgeMs: m ? Number(m[1]) * 1000 : 3600000 };
  return jwksCache_.keys;
}
async function verifikasiIdToken_(env, idToken) {
  if (!idToken || typeof idToken !== 'string') {
    throw new Error('ID token Google kosong.');
  }
  const bag = idToken.split('.');
  if (bag.length !== 3) throw new Error('Format ID token tidak dikenal.');
  const header = jsonParseAman_(td_.decode(b64urlDecode_(bag[0])));
  if (!header || header.alg !== 'RS256' || !header.kid) {
    throw new Error('ID token bukan RS256 / tanpa kid.');
  }
  const kunci = await ambilJwks_();
  let jwk = kunci.find((k) => k.kid === header.kid);
  if (!jwk) {
    // Rotasi kunci: ambil ulang sekali sebelum menolak (kid-miss).
    jwksCache_.diambil = 0;
    const kunciBaru = await ambilJwks_();
    jwk = kunciBaru.find((k) => k.kid === header.kid);
    if (!jwk) throw new Error('Kunci penanda ID token tidak dikenal (kid).');
  }
  const key = await crypto.subtle.importKey('jwk', jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const sah = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key,
    b64urlDecode_(bag[2]), te_.encode(`${bag[0]}.${bag[1]}`));
  if (!sah) throw new Error('Tanda tangan ID token tidak sah.');
  const payload = jsonParseAman_(td_.decode(b64urlDecode_(bag[1])));
  if (!payload) throw new Error('Payload ID token tidak bisa dibaca.');
  const issSah = payload.iss === 'https://accounts.google.com' || payload.iss === 'accounts.google.com';
  if (!issSah) throw new Error('Penerbit ID token tidak dikenal (iss).');
  const clientId = String(env.GOOGLE_CLIENT_ID || '');
  if (!clientId) throw new Error('GOOGLE_CLIENT_ID belum diisi (Worker var).');
  if (payload.aud !== clientId) throw new Error('ID token bukan untuk aplikasi ini (aud).');
  const kini = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp <= kini - 120) {
    throw new Error('ID token sudah kedaluwarsa — masuk lagi dengan Google.');
  }
  const owner = String(env.OWNER_EMAIL || '').toLowerCase().trim();
  const email = String(payload.email || '').toLowerCase();
  if (!owner) throw new Error('OWNER_EMAIL belum diisi (Worker var).');
  if (email !== owner) throw new Error('Akun Google ini bukan pemilik Progresio.');
  if (payload.email_verified !== true) {
    throw new Error('Email Google belum terverifikasi.');
  }
  if (env.OWNER_SUB && payload.sub !== env.OWNER_SUB) {
    throw new Error('Identitas Google tidak cocok (sub).');
  }
  return { email, sub: payload.sub || '', nama: payload.name || '' };
}

/* ==================== SERVICE ACCOUNT: ACCESS TOKEN ======================= */
/* Pola zero-dependency (tanpa googleapis): JWT RS256 ditandatangani dengan
   Web Crypto, ditukar ke access token OAuth2, di-cache per isolate sampai
   mendekati kedaluwarsa. Kunci privat TIDAK PERNAH keluar dari Worker. */
let saTokenCache_ = { token: '', sampai: 0 };
function saPrivateKeyDer_(env) {
  const pem = String(env.SA_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  const isi = pem.replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  if (!isi) throw new Error('SA_PRIVATE_KEY belum diisi (Worker secret).');
  return b64urlDecode_(isi.replace(/-/g, '+').replace(/_/g, '/'));
}
async function tokenServiceAccount_(env, paksaBaru) {
  const kini = Math.floor(Date.now() / 1000);
  if (!paksaBaru && saTokenCache_.token && saTokenCache_.sampai > kini + 120) {
    return saTokenCache_.token;
  }
  const emailSa = String(env.SA_CLIENT_EMAIL || '').trim();
  if (!emailSa) throw new Error('SA_CLIENT_EMAIL belum diisi (Worker secret).');
  const der = saPrivateKeyDer_(env);
  const key = await crypto.subtle.importKey('pkcs8', der,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const header = b64urlJson_({ alg: 'RS256', typ: 'JWT' });
  const klaim = b64urlJson_({ iss: emailSa, scope: SA_SCOPE,
    aud: TOKEN_URL, iat: kini, exp: kini + 3600 });
  const data = `${header}.${klaim}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, te_.encode(data));
  const jwt = `${data}.${b64urlEncode_(sig)}`;
  const resp = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') +
      '&assertion=' + encodeURIComponent(jwt),
    signal: AbortSignal.timeout(TIMEOUT_GOOGLE_MS),
  });
  const j = await resp.json().catch(() => ({}));
  if (!resp.ok || !j.access_token) {
    throw new Error('Gagal menukar token service account (HTTP ' + resp.status + ').');
  }
  saTokenCache_ = { token: j.access_token, sampai: kini + (j.expires_in || 3600) };
  return saTokenCache_.token;
}
/* Satu titik panggil API Google: Bearer token + retry sekali bila 401. */
async function gapiFetch_(env, url, opsi) {
  const o = opsi || {};
  const kirim = async (token) => fetch(url, {
    ...o,
    headers: { Authorization: 'Bearer ' + token, ...(o.headers || {}) },
    signal: AbortSignal.timeout(o.timeoutMs || TIMEOUT_GOOGLE_MS),
  });
  let token = await tokenServiceAccount_(env, false);
  let resp = await kirim(token);
  if (resp.status === 401) {
    token = await tokenServiceAccount_(env, true);
    resp = await kirim(token);
  }
  return resp;
}
async function gapiJson_(env, url, opsi) {
  const resp = await gapiFetch_(env, url, opsi);
  const teks = await resp.text();
  const j = jsonParseAman_(teks);
  if (!resp.ok) {
    const msg = (j && j.error && (j.error.message || j.error.status)) || ('HTTP ' + resp.status);
    const err = new Error('Google API: ' + msg);
    err.http = resp.status;
    throw err;
  }
  return j || {};
}

/* ==================== KLIEN SHEETS API v4 ================================= */
function spreadsheetId_(env) {
  const id = String(env.SPREADSHEET_ID || '').trim();
  if (!id) throw new Error('SPREADSHEET_ID belum diisi (Worker var).');
  return id;
}
function rangeEncode_(range) {
  return encodeURIComponent(range).replace(/%20/g, '%20');
}
async function sheetsValuesGet_(env, range) {
  const url = `${SHEETS_BASE}/${spreadsheetId_(env)}/values/${rangeEncode_(range)}`;
  return gapiJson_(env, url);
}
async function sheetsValuesAppend_(env, range, values) {
  const url = `${SHEETS_BASE}/${spreadsheetId_(env)}/values/${rangeEncode_(range)}:append` +
    '?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS';
  return gapiJson_(env, url, { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ range, majorDimension: 'ROWS', values }) });
}
async function sheetsValuesUpdate_(env, range, values) {
  const url = `${SHEETS_BASE}/${spreadsheetId_(env)}/values/${rangeEncode_(range)}` +
    '?valueInputOption=USER_ENTERED';
  return gapiJson_(env, url, { method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ range, majorDimension: 'ROWS', values }) });
}
async function sheetsValuesBatchUpdate_(env, data) {
  const url = `${SHEETS_BASE}/${spreadsheetId_(env)}/values:batchUpdate`;
  return gapiJson_(env, url, { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }) });
}
async function sheetsStrukturBatch_(env, requests) {
  const url = `${SHEETS_BASE}/${spreadsheetId_(env)}:batchUpdate`;
  return gapiJson_(env, url, { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests }) });
}
/* Varian yang sama untuk spreadsheet lain (bukan database utama) — dipakai
   laporan Sheet yang dibuat baru per bulan. */
async function sheetsGetId_(env, spreadsheetId) {
  return gapiJson_(env, `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}?fields=sheets(properties(title,sheetId))`);
}
async function sheetsValuesBatchUpdateId_(env, spreadsheetId, data) {
  const url = `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`;
  return gapiJson_(env, url, { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }) });
}
async function sheetsStrukturBatchId_(env, spreadsheetId, requests) {
  const url = `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}:batchUpdate`;
  return gapiJson_(env, url, { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests }) });
}
/* Baca satu sheet penuh menjadi objek {header, rows, lastRow}.
   rows[i]._baris = nomor baris spreadsheet (1-based, header = 1). */
async function muatTabel_(env, namaSheet, header) {
  const res = await sheetsValuesGet_(env, `${namaSheet}!A1:${kolomHuruf_(header.length)}`);
  const values = Array.isArray(res.values) ? res.values : [];
  const head = values.length && values[0].length ? values[0].map(String) : header.slice();
  const rows = [];
  for (let i = 1; i < values.length; i++) {
    const o = { _baris: i + 1 };
    head.forEach((h, j) => { o[h] = values[i][j] === undefined ? '' : values[i][j]; });
    rows.push(o);
  }
  return { header: head, rows, lastRow: values.length };
}
function tulisSatuBaris_(tabel, namaSheet, barisNo, nilai) {
  const col = kolomHuruf_(nilai.length);
  return { range: `${namaSheet}!A${barisNo}:${col}${barisNo}`, values: [nilai.map(amanSel_)] };
}

/* ==================== KLIEN DRIVE API v3 ================================== */
function driveQuery_(q, fields, pageSize) {
  const p = new URLSearchParams({ q, fields: fields || 'files(id,name,mimeType,webViewLink)',
    pageSize: String(pageSize || 100) });
  return `${DRIVE_BASE}?${p.toString()}`;
}
async function driveList_(env, q, fields, pageSize) {
  const j = await gapiJson_(env, driveQuery_(q, fields, pageSize));
  return Array.isArray(j.files) ? j.files : [];
}
async function driveGet_(env, fileId, fields) {
  const f = fields || 'id,name,mimeType,webViewLink';
  return gapiJson_(env, `${DRIVE_BASE}/${encodeURIComponent(fileId)}?fields=${encodeURIComponent(f)}`);
}
async function driveBuatFolder_(env, nama, indukId) {
  const j = await gapiJson_(env, DRIVE_BASE, { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: nama, mimeType: FOLDER_MIME_,
      parents: indukId ? [indukId] : undefined }) });
  return j;
}
async function driveUbahNama_(env, fileId, nama) {
  return gapiJson_(env, `${DRIVE_BASE}/${encodeURIComponent(fileId)}`,
    { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: nama }) });
}
async function driveCariFolder_(env, nama, indukId) {
  const aman = String(nama).replace(/'/g, "\\'");
  const q = `mimeType = '${FOLDER_MIME_}' and name = '${aman}' and ` +
    (indukId ? `'${indukId}' in parents` : `'root' in parents`) + ' and trashed = false';
  const hasil = await driveList_(env, q, 'files(id,name)', 10);
  return hasil.length ? hasil[0] : null;
}
async function driveFolderAnak_(env, indukId, nama) {
  const ada = await driveCariFolder_(env, nama, indukId);
  if (ada) return ada;
  return driveBuatFolder_(env, nama, indukId);
}
async function driveIzin_(env, fileId) {
  const j = await gapiJson_(env,
    `${DRIVE_BASE}/${encodeURIComponent(fileId)}/permissions?fields=permissions(id,type,role,emailAddress)`);
  return Array.isArray(j.permissions) ? j.permissions : [];
}
async function driveTambahIzin_(env, fileId, body) {
  return gapiJson_(env, `${DRIVE_BASE}/${encodeURIComponent(fileId)}/permissions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });
}
async function driveHapusIzin_(env, fileId, permissionId) {
  await gapiFetch_(env, `${DRIVE_BASE}/${encodeURIComponent(fileId)}/permissions/${encodeURIComponent(permissionId)}`,
    { method: 'DELETE' });
}
/* Terapkan aturan akses ke folder kegiatan (sama seperti GAS):
   - "link"  : siapa saja dengan link, hanya-lihat (untuk dicek e-Kinerja)
   - "privat": link publik ditutup; hanya pemilik + akun tepercaya. */
async function terapkanAksesFolder_(env, folderId, akses) {
  const izin = await driveIzin_(env, folderId);
  const adaLink = izin.find((p) => p.type === 'anyone');
  if (akses === 'privat') {
    if (adaLink) await driveHapusIzin_(env, folderId, adaLink.id);
    const tepercaya = await akunTepercaya_(env);
    for (const email of tepercaya) {
      const sudah = izin.some((p) => p.type === 'user' &&
        String(p.emailAddress || '').toLowerCase() === email.toLowerCase());
      if (!sudah) {
        try { await driveTambahIzin_(env, folderId, { type: 'user', role: 'reader', emailAddress: email }); } catch (e) { /* lewati */ }
      }
    }
  } else if (!adaLink) {
    await driveTambahIzin_(env, folderId, { type: 'anyone', role: 'reader' });
  }
  const f = await driveGet_(env, folderId, 'id,webViewLink');
  return f.webViewLink || '';
}
/* Pastikan akun pemilik (OWNER_EMAIL) bisa MENULIS ke folder kegiatan.
   Latar: folder dibuat oleh service account sehingga SA yang menjadi
   pemiliknya; akun pengguna tidak punya peran tulis eksplisit di folder
   itu (pewarisan dari folder induk tidak memberi peran tulis), sehingga
   unggah langsung dari aplikasi ditolak Drive dengan "Insufficient
   permissions for the specified parent". Memberi peran writer kepada
   pemilik membuat unggah langsung bisa berjalan, tanpa mengubah siapa
   pemilik folder dan tanpa membuka folder ke publik. Idempotent:
   tidak menambah izin bila pemilik sudah writer/owner. */
async function pastikanPenulisFolder_(env, folderId) {
  const pemilik = String(env.OWNER_EMAIL || '').trim().toLowerCase();
  if (!pemilik || !folderId) return;
  const izin = await driveIzin_(env, folderId);
  const sudah = izin.some((p) => p.type === 'user' &&
    String(p.emailAddress || '').toLowerCase() === pemilik &&
    (p.role === 'writer' || p.role === 'owner' || p.role === 'organizer'));
  if (sudah) return;
  try {
    await driveTambahIzin_(env, folderId,
      { type: 'user', role: 'writer', emailAddress: pemilik });
  } catch (e) {
    throw new Error('Gagal memberi akses tulis folder ke ' + pemilik + ': ' +
      (e.message || String(e)));
  }
}
async function tutupAksesFolder_(env, folderId) {
  const izin = await driveIzin_(env, folderId);
  for (const p of izin) {
    if (p.type === 'anyone') await driveHapusIzin_(env, folderId, p.id);
  }
}
/* Unggah berkas ke Drive.
   ≤5 MB: multipart sekali jalan. >5 MB: resumable, potongan 8 MiB
   (kelipatan 256 KiB, syarat Google). Mengembalikan metadata file. */
function gabungBytes_(bagian) {
  let total = 0;
  bagian.forEach((b) => { total += b.length; });
  const out = new Uint8Array(total);
  let off = 0;
  bagian.forEach((b) => { out.set(b, off); off += b.length; });
  return out;
}
async function driveUnggah_(env, folderId, nama, mime, bytes) {
  const metadata = { name: nama, parents: [folderId] };
  if (bytes.length <= 5 * 1024 * 1024) {
    const batas = 'progresio-' + crypto.randomUUID().slice(0, 8);
    const head = te_.encode(`--${batas}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      JSON.stringify(metadata) + `\r\n--${batas}\r\nContent-Type: ${mime}\r\n\r\n`);
    const tail = te_.encode(`\r\n--${batas}--`);
    const body = gabungBytes_([head, bytes, tail]);
    const j = await gapiJson_(env, `${DRIVE_UPLOAD_BASE}?uploadType=multipart`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${batas}` },
      body,
      timeoutMs: 120000,
    });
    return { fileId: j.id, nama: j.name || nama, ukuran: Number(j.size) || bytes.length };
  }
  // Resumable.
  const sesi = await gapiFetch_(env, `${DRIVE_UPLOAD_BASE}?uploadType=resumable`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json',
      'X-Upload-Content-Type': mime,
      'X-Upload-Content-Length': String(bytes.length) },
    body: JSON.stringify(metadata),
    timeoutMs: 120000,
  });
  const lokasi = sesi.headers.get('Location');
  if (!sesi.ok || !lokasi) {
    throw new Error('Gagal memulai unggah resumable (HTTP ' + sesi.status + ').');
  }
  const CHUNK = 8 * 1024 * 1024;
  let fileJson = null;
  for (let awal = 0; awal < bytes.length; awal += CHUNK) {
    const akhir = Math.min(awal + CHUNK, bytes.length);
    const potong = bytes.slice(awal, akhir);
    const resp = await fetch(lokasi, {
      method: 'PUT',
      headers: { 'Content-Type': mime,
        'Content-Length': String(potong.length),
        'Content-Range': `bytes ${awal}-${akhir - 1}/${bytes.length}` },
      body: potong,
      signal: AbortSignal.timeout(120000),
    });
    if (resp.status === 308) continue; // lanjut potongan berikut
    if (!resp.ok) throw new Error('Unggah resumable gagal (HTTP ' + resp.status + ').');
    fileJson = await resp.json().catch(() => ({}));
  }
  if (!fileJson || !fileJson.id) throw new Error('Unggah resumable selesai tanpa metadata file.');
  return { fileId: fileJson.id, nama: fileJson.name || nama,
    ukuran: Number(fileJson.size) || bytes.length };
}

/* ================== PENGATURAN SISTEM (sheet, bukan properti) ============= */
/* GAS menyimpan non-rahasia di sheet Pengaturan_Sistem dan rahasia di Script
   Properties. Worker tidak punya Script Properties: semua non-rahasia di
   sheet ini; semua rahasia di Worker secrets. Akun tepercaya (dulu properti)
   kini juga di sheet ini sebagai JSON — transparan bagi PWA. */
async function ambilPengaturan_(env, kunci, bawaan) {
  try {
    const t = await muatTabel_(env, SHEET_SET_, HEADER_SET_);
    for (const r of t.rows) {
      if (String(r.Kunci) === kunci) return String(r.Nilai || '');
    }
  } catch (e) { /* abaikan */ }
  return bawaan || '';
}
async function tulisPengaturan_(env, kunci, nilai, keterangan) {
  const t = await muatTabel_(env, SHEET_SET_, HEADER_SET_);
  for (const r of t.rows) {
    if (String(r.Kunci) === kunci) {
      await sheetsValuesUpdate_(env, `${SHEET_SET_}!A${r._baris}:${kolomHuruf_(HEADER_SET_.length)}${r._baris}`,
        [[String(r.Kunci), String(nilai), String(r.Keterangan || keterangan || '')]]);
      return;
    }
  }
  await sheetsValuesAppend_(env, `${SHEET_SET_}!A1`,
    [[kunci, String(nilai), keterangan || '']]);
}
async function akunTepercaya_(env) {
  try {
    const arr = JSON.parse(await ambilPengaturan_(env, 'Akun_Tepercaya', '[]') || '[]');
    return Array.isArray(arr) ? arr.filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e)))
      .slice(0, MAKS_AKUN_TEPECAYA) : [];
  } catch (e) { return []; }
}
function modelUtama_(env, dariSheet) {
  const m = String(env.MODEL_UTAMA || dariSheet || '').trim();
  return AI_MODELS.includes(m) ? m : AI_MODELS[0];
}
function urutanModel_(env, dariSheet) {
  const utama = modelUtama_(env, dariSheet);
  return [utama].concat(AI_MODELS.filter((m) => m !== utama));
}

/* ====================== AKSES DRIVE: POHON FOLDER ========================= */
/* Ambil ID folder Drive dari tempelan pengguna: URL lengkap
   (.../drive/folders/<ID>...) atau ID polos. '' bila tak dikenali. */
function idFolderDari_(nilai) {
  const s = String(nilai || '').trim();
  if (!s) return '';
  const m = s.match(/\/folders\/([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{10,}$/.test(s)) return s;
  return '';
}
/* Periksa satu folder Drive lewat service account: harus ada, berupa
   folder, dan bisa dibaca. Kembalikan {id, nama} atau lempar galat jelas. */
async function periksaFolderDrive_(env, mentah) {
  const id = idFolderDari_(mentah);
  if (!id) {
    throw new Error('Tempelan tidak dikenali sebagai URL/ID folder Drive. Tempel alamat folder dari address bar Drive, mis. https://drive.google.com/drive/folders/<ID>.');
  }
  let info;
  try {
    info = await driveGet_(env, id, 'id,name,mimeType');
  } catch (e) {
    throw new Error('Folder Drive itu tidak ditemukan / tidak bisa diakses oleh service account (ID: ' + id + '). Pastikan foldernya ada dan sudah dibagikan ke service account sebagai Editor.');
  }
  if (!info || info.mimeType !== FOLDER_MIME_) {
    throw new Error('ID itu bukan folder Drive. Tempel URL folder, bukan berkas.');
  }
  return { id: info.id, nama: info.name };
}
/* ID folder utama dari Pengaturan (ditempel pengguna) atau environment. */
async function idFolderDrive_(env) {
  const dariPengaturan = String(await ambilPengaturan_(env, 'DRIVE_ROOT_FOLDER_ID', '') || '').trim();
  if (dariPengaturan) return { id: dariPengaturan, sumber: 'pengaturan' };
  const dariEnv = String(env.DRIVE_ROOT_FOLDER_ID || '').trim();
  if (dariEnv) return { id: dariEnv, sumber: 'environment' };
  return null;
}
async function folderRoot_(env) {
  // 0) Tempelan dari aplikasi untuk request ini (paling diutamakan).
  const override = String(env._driveRootFolderId || '').trim();
  if (override) {
    try {
      return await driveGet_(env, override, 'id,name');
    } catch (e) {
      throw new Error('Folder Drive utama (tempelan aplikasi, ID: ' + override + ') tidak ditemukan / tidak bisa diakses. Periksa tempelan URL/ID folder di Pengaturan, dan pastikan folder itu dibagikan ke service account sebagai Editor.');
    }
  }
  const cfg = await idFolderDrive_(env);
  if (cfg) {
    // ID eksplisit (tempelan pengguna / environment): bila tak bisa
    // dibaca, gagal jujur — jangan diam-diam membangun pohon paralel
    // di Drive service account (itu yang membuat folder kegiatan jatuh
    // di "Dibagikan kepada saya").
    try {
      return await driveGet_(env, cfg.id, 'id,name');
    } catch (e) {
      throw new Error('Folder Drive utama (' + cfg.sumber + ', ID: ' + cfg.id + ') tidak ditemukan / tidak bisa diakses. Periksa tempelan URL/ID folder di Pengaturan, dan pastikan folder itu dibagikan ke service account sebagai Editor.');
    }
  }
  const ketemu = await driveCariFolder_(env, NAMA_FOLDER_ROOT, null);
  if (ketemu) return ketemu;
  return driveBuatFolder_(env, NAMA_FOLDER_ROOT, null);
}
async function folderEvidenInduk_(env) {
  const root = await folderRoot_(env);
  return driveFolderAnak_(env, root.id, 'Eviden_Kinerja');
}
async function folderBulanEviden_(env, tanggalDate) {
  const induk = await folderEvidenInduk_(env);
  const th = await driveFolderAnak_(env, induk.id, String(tanggalDate.getFullYear()));
  const tw = await driveFolderAnak_(env, th.id, triwulanDari_(tanggalDate).folder);
  const mi = tanggalDate.getMonth();
  const baru = namaBulan_(mi);
  const adaBaru = await driveCariFolder_(env, baru, tw.id);
  if (adaBaru) return adaBaru;
  // Folder lama bernama polos ("November") dipakai lagi dan diganti
  // namanya ke bentuk baru, supaya tidak tercipta duplikat.
  const adaLama = await driveCariFolder_(env, BULAN_ID_[mi], tw.id);
  if (adaLama) {
    try { await driveUbahNama_(env, adaLama.id, baru); adaLama.name = baru; } catch (e) {}
    return adaLama;
  }
  return driveBuatFolder_(env, baru, tw.id);
}
async function folderKegiatan_(env, idLog, tanggalDate) {
  const nama = kunciTanggal_(tanggalDate) + '_' + idLog;
  return driveFolderAnak_(env, (await folderBulanEviden_(env, tanggalDate)).id, nama);
}
async function jumlahBerkasFolder_(env, folderId) {
  const hasil = await driveList_(env,
    `'${folderId}' in parents and trashed = false`, 'files(id)', MAKS_BERKAS_PER_ENTRI + 1);
  return hasil.length;
}

/* ============================ PROFIL & RHK ================================ */
function bacaProfilDari_(rows) {
  if (!rows.length) return {};
  const r = rows[0];
  return { nama: String(r.Nama || ''), nip: String(r.NIP || ''),
    pangkat: String(r.Pangkat_Golongan || ''), jabatan: String(r.Jabatan || ''),
    unit: String(r.Unit_Kerja || ''), atasan: String(r.Nama_Atasan || ''),
    nipAtasan: String(r.NIP_Atasan || ''), jabatanAtasan: String(r.Jabatan_Atasan || ''),
    email: String(r.Email || ''), zonaWaktu: String(r.Zona_Waktu || ZONA_WAKTU),
    labelNip: String(r.Label_NIP || ''), unitOrganisasi: String(r.Unit_Organisasi || ''),
    namaSapaan: String(r.Nama_Sapaan || '') };
}
async function bacaProfil_(env) {
  const t = await muatTabel_(env, SHEET_PROFIL_, HEADER_PROFIL_);
  return bacaProfilDari_(t.rows);
}
/* Gabung profil (2026-12-01): nilai kosong dari perangkat baru TIDAK boleh
   menimpa profil yang sudah tersimpan di server. Perangkat baru yang
   profilnya masih kosong mendorong "" untuk semua isian — tanpa gabung ini,
   sinkron pertama dari perangkat baru MENGHAPUS profil di server, lalu
   tarikan berikutnya menyebarkan profil kosong itu ke semua perangkat
   (kejadian 2026-12-01: profil HP terhapus jadi bawaan contoh setelah
   sinkron dari komputer kantor yang baru pertama kali dibuka). */
function gabungProfil_(lama, baru) {
  lama = lama || {}; baru = baru || {};
  const ambil = (k, maks) => {
    const v = bersihTeks_(baru[k], maks);
    if (v !== '') return v;
    return bersihTeks_(lama[k], maks);
  };
  const hasil = {
    nama: ambil('nama', 100), nip: ambil('nip', 30), pangkat: ambil('pangkat', 60),
    jabatan: ambil('jabatan', 120), unit: ambil('unit', 120), atasan: ambil('atasan', 100),
    nipAtasan: ambil('nipAtasan', 30), jabatanAtasan: ambil('jabatanAtasan', 120),
    email: ambil('email', 120), zonaWaktu: ambil('zonaWaktu', 40) || ZONA_WAKTU,
    labelNip: ambil('labelNip', 10), unitOrganisasi: ambil('unitOrganisasi', 120),
    namaSapaan: ambil('namaSapaan', 60),
  };
  /* Nama persis "Ardian" adalah nama bawaan contoh — jangan biarkan ia
     menimpa nama lengkap yang sudah tersimpan (perangkat dengan aplikasi
     lama atau profil tercampur terus mendorongnya di tiap sinkron). */
  const namaLama = bersihTeks_(lama.nama, 100);
  if (hasil.nama === 'Ardian' && namaLama !== '' && namaLama !== 'Ardian') hasil.nama = namaLama;
  return hasil;
}
async function tulisProfil_(env, p) {
  const g = gabungProfil_(await bacaProfil_(env), p || {});
  const nilai = [g.nama, g.nip, g.pangkat, g.jabatan, g.unit, g.atasan,
    g.nipAtasan, g.jabatanAtasan, g.email, g.zonaWaktu, stempel_(),
    g.labelNip, g.unitOrganisasi, g.namaSapaan];
  const t = await muatTabel_(env, SHEET_PROFIL_, HEADER_PROFIL_);
  if (JSON.stringify(t.header) !== JSON.stringify(HEADER_PROFIL_)) {
    await sheetsValuesUpdate_(env, `${SHEET_PROFIL_}!A1:${kolomHuruf_(HEADER_PROFIL_.length)}1`, [HEADER_PROFIL_]);
  }
  if (t.lastRow < 2) await sheetsValuesAppend_(env, `${SHEET_PROFIL_}!A1`, [nilai]);
  else await sheetsValuesUpdate_(env, `${SHEET_PROFIL_}!A2:${kolomHuruf_(nilai.length)}2`, [nilai]);
  return bacaProfil_(env);
}
function barisRhkKeObjek_(r) {
  const aksi = String(r.Rencana_Aksi || '').split(/\s*\|\s*|\n/).map((s) => s.trim()).filter(Boolean);
  const kw = String(r.Kata_Kunci || '').split(/\s*[,;]\s*/).map((s) => s.trim()).filter(Boolean);
  return { id: Number(r.ID_RHK) || 0, name: String(r.Nama_RHK || ''), aksi, kw,
    targetKuantitas: r.Target_Kuantitas === '' ? null : Number(r.Target_Kuantitas),
    targetWaktu: String(r.Target_Waktu || ''),
    satuan: String(r.Satuan || ''), aturan: String(r.Aturan_Hitung || ''),
    durasiStd: Number(r.Durasi_Standar_Menit) || 0,
    akses: String(r.Akses_Eviden || 'link') === 'privat' ? 'privat' : 'link',
    kategori: String(r.Kategori_Laporan || 'utama') === 'tambahan' ? 'tambahan' : 'utama',
    output: String(r.Output || ''),
    aktif: String(r.Aktif || 'YA') !== 'TIDAK' };
}
async function bacaSemuaRhk_(env) {
  const t = await muatTabel_(env, SHEET_RHK_, HEADER_RHK_);
  return t.rows.map(barisRhkKeObjek_).filter((r) => r.id > 0)
    .sort((a, b) => a.id - b.id);
}
function rhkDariDaftar_(daftar, id) {
  for (const r of daftar) if (r.id === Number(id)) return r;
  return null;
}
async function tulisSatuRhk_(env, r, tabelRhk) {
  if (!r || !(Number(r.id) > 0)) throw new Error('ID_RHK wajib angka > 0.');
  const nilai = [Number(r.id), bersihTeks_(r.name, 200),
    (Array.isArray(r.aksi) ? r.aksi : []).join(' | '),
    (Array.isArray(r.kw) ? r.kw : []).join(', '),
    r.targetKuantitas === null || r.targetKuantitas === undefined ? '' : Number(r.targetKuantitas),
    bersihTeks_(r.targetWaktu, 60), bersihTeks_(r.satuan, 40),
    bersihTeks_(r.aturan, 300), Number(r.durasiStd) || 0,
    r.akses === 'privat' ? 'privat' : 'link',
    r.aktif === false ? 'TIDAK' : 'YA', stempel_(),
    (r.kategori === 'tambahan' ? 'tambahan' : 'utama'),
    bersihTeks_(r.output, 60)];
  const t = tabelRhk || await muatTabel_(env, SHEET_RHK_, HEADER_RHK_);
  if (JSON.stringify(t.header) !== JSON.stringify(HEADER_RHK_)) {
    await sheetsValuesUpdate_(env, `${SHEET_RHK_}!A1:${kolomHuruf_(HEADER_RHK_.length)}1`, [HEADER_RHK_]);
  }
  for (const row of t.rows) {
    if (Number(row.ID_RHK) === Number(r.id)) {
      await sheetsValuesUpdate_(env,
        `${SHEET_RHK_}!A${row._baris}:${kolomHuruf_(nilai.length)}${row._baris}`, [nilai]);
      return rhkDariDaftar_(await bacaSemuaRhk_(env), r.id);
    }
  }
  await sheetsValuesAppend_(env, `${SHEET_RHK_}!A1`, [nilai]);
  return rhkDariDaftar_(await bacaSemuaRhk_(env), r.id);
}

/* ============================ LOG KERJA =================================== */
function barisLogKeObjek_(r) {
  return { id: String(r.ID_Log || ''), timestamp: String(r.Timestamp || ''),
    aksi: String(r.Rencana_Aksi || ''), tanggal: parseTanggalSel_(r.Tanggal),
    jamMulai: normalJam_(r.Jam_Mulai), jamSelesai: normalJam_(r.Jam_Selesai),
    uraian: String(r.Uraian_Pekerjaan || ''), realisasi: String(r.Realisasi || ''),
    linkBukti: String(r.Link_Bukti_Dukung || ''), rhkId: Number(r.ID_RHK) || null,
    jumlah: r.Jumlah === '' || r.Jumlah === null ? null : Number(r.Jumlah),
    satuan: String(r.Satuan || ''), durasiMenit: Number(r.Durasi_Menit) || 0,
    folderEvidenId: String(r.Folder_Eviden_ID || ''),
    folderEvidenUrl: String(r.Folder_Eviden_URL || ''),
    akses: String(r.Akses_Eviden || 'link') === 'privat' ? 'privat' : 'link',
    sumber: String(r.Sumber || ''), clientId: String(r.Client_ID || ''),
    diperbarui: String(r.Diperbarui || ''), mode: String(r.Mode_Kerja || 'Kantor') };
}
function cariBarisLog_(rows, idLogAtauClient) {
  for (const r of rows) {
    if (String(r.ID_Log) === String(idLogAtauClient) ||
        String(r.Client_ID) === String(idLogAtauClient)) return r;
  }
  return null;
}
function idLogBerikutnya_(rows) {
  let maks = 0;
  rows.forEach((r) => {
    const m = String(r.ID_Log || '').match(/^LOG-(\d+)$/);
    if (m) maks = Math.max(maks, Number(m[1]));
  });
  return 'LOG-' + String(maks + 1).padStart(4, '0');
}
/* Validasi inti entri (dipakai simpan langsung, sinkronisasi, dan draf):
   - ID RHK karangan DITOLAK (harus ada di RHK_Config) — tidak ditebak.
   - Jam wajib lengkap & masuk akal; durasi dihitung ulang dari jam.
   - Rencana aksi harus salah satu aksi resmi RHK itu; bila teks bebas
     dikirim tanpa padanan, aksi resmi pertama dipakai hanya bila klien
     memang memilih RHK itu — selain itu entri ditandai belum terpetakan. */
function validasiEntri_(e, daftarRhk) {
  e = e || {};
  const tanggal = parseTanggal_(e.tanggal || e.date);
  if (!tanggal) return { ok: false, msg: 'Tanggal kegiatan tidak valid.' };
  const vJam = validasiJam_(e.jamMulai || e.start, e.jamSelesai || e.end);
  if (!vJam.ok) return { ok: false, msg: vJam.msg };
  let rhk = null, aksi = bersihTeks_(e.aksi, 300);
  const rhkId = (e.rhkId !== undefined ? e.rhkId : e.rhk);
  if (rhkId !== null && rhkId !== undefined && rhkId !== '') {
    rhk = rhkDariDaftar_(daftarRhk, rhkId);
    if (!rhk) return { ok: false, msg: 'ID RHK ' + rhkId + ' tidak dikenal — ditolak, tidak dikarang.' };
    if (aksi) {
      const cocok = rhk.aksi.filter((a) => a.toLowerCase() === aksi.toLowerCase())[0];
      if (!cocok && rhk.aksi.length) aksi = rhk.aksi[0];
      if (cocok) aksi = cocok;
    } else if (rhk.aksi.length) aksi = rhk.aksi[0];
  }
  return { ok: true, nilai: {
    tanggal, rhk, aksi,
    jamMulai: normalJam_(e.jamMulai || e.start), jamSelesai: normalJam_(e.jamSelesai || e.end),
    durasiMenit: hitungDurasiMenit_(e.jamMulai || e.start, e.jamSelesai || e.end),
    uraian: bersihTeks_(e.uraian, 1000), realisasi: bersihTeks_(e.realisasi, 500),
    jumlah: (e.jumlah === null || e.jumlah === undefined || e.jumlah === '') ? 1 : Math.max(0, Number(e.jumlah) || 0),
    akses: e.akses === 'privat' ? 'privat' : (rhk ? rhk.akses : 'link'),
    sumber: bersihTeks_(e.sumber || e.src, 20) || 'PWA',
    mode: (e.mode === 'WFH' || e.mode === 'Dinas Luar') ? e.mode : 'Kantor',
    clientId: bersihTeks_(e.clientId || e.id, 80),
  } };
}
/* Tulis satu entri ke Log_Kerja. Dipakai simpan langsung, sinkronisasi, dan
   konfirmasi draf. Anti-ganda: clientId yang sudah ada DIPERBARUI, bukan
   diduplikat. Folder eviden dibuat/dipakai lagi; akses mengikuti penanda.
   Operasi tulis dikumpulkan (updates/appends) lalu di-flush sekaligus —
   hemat subrequest (batas Free: 50/request). */
async function tulisEntriKeLog_(env, ctx, e, opsi) {
  opsi = opsi || {};
  const v = validasiEntri_(e, ctx.rhks);
  if (!v.ok) throw new Error(v.msg);
  const n = v.nilai;
  const sudah = n.clientId ? cariBarisLog_(ctx.logRows, n.clientId)
    : (opsi.idLog ? cariBarisLog_(ctx.logRows, opsi.idLog) : null);
  const idLog = sudah ? String(sudah.ID_Log) : (opsi.idLog || idLogBerikutnya_(ctx.logRows));
  // Folder eviden per kegiatan dibuat/dipakai lagi; akses mengikuti penanda.
  // Entri yang sudah ada & foldernya sudah tercatat: jangan panggil Drive
  // lagi (hemat subrequest); hanya entri baru yang butuh folder+akses.
  let folderId = sudah ? String(sudah.Folder_Eviden_ID || '') : '';
  let folderUrl = sudah ? String(sudah.Folder_Eviden_URL || '') : '';
  let folderBaru = false;
  if (!folderId) {
    const folder = await folderKegiatan_(env, idLog, n.tanggal);
    folderId = folder.id;
    folderUrl = await terapkanAksesFolder_(env, folderId, n.akses);
    await pastikanPenulisFolder_(env, folderId);
    folderBaru = true;
  } else if (n.akses !== String(sudah.Akses_Eviden || 'link')) {
    folderUrl = await terapkanAksesFolder_(env, folderId, n.akses);
  }
  // Link Bukti Dukung = URL folder HANYA bila folder sudah berisi berkas.
  // Folder baru pasti kosong -> link kosong (jujur, bukan link semu).
  // Entri lama mempertahankan link yang sudah tercatat; hanya bila link
  // masih kosong dicek apakah folder sudah berisi berkas (mis. ditambah
  // manual di Drive).
  let linkBukti = sudah ? String(sudah.Link_Bukti_Dukung || '') : '';
  if (!folderBaru && !linkBukti && folderId) {
    if (await jumlahBerkasFolder_(env, folderId) > 0) linkBukti = folderUrl;
  }
  const nilai = [];
  nilai[KOL_LOG_.ID_Log - 1] = idLog;
  nilai[KOL_LOG_.Timestamp - 1] = sudah ? String(sudah.Timestamp) : stempel_();
  nilai[KOL_LOG_.Rencana_Aksi - 1] = n.aksi;
  nilai[KOL_LOG_.Tanggal - 1] = kunciTanggal_(n.tanggal);
  nilai[KOL_LOG_.Jam_Mulai - 1] = n.jamMulai;
  nilai[KOL_LOG_.Jam_Selesai - 1] = n.jamSelesai;
  nilai[KOL_LOG_.Uraian_Pekerjaan - 1] = n.uraian;
  nilai[KOL_LOG_.Realisasi - 1] = n.realisasi;
  nilai[KOL_LOG_.Link_Bukti_Dukung - 1] = linkBukti;
  nilai[KOL_LOG_.ID_RHK - 1] = n.rhk ? n.rhk.id : '';
  nilai[KOL_LOG_.Jumlah - 1] = n.jumlah;
  nilai[KOL_LOG_.Satuan - 1] = n.rhk ? n.rhk.satuan : '';
  nilai[KOL_LOG_.Durasi_Menit - 1] = n.durasiMenit;
  nilai[KOL_LOG_.Folder_Eviden_ID - 1] = folderId;
  nilai[KOL_LOG_.Folder_Eviden_URL - 1] = folderUrl;
  nilai[KOL_LOG_.Akses_Eviden - 1] = n.akses;
  nilai[KOL_LOG_.Sumber - 1] = n.sumber;
  nilai[KOL_LOG_.Client_ID - 1] = n.clientId;
  nilai[KOL_LOG_.Mode_Kerja - 1] = n.mode;
  nilai[KOL_LOG_.Diperbarui - 1] = stempel_();
  if (sudah) ctx.updates.push({ baris: sudah._baris, nilai });
  else ctx.appends.push(nilai);
  // Catat ke cache lokal supaya entri berikutnya dalam batch yang sama
  // melihat baris ini (anti-ganda di dalam satu request).
  const barisObj = {};
  HEADER_LOG_.forEach((h, i) => { barisObj[h] = nilai[i]; });
  barisObj._baris = sudah ? sudah._baris : ctx.lastRow + ctx.appends.length;
  if (sudah) {
    const idx = ctx.logRows.indexOf(sudah);
    if (idx >= 0) ctx.logRows[idx] = barisObj;
  } else ctx.logRows.push(barisObj);
  return barisLogKeObjek_(barisObj);
}
async function flushLog_(env, ctx) {
  if (ctx.updates.length) {
    const data = ctx.updates.map((u) => tulisSatuBaris_(null, SHEET_LOG_, u.baris, u.nilai));
    await sheetsValuesBatchUpdate_(env, data);
  }
  if (ctx.appends.length) {
    await sheetsValuesAppend_(env, `${SHEET_LOG_}!A1`, ctx.appends.map((r) => r.map(amanSel_)));
  }
}
async function bacaEntri_(env, filter) {
  filter = filter || {};
  const t = await muatTabel_(env, SHEET_LOG_, HEADER_LOG_);
  let out = t.rows.map(barisLogKeObjek_);
  if (filter.dari) out = out.filter((e) => e.tanggal >= filter.dari);
  if (filter.sampai) out = out.filter((e) => e.tanggal <= filter.sampai);
  if (filter.rhkId) out = out.filter((e) => e.rhkId === Number(filter.rhkId));
  return out.sort((a, b) => bandingWaktu_(a.tanggal, b.tanggal) ||
    bandingWaktu_(a.jamMulai, b.jamMulai));
}
async function muatKonteksLog_(env) {
  const [tabelLog, rhks] = await Promise.all([
    muatTabel_(env, SHEET_LOG_, HEADER_LOG_),
    bacaSemuaRhk_(env),
  ]);
  // Skema baru (mis. kolom Mode_Kerja): samakan baris header sekali saja.
  if (JSON.stringify(tabelLog.header) !== JSON.stringify(HEADER_LOG_)) {
    await sheetsValuesUpdate_(env, `${SHEET_LOG_}!A1:${kolomHuruf_(HEADER_LOG_.length)}1`, [HEADER_LOG_]);
  }
  return { logRows: tabelLog.rows, lastRow: tabelLog.lastRow, rhks, updates: [], appends: [] };
}

/* ====================== EVIDEN: UNGGAH & AKSES ============================ */
function tipeEvidenBoleh_(mime) {
  mime = String(mime || '');
  return TIPE_EVIDEN_BOLEH_.some((t) => t.endsWith('/') ? mime.indexOf(t) === 0 : mime === t);
}
/* Unggah satu berkas eviden (base64 dari PWA/Telegram) ke folder kegiatan
   entri. Maks 10 MB per berkas; folder induk tidak pernah ikut dibuka. */
async function unggahEviden_(env, idLog, berkas) {
  const t = await muatTabel_(env, SHEET_LOG_, HEADER_LOG_);
  const baris = cariBarisLog_(t.rows, idLog);
  if (!baris) throw new Error('Entri ' + idLog + ' tidak ditemukan.');
  berkas = berkas || {};
  const nama = bersihTeks_(berkas.nama || berkas.name, 180) || 'eviden';
  const mime = bersihTeks_(berkas.mime || berkas.type, 120) || 'application/octet-stream';
  if (!tipeEvidenBoleh_(mime)) throw new Error('Tipe berkas tidak didukung untuk eviden: ' + mime);
  if (!berkas.base64) throw new Error('Isi berkas (base64) kosong.');
  // base64 standar dari FileReader (PWA) — bisa mengandung spasi/baris baru.
  let data;
  try {
    const bin = atob(String(berkas.base64).replace(/\s+/g, ''));
    data = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
  } catch (e) {
    throw new Error('Isi berkas (base64) tidak bisa dibaca.');
  }
  if (data.length > MAKS_UKURAN_BERKAS) {
    throw new Error('Berkas "' + nama + '" melebihi 10 MB — ditolak.');
  }
  const folderId = String(baris.Folder_Eviden_ID);
  if (!folderId) throw new Error('Folder eviden entri ini belum dibuat.');
  const jumlahAda = await jumlahBerkasFolder_(env, folderId);
  if (jumlahAda >= MAKS_BERKAS_PER_ENTRI) {
    throw new Error('Folder kegiatan sudah berisi ' + MAKS_BERKAS_PER_ENTRI + ' berkas (batas maks).');
  }
  const file = await driveUnggah_(env, folderId, nama, mime, data);
  // Setelah berkas pertama masuk, Link Bukti Dukung = URL folder kegiatan.
  const akses = String(baris.Akses_Eviden || 'link') === 'privat' ? 'privat' : 'link';
  const folderUrl = await terapkanAksesFolder_(env, folderId, akses);
  await sheetsValuesBatchUpdate_(env, [
    { range: `${SHEET_LOG_}!${kolomHuruf_(KOL_LOG_.Link_Bukti_Dukung)}${baris._baris}`,
      values: [[folderUrl]] },
    { range: `${SHEET_LOG_}!${kolomHuruf_(KOL_LOG_.Diperbarui)}${baris._baris}`,
      values: [[stempel_()]] },
  ]);
  return { fileId: file.fileId, nama: file.nama, ukuran: file.ukuran,
    folderId, folderUrl, linkBukti: folderUrl };
}
/* Catat berkas eviden yang SUDAH diunggah langsung oleh PWA ke folder
   kegiatan memakai token OAuth akun pengguna (bukan service account).
   Latar: service account tidak punya kuota penyimpanan Drive sehingga
   unggah berkas apa pun lewat SA ditolak Google ("Service Accounts do
   not have storage quota"), padahal folder bisa dibuat SA karena folder
   tidak makan kuota.
   PENTING: SA TIDAK BISA memverifikasi berkas itu lewat Drive — berkas
   milik akun pengguna tidak terlihat oleh token SA (scope drive.file lama
   hanya melihat berkas yang dibuat SA sendiri; scope kini drive penuh,
   tapi verifikasi tetap tidak dilakukan — bukti sah adalah respons
   unggah), sehingga driveGet_ selalu gagal ("Berkas Drive tidak
   ditemukan"). Karena itu fungsi ini
   TIDAK membaca berkasnya: bukti bahwa berkas ada di folder yang benar
   adalah respons unggah langsung dari Drive ke PWA (fileId yang
   dikembalikan untuk parent folderId yang diminta). Yang diperiksa di
   sini hanya nilai yang dikirim PWA (mime diizinkan, ukuran ≤ 10 MB),
   lalu akses folder diterapkan dan Link Bukti Dukung ditulis — sama
   seperti unggahEviden_. Batas berkas per folder tidak bisa dihitung
   dari sisi SA (berkas pengguna tidak terlihat), jadi ditegakkan di
   sisi PWA. */
async function catatEviden_(env, idLog, berkas, botFileId) {
  const t = await muatTabel_(env, SHEET_LOG_, HEADER_LOG_);
  const baris = cariBarisLog_(t.rows, idLog);
  if (!baris) throw new Error('Entri ' + idLog + ' tidak ditemukan.');
  berkas = berkas || {};
  const fileId = String(berkas.fileId || berkas.id || '').trim();
  if (!fileId) throw new Error('ID berkas Drive (fileId) wajib diisi.');
  const folderId = String(baris.Folder_Eviden_ID);
  if (!folderId) throw new Error('Folder eviden entri ini belum dibuat.');
  const nama = bersihTeks_(berkas.nama || berkas.name, 180) || 'eviden';
  const mime = bersihTeks_(berkas.mime || berkas.type, 120) || 'application/octet-stream';
  if (!tipeEvidenBoleh_(mime)) throw new Error('Tipe berkas tidak didukung untuk eviden: ' + mime);
  const ukuran = Number(berkas.ukuran) || 0;
  if (ukuran > MAKS_UKURAN_BERKAS) {
    throw new Error('Berkas "' + nama + '" melebihi 10 MB — ditolak.');
  }
  const akses = String(baris.Akses_Eviden || 'link') === 'privat' ? 'privat' : 'link';
  const folderUrl = await terapkanAksesFolder_(env, folderId, akses);
  await sheetsValuesBatchUpdate_(env, [
    { range: `${SHEET_LOG_}!${kolomHuruf_(KOL_LOG_.Link_Bukti_Dukung)}${baris._baris}`,
      values: [[folderUrl]] },
    { range: `${SHEET_LOG_}!${kolomHuruf_(KOL_LOG_.Diperbarui)}${baris._baris}`,
      values: [[stempel_()]] },
  ]);
  // Berkas dari bot: pencatatan yang berhasil sekaligus menghapusnya dari
  // daftar tunggu — satu panggilan, supaya tidak pernah terunggah dua kali.
  if (botFileId && env.PROGRESIO_KV) await hapusSatuEvidenTunggu_(env, idLog, botFileId);
  return { fileId, nama, ukuran, folderId, folderUrl, linkBukti: folderUrl };
}
/* Siapkan folder kegiatan agar bisa ditulis akun pengguna (untuk unggah
   langsung dari PWA). Memastikan folder ada (dibuat bila belum) dan
   akun pemilik sudah menjadi writer di folder itu. Dipanggil aplikasi
   sebelum mengunggah berkas langsung ke Drive. */
async function siapkanFolder_(env, idLog) {
  const t = await muatTabel_(env, SHEET_LOG_, HEADER_LOG_);
  const baris = cariBarisLog_(t.rows, idLog);
  if (!baris) throw new Error('Entri ' + idLog + ' tidak ditemukan.');
  let folderId = String(baris.Folder_Eviden_ID || '');
  let folderUrl = String(baris.Folder_Eviden_URL || '');
  if (!folderId) {
    const entri = barisLogKeObjek_(baris);
    const folder = await folderKegiatan_(env, entri.id, entri.tanggal);
    folderId = folder.id;
    const akses = String(baris.Akses_Eviden || 'link') === 'privat' ? 'privat' : 'link';
    folderUrl = await terapkanAksesFolder_(env, folderId, akses);
    await sheetsValuesBatchUpdate_(env, [
      { range: `${SHEET_LOG_}!${kolomHuruf_(KOL_LOG_.Folder_Eviden_ID)}${baris._baris}`,
        values: [[folderId]] },
      { range: `${SHEET_LOG_}!${kolomHuruf_(KOL_LOG_.Folder_Eviden_URL)}${baris._baris}`,
        values: [[folderUrl]] },
    ]);
  }
  await pastikanPenulisFolder_(env, folderId);
  if (!folderUrl) {
    folderUrl = await terapkanAksesFolder_(env, folderId,
      String(baris.Akses_Eviden || 'link') === 'privat' ? 'privat' : 'link');
  }
  return { folderId, folderUrl };
}
/* Daftar folder kegiatan yang sedang TERBUKA (anyone-with-link).
   Penanda sheet (Akses_Eviden='link') dipakai sebagai penyaring awal,
   lalu sharing dicek langsung ke Drive (maks 40 folder per panggilan). */
async function daftarFolderTerbuka_(env) {
  const t = await muatTabel_(env, SHEET_LOG_, HEADER_LOG_);
  const kandidat = t.rows.filter((r) => r.Folder_Eviden_ID &&
    String(r.Akses_Eviden || 'link') !== 'privat').slice(0, MAKS_CEK_FOLDER_TERBUKA);
  const out = [];
  for (const r of kandidat) {
    try {
      const f = await driveGet_(env, String(r.Folder_Eviden_ID),
        'id,name,webViewLink,permissions(type)');
      const terbuka = (f.permissions || []).some((p) => p.type === 'anyone');
      if (terbuka) {
        out.push({ idLog: String(r.ID_Log), folderId: f.id, nama: f.name,
          url: f.webViewLink || '', tanggal: parseTanggalSel_(r.Tanggal),
          aksesTercatat: String(r.Akses_Eviden || 'link') });
      }
    } catch (e) { /* folder hilang/izin berubah: lewati */ }
  }
  return out;
}
async function tutupAksesEntri_(env, idLog) {
  const t = await muatTabel_(env, SHEET_LOG_, HEADER_LOG_);
  const baris = cariBarisLog_(t.rows, idLog);
  if (!baris) throw new Error('Entri ' + idLog + ' tidak ditemukan.');
  const folderId = String(baris.Folder_Eviden_ID);
  await tutupAksesFolder_(env, folderId);
  const tepercaya = await akunTepercaya_(env);
  for (const email of tepercaya) {
    try { await driveTambahIzin_(env, folderId, { type: 'user', role: 'reader', emailAddress: email }); } catch (e) { /* lewati */ }
  }
  await sheetsValuesBatchUpdate_(env, [
    { range: `${SHEET_LOG_}!${kolomHuruf_(KOL_LOG_.Akses_Eviden)}${baris._baris}`, values: [['privat']] },
    { range: `${SHEET_LOG_}!${kolomHuruf_(KOL_LOG_.Diperbarui)}${baris._baris}`, values: [[stempel_()]] },
  ]);
  const f = await driveGet_(env, folderId, 'id,webViewLink');
  return { idLog, akses: 'privat', folderUrl: f.webViewLink || '' };
}
async function aturAksesEntri_(env, idLog, akses) {
  if (akses === 'privat') return tutupAksesEntri_(env, idLog);
  const t = await muatTabel_(env, SHEET_LOG_, HEADER_LOG_);
  const baris = cariBarisLog_(t.rows, idLog);
  if (!baris) throw new Error('Entri ' + idLog + ' tidak ditemukan.');
  const folderId = String(baris.Folder_Eviden_ID);
  const url = await terapkanAksesFolder_(env, folderId, 'link');
  const punyaBerkas = await jumlahBerkasFolder_(env, folderId) > 0;
  await sheetsValuesBatchUpdate_(env, [
    { range: `${SHEET_LOG_}!${kolomHuruf_(KOL_LOG_.Akses_Eviden)}${baris._baris}`, values: [['link']] },
    { range: `${SHEET_LOG_}!${kolomHuruf_(KOL_LOG_.Link_Bukti_Dukung)}${baris._baris}`,
      values: [[punyaBerkas ? url : String(baris.Link_Bukti_Dukung || '')]] },
    { range: `${SHEET_LOG_}!${kolomHuruf_(KOL_LOG_.Diperbarui)}${baris._baris}`, values: [[stempel_()]] },
  ]);
  return { idLog, akses: 'link', folderUrl: url };
}

/* ============================ ARSIP LAPORAN =============================== */
async function simpanArsipLaporan_(env, a) {
  a = a || {};
  const id = bersihTeks_(a.id, 40) || idBaru_('ARS-');
  const nilai = [id, bersihTeks_(a.bulanTahun, 20), bersihTeks_(a.tipe || a.tipeLaporan, 40) || 'Bulanan',
    bersihTeks_(a.judul, 200), bersihTeks_(a.urlDoc, 500), bersihTeks_(a.urlPdf, 500),
    Number(a.jumlahEntri) || 0, stempel_(), 'Ardian'];
  const t = await muatTabel_(env, SHEET_ARSIP_, HEADER_ARSIP_);
  for (const r of t.rows) {
    if (String(r.ID_Arsip) === id) {
      await sheetsValuesUpdate_(env,
        `${SHEET_ARSIP_}!A${r._baris}:${kolomHuruf_(nilai.length)}${r._baris}`, [nilai]);
      return { idArsip: id, status: 'diperbarui' };
    }
  }
  await sheetsValuesAppend_(env, `${SHEET_ARSIP_}!A1`, [nilai]);
  const root = await folderRoot_(env);
  const arsip = await driveFolderAnak_(env, root.id, 'Arsip_Laporan_Final');
  return { idArsip: id, status: 'tersimpan', folderArsipId: arsip.id };
}
async function bacaArsip_(env) {
  const t = await muatTabel_(env, SHEET_ARSIP_, HEADER_ARSIP_);
  return t.rows.map((r) => ({ id: String(r.ID_Arsip || ''), bulanTahun: String(r.Bulan_Tahun || ''),
    tipe: String(r.Tipe_Laporan || ''), judul: String(r.Judul || ''),
    urlDoc: String(r.URL_Google_Doc || ''), urlPdf: String(r.URL_PDF || ''),
    jumlahEntri: Number(r.Jumlah_Entri) || 0, waktuGenerate: String(r.Waktu_Generate || '') }));
}

/* ==================== GEMINI DI SERVER (ATURAN BATCH 1) =================== */
/* Failover: utama -> cadangan -> terakhir. 503 diulang SEKALI pada model
   yang sama; 429 TIDAK diulang; jaringan/kunci/kuota menghentikan failover
   karena sebabnya sama untuk semua model. Diagnosis panggilan terakhir
   disimpan di Pengaturan_Sistem (Diagnosis_AI_Terakhir). */
function kunciGemini_(env) {
  return String(env.GEMINI_API_KEY || '').replace(/\s+/g, '');
}
async function panggilGemini_(env, model, body, key) {
  const url = `${GEMINI_BASE}/${model}:generateContent`;
  const t0 = Date.now();
  let resp;
  try {
    resp = await fetch(url, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_GEMINI_MS) });
  } catch (e) {
    const err = new Error('network'); err.kind = 'network'; err.ms = Date.now() - t0;
    throw err;
  }
  const http = resp.status;
  const teks = await resp.text();
  if (http < 200 || http >= 300) {
    let gmsg = '', gstatus = '';
    const j = jsonParseAman_(teks);
    if (j && j.error) { gmsg = j.error.message || ''; gstatus = j.error.status || ''; }
    const e2 = new Error('HTTP ' + http); e2.http = http; e2.ms = Date.now() - t0;
    e2.gmsg = gmsg; e2.gstatus = gstatus;
    e2.kind = http === 404 ? 'model' : http === 429 ? 'quota'
      : (http === 400 || http === 401 || http === 403) ? 'key'
      : http >= 500 ? 'server' : 'http';
    throw e2;
  }
  const data = JSON.parse(teks);
  data.__meta = { model, http, ms: Date.now() - t0 };
  return data;
}
async function catatDiagAi_(env, model, status, http, ms) {
  try {
    await tulisPengaturan_(env, 'Diagnosis_AI_Terakhir',
      JSON.stringify({ waktu: stempel_(), model, status, http: http || 0, ms: ms || 0 }),
      'Diagnosis panggilan Gemini terakhir (server)');
  } catch (e) { /* diagnosis tidak boleh menggagalkan panggilan */ }
}
async function geminiDenganFailover_(env, body) {
  const key = kunciGemini_(env);
  if (!key) {
    const e0 = new Error('GEMINI_API_KEY belum diisi (Worker secret).');
    e0.kind = 'key'; e0.kode = 'no-key'; throw e0;
  }
  const dariSheet = await ambilPengaturan_(env, 'Model_Utama', '');
  const urutan = urutanModel_(env, dariSheet);
  let lastErr = null;
  for (const model of urutan) {
    try {
      const data = await panggilGemini_(env, model, body, key);
      await catatDiagAi_(env, model, 'OK', data.__meta.http, data.__meta.ms);
      return data;
    } catch (err) {
      lastErr = err;
      await catatDiagAi_(env, model, 'Gagal: ' + (err.kind || 'http'), err.http || 0, err.ms || 0);
      if (err.kind === 'network' || err.kind === 'key' || err.kind === 'quota') break;
      if (err.http === 503) { // ulang sekali saja pada model yang sama
        try {
          await tidur_(1500);
          const ulang = await panggilGemini_(env, model, body, key);
          await catatDiagAi_(env, model, 'OK (ulang 503)', ulang.__meta.http, ulang.__meta.ms);
          return ulang;
        } catch (err2) {
          lastErr = err2;
          await catatDiagAi_(env, model, 'Gagal (ulang 503)', err2.http || 0, err2.ms || 0);
        }
      }
    }
  }
  throw lastErr || new Error('gemini-fail');
}
async function tesGeminiServer_(env) {
  const data = await geminiDenganFailover_(env, { contents: [{ parts: [{ text: 'Balas tepat satu kata: siap' }] }],
    generationConfig: { maxOutputTokens: 16 } });
  return data.__meta;
}

/* Pecah teks jadi maks 5 kegiatan (aturan Batch 1): per baris, atau penanda
   urutan "lalu / kemudian / setelah itu". */
function pecahKegiatan_(teks) {
  if (!teks) return [teks];
  let parts = String(teks).split(/\n+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) {
    parts = String(teks).split(/\s+(?:lalu|kemudian|setelah itu)\s+/i)
      .map((s) => s.trim()).filter(Boolean);
  }
  parts = parts.filter((s) => s.length >= 8);
  return (parts.length >= 2 ? parts : [teks]).slice(0, MAKS_SPLIT_KEGIATAN);
}
/* Proses satu potongan teks dengan Gemini -> objek mentah AI.
   Prompt sama semangatnya dengan PWA Batch 1: AI hanya menentukan ANGKA
   realisasi (satuan dari RHK), jam tidak ditebak dari waktu kirim, RHK
   tidak dikarang. Validasi keras dilakukan kode di prosesJadiDraf_(). */
async function geminiProsesSatu_(env, teks, tanggalKunci, daftarRhk, berkas) {
  const daftar = daftarRhk.map((r) =>
    'RHK ' + r.id + ': ' + r.name + '\n   Rencana aksi: ' +
    r.aksi.map((a, i) => (i + 1) + '. ' + a).join(' | ') +
    '\n   Satuan: ' + (r.satuan || '-') + ' · Aturan hitung: ' + (r.aturan || '-') +
    ' · Durasi standar: ' + (r.durasiStd || 0) + ' menit per satuan').join('\n');
  const profil = await bacaProfil_(env);
  const prompt = 'Kamu adalah mesin pemrosesan catatan kinerja aplikasi Progresio untuk ASN Indonesia.\n\n' +
    'Catatan pengguna (bahasa sehari-hari, hasil ketik atau dikte suara):\n"""' +
    (teks || '(catatan kosong — hanya ada lampiran)') + '"""\n' +
    'Tanggal kegiatan: ' + tanggalKunci +
    (profil.jabatan ? '\nJabatan pengguna: ' + profil.jabatan + (profil.unit ? ' — ' + profil.unit : '') : '') +
    '\n\nDaftar RHK & rencana aksi pengguna:\n' + daftar + '\n\nTugasmu:\n' +
    '1. Rapikan catatan menjadi uraian pekerjaan yang jelas dan ringkas (maksimal sekitar 25 kata). Jangan menambah fakta yang tidak ada di catatan.\n' +
    '2. realisasi: hasil nyata yang dicapai menurut catatan. Kosongkan "" bila memang tidak disebutkan.\n' +
    '3. jumlah: ANGKA realisasi saja menurut Aturan Hitung RHK terpilih — kamu hanya menentukan angkanya, satuannya diambil dari kolom Satuan RHK, jangan menulis satuan di sini. Contoh: catatan menyebut 5 file PDF untuk 1 permohonan dengan aturan "1 permohonan = 1 layanan" -> jumlah = 1, bukan 5. Bila catatan tidak menyebut jumlah yang bisa dihitung, isi 1.\n' +
    '4. jamMulai & jamSelesai: format "HH:MM" 24 jam bila disebut di catatan — termasuk ungkapan lisan seperti "jam sepuluh" (10:00) atau "dua belas kurang seperempat" (11:45). Isi null bila tidak disebut. Jam kirim pesan BUKAN jam kegiatan — jangan menebak jam dari waktu pengiriman.\n' +
    '5. Cocokkan secara semantik ke SATU RHK dan SATU rencana aksi dari daftar yang paling sesuai, dan salin teks rencana aksinya PERSIS dari daftar. Bila tidak ada yang benar-benar sesuai, isi rhkId null dan aksi null — jangan mengarang.\n' +
    '6. keyakinan: angka 0-100, tingkat keyakinanmu pada pencocokan RHK.\n' +
    'Balas hanya JSON sesuai skema.';
  const parts = [{ text: prompt }];
  let imgN = 0;
  (berkas || []).forEach((f) => {
    if (imgN >= MAKS_FOTO_KE_GEMINI) return;
    if (f && f.base64 && String(f.type || f.mime || '').indexOf('image/') === 0) {
      const approx = Math.floor(String(f.base64).length * 3 / 4);
      if (approx <= 4 * 1024 * 1024) {
        parts.push({ inlineData: { mimeType: f.type || f.mime, data: f.base64 } });
        imgN++;
      }
    }
  });
  if (imgN) parts[0].text += '\nFoto kegiatan terlampir — pakai juga sebagai petunjuk uraian & pencocokan, hanya bila relevan.';
  // Batch 3: voice note Telegram (audio/ogg) — maks 1 rekaman, ≤10 MB.
  let audN = 0;
  (berkas || []).forEach((f) => {
    if (audN >= 1) return;
    if (f && f.base64 && String(f.type || f.mime || '').indexOf('audio/') === 0) {
      const approx = Math.floor(String(f.base64).length * 3 / 4);
      if (approx <= MAKS_UKURAN_BERKAS) {
        parts.push({ inlineData: { mimeType: f.type || f.mime, data: f.base64 } });
        audN++;
      }
    }
  });
  if (audN) parts[0].text += '\nRekaman suara terlampir — transkripsikan dulu isi ucapannya (bahasa Indonesia sehari-hari), lalu proses hasil transkrip sebagai catatan.';
  const body = { contents: [{ parts }], generationConfig: {
    responseMimeType: 'application/json',
    responseSchema: { type: 'OBJECT', properties: {
      uraian: { type: 'STRING' }, realisasi: { type: 'STRING' },
      jumlah: { type: 'NUMBER', nullable: true },
      jamMulai: { type: 'STRING', nullable: true },
      jamSelesai: { type: 'STRING', nullable: true },
      rhkId: { type: 'INTEGER', nullable: true },
      aksi: { type: 'STRING', nullable: true },
      keyakinan: { type: 'NUMBER', nullable: true },
      transkrip: { type: 'STRING', nullable: true } },
      required: ['uraian', 'realisasi'] } } };
  const data = await geminiDenganFailover_(env, body);
  let raw = '';
  try {
    raw = data.candidates[0].content.parts.map((p) => p.text || '').join('');
  } catch (e) { /* abaikan */ }
  let j = null;
  try { j = JSON.parse(raw); } catch (e) {
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) { try { j = JSON.parse(m[0]); } catch (e2) { /* abaikan */ } }
  }
  if (!j) { const ej = new Error('json-invalid'); ej.kind = 'parse'; throw ej; }
  j.__model = data.__meta.model;
  return j;
}

/* Validasi keras hasil AI oleh KODE (bukan percaya AI):
   - rhkId yang tidak ada di RHK_Config -> ditolak jadi "belum terpetakan".
   - aksi harus cocok persis (tanpa peka huruf) dengan aksi resmi RHK.
   - jam diformat ulang; durasi TIDAK diambil dari AI sama sekali.
   - norma Durasi_Standar_Menit x jumlah hanya jadi ESTIMASI BERLABEL. */
function validasiHasilAi_(j, daftarRhk) {
  let rhk = null, aksi = '';
  if (typeof j.rhkId === 'number') {
    for (const r of daftarRhk) if (r.id === j.rhkId) { rhk = r; break; }
  }
  if (rhk && j.aksi) {
    const cocok = rhk.aksi.filter((a) => a.toLowerCase() === String(j.aksi).toLowerCase())[0];
    aksi = cocok || '';
  }
  if (rhk && !aksi && rhk.aksi.length) aksi = rhk.aksi[0];
  const jumlah = (typeof j.jumlah === 'number' && isFinite(j.jumlah) && j.jumlah >= 0)
    ? Math.round(j.jumlah) : 1;
  const mulai = normalJam_(j.jamMulai), selesai = normalJam_(j.jamSelesai);
  const vJam = validasiJam_(mulai, selesai);
  const estimasi = rhk && rhk.durasiStd ? rhk.durasiStd * jumlah : 0;
  return { uraian: bersihTeks_(j.uraian, 1000), realisasi: bersihTeks_(j.realisasi, 500),
    jumlah, jamMulai: mulai, jamSelesai: selesai,
    durasiMenit: vJam.ok ? hitungDurasiMenit_(mulai, selesai) : 0,
    estimasiMenit: estimasi, estimasiLabel: estimasi
      ? 'Estimasi norma RHK: ±' + estimasi + ' mnt (' + rhk.durasiStd + ' mnt × ' + jumlah +
        ' ' + (rhk.satuan || 'satuan') + ') — jam tetap harus diisi, tidak dikarang.'
      : '',
    rhkId: rhk ? rhk.id : null, aksi,
    keyakinan: (typeof j.keyakinan === 'number') ? Math.round(j.keyakinan) : null,
    transkrip: bersihTeks_(j.transkrip, 1000),
    jamLengkap: vJam.ok, pesanJam: vJam.ok ? '' : vJam.msg,
    model: j.__model || '', via: 'gemini' };
}
/* Pencocokan lokal sederhana bila Gemini tidak terjangkau / tanpa kunci:
   skor kata kunci RHK; tanpa padanan kuat -> belum terpetakan (tidak ditebak). */
function cocokkanLokal_(teks, daftarRhk) {
  const t = ' ' + String(teks || '').toLowerCase() + ' ';
  let terbaik = null, skorT = 0;
  daftarRhk.forEach((r) => {
    let skor = 0;
    r.kw.forEach((k) => { if (k && t.indexOf(k.toLowerCase()) >= 0) skor += 2; });
    r.aksi.forEach((a) => {
      a.toLowerCase().split(/\s+/).forEach((w) => {
        if (w.length > 4 && t.indexOf(w) >= 0) skor += 1;
      });
    });
    if (skor > skorT) { skorT = skor; terbaik = r; }
  });
  if (!terbaik || skorT < 2) return { rhkId: null, aksi: '', keyakinan: null };
  return { rhkId: terbaik.id, aksi: terbaik.aksi[0] || '', keyakinan: null };
}

/* ============================== DRAF ====================================== */
/* Hasil proses AI TIDAK langsung masuk Log_Kerja. Ia menjadi DRAF dulu dan
   baru tertulis setelah konfirmasi eksplisit (action "konfirmasiDraf") —
   pola Simpan/Batal Batch 1. Tombol Simpan di klien hanya aktif bila jam
   lengkap; server menegakkan hal yang sama lewat validasiEntri_() saat
   konfirmasi.
   Penyimpanan draf: KV (binding PROGRESIO_KV, TTL 6 jam) bila tersedia.
   Bila KV belum dipasang, prosesAi tetap mengembalikan items ke klien dan
   konfirmasiDraf menerima items itu kembali di body (divalidasi ulang) —
   jadi alur tetap jalan tanpa KV. */
async function simpanDraf_(env, draf) {
  const id = idBaru_('DRF-');
  if (env.PROGRESIO_KV) {
    await env.PROGRESIO_KV.put('draf:' + id, JSON.stringify(draf), { expirationTtl: 6 * 3600 });
    await jagaDraf_(env, id, draf, draf.chatId);
  }
  return id;
}
async function ambilDraf_(env, id) {
  if (!env.PROGRESIO_KV) return null;
  const raw = await env.PROGRESIO_KV.get('draf:' + id);
  return raw ? JSON.parse(raw) : null;
}
async function hapusDraf_(env, id) {
  if (env.PROGRESIO_KV) {
    await env.PROGRESIO_KV.delete('draf:' + id);
    await env.PROGRESIO_KV.delete('jaga:' + id);
  }
}
/* Penjaga kedaluwarsa draf: kunci `jaga:<id>` hidup 7 jam (1 jam lebih lama
   dari draf 6 jam) supaya Cron per jam bisa memberitahu saat draf habis
   masanya. Diperbarui setiap draf ditulis ulang; dihapus bersama draf saat
   draf disimpan/dibatalkan/diganti — jadi pemberitahuan hanya untuk draf
   yang benar-benar kedaluwarsa tanpa disimpan. */
async function jagaDraf_(env, id, draf, chatId) {
  if (!env.PROGRESIO_KV || !id) return;
  const d = draf || {};
  const pertama = (d.items || [])[0] || {};
  await env.PROGRESIO_KV.put('jaga:' + id, JSON.stringify({
    drafId: id,
    chatId: String(chatId || d.chatId || env.TELEGRAM_CHAT_ID || ''),
    ringkas: bersihTeks_(pertama.uraian || '', 80),
  }), { expirationTtl: 7 * 3600 });
}
/* Catat message_id pesan draf ke rekaman draf (KV), supaya SIMPAN/BATAL
   lewat ketik juga bisa menutup tombol di pesan draf itu. */
async function simpanPesanDraf_(env, id, pesanId, chatId) {
  if (!env.PROGRESIO_KV || !pesanId) return;
  const draf = await ambilDraf_(env, id);
  if (!draf) return;
  draf.pesanId = pesanId;
  if (chatId) draf.chatId = chatId;
  await env.PROGRESIO_KV.put('draf:' + id, JSON.stringify(draf), { expirationTtl: 6 * 3600 });
  await jagaDraf_(env, id, draf, chatId);
}
/* Eviden dari Telegram: hanya foto/dokumen. Voice note (audio) BUKAN eviden —
   ia hanya bahan transkrip untuk Gemini; tidak dicatat sebagai lampiran draf. */
function berkasEviden_(berkas) {
  return (berkas || []).filter((f) => !String(f.mime || f.type || '').toLowerCase().startsWith('audio/'));
}
async function prosesJadiDraf_(env, payload) {
  payload = payload || {};
  const teks = bersihTeks_(payload.teks || payload.text, 4000);
  const tanggalKunci = kunciTanggal_(payload.tanggal || payload.date) || kunciTanggal_(new Date());
  const daftarRhk = (await bacaSemuaRhk_(env)).filter((r) => r.aktif);
  if (!daftarRhk.length) throw new Error('RHK_Config kosong — isi RHK dulu lewat wizard/PWA.');
  const potongan = pecahKegiatan_(teks);
  const drafList = [];
  const pakaiGemini = !!kunciGemini_(env) && payload.paksaLokal !== true;
  for (let i = 0; i < potongan.length; i++) {
    let d = null;
    if (pakaiGemini) {
      try {
        const mentah = await geminiProsesSatu_(env, potongan[i], tanggalKunci, daftarRhk, payload.berkas);
        d = validasiHasilAi_(mentah, daftarRhk);
      } catch (e) {
        if (e.kind === 'key' && !kunciGemini_(env)) { d = null; }
        else if (i === 0 && potongan.length === 1) throw e; // gagal total: laporkan apa adanya
        else d = null; // potongan lain jatuh ke lokal, ditandai jelas
      }
    }
    if (!d) {
      const lok = cocokkanLokal_(potongan[i], daftarRhk);
      const rL = lok.rhkId ? daftarRhk.filter((r) => r.id === lok.rhkId)[0] : null;
      d = { uraian: potongan[i], realisasi: '', jumlah: 1, jamMulai: '', jamSelesai: '',
        durasiMenit: 0, estimasiMenit: rL ? rL.durasiStd : 0, estimasiLabel: '',
        rhkId: lok.rhkId, aksi: lok.aksi, keyakinan: null, jamLengkap: false,
        pesanJam: 'Jam mulai & selesai wajib lengkap', model: '', via: 'lokal' };
    }
    // Pilihan manual pengguna menimpa AI (aturan Batch 1).
    const manual = payload.rhkManual || payload.manualRhk;
    if (manual) {
      const rM = daftarRhk.filter((r) => r.id === Number(manual))[0];
      if (rM) { d.rhkId = rM.id; if (!d.aksi || rM.aksi.indexOf(d.aksi) < 0) d.aksi = rM.aksi[0] || ''; }
    }
    if (payload.jamMulaiManual) d.jamMulai = normalJam_(payload.jamMulaiManual);
    if (payload.jamSelesaiManual) d.jamSelesai = normalJam_(payload.jamSelesaiManual);
    const v = validasiJam_(d.jamMulai, d.jamSelesai);
    d.jamLengkap = v.ok; d.pesanJam = v.ok ? '' : v.msg;
    d.durasiMenit = v.ok ? hitungDurasiMenit_(d.jamMulai, d.jamSelesai) : 0;
    d.tanggal = tanggalKunci;
    d.sumber = bersihTeks_(payload.sumber, 20) || 'PWA';
    d.akses = payload.akses === 'privat' ? 'privat'
      : (d.rhkId ? ((daftarRhk.filter((r) => r.id === d.rhkId)[0] || {}).akses || 'link') : 'link');
    drafList.push(d);
  }
  const drafId = await simpanDraf_(env, { dibuat: stempel_(), tanggal: tanggalKunci, items: drafList,
    mode: 'Kantor', akses: (drafList[0] && drafList[0].akses) || 'link',
    eviden: (payload.evidenFile || []).map((f) => ({ fileId: f.fileId || '', nama: f.nama || '', mime: f.mime || '', ukuran: f.ukuran || 0 })).filter((f) => f.fileId),
    berkasMeta: berkasEviden_(payload.berkas).map((f) => ({ nama: f.nama || f.name || '',
      mime: f.mime || f.type || '', ukuran: f.ukuran || f.size || 0 })) });
  return { drafId, jumlahDraf: drafList.length, items: drafList,
    catatan: 'Draf belum tercatat di Log_Kerja. Simpan hanya bisa bila jam mulai–selesai lengkap di semua draf.' };
}
async function konfirmasiDraf_(env, drafId, suntingan, itemsLangsung) {
  let draf = await ambilDraf_(env, drafId);
  if (!draf && Array.isArray(itemsLangsung) && itemsLangsung.length) {
    // Tanpa KV: klien mengirim kembali items draf yang diterimanya.
    draf = { tanggal: '', items: itemsLangsung };
  }
  if (!draf) throw new Error('Draf tidak ditemukan / sudah kedaluwarsa (maks 6 jam). Proses ulang catatannya.');
  const items = draf.items;
  // Suntingan dari kartu draf klien (uraian/jam/RHK/dst.) menimpa hasil AI.
  if (Array.isArray(suntingan)) {
    suntingan.forEach((s, i) => { if (items[i] && s) Object.assign(items[i], s); });
  }
  const ctx = await muatKonteksLog_(env);
  const tersimpan = [];
  for (const it of items) {
    tersimpan.push(await tulisEntriKeLog_(env, ctx, { tanggal: it.tanggal || draf.tanggal,
      rhkId: it.rhkId, aksi: it.aksi, jamMulai: it.jamMulai, jamSelesai: it.jamSelesai,
      uraian: it.uraian, realisasi: it.realisasi, jumlah: it.jumlah,
      akses: it.akses, sumber: it.sumber || 'PWA', clientId: it.clientId || '',
      mode: draf.mode || it.mode || 'Kantor' }));
  }
  await flushLog_(env, ctx);
  // Eviden bot (foto/dokumen/video) pindah ke entri pertama draf ini, dan
  // buka sesi bukti 30 menit: berkas yang dikirim sesudah Simpan ikut
  // menjadi bukti entri itu. PWA mengambilnya lewat daftarEvidenTunggu.
  let sesiEviden = false;
  if (tersimpan.length && env.PROGRESIO_KV) {
    const idLogUtama = String((tersimpan[0] || {}).id || '');
    if (idLogUtama && draf.chatId) {
      if (Array.isArray(draf.eviden) && draf.eviden.length) {
        await env.PROGRESIO_KV.put('evidenTunggu:' + idLogUtama, JSON.stringify(draf.eviden), { expirationTtl: 30 * 86400 });
      }
      await tulisSesiEviden_(env, draf.chatId, idLogUtama);
      sesiEviden = true;
    }
  }
  await hapusDraf_(env, drafId);
  return { tersimpan: tersimpan.length, entri: tersimpan, sesiEviden };
}

/* ---- Eviden bot: staging, sesi pasca-Simpan, daftar tunggu ke Drive ---- */
/* Tiga pola berkas di bot (Batch 3, 2026-11-30):
   (1) SEBELUM catatan — berkas ditahan di KV `staging:<chatId>` (maks 5,
       TTL 6 jam); bot bertanya dicatat sebagai apa; saat catatan tiba,
       berkas ikut ke draf itu.
   (2) BERBARENGAN dengan catatan (caption) — berkas ikut draf baru.
   (3) SESUDAH Simpan — sesi 30 menit (`sesiEviden:<chatId>` -> idLog);
       berkas langsung masuk `evidenTunggu:<idLog>` (TTL 30 hari).
   PWA mengambil daftar tunggu lewat daftarEvidenTunggu_, mengunduh isi
   lewat ambilEvidenTunggu_, mengunggah ke Drive atas nama pengguna, lalu
   catatEviden (dengan botFileId) menghapusnya dari daftar tunggu. */
const TTL_STAGING_DETIK = 6 * 3600;
const TTL_SESI_EVIDEN_DETIK = 30 * 60;
const TTL_EVIDEN_TUNGGU_DETIK = 30 * 86400;
const MAKS_STAGING = 5;
async function bacaStaging_(env, chatId) {
  if (!env.PROGRESIO_KV) return [];
  try { return JSON.parse(await env.PROGRESIO_KV.get('staging:' + chatId) || '[]') || []; }
  catch (e) { return []; }
}
async function tulisStaging_(env, chatId, daftar) {
  if (!env.PROGRESIO_KV) return;
  await env.PROGRESIO_KV.put('staging:' + chatId, JSON.stringify(daftar || []), { expirationTtl: TTL_STAGING_DETIK });
}
async function hapusStaging_(env, chatId) {
  if (env.PROGRESIO_KV) await env.PROGRESIO_KV.delete('staging:' + chatId);
}
async function bacaSesiEviden_(env, chatId) {
  if (!env.PROGRESIO_KV) return null;
  try { return JSON.parse(await env.PROGRESIO_KV.get('sesiEviden:' + chatId) || 'null'); }
  catch (e) { return null; }
}
async function tulisSesiEviden_(env, chatId, idLog) {
  if (!env.PROGRESIO_KV || !chatId || !idLog) return;
  await env.PROGRESIO_KV.put('sesiEviden:' + chatId, JSON.stringify({ idLog, sampai: Date.now() + TTL_SESI_EVIDEN_DETIK * 1000 }), { expirationTtl: TTL_SESI_EVIDEN_DETIK });
}
async function hapusSesiEviden_(env, chatId) {
  if (env.PROGRESIO_KV) await env.PROGRESIO_KV.delete('sesiEviden:' + chatId);
}
async function tambahEvidenTunggu_(env, idLog, satu) {
  if (!env.PROGRESIO_KV || !idLog || !satu || !satu.fileId) return;
  const kunci = 'evidenTunggu:' + idLog;
  let daftar = [];
  try { daftar = JSON.parse(await env.PROGRESIO_KV.get(kunci) || '[]') || []; } catch (e) { daftar = []; }
  if (!daftar.some((f) => String(f.fileId || '') === String(satu.fileId))) daftar.push(satu);
  await env.PROGRESIO_KV.put(kunci, JSON.stringify(daftar), { expirationTtl: TTL_EVIDEN_TUNGGU_DETIK });
}
async function hapusSatuEvidenTunggu_(env, idLog, fileId) {
  if (!env.PROGRESIO_KV || !idLog || !fileId) return;
  const kunci = 'evidenTunggu:' + idLog;
  let daftar = [];
  try { daftar = JSON.parse(await env.PROGRESIO_KV.get(kunci) || '[]') || []; } catch (e) { daftar = []; }
  const sisa = daftar.filter((f) => String(f.fileId || '') !== String(fileId));
  if (!sisa.length) await env.PROGRESIO_KV.delete(kunci);
  else if (sisa.length !== daftar.length) await env.PROGRESIO_KV.put(kunci, JSON.stringify(sisa), { expirationTtl: TTL_EVIDEN_TUNGGU_DETIK });
}
async function daftarEvidenTunggu_(env) {
  const kv = env.PROGRESIO_KV;
  if (!kv) return [];
  const out = [];
  let cursor;
  for (let putaran = 0; putaran < 5; putaran++) {
    const daftar = await kv.list({ prefix: 'evidenTunggu:LOG-', cursor });
    for (const k of (daftar.keys || [])) {
      const idLog = String(k.name || '').replace('evidenTunggu:', '');
      let berkas = [];
      try { berkas = JSON.parse(await kv.get(k.name) || '[]') || []; } catch (e) { berkas = []; }
      if (idLog && berkas.length) out.push({ idLog, berkas });
    }
    if (daftar.list_complete) break;
    cursor = daftar.cursor;
    if (!cursor) break;
  }
  return out;
}
async function ambilEvidenTunggu_(env, idLog, fileId) {
  const kv = env.PROGRESIO_KV;
  if (!kv) throw new Error('KV belum dipasang di Worker.');
  let daftar = [];
  try { daftar = JSON.parse(await kv.get('evidenTunggu:' + idLog) || '[]') || []; } catch (e) { daftar = []; }
  const cocok = daftar.find((f) => String(f.fileId || '') === String(fileId));
  if (!cocok) throw new Error('Berkas eviden itu tidak lagi menunggu (mungkin sudah terunggah atau kedaluwarsa).');
  const dl = await telegramUnduhBerkas_(env, fileId);
  if (!dl || !dl.bytes || !dl.bytes.length) throw new Error('Berkas tidak bisa diunduh lagi dari Telegram — kirim ulang berkasnya ke bot.');
  if (dl.ukuran > MAKS_UKURAN_BERKAS) throw new Error('Berkas melebihi 10 MB — ditolak.');
  let s = '';
  const bin = dl.bytes;
  for (let i = 0; i < bin.length; i++) s += String.fromCharCode(bin[i]);
  return { base64: btoa(s), nama: cocok.nama || 'eviden-telegram', mime: cocok.mime || 'application/octet-stream', ukuran: dl.ukuran || cocok.ukuran || 0 };
}
/* Nama/mime lampiran Telegram: foto tidak punya file_name/mime_type (selalu
   JPEG), video tidak punya file_name — jadi ditebak dari jenis pesannya.
   Foto/video yang dikirim Telegram selalu bernama sama ('foto-telegram.jpg'),
   jadi ditambah stempel kirim WIB + ujung file_id supaya tiap berkas unik
   di folder Drive — tiga foto tidak lagi bernama sama dan tetap bisa
   dicocokkan ke drafnya. */
function stempelNamaBerkas_(msg, lampiran) {
  // 'YYYYMMDD-HHMMSS' WIB dari waktu kirim pesan Telegram (msg.date, detik Unix).
  let stempel = '';
  const detik = Number(msg && msg.date) || 0;
  if (detik > 0) {
    const f = new Intl.DateTimeFormat('en-CA', {
      timeZone: ZONA_WAKTU, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
    const p = {};
    f.formatToParts(new Date(detik * 1000)).forEach((x) => { p[x.type] = x.value; });
    const jam = p.hour === '24' ? '00' : p.hour;
    stempel = `${p.year}${p.month}${p.day}-${jam}${p.minute}${p.second}`;
  }
  // Ujung file_id (unik per berkas) — jaga-jaga dua foto terkirim di detik yang sama.
  const ekor = String((lampiran && lampiran.file_id) || '').replace(/[^A-Za-z0-9]/g, '').slice(-4);
  return (stempel ? '-' + stempel : '') + (ekor ? '-' + ekor : '');
}
function namaLampiran_(msg, lampiran) {
  if (lampiran.file_name) return lampiran.file_name;
  if (msg.video && lampiran === msg.video) return 'video-telegram' + stempelNamaBerkas_(msg, lampiran) + '.mp4';
  if (msg.photo && msg.photo.length && lampiran === msg.photo[msg.photo.length - 1]) return 'foto-telegram' + stempelNamaBerkas_(msg, lampiran) + '.jpg';
  return 'lampiran-telegram';
}
function mimeLampiran_(msg, lampiran) {
  if (lampiran.mime_type) return lampiran.mime_type;
  if (msg.photo && msg.photo.length && lampiran === msg.photo[msg.photo.length - 1]) return 'image/jpeg';
  if (msg.video && lampiran === msg.video) return 'video/mp4';
  return 'application/octet-stream';
}

/* ==================== WEBHOOK TELEGRAM (BATCH 3, LENGKAP) ================== */
/* Bot Telegram kanal lapangan: perintah /start /bantuan /status, teks,
   voice note (ditranskrip Gemini lalu dipetakan seperti catatan),
   foto/dokumen sebagai lampiran draf, konfirmasi SIMPAN / BATAL, dan
   pengingat tenggat H-3/H-1 lewat Cron Trigger (lihat kirimPengingatTenggat_).
   Kartu draf memakai pola Claude (lihat modul KARTU DRAF): kartu edit-in-place
   dengan tombol Simpan bersyarat jam, Ganti RHK, toggle akses/mode, estimasi,
   dan lengkapi jam lewat balasan.
   Webhook: POST update Telegram ke URL Worker ini (root); secret dicek lewat
   header X-Telegram-Bot-Api-Secret-Token; hanya chat pemilik yang dilayani.
   Bila token Telegram belum diisi, webhook menjawab ok tanpa mengirim apa pun. */
const TEKS_BANTUAN_TELEGRAM =
  'Halo, ini bot Progresio — kanal lapangan untuk mencatat kinerja.\n\n' +
  'Cara pakai:\n' +
  '• Kirim teks catatan kerja (mis. "Melayani 5 permohonan surat 08.00–12.00")\n' +
  '• Kirim voice note — bot mentranskrip lalu memetakan ke RHK\n' +
  '• Kirim foto/dokumen/video sebagai bukti — bisa sebelum catatan (bot menahannya lalu bertanya dicatat sebagai apa), berbarengan dengan catatan, atau sampai 30 menit sesudah Simpan\n' +
  '• Bot membalas kartu draf: ketuk ✅ Simpan bila jam sudah lengkap, atau ❌ Batal.\n' +
  '  Jam belum lengkap? Balas kartu itu dengan jamnya, mis. 08.00-10.00.\n' +
  '  RHK salah? Ketuk 🎯 Ganti RHK. Mode/akses eviden bisa diubah lewat tombol di kartu.\n' +
  '  Bila lebih suka mengetik: balas SIMPAN <id draf> atau BATAL <id draf>.\n\n' +
  'Perintah:\n' +
  '/start — pesan ini\n' +
  '/status — RHK aktif & entri hari ini\n' +
  '/selesai — tutup sesi kirim bukti setelah Simpan\n' +
  '/bantuan — pesan ini\n\n' +
  'Kanal utama tetap aplikasi Progresio (PWA). Draf berlaku 6 jam — bila habis masanya tanpa disimpan, bot mengirim pemberitahuan.';
/* Tanggal WIB (UTC+7) dari sebuah Date — server berjalan di UTC. */
function tanggalWib_(d) {
  return new Date(d.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}
async function statusTelegram_(env, chatId) {
  const hariIni = tanggalWib_(new Date());
  const [rhks, entriHariIni] = await Promise.all([
    bacaSemuaRhk_(env),
    bacaEntri_(env, { dari: hariIni, sampai: hariIni }),
  ]);
  const aktif = rhks.filter((r) => r.aktif).length;
  await telegramKirim_(env, chatId,
    'Status Progresio:\n• RHK aktif: ' + aktif +
    '\n• Entri hari ini (' + hariIni + '): ' + entriHariIni.length +
    '\n• Tenggat Triwulan IV: 31 Des 2026, lalu 15 Jan 2027.' +
    '\n\nKirim catatan (teks/voice note/foto) untuk membuat draf, lalu balas SIMPAN <id draf>.');
  return { telegram: 'status', rhkAktif: aktif, entriHariIni: entriHariIni.length };
}
/* Unduh satu berkas Telegram menjadi entri berkas base64 (maks 10 MB). */
async function unduhKeBerkas_(env, fileId, nama, mime) {
  const dl = await telegramUnduhBerkas_(env, fileId);
  if (!dl || dl.ukuran > MAKS_UKURAN_BERKAS) return null;
  let s = '';
  const bin = dl.bytes;
  for (let i = 0; i < bin.length; i++) s += String.fromCharCode(bin[i]);
  return { nama, mime, type: mime, base64: btoa(s) };
}
/* Kirim pesan Telegram. keyboard (opsional): larik baris tombol inline,
   mis. [[{ text: '✅ Simpan', callback_data: 'SIMPAN:DRF-xxx' }]].
   Mengembalikan message_id bila terkirim, false bila gagal. */
async function telegramKirim_(env, chatId, teks, keyboard) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '');
  if (!token) return false;
  try {
    const isi = { chat_id: chatId, text: teks };
    if (keyboard) isi.reply_markup = { inline_keyboard: keyboard };
    const r = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(isi),
      signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    return (j.ok && j.result && j.result.message_id) || false;
  } catch (e) { return false; }
}
/* Jawab ketukan tombol inline (menghilangkan putaran loading di tombol). */
async function telegramJawabCallback_(env, callbackQueryId, teks) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '');
  if (!token || !callbackQueryId) return false;
  try {
    await fetch('https://api.telegram.org/bot' + token + '/answerCallbackQuery', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id: callbackQueryId,
        text: String(teks || '').slice(0, 200) }),
      signal: AbortSignal.timeout(15000) });
    return true;
  } catch (e) { return false; }
}
/* Ubah isi pesan yang sudah terkirim (dipakai untuk menutup tombol draf
   setelah SIMPAN/BATAL, supaya tombol lama tidak bisa diketuk lagi).
   keyboard: larik baris tombol baru; [] menghapus tombol; bila tidak diisi,
   tombol yang sudah ada dibiarkan. */
async function telegramUbahPesan_(env, chatId, messageId, teks, keyboard) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '');
  if (!token || !messageId) return false;
  try {
    const isi = { chat_id: chatId, message_id: messageId, text: teks };
    if (keyboard !== undefined) isi.reply_markup = { inline_keyboard: keyboard };
    const r = await fetch('https://api.telegram.org/bot' + token + '/editMessageText', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(isi),
      signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    return !!j.ok;
  } catch (e) { return false; }
}
/* Ganti hanya tombolnya (isi pesan tetap) — dipakai untuk submenu Ganti RHK. */
async function telegramUbahTombol_(env, chatId, messageId, keyboard) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '');
  if (!token || !messageId) return false;
  try {
    const r = await fetch('https://api.telegram.org/bot' + token + '/editMessageReplyMarkup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId,
        reply_markup: { inline_keyboard: keyboard || [] } }),
      signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    return !!j.ok;
  } catch (e) { return false; }
}
/* Hapus pesan (dipakai untuk "⏳ Memproses…" dan kartu draf lama). */
async function telegramHapusPesan_(env, chatId, messageId) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '');
  if (!token || !messageId) return false;
  try {
    await fetch('https://api.telegram.org/bot' + token + '/deleteMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
      signal: AbortSignal.timeout(15000) });
    return true;
  } catch (e) { return false; }
}
/* Reaksi 👌🏻 pada pesan berkas yang berhasil diterima sebagai eviden
   (setMessageReaction — bot boleh 1 reaksi per pesan). Telegram mengirim
   👌🏻 sebagai 👌 (daftar reaksi resminya tanpa skin tone); bila ditolak,
   coba lagi dengan 👌 polos. Gagal reaksi tidak pernah menggagalkan alur
   berkas — best-effort, tanpa balasan tambahan. */
async function telegramReaksiEviden_(env, chatId, messageId) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '');
  if (!token || !chatId || !messageId) return false;
  for (const emoji of ['👌🏻', '👌']) {
    try {
      const r = await fetch('https://api.telegram.org/bot' + token + '/setMessageReaction', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, message_id: messageId,
          reaction: [{ type: 'emoji', emoji }] }),
        signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({}));
      if (j.ok) return true;
    } catch (e) { /* coba emoji berikut */ }
  }
  return false;
}
async function telegramUnduhBerkas_(env, fileId) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '');
  if (!token) return null;
  const info = await fetch('https://api.telegram.org/bot' + token +
    '/getFile?file_id=' + encodeURIComponent(fileId),
    { signal: AbortSignal.timeout(15000) });
  const j = await info.json().catch(() => ({}));
  if (!j.ok || !j.result || !j.result.file_path) return null;
  const unduh = await fetch('https://api.telegram.org/file/bot' + token + '/' + j.result.file_path,
    { signal: AbortSignal.timeout(60000) });
  if (!unduh.ok) return null;
  const buf = new Uint8Array(await unduh.arrayBuffer());
  return { bytes: buf, ukuran: j.result.file_size || 0 };
}
/* ================== KARTU DRAF TELEGRAM (pola Claude) ====================== */
/* Satu laporan = satu kartu yang diubah isinya di tempat (edit-in-place):
   "⏳ Memproses…" -> kartu draf -> "✅ TERSIMPAN" di pesan yang sama.
   Satu perbedaan dipertahankan dari versi kita (keputusan Batch 1): tombol
   Simpan muncul bila JAM sudah lengkap, walau RHK belum terpilih — entri
   tersimpan sebagai "belum terpetakan" dan bisa dipetakan manual. Di Claude
   tombol Simpan disembunyikan sampai RHK dipilih. */
function tulisDraf_(env, id, draf) {
  if (!env.PROGRESIO_KV || !id || !draf) return Promise.resolve();
  return env.PROGRESIO_KV.put('draf:' + id, JSON.stringify(draf), { expirationTtl: 6 * 3600 })
    .then(() => jagaDraf_(env, id, draf, draf.chatId));
}
/* Hal-hal yang masih kurang di draf (untuk baris peringatan kartu). */
function daftarKurang_(draf) {
  const out = [];
  (draf.items || []).forEach((k, i) => {
    const awal = draf.items.length > 1 ? 'Kegiatan ' + (i + 1) + ': ' : '';
    const kurang = [];
    if (!k.jamLengkap) kurang.push('jam mulai & selesai');
    if (!k.rhkId) kurang.push('RHK');
    if (!k.uraian) kurang.push('uraian');
    if (kurang.length) out.push(awal + kurang.join(', '));
  });
  return out;
}
/* Simpan hanya bisa bila jam lengkap di SEMUA kegiatan (aturan Batch 1). */
function jamBisaDisimpan_(draf) {
  const items = draf.items || [];
  return items.length > 0 && items.every((k) => k.jamLengkap);
}
function bisaPakaiEstimasi_(k) {
  return !!(k && k.estimasiMenit && ((k.jamMulai ? 1 : 0) + (k.jamSelesai ? 1 : 0) === 1));
}
function tglTampil_(iso) {
  const s = String(iso || '');
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? m[3] + '/' + m[2] + '/' + m[1] : s;
}
function tambahMenit_(jam, menit) {
  const a = jamKeMenit_(jam);
  if (a === null) return '';
  const t = ((a + menit) % 1440 + 1440) % 1440;
  return pad2_(Math.floor(t / 60)) + ':' + pad2_(t % 60);
}
/* Teks kartu draf (format Claude): transkrip voice, 7 kolom per kegiatan,
   mode, akses, lampiran, lalu peringatan bila ada yang kurang. */
async function teksKartuDraf_(env, draf) {
  const daftarRhk = await bacaSemuaRhk_(env);
  const namaRhk = {};
  daftarRhk.forEach((r) => { namaRhk[r.id] = r.name; });
  const b = [];
  const tr = (draf.items || []).map((k) => k.transkrip).filter(Boolean)[0];
  if (tr) b.push('🎙️ Terdengar: ' + tr, '');
  b.push('📝 DRAF' + (draf.id ? ' ' + draf.id : '') + ' (belum disimpan)', '');
  (draf.items || []).forEach((k, i) => {
    if (draf.items.length > 1) b.push('📌 Kegiatan ' + (i + 1));
    const nm = k.rhkId ? String(namaRhk[k.rhkId] || '') : '';
    b.push(
      '📅 Tanggal: ' + tglTampil_(k.tanggal || draf.tanggal),
      '🕗 Jam Mulai: ' + (k.jamMulai || '-'),
      '🕙 Jam Selesai: ' + (k.jamSelesai || '-'),
      '⏱️ Durasi: ' + (k.durasiMenit ? k.durasiMenit + ' menit' : '-'),
      '🎯 RHK: ' + (k.rhkId ? k.rhkId + (nm ? ' - ' + nm.slice(0, 80) : '') : '(belum dipilih)'),
      '📝 Uraian: ' + (k.uraian || '-'),
      '📊 Realisasi: ' + (k.realisasi || '-')
    );
    if (k.estimasiLabel) b.push('💡 ' + k.estimasiLabel);
    b.push('');
  });
  b.push('📍 Mode kerja: ' + (draf.mode || 'Kantor'));
  b.push((draf.akses || 'link') === 'link'
    ? '🔗 Eviden: link terbuka (siapa saja dengan link, hanya-lihat)'
    : '🔒 Eviden: privat');
  const n = (draf.berkasMeta || []).length;
  if (n) b.push('📎 Lampiran: ' + n + ' berkas — ' + draf.berkasMeta.map((f) => f.nama).filter(Boolean).join(', '));
  const kurang = daftarKurang_(draf);
  const adaJamKurang = (draf.items || []).some((k) => !k.jamLengkap);
  const adaRhkKurang = (draf.items || []).some((k) => !k.rhkId);
  if (!jamBisaDisimpan_(draf)) {
    b.push('', '⛔ Belum bisa disimpan. Lengkapi: ' + kurang.join('; '));
    if ((draf.items || []).some(bisaPakaiEstimasi_)) {
      b.push('💡 Atau tekan tombol ⏱ Pakai estimasi untuk menghitung jam lainnya dari norma waktu RHK (bukan jam nyata).');
    }
    if (adaJamKurang) {
      b.push(draf.items.length > 1
        ? '💬 Balas kartu ini dengan jamnya, awali nomor, mis.\n1: 08.00-10.00\n2: 13.00-14.30'
        : '💬 Balas kartu ini dengan jamnya, mis. 08.00-10.00');
    }
  } else if (adaRhkKurang) {
    b.push('', '⚠️ RHK belum dipilih — bisa dipilih lewat tombol 🎯 Ganti RHK, atau simpan dulu sebagai "belum terpetakan" dan petakan manual nanti.');
  }
  return b.join('\n');
}
function keyboardDraf_(draf) {
  const atas = [];
  if (jamBisaDisimpan_(draf)) atas.push({ text: '✅ Simpan', callback_data: 'SIMPAN:' + draf.id });
  atas.push({ text: '❌ Batal', callback_data: 'BATAL:' + draf.id });
  const baris = [atas];
  const rhk = (draf.items || []).map((k, i) => ({
    text: draf.items.length > 1 ? '🎯 RHK #' + (i + 1) : '🎯 Ganti RHK',
    callback_data: 'r|' + draf.id + '|' + i }));
  baris.push(rhk);
  const est = [];
  (draf.items || []).forEach((k, i) => {
    if (bisaPakaiEstimasi_(k)) {
      est.push({ text: draf.items.length > 1 ? '⏱ Pakai estimasi #' + (i + 1) : '⏱ Pakai estimasi durasi',
        callback_data: 'e|' + draf.id + '|' + i });
    }
  });
  if (est.length) baris.push(est);
  const akses = [{ text: (draf.akses || 'link') === 'link' ? '🔗 Eviden: link terbuka' : '🔒 Eviden: privat',
    callback_data: 't|' + draf.id }];
  akses.push({ text: '🔄 Ganti mode kerja',
    callback_data: 'w|' + draf.id });
  baris.push(akses);
  return baris;
}
function keyboardRhk_(daftarRhk, draf, i) {
  const baris = [];
  daftarRhk.filter((r) => r.aktif !== false).forEach((r) => {
    baris.push([{ text: r.id + ' · ' + String(r.name || '').slice(0, 30),
      callback_data: 'p|' + draf.id + '|' + i + '|' + r.id }]);
  });
  baris.push([{ text: '⬅️ Kembali', callback_data: 'k|' + draf.id }]);
  return baris;
}
/* Gambar ulang kartu draf di pesan yang sama. */
async function ubahKartu_(env, draf) {
  if (!draf.pesanId) return false;
  const teks = await teksKartuDraf_(env, draf);
  return telegramUbahPesan_(env, String(draf.chatId || ''), draf.pesanId, teks, keyboardDraf_(draf));
}
/* Teks kartu setelah SIMPAN berhasil (menggantikan kartu draf). */
function teksTersimpan_(hasil) {
  const baris = ['✅ TERSIMPAN', ''];
  (hasil.entri || []).forEach((e) => {
    baris.push(e.id + ' | ' + tglTampil_(e.tanggal) + ' | ' + e.jamMulai + '-' + e.jamSelesai +
      ' (' + (e.durasiMenit || 0) + ' menit) | RHK ' + (e.rhkId || '—') + ' | ' + (e.realisasi || '-'));
  });
  baris.push('');
  const adaLink = (hasil.entri || []).some((e) => e.linkBukti);
  baris.push(adaLink
    ? '📎 Bukti dukung: ' + (hasil.entri || []).map((e) => e.linkBukti).filter(Boolean)[0]
    : '📎 Belum ada eviden — lampirkan dari aplikasi Progresio.');
  if (hasil.sesiEviden) baris.push('📎 Bukti tambahan? Kirim foto/dokumen/video ke bot dalam 30 menit — berkas akan diunggah ke Drive saat aplikasi dibuka. /selesai untuk menutup sesi.');
  const akses = ((hasil.entri || [])[0] || {}).akses;
  baris.push(akses === 'privat' ? '🔒 Akses: privat' : '🔗 Akses: siapa saja dengan link (hanya-lihat)');
  return baris.join('\n');
}
/* Balasan jam untuk kartu draf: "08.00-10.00" atau "1: 08.00-10.00".
   Mengembalikan { idx, mulai, selesai } atau null bila bukan format jam. */
function parseJamBalasan_(teks) {
  const s = String(teks || '').trim();
  const m = s.match(/^(?:(\d+)\s*[:.]\s*)?(\d{1,2})[.:](\d{2})\s*[-–—~]\s*(\d{1,2})[.:](\d{2})$/);
  if (!m) return null;
  const mulai = normalJam_(m[2] + ':' + m[3]);
  const selesai = normalJam_(m[4] + ':' + m[5]);
  if (!mulai || !selesai) return null;
  return { idx: m[1] ? Number(m[1]) - 1 : null, mulai, selesai };
}
/* Berkas TANPA catatan (tanpa teks/caption/voice note): tiga pola.
   (a) Draf aktif -> ikut draf itu (kartu di-render ulang).
   (b) Sesi bukti pasca-Simpan -> ikut entri yang baru disimpan.
   (c) Tidak ada keduanya -> ditahan (staging), bot bertanya dicatat
   sebagai apa. Hanya metadata yang disimpan (file_id Telegram) — isi
   berkas diunduh ulang saat dibutuhkan, jadi tidak ada unduhan sia-sia. */
async function tanganiBerkasTanpaCatatan_(env, chatId, msg, lampiran) {
  const kv = env.PROGRESIO_KV;
  const nama = namaLampiran_(msg, lampiran);
  const mime = mimeLampiran_(msg, lampiran);
  const ukuran = Number(lampiran.file_size || 0);
  if (ukuran > MAKS_UKURAN_BERKAS) {
    await telegramKirim_(env, chatId, 'Berkas "' + nama + '" melebihi 10 MB — tidak bisa dijadikan eviden. Kirim berkas yang lebih kecil.');
    return { telegram: 'diabaikan', alasan: 'berkas melebihi 10 MB' };
  }
  const satu = { fileId: lampiran.file_id, nama, mime, ukuran };
  if (!kv) {
    await telegramKirim_(env, chatId, 'Berkas diterima, tapi penyimpanan draf (KV) belum dipasang di Worker — kirim catatan kinerjanya lewat teks, atau lampirkan berkas dari aplikasi Progresio.');
    return { telegram: 'diabaikan', alasan: 'KV belum dipasang' };
  }
  // (a) Draf aktif: berkas ikut menjadi bukti draf itu.
  const idAktif = await kv.get('aktif:' + chatId);
  if (idAktif) {
    const dAktif = await ambilDraf_(env, idAktif);
    if (dAktif) {
      dAktif.eviden = dAktif.eviden || [];
      if (!dAktif.eviden.some((f) => String(f.fileId || '') === String(satu.fileId))) dAktif.eviden.push(satu);
      dAktif.berkasMeta = dAktif.berkasMeta || [];
      if (!dAktif.berkasMeta.some((f) => (f.nama || '') === satu.nama)) dAktif.berkasMeta.push({ nama: satu.nama, mime: satu.mime, ukuran: satu.ukuran });
      dAktif.id = idAktif;
      await tulisDraf_(env, idAktif, dAktif);
      await ubahKartu_(env, dAktif);
      await telegramKirim_(env, chatId, '📎 Berkas "' + nama + '" ditambahkan ke draf ' + idAktif + ' — ikut menjadi bukti bila draf disimpan.');
      await telegramReaksiEviden_(env, chatId, msg.message_id);
      return { telegram: 'berkas-ke-draf', drafId: idAktif };
    }
  }
  // (b) Sesi bukti pasca-Simpan: berkas ikut entri yang baru disimpan.
  const sesi = await bacaSesiEviden_(env, chatId);
  if (sesi && sesi.idLog) {
    await tambahEvidenTunggu_(env, sesi.idLog, satu);
    await telegramKirim_(env, chatId, '📎 Berkas "' + nama + '" diterima sebagai bukti tambahan untuk ' + sesi.idLog + '. Berkas akan diunggah ke folder Drive kegiatan saat aplikasi Progresio dibuka. Kirim berkas lain bila masih ada, atau /selesai bila sudah cukup.');
    await telegramReaksiEviden_(env, chatId, msg.message_id);
    return { telegram: 'berkas-ke-entri', idLog: sesi.idLog };
  }
  // (c) Tidak ada draf/sesi: tahan berkas, tanya dicatat sebagai apa.
  const staging = await bacaStaging_(env, chatId);
  if (staging.length >= MAKS_STAGING) {
    await telegramKirim_(env, chatId, 'Sudah ada ' + MAKS_STAGING + ' berkas yang ditahan — kirim dulu catatan kinerjanya supaya berkas-berkas itu ikut tercatat, baru kirim berkas berikutnya.');
    return { telegram: 'diabaikan', alasan: 'staging penuh' };
  }
  staging.push(satu);
  await tulisStaging_(env, chatId, staging);
  const daftarNama = staging.map((f) => '• ' + f.nama).join('\n');
  await telegramKirim_(env, chatId, '📎 Berkas diterima dan saya tahan dulu:\n' + daftarNama + '\n\nMau dicatat sebagai bukti untuk kegiatan apa? Kirim catatan kinerjanya — misalnya "Melayani 5 permohonan surat 08.00–12.00" — dan berkas ini akan ikut menjadi bukti kegiatan itu.');
  await telegramReaksiEviden_(env, chatId, msg.message_id);
  return { telegram: 'berkas-staging', jumlah: staging.length };
}
async function tanganiUpdateTelegram_(env, update, secretHeader) {
  const secret = String(env.TELEGRAM_WEBHOOK_SECRET || '');
  if (secret && secretHeader && secretHeader !== secret) {
    throw new Error('Secret webhook Telegram tidak cocok.');
  }
  const msg = (update && (update.message || update.edited_message)) || null;
  if (!msg) return { telegram: 'diabaikan', alasan: 'bukan pesan' };
  const chatId = String((msg.chat && msg.chat.id) || '');
  const chatPemilik = String(env.TELEGRAM_CHAT_ID || '');
  if (chatPemilik && chatId !== chatPemilik) {
    return { telegram: 'ditolak', alasan: 'chat bukan pemilik' };
  }
  const teks = bersihTeks_(msg.text || msg.caption, 4000);
  // Perintah — ditangani di sini, tidak dikirim ke AI sebagai catatan.
  const perintah = (teks.split(/\s+/)[0] || '');
  if (perintah === '/start' || perintah === '/bantuan' || perintah === '/help') {
    await telegramKirim_(env, chatId, TEKS_BANTUAN_TELEGRAM, [[
      { text: '📊 Status', callback_data: 'STATUS' },
      { text: '❓ Bantuan', callback_data: 'BANTUAN' },
    ]]);
    return { telegram: 'bantuan' };
  }
  if (perintah === '/status') {
    return await statusTelegram_(env, chatId);
  }
  if (perintah === '/selesai') {
    const sesi = await bacaSesiEviden_(env, chatId);
    if (sesi && sesi.idLog) {
      await hapusSesiEviden_(env, chatId);
      await telegramKirim_(env, chatId, 'Sesi kirim bukti untuk ' + sesi.idLog + ' ditutup. Berkas yang sudah diterima tetap akan diunggah ke folder Drive kegiatan saat aplikasi Progresio dibuka.');
      return { telegram: 'sesi-eviden-ditutup', idLog: sesi.idLog };
    }
    await telegramKirim_(env, chatId, 'Tidak ada sesi kirim bukti yang sedang berjalan. Sesi itu terbuka 30 menit setelah sebuah draf disimpan.');
    return { telegram: 'diabaikan', alasan: 'tidak ada sesi bukti' };
  }
  const cocokBatal = teks.match(/^BATAL\s+(\S+)$/i);
  if (cocokBatal) {
    const drafB = await ambilDraf_(env, cocokBatal[1]);
    await hapusDraf_(env, cocokBatal[1]);
    await telegramKirim_(env, chatId, 'Draf ' + cocokBatal[1] + ' dibatalkan.');
    if (drafB && drafB.pesanId) await telegramUbahPesan_(env, chatId, drafB.pesanId, 'Draf ' + cocokBatal[1] + ' dibatalkan.', []);
    return { telegram: 'draf-dibatalkan', drafId: cocokBatal[1] };
  }
  if (/^\//.test(teks)) {
    await telegramKirim_(env, chatId, 'Perintah tidak dikenal. Kirim /bantuan untuk daftar perintah.');
    return { telegram: 'diabaikan', alasan: 'perintah tidak dikenal' };
  }
  /* --- Pola berkas: sebelum / berbarengan / sesudah catatan ---
     Berkas TANPA teks dan TANPA voice note bukan catatan baru — ia masuk
     salah satu dari tiga pola: (a) ada draf aktif -> ikut draf itu;
     (b) ada sesi bukti pasca-Simpan -> ikut entri yang baru disimpan;
     (c) tidak ada keduanya -> ditahan (staging), bot bertanya dicatat
     sebagai apa. Berkas BERBARENGAN dengan teks/caption atau voice note
     diproses seperti biasa di bawah (caption = catatan). */
  const lampiranAwal = msg.document || msg.video || (msg.photo && msg.photo.length ? msg.photo[msg.photo.length - 1] : null);
  const adaSuaraAwal = !!(msg.voice || msg.audio);
  if (lampiranAwal && lampiranAwal.file_id && !teks && !adaSuaraAwal) {
    return await tanganiBerkasTanpaCatatan_(env, chatId, msg, lampiranAwal);
  }
  const berkas = [];
  const evidenFile = []; // foto/dokumen/video yang menunggu diunggah ke Drive lewat PWA
  let adaSuara = false;
  let berkasPesanIni = false; // berkas milik pesan ini sendiri (bukan dari staging) berhasil diunduh
  try {
    const lampiran = msg.document || msg.video || (msg.photo && msg.photo.length ? msg.photo[msg.photo.length - 1] : null);
    if (lampiran && lampiran.file_id) {
      const b = await unduhKeBerkas_(env, lampiran.file_id,
        namaLampiran_(msg, lampiran), mimeLampiran_(msg, lampiran));
      if (b) {
        berkas.push(b);
        berkasPesanIni = true;
        evidenFile.push({ fileId: lampiran.file_id, nama: namaLampiran_(msg, lampiran), mime: mimeLampiran_(msg, lampiran), ukuran: lampiran.file_size || 0 });
      }
    }
    const suara = msg.voice || msg.audio || null;
    if (suara && suara.file_id) {
      const b = await unduhKeBerkas_(env, suara.file_id, 'voice-note.ogg',
        suara.mime_type || 'audio/ogg');
      if (b) { berkas.push(b); adaSuara = true; }
      else if (!teks && !berkas.length) {
        await telegramKirim_(env, chatId,
          'Voice note tidak bisa diunduh (mungkin terlalu besar). Coba kirim ulang atau ketik catatannya.');
        return { telegram: 'diabaikan', alasan: 'voice note gagal diunduh' };
      }
    }
  } catch (e) { /* lampiran gagal diunduh: teks tetap diproses */ }
  if (!teks && !berkas.length) {
    return { telegram: 'diabaikan', alasan: 'pesan kosong (bukan teks/voice note/foto/dokumen)' };
  }
  // Balasan jam untuk kartu draf yang aktif (reply ke pesan kartu).
  if (msg.reply_to_message && msg.reply_to_message.message_id && teks && env.PROGRESIO_KV) {
    const jamBalas = parseJamBalasan_(teks);
    if (jamBalas) {
      const idBalas = await env.PROGRESIO_KV.get('pesan:' + msg.reply_to_message.message_id);
      if (idBalas) {
        const dBalas = await ambilDraf_(env, idBalas);
        if (dBalas) {
          let idx = jamBalas.idx;
          if (idx === null || idx < 0 || idx >= dBalas.items.length) {
            idx = dBalas.items.findIndex((k) => !k.jamLengkap);
            if (idx < 0) idx = 0;
          }
          const k = dBalas.items[idx];
          k.jamMulai = jamBalas.mulai; k.jamSelesai = jamBalas.selesai;
          const v = validasiJam_(k.jamMulai, k.jamSelesai);
          k.jamLengkap = v.ok; k.pesanJam = v.ok ? '' : v.msg;
          k.durasiMenit = v.ok ? hitungDurasiMenit_(k.jamMulai, k.jamSelesai) : 0;
          dBalas.id = idBalas;
          await tulisDraf_(env, idBalas, dBalas);
          await ubahKartu_(env, dBalas);
          return { telegram: 'jam-dilengkapi', drafId: idBalas };
        }
      }
    }
  }
  // Berkas yang ditahan (staging) ikut ke draf baru ini: foto diunduh lagi
  // sebagai petunjuk AI, semua berkas masuk daftar eviden yang menunggu.
  if (env.PROGRESIO_KV) {
    const staging = await bacaStaging_(env, chatId);
    if (staging.length) {
      for (const s of staging) {
        const b = await unduhKeBerkas_(env, s.fileId, s.nama, s.mime);
        if (b) berkas.push(b);
        evidenFile.push({ fileId: s.fileId, nama: s.nama, mime: s.mime, ukuran: s.ukuran });
      }
      await hapusStaging_(env, chatId);
    }
  }
  // "⏳ Memproses…" dulu, lalu kartu draf menggantikannya.
  const ackId = await telegramKirim_(env, chatId, '⏳ Memproses…');
  let hasilDraf = null, galatDraf = null;
  try {
    hasilDraf = await prosesJadiDraf_(env, { teks, tanggal: tanggalWib_(new Date()),
      sumber: adaSuara ? 'Telegram suara' : 'Telegram', berkas, evidenFile });
  } catch (e) { galatDraf = e; }
  if (ackId) await telegramHapusPesan_(env, chatId, ackId);
  if (galatDraf) {
    await telegramKirim_(env, chatId, 'Belum bisa diproses: ' + (galatDraf.message || String(galatDraf)));
    return { telegram: 'gagal-draf', galat: galatDraf.message || String(galatDraf) };
  }
  const draf = hasilDraf;
  // Satu draf aktif per chat: kartu lama diganti (pesan dihapus, draf dibuang).
  if (env.PROGRESIO_KV) {
    const lamaId = await env.PROGRESIO_KV.get('aktif:' + chatId);
    if (lamaId && lamaId !== draf.drafId) {
      const dLama = await ambilDraf_(env, lamaId);
      if (dLama && dLama.pesanId) await telegramHapusPesan_(env, chatId, dLama.pesanId);
      await hapusDraf_(env, lamaId);
    }
  }
  // Kartu draf (edit-in-place). Bila KV tidak ada, pakai ringkasan teks lama.
  const tersimpan = await ambilDraf_(env, draf.drafId);
  if (tersimpan) {
    tersimpan.id = draf.drafId;
    const teksKartu = await teksKartuDraf_(env, tersimpan);
    const pesanId = await telegramKirim_(env, chatId, teksKartu, keyboardDraf_(tersimpan));
    await simpanPesanDraf_(env, draf.drafId, pesanId, chatId);
    if (berkasPesanIni) await telegramReaksiEviden_(env, chatId, msg.message_id);
    if (env.PROGRESIO_KV) {
      await env.PROGRESIO_KV.put('aktif:' + chatId, draf.drafId, { expirationTtl: 6 * 3600 });
      if (pesanId) await env.PROGRESIO_KV.put('pesan:' + pesanId, draf.drafId, { expirationTtl: 6 * 3600 });
    }
    return { telegram: 'draf-dibuat', drafId: draf.drafId, jumlahDraf: draf.jumlahDraf };
  }
  const ringkas = draf.items.map((d, i) =>
    (i + 1) + '. ' + (d.uraian || '-') + (d.rhkId ? ' — RHK ' + d.rhkId : ' — belum terpetakan') +
    (d.jamLengkap ? ' (' + d.jamMulai + '–' + d.jamSelesai + ')' : ' — jam belum lengkap')).join('\n');
  await telegramKirim_(env, chatId, 'Draf Progresio (' + draf.drafId + '):\n' + ringkas +
    '\n\nBalas SIMPAN ' + draf.drafId + ' untuk mencatat, atau BATAL ' + draf.drafId + ' untuk membatalkan.');
  if (berkasPesanIni) await telegramReaksiEviden_(env, chatId, msg.message_id);
  return { telegram: 'draf-dibuat', drafId: draf.drafId, jumlahDraf: draf.jumlahDraf };
}

/* ==================== PENGINGAT TENGGAT H-3/H-1 (BATCH 3) ================= */
/* Tenggat yang diingatkan: penutupan Triwulan IV (31 Des 2026) dan batas
   akhir entri Triwulan IV (15 Jan 2027) — tanggal yang sama dengan panel
   hitung mundur di PWA. Dijalankan Cron Trigger harian 00:00 UTC (07:00 WIB).
   Saklar di Pengaturan_Sistem: Pengingat_H-3 / Pengingat_H-1 ('YA'/'TIDAK').
   Tiap pengingat dikirim sekali per tenggat, ditandai di KV (TTL 5 hari). */
const TENGGAT_INGAT_ = [
  { tanggal: '2026-12-31', label: 'Triwulan IV ditutup' },
  { tanggal: '2027-01-15', label: 'Batas akhir entri Triwulan IV' },
];
/* Cron per jam: beritahu pemilik bila ada draf yang kedaluwarsa (6 jam)
   tanpa disimpan. Kunci `jaga:` hidup 7 jam, jadi pemeriksa punya jendela
   ~1 jam setelah draf habis untuk mengirim pemberitahuan — sekali saja.
   Draf yang masih hidup, sudah disimpan, atau sudah dibatalkan tidak
   diberitahukan. Bila pengiriman gagal, kunci jaga dibiarkan supaya Cron
   jam berikutnya mencoba lagi (sampai kunci itu sendiri kedaluwarsa). */
async function kirimPemberitahuanDrafKedaluwarsa_(env) {
  const kv = env.PROGRESIO_KV;
  if (!kv || !String(env.TELEGRAM_BOT_TOKEN || '')) return { diperiksa: 0, diberitahu: 0 };
  let diperiksa = 0, diberitahu = 0, cursor;
  for (let putaran = 0; putaran < 5; putaran++) {
    const daftar = await kv.list({ prefix: 'jaga:', cursor });
    for (const k of (daftar.keys || [])) {
      diperiksa++;
      const id = String(k.name || '').slice(5);
      if (!id) continue;
      if (await kv.get('draf:' + id)) continue; // draf masih hidup
      const raw = await kv.get(k.name);
      let info = {};
      try { info = JSON.parse(raw || '{}'); } catch (e) { info = {}; }
      const chatId = String(info.chatId || env.TELEGRAM_CHAT_ID || '');
      if (!chatId) { await kv.delete(k.name); continue; }
      const ringkas = info.ringkas ? ' — ' + info.ringkas : '';
      const ok = await telegramKirim_(env, chatId,
        '⏰ Draf Progresio (' + id + ') sudah kedaluwarsa' + ringkas + '.\n\n' +
        'Masa berlaku draf 6 jam sudah habis tanpa disimpan, jadi draf ini tidak lagi bisa disimpan. ' +
        'Kirim ulang laporannya bila masih mau dicatat.');
      if (ok) { await kv.delete(k.name); diberitahu++; }
    }
    if (daftar.list_complete) break;
    cursor = daftar.cursor;
    if (!cursor) break;
  }
  return { diperiksa, diberitahu };
}
async function kirimPengingatTenggat_(env) {
  const chatId = String(env.TELEGRAM_CHAT_ID || '');
  if (!chatId || !String(env.TELEGRAM_BOT_TOKEN || '')) {
    return { pengingat: 'dilewati', alasan: 'bot belum disiapkan' };
  }
  const hariIni = tanggalWib_(new Date());
  const terkirim = [];
  for (const t of TENGGAT_INGAT_) {
    const sisa = Math.round((new Date(t.tanggal + 'T00:00:00Z') - new Date(hariIni + 'T00:00:00Z')) / 86400000);
    let mana = '';
    if (sisa === 3) mana = 'H-3';
    else if (sisa === 1) mana = 'H-1';
    else continue;
    const kunci = mana === 'H-3' ? 'Pengingat_H-3' : 'Pengingat_H-1';
    const aktif = String(await ambilPengaturan_(env, kunci, 'YA') || 'YA').toUpperCase();
    if (aktif !== 'YA') continue;
    const kunciKv = 'pengingat:' + t.tanggal + ':' + mana;
    if (env.PROGRESIO_KV && await env.PROGRESIO_KV.get(kunciKv)) continue;
    await telegramKirim_(env, chatId,
      'Pengingat Progresio: ' + t.label + ' ' + mana + ' (' + t.tanggal + ').\n' +
      'Yuk pastikan semua kerja Triwulan IV sudah tercatat — buka Progresio dan cek hari yang belum dicatat.');
    if (env.PROGRESIO_KV) {
      await env.PROGRESIO_KV.put(kunciKv, hariIni, { expirationTtl: 5 * 86400 });
    }
    terkirim.push(t.tanggal + ' ' + mana);
  }
  return { pengingat: 'selesai', terkirim, tanggal: hariIni };
}

/* ===================== SINKRONISASI PWA <-> WORKER ======================= */
/* Kontrak sinkronisasi (sama seperti GAS):
   syncPush  masuk : {profil?, rhks?: [...], entri: [{clientId, tanggal,
             rhkId, aksi, jamMulai, jamSelesai, uraian, realisasi, jumlah,
             akses, sumber}, ...]}
             keluar: {hasilEntri: [{clientId, id, status, error?}, ...],
                      rhks: [...tersimpan], profil}
             Entri yang clientId-nya sudah ada DIPERBARUI (idempoten) —
             kirim ulang tidak menggandakan baris Log_Kerja.
             Tulis baris di-batch (satu values:batchUpdate + satu append)
             supaya hemat subrequest.
   syncPull  masuk : {dari?, sampai?}
             keluar: {profil, rhks, entri, waktuServer} untuk menimpa /
             menggabungkan data lokal PWA. Server adalah sumber kebenaran. */
/* ==================== PENGATURAN JADWAL (WFH / Ramadan / libur) ============ */
/* Sinkron pengaturan penting (Tahap 1, keputusan 3A): per butir
   last-write-wins di Pengaturan_Sistem kunci PENGATURAN_SINKRON (JSON).
   Hanya butir daftar putih di bawah; token bot, chat ID, kunci Gemini,
   sesi, dan PIN tidak pernah diterima/dikembalikan lewat jalur ini.
   Migrasi: nilai tanpa stempel (pada=0) hanya menjadi benih bila butir
   server masih kosong dan nilainya bukan bawaan — perangkat baru yang
   masih bawaan tidak menimpa server. Penghapusan eksplisit adalah nilai
   kosong/false/0 berstempel lebih baru. Stempel sama tidak menimpa. */
const PENGATURAN_SINKRON_BAWAAN_ = {
  folderDrive: '', templateLaporan: { id: '', judul: '' }, kotaPengesahan: 'Jambi',
  tema: 'sistem', modelUtama: AI_MODELS[0], batasBiaya: '',
  telegramOn: false, remindH3: true, remindH1: true,
};
const PENGATURAN_SINKRON_KUNCI_ = Object.keys(PENGATURAN_SINKRON_BAWAAN_);
function normalisasiNilaiPengaturan_(k, v) {
  if (k === 'folderDrive') {
    if (typeof v !== 'string') return undefined;
    const m = v.trim().match(/\/folders\/([A-Za-z0-9_-]+)/);
    const id = m ? m[1] : v.trim();
    return id === '' || /^[A-Za-z0-9_-]{10,}$/.test(id) ? id : undefined;
  }
  if (k === 'templateLaporan') {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    if (typeof v.id !== 'string' || (v.judul != null && typeof v.judul !== 'string')) return undefined;
    const m = v.id.trim().match(/\/spreadsheets\/d\/([A-Za-z0-9_-]+)/);
    const id = m ? m[1] : v.id.trim();
    if (id !== '' && !/^[A-Za-z0-9_-]{10,}$/.test(id)) return undefined;
    return { id: id, judul: id ? String(v.judul || '').trim().slice(0, 200) : '' };
  }
  if (k === 'kotaPengesahan') return typeof v === 'string' ? v.trim().slice(0, 80) : undefined;
  if (k === 'tema') return ['terang', 'gelap', 'sistem'].includes(v) ? v : undefined;
  if (k === 'modelUtama') return AI_MODELS.includes(v) ? v : undefined;
  if (k === 'batasBiaya') {
    if (v === '' || v == null) return '';
    const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
    return isFinite(n) && n >= 0 && n <= 100000 ? n : undefined;
  }
  if (k === 'telegramOn' || k === 'remindH3' || k === 'remindH1') return typeof v === 'boolean' ? v : undefined;
  return undefined;
}
function samaNilaiPengaturan_(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function sanitasiPengaturanSinkron_(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const k of PENGATURAN_SINKRON_KUNCI_) {
    const item = obj[k];
    if (!item || typeof item !== 'object' || Array.isArray(item) || !('nilai' in item)) continue;
    const pada = Number(item.pada);
    if (!isFinite(pada) || pada < 0) continue;
    const nilai = normalisasiNilaiPengaturan_(k, item.nilai);
    if (nilai === undefined) continue;
    out[k] = { nilai: nilai, pada: Math.floor(pada) };
  }
  return out;
}
function gabungPengaturanSinkron_(lama, masuk, sekarang) {
  const gabung = sanitasiPengaturanSinkron_(lama);
  const diterima = [];
  if (!masuk || typeof masuk !== 'object' || Array.isArray(masuk)) return { gabung: gabung, diterima: diterima, berubah: false };
  const kini = isFinite(Number(sekarang)) && Number(sekarang) > 0 ? Math.floor(Number(sekarang)) : Date.now();
  for (const k of PENGATURAN_SINKRON_KUNCI_) {
    const item = masuk[k];
    if (!item || typeof item !== 'object' || Array.isArray(item) || !('nilai' in item)) continue;
    let pada = Number(item.pada);
    if (!isFinite(pada) || pada < 0) continue;
    pada = Math.min(Math.floor(pada), kini);
    const nilai = normalisasiNilaiPengaturan_(k, item.nilai);
    if (nilai === undefined) continue;
    const lamaItem = gabung[k];
    if (lamaItem) {
      if (pada <= lamaItem.pada) continue;
    } else if (pada === 0 && samaNilaiPengaturan_(nilai, PENGATURAN_SINKRON_BAWAAN_[k])) {
      continue;
    }
    gabung[k] = { nilai: nilai, pada: pada };
    diterima.push(k);
  }
  return { gabung: gabung, diterima: diterima, berubah: diterima.length > 0 };
}
async function bacaPengaturanSinkron_(env) {
  const mentah = await ambilPengaturan_(env, 'PENGATURAN_SINKRON', '');
  if (!mentah) return {};
  try { return sanitasiPengaturanSinkron_(JSON.parse(mentah)); } catch (_) { return {}; }
}
async function simpanPengaturanSinkron_(env, masuk) {
  const lama = await bacaPengaturanSinkron_(env);
  const hasil = gabungPengaturanSinkron_(lama, masuk, Date.now());
  if (!hasil.berubah) return { disimpan: false, diterima: [] };
  /* Cerminkan butir yang benar-benar diterima ke kunci operasional yang
     sudah dipakai server, supaya sinkronnya berdampak nyata. Cermin
     ditulis dulu: bila gagal, keadaan sinkron belum berubah dan sinkron
     berikutnya mencoba lagi; kegagalan ini tidak menggagalkan sinkron
     inti (ditangkap pemanggil). */
  for (const k of hasil.diterima) {
    const nilai = hasil.gabung[k].nilai;
    if (k === 'folderDrive') await tulisPengaturan_(env, 'DRIVE_ROOT_FOLDER_ID', nilai, 'Folder induk eviden Drive (dari sinkron pengaturan aplikasi)');
    else if (k === 'modelUtama') await tulisPengaturan_(env, 'Model_Utama', nilai, 'Model Gemini utama (dari sinkron pengaturan aplikasi)');
    else if (k === 'remindH3') await tulisPengaturan_(env, 'Pengingat_H-3', nilai ? 'YA' : 'TIDAK', 'Pengingat tenggat H-3 (dari sinkron pengaturan aplikasi)');
    else if (k === 'remindH1') await tulisPengaturan_(env, 'Pengingat_H-1', nilai ? 'YA' : 'TIDAK', 'Pengingat tenggat H-1 (dari sinkron pengaturan aplikasi)');
  }
  await tulisPengaturan_(env, 'PENGATURAN_SINKRON', JSON.stringify(hasil.gabung), 'Pengaturan penting tersinkron per butir (Tahap 1)');
  return { disimpan: true, diterima: hasil.diterima };
}
/* Jadwal tersimpan di Pengaturan_Sistem sebagai JSON (satu kunci per bagian)
   + stempel diubahPada untuk last-write-wins antar perangkat. PWA mengirim
   jadwal pada syncPush dan membaca jadwal dari syncPull. */

async function bacaJadwal_(env) {
  const [wfh, ramadan, libur, diubah, jangkar, jangkarPada] = await Promise.all([
    ambilPengaturan_(env, 'JADWAL_WFH', ''),
    ambilPengaturan_(env, 'JADWAL_RAMADAN', ''),
    ambilPengaturan_(env, 'JADWAL_LIBUR', ''),
    ambilPengaturan_(env, 'JADWAL_DIUBAH', '0'),
    ambilPengaturan_(env, 'JADWAL_JANGKAR', ''),
    ambilPengaturan_(env, 'JADWAL_JANGKAR_PADA', '0'),
  ]);
  const jangkarSah = typeof jangkar === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(jangkar) && kunciTanggal_(jangkar) === jangkar ? jangkar : '';
  if (!wfh && !ramadan && !libur && !jangkarSah) return null;
  const parse = (s) => { try { const v = JSON.parse(s); return Array.isArray(v) ? v : null; } catch (_) { return null; } };
  return {
    wfh: wfh ? parse(wfh) : null,
    ramadan: ramadan ? parse(ramadan) : null,
    libur: libur ? parse(libur) : null,
    diubahPada: Number(diubah) || 0,
    jangkar: jangkarSah,
    jangkarPada: Number(jangkarPada) || 0,
  };
}

async function simpanJadwal_(env, j) {
  if (!j || typeof j !== 'object') return false;
  const kini = Date.now();
  let tersimpan = false;
  /* Jangkar "Belum dicatat" digabung dengan stempelnya sendiri, terpisah
     dari stempel jadwal WFH/Ramadan/libur, supaya perubahan jadwal di
     satu perangkat tidak menimpa jangkar yang lebih baru dari perangkat
     lain. Tanpa stempel hanya menjadi benih bila server belum punya
     jangkar dan nilainya bukan bawaan 2027-01-01. */
  const jangkar = typeof j.jangkar === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(j.jangkar) && kunciTanggal_(j.jangkar) === j.jangkar ? j.jangkar : '';
  if (jangkar) {
    let pada = Number(j.jangkarPada);
    if (!isFinite(pada) || pada < 0) pada = 0;
    pada = Math.min(Math.floor(pada), kini);
    const [lama, lamaPadaMentah] = await Promise.all([
      ambilPengaturan_(env, 'JADWAL_JANGKAR', ''),
      ambilPengaturan_(env, 'JADWAL_JANGKAR_PADA', '0'),
    ]);
    const lamaSah = typeof lama === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(lama) && kunciTanggal_(lama) === lama ? lama : '';
    const lamaPada = Number(lamaPadaMentah) || 0;
    const terima = lamaSah ? pada > lamaPada : (pada > 0 || jangkar !== '2027-01-01');
    if (terima) {
      await tulisPengaturan_(env, 'JADWAL_JANGKAR', jangkar, 'Tanggal jangkar Belum dicatat');
      await tulisPengaturan_(env, 'JADWAL_JANGKAR_PADA', String(pada), 'Stempel perubahan jangkar Belum dicatat');
      tersimpan = true;
    }
  }
  const stampBaru = Number(j.diubahPada) || 0;
  if (!stampBaru) return tersimpan;
  const stampLama = Number(await ambilPengaturan_(env, 'JADWAL_DIUBAH', '0')) || 0;
  if (stampBaru <= stampLama) return tersimpan;
  let adaBagian = false;
  if (Array.isArray(j.wfh)) { await tulisPengaturan_(env, 'JADWAL_WFH', JSON.stringify(j.wfh), 'Hari WFH mingguan'); adaBagian = true; }
  if (Array.isArray(j.ramadan)) { await tulisPengaturan_(env, 'JADWAL_RAMADAN', JSON.stringify(j.ramadan), 'Periode Ramadan'); adaBagian = true; }
  if (Array.isArray(j.libur)) { await tulisPengaturan_(env, 'JADWAL_LIBUR', JSON.stringify(j.libur), 'Libur/cuti'); adaBagian = true; }
  if (adaBagian) {
    await tulisPengaturan_(env, 'JADWAL_DIUBAH', String(Math.min(Math.floor(stampBaru), kini)), 'Stempel perubahan jadwal');
    tersimpan = true;
  }
  return tersimpan;
}
/* Logo laporan tersimpan di Pengaturan_Sistem (tautan + stempel, pola yang
   sama seperti jadwal): last-write-wins antar perangkat. Hanya tautannya
   yang disimpan, bukan berkas gambarnya. */
async function bacaLogo_(env) {
  const url = String(await ambilPengaturan_(env, 'LAPORAN_LOGO', '') || '');
  const pada = Number(await ambilPengaturan_(env, 'LAPORAN_LOGO_PADA', '') || 0) || 0;
  return { url, pada };
}
async function simpanLogo_(env, l) {
  if (!l || typeof l !== 'object') return false;
  const padaBaru = Number(l.pada) || 0;
  if (!padaBaru) return false; // stempel 0 = "belum pernah diatur": tidak pernah menimpa
  const padaLama = Number(await ambilPengaturan_(env, 'LAPORAN_LOGO_PADA', '') || 0) || 0;
  if (padaBaru <= padaLama) return false;
  await tulisPengaturan_(env, 'LAPORAN_LOGO', String(l.url || ''), 'Tautan logo instansi laporan (disinkron antar perangkat)');
  await tulisPengaturan_(env, 'LAPORAN_LOGO_PADA', String(padaBaru), 'Stempel perubahan logo laporan (last-write-wins)');
  return true;
}
/* Riwayat laporan tersimpan di Pengaturan_Sistem (JSON + stempel): digabung
   per bulan — satu bulan satu butir, yang terbaru (dibuat) menang, tautan
   Sheet dipertahankan bila butir terbaru tidak membawanya. Ditulis hanya
   bila gabungan berubah, jadi dorongan dari perangkat yang tertinggal tidak
   menggeser apa pun. */
function gabungRiwayat_(lama, masuk) {
  const peta = {};
  (Array.isArray(lama) ? lama : []).forEach((r) => { if (r && r.bulan) peta[r.bulan] = Object.assign({}, r); });
  (Array.isArray(masuk) ? masuk : []).forEach((r) => {
    if (!r || !r.bulan) return;
    const lamaR = peta[r.bulan];
    if (!lamaR) { peta[r.bulan] = Object.assign({}, r); return; }
    const baru = (Number(r.dibuat) || 0) >= (Number(lamaR.dibuat) || 0) ? Object.assign({}, r) : Object.assign({}, lamaR);
    if (!baru.sheetUrl && lamaR.sheetUrl) baru.sheetUrl = lamaR.sheetUrl;
    if (!baru.sheetUrl && r.sheetUrl) baru.sheetUrl = r.sheetUrl;
    peta[r.bulan] = baru;
  });
  return Object.values(peta).sort((a, b) => (Number(b.dibuat) || 0) - (Number(a.dibuat) || 0)).slice(0, 12);
}
async function bacaRiwayat_(env) {
  let items = [];
  try { items = JSON.parse(String(await ambilPengaturan_(env, 'LAPORAN_RIWAYAT', '') || '[]') || '[]'); } catch (e) { items = []; }
  if (!Array.isArray(items)) items = [];
  const pada = Number(await ambilPengaturan_(env, 'LAPORAN_RIWAYAT_PADA', '') || 0) || 0;
  return { items, pada };
}
async function simpanRiwayat_(env, r) {
  if (!r || typeof r !== 'object') return false;
  const masuk = Array.isArray(r.items) ? r.items : (Array.isArray(r) ? r : []);
  if (!masuk.length) return false;
  const lama = await bacaRiwayat_(env);
  const gabung = gabungRiwayat_(lama.items, masuk);
  if (JSON.stringify(gabung) === JSON.stringify(lama.items)) return false;
  const padaBaru = gabung.reduce((a, x) => Math.max(a, Number(x.dibuat) || 0), 0);
  await tulisPengaturan_(env, 'LAPORAN_RIWAYAT', JSON.stringify(gabung), 'Riwayat laporan bulanan (disinkron antar perangkat)');
  await tulisPengaturan_(env, 'LAPORAN_RIWAYAT_PADA', String(padaBaru), 'Stempel riwayat laporan');
  return true;
}
async function sinkronDorong_(env, body) {
  const ctx = await muatKonteksLog_(env);
  const hasilEntri = [];
  const daftar = Array.isArray(body.entri) ? body.entri
    : (Array.isArray(body.entries) ? body.entries : []);
  for (const e of daftar) {
    const cid = String((e && (e.clientId || e.id)) || '');
    try {
      const simpan = await tulisEntriKeLog_(env, ctx, e, {});
      hasilEntri.push({ clientId: cid, id: simpan.id, status: 'tersimpan' });
    } catch (err) {
      hasilEntri.push({ clientId: cid, id: '', status: 'gagal', error: err.message || String(err) });
    }
  }
  await flushLog_(env, ctx);
  let rhksOut = null;
  if (Array.isArray(body.rhks) && body.rhks.length) {
    rhksOut = [];
    const tabelRhk = await muatTabel_(env, SHEET_RHK_, HEADER_RHK_);
    for (const r of body.rhks) rhksOut.push(await tulisSatuRhk_(env, r, tabelRhk));
  }
  let profilOut = null;
  if (body.profil) profilOut = await tulisProfil_(env, body.profil);
  let jadwalDisimpan = false;
  try { jadwalDisimpan = await simpanJadwal_(env, body.jadwal); } catch (e) { /* jadwal gagal simpan tidak boleh menggagalkan sinkron */ }
  let logoDisimpan = false;
  try { logoDisimpan = await simpanLogo_(env, body.logo); } catch (e) { /* logo gagal simpan tidak boleh menggagalkan sinkron */ }
  let riwayatDisimpan = false;
  try { riwayatDisimpan = await simpanRiwayat_(env, body.riwayat); } catch (e) { /* riwayat gagal simpan tidak boleh menggagalkan sinkron */ }
  let pengaturanDisimpan = false;
  try { pengaturanDisimpan = (await simpanPengaturanSinkron_(env, body.pengaturan)).disimpan; } catch (e) { /* pengaturan gagal simpan tidak boleh menggagalkan sinkron inti */ }
  try {
    await sheetsValuesUpdate_(env, `${SHEET_DASH_}!B7`, [[stempel_()]]);
  } catch (e) { /* dashboard boleh belum ada */ }
  return { hasilEntri, rhks: rhksOut, profil: profilOut, jadwal: { disimpan: jadwalDisimpan }, logo: { disimpan: logoDisimpan }, riwayat: { disimpan: riwayatDisimpan }, pengaturan: { disimpan: pengaturanDisimpan },
    waktuServer: stempel_(),
    ringkasan: { diterima: daftar.length,
      berhasil: hasilEntri.filter((h) => h.status === 'tersimpan').length } };
}
async function sinkronTarik_(env, body) {
  body = body || {};
  const dariSheet = await ambilPengaturan_(env, 'Model_Utama', '');
  const [profil, rhks, entri, arsip] = await Promise.all([
    bacaProfil_(env), bacaSemuaRhk_(env),
    bacaEntri_(env, { dari: body.dari, sampai: body.sampai }), bacaArsip_(env),
  ]);
  const jadwal = await bacaJadwal_(env);
  const logo = await bacaLogo_(env);
  const riwayat = await bacaRiwayat_(env);
  const pengaturan = await bacaPengaturanSinkron_(env);
  return { profil, rhks, entri, arsip, jadwal, logo, riwayat, pengaturan, waktuServer: stempel_(),
    modelUrutan: urutanModel_(env, dariSheet) };
}

/* ==================== SETUP DATABASE (sekali saja) ======================== */
/* Padanan buatDatabase() GAS, dipanggil sebagai action "setupDatabase"
   (wajib sesi login Google). Bila SPREADSHEET_ID sudah diisi, ia hanya
   MELENGKAPI spreadsheet itu (sheet/header/folder yang kurang). Bila belum
   diisi dan body.buatBaru === true, ia MEMBUAT spreadsheet Progresio_DB
   baru — salin ID-nya ke SPREADSHEET_ID lalu deploy ulang.
   Folder bulan dibuat malas (lazy) saat entri pertama bulan itu ditulis —
   setup hanya membuat tahun + 4 triwulan (hemat subrequest). */
async function sheetId_(env, namaSheet) {
  const meta = await gapiJson_(env,
    `${SHEETS_BASE}/${spreadsheetId_(env)}?fields=sheets.properties`);
  const sh = (meta.sheets || []).find((s) => s.properties && s.properties.title === namaSheet);
  return sh ? sh.properties.sheetId : null;
}
async function setupDatabase_(env, body) {
  body = body || {};
  let spreadsheetId = String(env.SPREADSHEET_ID || '').trim();
  let baru = false;
  if (!spreadsheetId) {
    if (!body.buatBaru) {
      throw new Error('SPREADSHEET_ID belum diisi — kirim {"action":"setupDatabase","buatBaru":true} untuk membuat database baru.');
    }
    const dibuat = await gapiJson_(env, SHEETS_BASE, { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ properties: { title: NAMA_DB } }) });
    spreadsheetId = dibuat.spreadsheetId;
    baru = true;
  }
  const e = { ...env, SPREADSHEET_ID: spreadsheetId };
  const meta = await gapiJson_(e,
    `${SHEETS_BASE}/${spreadsheetId}?fields=sheets.properties,spreadsheetUrl`);
  const ada = new Set((meta.sheets || []).map((s) => s.properties.title));
  const defs = [
    { nama: SHEET_PROFIL_, header: HEADER_PROFIL_ },
    { nama: SHEET_RHK_, header: HEADER_RHK_ },
    { nama: SHEET_LOG_, header: HEADER_LOG_ },
    { nama: SHEET_ARSIP_, header: HEADER_ARSIP_ },
    { nama: SHEET_SET_, header: HEADER_SET_ },
  ];
  const tambah = [];
  for (const d of defs) if (!ada.has(d.nama)) tambah.push({ addSheet: { properties: { title: d.nama } } });
  if (!ada.has(SHEET_DASH_)) tambah.push({ addSheet: { properties: { title: SHEET_DASH_ } } });
  let balasTambah = [];
  if (tambah.length) {
    const r = await sheetsStrukturBatch_(e, tambah);
    balasTambah = r.replies || [];
  }
  // Header semua sheet (ditulis ulang — aman, baris 1 selalu header).
  const dataHeader = defs.map((d) => ({ range: `${d.nama}!A1:${kolomHuruf_(d.header.length)}1`,
    values: [d.header] }));
  dataHeader.push({ range: `${SHEET_DASH_}!A1:D1`,
    values: [['Metrik', 'Nilai', 'Rumus', 'Keterangan']] });
  await sheetsValuesBatchUpdate_(e, dataHeader);
  // Dashboard: rumus rekap (sama seperti GAS) + stempel + sembunyikan.
  const barisDash = [
    ['Total_Entri', '=COUNTA(Log_Kerja!A2:A)', 'COUNTA(Log_Kerja!A2:A)', 'Semua entri tercatat'],
    ['Entri_Bulan_Ini', '=COUNTIFS(Log_Kerja!D2:D,">="&DATE(YEAR(TODAY()),MONTH(TODAY()),1),Log_Kerja!D2:D,"<"&EDATE(DATE(YEAR(TODAY()),MONTH(TODAY()),1),1))', 'COUNTIFS tanggal bulan berjalan', 'Entri pada bulan berjalan'],
    ['Total_Durasi_Menit', '=SUM(Log_Kerja!M2:M)', 'SUM(Log_Kerja!M2:M)', 'Durasi selalu hasil hitung ulang dari jam'],
    ['Entri_BerEviden', '=COUNTIF(Log_Kerja!I2:I,"http*")', 'COUNTIF link bukti terisi', 'Entri dengan Link Bukti Dukung'],
    ['Jumlah_RHK_Aktif', '=COUNTIF(RHK_Config!K2:K,"YA")', 'COUNTIF RHK aktif', 'RHK yang sedang dipakai'],
    ['Terakhir_Diperbarui', '', '', 'Diisi skrip setiap buatDatabase()/sinkronisasi'],
  ];
  await sheetsValuesUpdate_(e, `${SHEET_DASH_}!A2:D7`,
    barisDash.map((r) => r.map(amanSel_)));
  await sheetsValuesUpdate_(e, `${SHEET_DASH_}!B7`, [[stempel_()]]);
  try {
    let idDash = null;
    for (const rep of balasTambah) {
      if (rep.addSheet && rep.addSheet.properties.title === SHEET_DASH_) {
        idDash = rep.addSheet.properties.sheetId;
      }
    }
    if (idDash === null) idDash = await sheetId_(e, SHEET_DASH_);
    if (idDash !== null) {
      await sheetsStrukturBatch_(e, [{ updateSheetProperties: {
        properties: { sheetId: idDash, hidden: true }, fields: 'hidden' } }]);
    }
  } catch (err) { /* sembunyikan dashboard itu opsional */ }
  // Baris profil perdana bila kosong.
  const tProfil = await muatTabel_(e, SHEET_PROFIL_, HEADER_PROFIL_);
  if (tProfil.lastRow < 2) {
    await sheetsValuesAppend_(e, `${SHEET_PROFIL_}!A1`,
      [['Ardian', '', '', '', '', '', '', '', String(env.OWNER_EMAIL || ''), ZONA_WAKTU, stempel_(), '', '']]);
  }
  // Pengaturan non-rahasia (rahasia TIDAK di sini — di Worker secrets).
  const setAwal = [
    ['Versi_Schema', '2.0-workers', 'Versi skema database Progresio'],
    ['Model_Utama', AI_MODELS[0], 'Model Gemini utama; failover mengikuti urutan Batch 1'],
    ['Pengingat_H-3', 'YA', 'Pengingat tenggat H-3 (dipakai Batch 3)'],
    ['Pengingat_H-1', 'YA', 'Pengingat tenggat H-1 (dipakai Batch 3)'],
    ['Dibuat_Pada', stempel_(), 'Waktu setupDatabase() terakhir dijalankan'],
  ];
  for (const r of setAwal) {
    if (!await ambilPengaturan_(e, r[0], '')) await tulisPengaturan_(e, r[0], r[1], r[2]);
  }
  // Pohon folder Drive (bulan dibuat malas saat entri pertama).
  const root = await folderRoot_(e);
  const eviden = await driveFolderAnak_(e, root.id, 'Eviden_Kinerja');
  await driveFolderAnak_(e, root.id, 'Template_Sistem');
  await driveFolderAnak_(e, root.id, 'Arsip_Laporan_Final');
  const th = await driveFolderAnak_(e, eviden.id, String(new Date().getFullYear()));
  for (const tw of ['Triwulan I', 'Triwulan II', 'Triwulan III', 'Triwulan IV']) {
    await driveFolderAnak_(e, th.id, tw);
  }
  if (baru) {
    try {
      const meta2 = await gapiJson_(e,
        `${SHEETS_BASE}/${spreadsheetId}?fields=sheets.properties`);
      const s1 = (meta2.sheets || []).find((s) => s.properties.title === 'Sheet1');
      if (s1) {
        await sheetsStrukturBatch_(e, [{ deleteSheet: { sheetId: s1.properties.sheetId } }]);
      }
    } catch (err) { /* Sheet1 bawaan boleh tetap ada */ }
  }
  return { spreadsheetId, spreadsheetUrl: meta.spreadsheetUrl ||
    ('https://docs.google.com/spreadsheets/d/' + spreadsheetId + '/edit'),
    folderRootId: root.id, baru };
}

/* ============================ ROUTER API ================================== */
/* Protokol PWA <-> Worker (sama seperti GAS, kecuali login):
   - GET  tanpa parameter            -> info API JSON (Worker tidak menyajikan
                                         aplikasi; PWA dibuka dari hostingnya)
   - GET  ?action=ping | status       (tanpa sesi, tetap JSON)
   - POST JSON {action:"loginGoogle", idToken:"..."} -> {ok, token, berlakuSampai}
   - POST JSON {action:"...", token:"...", ...} untuk semua action lain.
   - POST update Telegram (update_id tanpa action) -> webhook Batch 3.
   Balasan API selalu JSON {ok:true,...} atau {ok:false,error,kode}.
   Token sesi dibawa di body JSON (bukan header Authorization) — sama
   seperti GAS, supaya gasCall PWA tidak berubah. */
async function bacaBodyJson_(request) {
  const teks = await request.text();
  if (!teks) return {};
  const j = jsonParseAman_(teks);
  return (j && typeof j === 'object') ? j : {};
}
async function statusPing_(env) {
  let dbSiap = false;
  try {
    await gapiJson_(env, `${SHEETS_BASE}/${spreadsheetId_(env)}?fields=spreadsheetId`);
    dbSiap = true;
  } catch (e) { dbSiap = false; }
  const dariSheet = await ambilPengaturan_(env, 'Model_Utama', '');
  let folderDrive = null;
  try {
    const cfg = await idFolderDrive_(env);
    if (cfg) {
      try {
        const f = await driveGet_(env, cfg.id, 'id,name');
        folderDrive = { id: f.id, nama: f.name, sumber: cfg.sumber };
      } catch (e) {
        folderDrive = { id: cfg.id, sumber: cfg.sumber, galat: 'tidak bisa diakses' };
      }
    }
  } catch (e) { /* abaikan */ }
  return { layanan: 'Progresio Workers Backend', batch: 'Batch 2 (Workers)',
    waktuServer: stempel_(), databaseSiap: dbSiap,
    loginGoogle: true, pinTerpasang: false,
    geminiTerisi: !!kunciGemini_(env),
    modelUrutan: urutanModel_(env, dariSheet),
    folderDrive: folderDrive,
    aplikasiTersaji: false,
    catatan: 'Backend Workers aktif. Buka aplikasi (PWA) dari hosting mandirinya; ?action=ping tetap JSON ini.' };
}
/* ==================== LAPORAN BULANAN: SHEET + LOGO ========================
   Batch 4 restyle (2026-12-01): keluaran kedua laporan adalah Google Sheet
   (bukan Doc). Worker membuat spreadsheet baru di folder Drive utama,
   menulis tab LKH / WFH / Lampiran, memformat header, lalu memberi pemilik
   akses tulis. Logo sampul diambil lewat ambilGambar_ (proxy tanpa CORS). */
async function ambilGambar_(env, url) {
  const u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) throw new Error('Tautan gambar harus http(s).');
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 15000);
  let resp;
  try {
    resp = await fetch(u, { signal: ctrl.signal, redirect: 'follow' });
  } catch (e) {
    clearTimeout(to);
    throw new Error('Gambar tidak bisa diunduh dari tautan itu.');
  }
  clearTimeout(to);
  if (!resp.ok) throw new Error('Gambar tidak bisa diunduh (HTTP ' + resp.status + ').');
  const mime = String(resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (mime && !mime.startsWith('image/')) throw new Error('Tautan itu bukan gambar (tipe: ' + mime + ').');
  const buf = await resp.arrayBuffer();
  if (!buf || buf.byteLength === 0) throw new Error('Gambar kosong.');
  if (buf.byteLength > 5 * 1024 * 1024) throw new Error('Gambar lebih dari 5 MB.');
  let b64 = '';
  const bytes = new Uint8Array(buf);
  const CH = 8192;
  for (let i = 0; i < bytes.length; i += CH) {
    b64 += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return { base64: btoa(b64), mime: mime || 'image/jpeg', ukuran: buf.byteLength };
}

async function buatLaporanSheet_(env, sheet) {
  if (!sheet || !Array.isArray(sheet.tabs) || !sheet.tabs.length) {
    throw new Error('Data Sheet laporan tidak lengkap.');
  }
  const root = await folderRoot_(env);
  const judul = String(sheet.title || 'Laporan Kinerja').slice(0, 120);
  const dibuat = await gapiJson_(env, DRIVE_BASE, { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: judul,
      mimeType: 'application/vnd.google-apps.spreadsheet',
      parents: root && root.id ? [root.id] : undefined }) });
  const id = dibuat && dibuat.id;
  if (!id) throw new Error('Google Drive tidak mengembalikan ID spreadsheet.');
  const url = dibuat.webViewLink || ('https://docs.google.com/spreadsheets/d/' + id + '/edit');
  const reqs = [];
  sheet.tabs.forEach((t, i) => {
    if (i === 0) reqs.push({ updateSheetProperties: { properties: { sheetId: 0, title: t.name }, fields: 'title' } });
    else reqs.push({ addSheet: { properties: { title: t.name } } });
  });
  await sheetsStrukturBatchId_(env, id, reqs);
  await sheetsValuesBatchUpdateId_(env, id, sheet.tabs.map((t) => ({
    range: t.name + '!A1', values: t.rows.map((r) => r.map((v) => v == null ? '' : v)),
  })));
  const meta = await sheetsGetId_(env, id);
  const idPerTab = {};
  (meta.sheets || []).forEach((s) => { if (s.properties) idPerTab[s.properties.title] = s.properties.sheetId; });
  const freqs = [];
  sheet.tabs.forEach((t) => {
    const sid = idPerTab[t.name];
    if (sid === undefined) return;
    (t.headerRows || []).forEach((r) => {
      freqs.push({ repeatCell: { range: { sheetId: sid, startRowIndex: r, endRowIndex: r + 1 },
        cell: { userEnteredFormat: { textFormat: { bold: true },
          backgroundColor: { red: 0.85, green: 0.85, blue: 0.85 } } },
        fields: 'userEnteredFormat(textFormat,backgroundColor)' } });
    });
    (t.widths || []).forEach((w, ci) => {
      freqs.push({ updateDimensionProperties: { range: { sheetId: sid, dimension: 'COLUMNS', startIndex: ci, endIndex: ci + 1 },
        properties: { pixelSize: w }, fields: 'pixelSize' } });
    });
  });
  if (freqs.length) await sheetsStrukturBatchId_(env, id, freqs);
  await pastikanPenulisFolder_(env, id);
  return { spreadsheetId: id, url, title: judul };
}

async function jalankanAction_(env, action, body) {
  switch (action) {
    case 'logout':
      // Sesi stateless (JWT): server tidak menyimpan apa pun — klien buang token.
      return { pesan: 'Sesi ditutup.' };
    case 'setModelUtama': {
      const m = String(body.model || '');
      if (!AI_MODELS.includes(m)) {
        throw new Error('Model tidak dikenal. Pilihan: ' + AI_MODELS.join(', '));
      }
      await tulisPengaturan_(env, 'Model_Utama', m, 'Model Gemini utama; failover mengikuti urutan Batch 1');
      return { modelUtama: m, urutan: urutanModel_(env, m) };
    }
    case 'getProfil': return { profil: await bacaProfil_(env) };
    case 'saveProfil': return { profil: await tulisProfil_(env, body.profil || body) };
    case 'getRhk': return { rhks: await bacaSemuaRhk_(env) };
    case 'saveRhk': return { rhk: await tulisSatuRhk_(env, body.rhk || body) };
    case 'saveSemuaRhk': {
      const out = [];
      const tabelRhk = await muatTabel_(env, SHEET_RHK_, HEADER_RHK_);
      for (const r of (body.rhks || [])) out.push(await tulisSatuRhk_(env, r, tabelRhk));
      return { rhks: out };
    }
    case 'simpanEntri': {
      const ctx = await muatKonteksLog_(env);
      const entri = await tulisEntriKeLog_(env, ctx, body.entri || body, {});
      await flushLog_(env, ctx);
      return { id: entri.id, entri, status: 'tersimpan' };
    }
    case 'updateEntri': {
      const ctx = await muatKonteksLog_(env);
      const upd = await tulisEntriKeLog_(env, ctx, body.entri || body,
        { idLog: body.id || (body.entri && body.entri.id) });
      await flushLog_(env, ctx);
      return { id: upd.id, entri: upd, status: 'diperbarui' };
    }
    case 'hapusEntri': {
      const t = await muatTabel_(env, SHEET_LOG_, HEADER_LOG_);
      const barisH = cariBarisLog_(t.rows, String(body.id || ''));
      if (!barisH) throw new Error('Entri tidak ditemukan.');
      const sid = await sheetId_(env, SHEET_LOG_);
      if (sid === null) throw new Error('Sheet Log_Kerja tidak ditemukan.');
      await sheetsStrukturBatch_(env, [{ deleteDimension: { range: {
        sheetId: sid, dimension: 'ROWS',
        startIndex: barisH._baris - 1, endIndex: barisH._baris } } }]);
      return { status: 'terhapus', id: String(body.id || '') };
    }
    case 'getEntri':
      return { entri: await bacaEntri_(env, { dari: body.dari, sampai: body.sampai, rhkId: body.rhkId }) };
    case 'prosesAi': // teks -> draf (BELUM masuk Log_Kerja)
      return await prosesJadiDraf_(env, body);
    case 'konfirmasiDraf': {
      const k = await konfirmasiDraf_(env, String(body.drafId || ''),
        body.items || null, body.drafItems || null);
      return k;
    }
    case 'batalDraf':
      await hapusDraf_(env, String(body.drafId || ''));
      return { status: 'dibatalkan' };
    case 'uploadEviden': {
      const up = await unggahEviden_(env, String(body.idLog || body.id || ''), body.berkas || body);
      return up;
    }
    case 'catatEviden': {
      const ct = await catatEviden_(env, String(body.idLog || body.id || ''), body.berkas || body, String(body.botFileId || ''));
      return ct;
    }
    case 'daftarEvidenTunggu': {
      return { daftar: await daftarEvidenTunggu_(env) };
    }
    case 'ambilEvidenTunggu': {
      const amb = await ambilEvidenTunggu_(env, String(body.idLog || body.id || ''), String(body.fileId || ''));
      return amb;
    }
    /* Daftar isi folder eviden (2026-11-30): service account mendaftar
       berkas yang dilihatnya di folder itu — dipakai aplikasi sebagai
       fallback bila token Google pengguna tidak melihat berkasnya (berkas
       yang diunggah/diatur server bisa tak terlihat oleh token pengguna),
       dan sebagai sumber pratinjau di bagian Foto & file bukti. */
    case 'daftarBerkasFolder': {
      const folderId = bersihTeks_(body.folderId, 100) || '';
      if (!folderId) throw new Error('ID folder wajib diisi.');
      const berkas = await driveList_(env, `'${folderId}' in parents and trashed = false`,
        'files(id,name,mimeType,thumbnailLink,webViewLink,iconLink,size)', 20);
      return { berkas };
    }
    case 'siapkanFolder': {
      const sf = await siapkanFolder_(env, String(body.idLog || body.id || ''));
      return sf;
    }
    case 'setAksesEntri':
      return await aturAksesEntri_(env, String(body.idLog || body.id || ''),
        String(body.akses || 'link') === 'privat' ? 'privat' : 'link');
    case 'tutupAkses':
      return await tutupAksesEntri_(env, String(body.idLog || body.id || ''));
    case 'listFolderTerbuka':
      return { folderTerbuka: await daftarFolderTerbuka_(env) };
    case 'getAkunTepercaya':
      return { akunTepercaya: await akunTepercaya_(env), maks: MAKS_AKUN_TEPECAYA };
    case 'setAkunTepercaya': {
      const daftar = (Array.isArray(body.akunTepercaya) ? body.akunTepercaya : [])
        .map((s) => String(s).toLowerCase().trim())
        .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s));
      if (daftar.length > MAKS_AKUN_TEPECAYA) {
        throw new Error('Akun tepercaya maksimal ' + MAKS_AKUN_TEPECAYA + '.');
      }
      await tulisPengaturan_(env, 'Akun_Tepercaya', JSON.stringify(daftar),
        'Email yang boleh melihat folder eviden Privat');
      return { akunTepercaya: daftar };
    }
    case 'tesFolderDrive': {
      // Baca-saja: periksa tempelan tanpa menyimpan.
      const info = await periksaFolderDrive_(env, body.folderUrl || body.folderId || body.nilai || '');
      return { folderDrive: info };
    }
    case 'simpanFolderDrive': {
      // Tempelan pengguna: URL folder Drive atau ID polos. Kosongkan
      // untuk kembali ke ID environment.
      const mentah = String(body.folderUrl || body.folderId || body.nilai || '');
      if (!mentah.trim()) {
        await tulisPengaturan_(env, 'DRIVE_ROOT_FOLDER_ID', '', 'Folder utama Progresio di Drive (ditempel pengguna; kosong = pakai ID environment)');
        return { folderDrive: null, pesan: 'Pengaturan folder Drive dikosongkan — kembali memakai ID environment.' };
      }
      const info = await periksaFolderDrive_(env, mentah);
      await tulisPengaturan_(env, 'DRIVE_ROOT_FOLDER_ID', info.id, 'Folder utama Progresio di Drive (ditempel pengguna)');
      return { folderDrive: info, pesan: 'Folder Drive disimpan: ' + info.nama };
    }
    case 'simpanArsip': return await simpanArsipLaporan_(env, body.arsip || body);
    case 'buatLaporanSheet': return await buatLaporanSheet_(env, body.sheet || {});
    case 'ambilGambar': return await ambilGambar_(env, body.url || '');
    case 'listArsip': return { arsip: await bacaArsip_(env) };
    case 'syncPush': return await sinkronDorong_(env, body);
    case 'syncPull': return await sinkronTarik_(env, body);
    case 'tesGemini': {
      const meta = await tesGeminiServer_(env);
      return { model: meta.model, ms: meta.ms, http: meta.http,
        pesan: 'Kunci aktif — Gemini menjawab lewat ' + meta.model + ' (' + meta.ms + ' md).' };
    }
    case 'setupDatabase': return await setupDatabase_(env, body);
    case 'statusServer': {
      let dbSiap = false;
      try {
        await gapiJson_(env, `${SHEETS_BASE}/${spreadsheetId_(env)}?fields=spreadsheetId`);
        dbSiap = true;
      } catch (e) { dbSiap = false; }
      const dariSheet = await ambilPengaturan_(env, 'Model_Utama', '');
      const t = await muatTabel_(env, SHEET_LOG_, HEADER_LOG_);
      const terbukaTercatat = t.rows.filter((r) => r.Folder_Eviden_ID &&
        String(r.Akses_Eviden || 'link') !== 'privat').length;
      return { databaseSiap: dbSiap, loginGoogle: true, pinTerpasang: false,
        geminiTerisi: !!kunciGemini_(env), modelUrutan: urutanModel_(env, dariSheet),
        diagnosisAi: await ambilPengaturan_(env, 'Diagnosis_AI_Terakhir', ''),
        folderTerbuka: terbukaTercatat, waktuServer: stempel_() };
    }
    default:
      throw new Error('Action tidak dikenal: ' + action);
  }
}
async function tanganiGet_(request, env, url) {
  const action = url.searchParams.get('action') || '';
  if (!action || action === 'app') {
    return hasilOk_({ layanan: 'Progresio Workers Backend',
      catatan: 'Worker ini hanya API JSON. Buka aplikasi Progresio (PWA) dari hosting mandirinya, lalu isi URL Worker ini di Pengaturan › Koneksi GAS.',
      ping: '?action=ping' }, request, env);
  }
  if (action === 'ping' || action === 'status') {
    return hasilOk_(await statusPing_(env), request, env);
  }
  const sesi = await verifikasiTokenSesi_(env, url.searchParams.get('token') || '');
  if (!sesi) {
    return hasilGagal_('Sesi tidak sah / sudah berakhir. Masuk lagi dengan Google.', 'SESI', request, env);
  }
  try {
    if (action === 'getProfil') return hasilOk_({ profil: await bacaProfil_(env) }, request, env);
    if (action === 'getRhk') return hasilOk_({ rhks: await bacaSemuaRhk_(env) }, request, env);
    if (action === 'getEntri') {
      return hasilOk_({ entri: await bacaEntri_(env, { dari: url.searchParams.get('dari'),
        sampai: url.searchParams.get('sampai'), rhkId: url.searchParams.get('rhkId') }) }, request, env);
    }
    if (action === 'listFolderTerbuka') {
      return hasilOk_({ folderTerbuka: await daftarFolderTerbuka_(env) }, request, env);
    }
    if (action === 'listArsip') return hasilOk_({ arsip: await bacaArsip_(env) }, request, env);
    if (action === 'getAkunTepercaya') {
      return hasilOk_({ akunTepercaya: await akunTepercaya_(env), maks: MAKS_AKUN_TEPECAYA }, request, env);
    }
    return hasilGagal_('Action GET tidak dikenal: ' + action, 'ACTION', request, env);
  } catch (err) {
    return hasilGagal_(err.message || String(err), 'SERVER', request, env);
  }
}
async function tanganiPost_(request, env, url) {
  const body = await bacaBodyJson_(request);
  // Folder utama dari aplikasi (tempelan pengguna, dikirim pada setiap
  // panggilan sebagai driveRootFolderId): dipakai folderRoot_ untuk
  // request ini saja. Selalu direset di sini supaya tidak ada sisa
  // dari request sebelumnya.
  env._driveRootFolderId = idFolderDari_(body && body.driveRootFolderId);
  // Webhook Telegram: update Telegram tidak punya field "action" kita,
  // tapi punya update_id + message.
  if (body && body.update_id !== undefined && !body.action) {
    // Update duplikat (Telegram mengirim ulang bila respons lambat): abaikan.
    if (env.PROGRESIO_KV) {
      const kunciUpd = 'upd:' + body.update_id;
      if (await env.PROGRESIO_KV.get(kunciUpd)) {
        return hasilOk_({ telegram: 'diabaikan', alasan: 'update duplikat' }, request, env);
      }
      await env.PROGRESIO_KV.put(kunciUpd, '1', { expirationTtl: 3600 });
    }
    // Ketukan tombol inline (callback_query): SIMPAN/BATAL/STATUS/BANTUAN.
    if (body.callback_query) {
      const cq = body.callback_query;
      const data = String(cq.data || '');
      const chatIdC = String((cq.message && cq.message.chat && cq.message.chat.id) || '');
      const pesanIdC = cq.message && cq.message.message_id;
      const chatPemilikC = String(env.TELEGRAM_CHAT_ID || '');
      const secretC = String(env.TELEGRAM_WEBHOOK_SECRET || '');
      const secretHC = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ||
        url.searchParams.get('secret') || '';
      if (secretC && secretHC && secretHC !== secretC) {
        return hasilGagal_('Secret webhook Telegram tidak cocok.', 'WEBHOOK_SECRET', request, env);
      }
      if (chatPemilikC && chatIdC !== chatPemilikC) {
        await telegramJawabCallback_(env, cq.id, 'Bukan pemilik.');
        return hasilOk_({ telegram: 'ditolak' }, request, env);
      }
      if (data === 'STATUS') {
        await telegramJawabCallback_(env, cq.id, '');
        return hasilOk_(await statusTelegram_(env, chatIdC), request, env);
      }
      if (data === 'BANTUAN') {
        await telegramJawabCallback_(env, cq.id, '');
        await telegramKirim_(env, chatIdC, TEKS_BANTUAN_TELEGRAM);
        return hasilOk_({ telegram: 'bantuan' }, request, env);
      }
      // Tombol kartu draf (pola Claude): r/p/k/t/w/e dengan pemisah "|".
      if (data.indexOf('|') >= 0) {
        const p = data.split('|');
        const aksi = p[0];
        const drafId = p[1] || '';
        const idx = Number(p[2]) || 0;
        try {
          const d = await ambilDraf_(env, drafId);
          if (!d) {
            await telegramJawabCallback_(env, cq.id, 'Draf sudah tidak berlaku. Kirim ulang laporan.');
            if (pesanIdC) await telegramUbahTombol_(env, chatIdC, pesanIdC, []);
            return hasilOk_({ telegram: 'diabaikan', alasan: 'draf tidak ada' }, request, env);
          }
          d.id = drafId; d.pesanId = pesanIdC; d.chatId = chatIdC;
          if (aksi === 'k') {
            await telegramUbahTombol_(env, chatIdC, pesanIdC, keyboardDraf_(d));
            await telegramJawabCallback_(env, cq.id, '');
            return hasilOk_({ telegram: 'kartu-kembali', drafId }, request, env);
          }
          if (aksi === 'r') {
            const daftar = await bacaSemuaRhk_(env);
            await telegramUbahTombol_(env, chatIdC, pesanIdC, keyboardRhk_(daftar, d, idx));
            await telegramJawabCallback_(env, cq.id, 'Pilih RHK');
            return hasilOk_({ telegram: 'pilih-rhk', drafId }, request, env);
          }
          if (aksi === 'p') {
            const daftar = await bacaSemuaRhk_(env);
            const r = daftar.filter((x) => x.id === Number(p[3]))[0];
            if (!r || !d.items[idx]) {
              await telegramJawabCallback_(env, cq.id, 'RHK tidak ditemukan.');
              return hasilOk_({ telegram: 'diabaikan', alasan: 'rhk tidak ditemukan' }, request, env);
            }
            const k = d.items[idx];
            k.rhkId = r.id;
            k.aksi = r.aksi && r.aksi.length ? r.aksi[0] : (k.aksi || '');
            const est = r.durasiStd ? r.durasiStd * (k.jumlah || 1) : 0;
            k.estimasiMenit = est;
            k.estimasiLabel = est
              ? 'Estimasi norma RHK: ±' + est + ' mnt (' + r.durasiStd + ' mnt × ' + (k.jumlah || 1) +
                ' ' + (r.satuan || 'satuan') + ') — jam tetap harus diisi, tidak dikarang.'
              : '';
            k.akses = r.akses || k.akses || 'link';
            await tulisDraf_(env, drafId, d);
            await ubahKartu_(env, d);
            await telegramJawabCallback_(env, cq.id, 'RHK: ' + r.id);
            return hasilOk_({ telegram: 'rhk-dipilih', drafId }, request, env);
          }
          if (aksi === 't') {
            d.akses = d.akses === 'link' ? 'privat' : 'link';
            d.items.forEach((k) => { k.akses = d.akses; });
            await tulisDraf_(env, drafId, d);
            await ubahKartu_(env, d);
            await telegramJawabCallback_(env, cq.id, d.akses === 'link' ? 'Eviden: link terbuka (hanya-lihat)' : 'Eviden: privat');
            return hasilOk_({ telegram: 'akses-diubah', drafId }, request, env);
          }
          if (aksi === 'w') {
            d.mode = d.mode === 'Kantor' ? 'WFH' : d.mode === 'WFH' ? 'Dinas Luar' : 'Kantor';
            await tulisDraf_(env, drafId, d);
            await ubahKartu_(env, d);
            await telegramJawabCallback_(env, cq.id, 'Mode kerja: ' + d.mode);
            return hasilOk_({ telegram: 'mode-diubah', drafId }, request, env);
          }
          if (aksi === 'e') {
            const k = d.items[idx];
            if (!k || !bisaPakaiEstimasi_(k)) {
              await telegramJawabCallback_(env, cq.id, 'Tidak bisa pakai estimasi untuk kegiatan ini.');
              return hasilOk_({ telegram: 'diabaikan', alasan: 'estimasi tidak bisa' }, request, env);
            }
            if (k.jamMulai && !k.jamSelesai) k.jamSelesai = tambahMenit_(k.jamMulai, k.estimasiMenit);
            else if (k.jamSelesai && !k.jamMulai) k.jamMulai = tambahMenit_(k.jamSelesai, -k.estimasiMenit);
            const v = validasiJam_(k.jamMulai, k.jamSelesai);
            k.jamLengkap = v.ok; k.pesanJam = v.ok ? '' : v.msg;
            k.durasiMenit = v.ok ? hitungDurasiMenit_(k.jamMulai, k.jamSelesai) : 0;
            await tulisDraf_(env, drafId, d);
            await ubahKartu_(env, d);
            await telegramJawabCallback_(env, cq.id, 'Jam dihitung dari estimasi');
            return hasilOk_({ telegram: 'estimasi-diterapkan', drafId }, request, env);
          }
          await telegramJawabCallback_(env, cq.id, '');
          return hasilOk_({ telegram: 'diabaikan', alasan: 'callback tidak dikenal' }, request, env);
        } catch (e) {
          await telegramJawabCallback_(env, cq.id, 'Terjadi kendala. Coba lagi.');
          return hasilOk_({ telegram: 'gagal-callback', galat: e.message || String(e) }, request, env);
        }
      }
      const pisah = data.split(':');
      const aksiC = pisah[0];
      const drafIdC = pisah[1] || '';
      try {
        if (aksiC === 'BATAL' && drafIdC) {
          await hapusDraf_(env, drafIdC);
          await telegramJawabCallback_(env, cq.id, 'Draf dibatalkan.');
          if (pesanIdC) await telegramUbahPesan_(env, chatIdC, pesanIdC, 'Draf ' + drafIdC + ' dibatalkan.', []);
          return hasilOk_({ telegram: 'draf-dibatalkan', drafId: drafIdC }, request, env);
        }
        if (aksiC === 'SIMPAN' && drafIdC) {
          const hasil = await konfirmasiDraf_(env, drafIdC, null, null);
          await telegramJawabCallback_(env, cq.id, 'Tersimpan ✅');
          if (pesanIdC) await telegramUbahPesan_(env, chatIdC, pesanIdC, teksTersimpan_(hasil), []);
          return hasilOk_({ telegram: 'tersimpan', jumlah: hasil.tersimpan }, request, env);
        }
        await telegramJawabCallback_(env, cq.id, 'Tombol tidak dikenal.');
        return hasilOk_({ telegram: 'diabaikan', alasan: 'callback tidak dikenal' }, request, env);
      } catch (e) {
        const galat = e.message || String(e);
        await telegramJawabCallback_(env, cq.id, 'Gagal: ' + galat.slice(0, 180));
        if (pesanIdC && galat.indexOf('tidak ditemukan') >= 0) {
          await telegramUbahPesan_(env, chatIdC, pesanIdC, 'Draf ini sudah tidak ada (mungkin sudah disimpan atau dibatalkan).', []);
        }
        return hasilOk_({ telegram: 'gagal-simpan', galat }, request, env);
      }
    }
    const msgT = body.message;
    const teksT = msgT && msgT.text ? String(msgT.text).trim() : '';
    const cocokSimpan = teksT.match(/^SIMPAN\s+(\S+)$/i);
    const cocokBatal = teksT.match(/^BATAL\s+(\S+)$/i);
    if (cocokSimpan || cocokBatal) {
      const chatPemilik = String(env.TELEGRAM_CHAT_ID || '');
      const chatIdT = String((msgT.chat && msgT.chat.id) || '');
      if (chatPemilik && chatIdT !== chatPemilik) return hasilOk_({ telegram: 'ditolak' }, request, env);
      // Secret webhook dicek seperti di tanganiUpdateTelegram_: hanya bila
      // secret terpasang DAN header terkirim (Telegram selalu mengirimnya
      // bila secret_token dipasang saat setWebhook).
      const secretS = String(env.TELEGRAM_WEBHOOK_SECRET || '');
      const secretH = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ||
        url.searchParams.get('secret') || '';
      if (secretS && secretH && secretH !== secretS) {
        return hasilGagal_('Secret webhook Telegram tidak cocok.', 'WEBHOOK_SECRET', request, env);
      }
      try {
        if (cocokBatal) {
          const drafB = await ambilDraf_(env, cocokBatal[1]);
          await hapusDraf_(env, cocokBatal[1]);
          await telegramKirim_(env, chatIdT, 'Draf ' + cocokBatal[1] + ' dibatalkan.');
          if (drafB && drafB.pesanId) await telegramUbahPesan_(env, chatIdT, drafB.pesanId, 'Draf ' + cocokBatal[1] + ' dibatalkan.', []);
          return hasilOk_({ telegram: 'draf-dibatalkan', drafId: cocokBatal[1] }, request, env);
        }
        const drafS = await ambilDraf_(env, cocokSimpan[1]);
        const hasil = await konfirmasiDraf_(env, cocokSimpan[1], null, null);
        await telegramKirim_(env, chatIdT, 'Tersimpan: ' + hasil.tersimpan + ' entri masuk Log_Kerja.');
        if (drafS && drafS.pesanId) await telegramUbahPesan_(env, chatIdT, drafS.pesanId, teksTersimpan_(hasil), []);
        return hasilOk_({ telegram: 'tersimpan', jumlah: hasil.tersimpan }, request, env);
      } catch (e) {
        // Kegagalan (mis. jam belum lengkap / draf kedaluwarsa) harus sampai
        // ke pengguna sebagai balasan, bukan diam tanpa kabar.
        await telegramKirim_(env, chatIdT, 'Belum bisa diproses: ' + (e.message || String(e)));
        return hasilOk_({ telegram: 'gagal-simpan', galat: e.message || String(e) }, request, env);
      }
    }
    const secretHeader = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ||
      url.searchParams.get('secret') || '';
    try {
      const r = await tanganiUpdateTelegram_(env, body, secretHeader);
      return hasilOk_(r, request, env);
    } catch (e) {
      return hasilGagal_(e.message || String(e), 'WEBHOOK_SECRET', request, env);
    }
  }
  const action = String(body.action || '');
  if (!action) return hasilGagal_('Field "action" wajib ada.', 'ACTION', request, env);
  try {
    if (action === 'loginGoogle') {
      const info = await verifikasiIdToken_(env, body.idToken || body.id_token || '');
      const sesi = await buatTokenSesi_(env, info.email, info.sub);
      const profil = await bacaProfil_(env);
      return hasilOk_({ token: sesi.token, berlakuSampai: sesi.berlakuSampai,
        sesiJam: SESI_JAM, profil, email: info.email }, request, env);
    }
    // Login PIN GAS tidak ada di Worker — PIN dipensiunkan (keputusan 2026-11-26).
    if (action === 'login' || action === 'gantiPin') {
      return hasilGagal_('PIN sudah dipensiunkan — masuk memakai akun Google (action "loginGoogle").',
        'PIN_PENSIUN', request, env);
    }
    const sesi = await verifikasiTokenSesi_(env, body.token || '');
    if (!sesi) {
      return hasilGagal_('Sesi tidak sah / sudah berakhir. Masuk lagi dengan Google.', 'SESI', request, env);
    }
    const hasil = await jalankanAction_(env, action, body);
    return hasilOk_(hasil, request, env);
  } catch (err) {
    const kode = err.kode || (err.http === 429 ? 'KUOTA' : 'SERVER');
    return hasilGagal_(err.message || String(err), kode, request, env);
  }
}

export default {
  async fetch(request, env, ctx) {
    try {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: headerCors_(request, env) });
      }
      if (!rateLimitLolos_(request)) {
        return hasilGagal_('Terlalu banyak permintaan — coba lagi sebentar lagi.',
          'RATE_LIMIT', request, env, 429);
      }
      const url = new URL(request.url);
      if (request.method === 'GET') return tanganiGet_(request, env, url);
      if (request.method === 'POST') return tanganiPost_(request, env, url);
      return hasilGagal_('Method tidak didukung.', 'METHOD', request, env, 405);
    } catch (err) {
      return hasilGagal_(err.message || String(err), 'SERVER', request, env);
    }
  },
  // Cron Trigger Batch 3: pengingat tenggat H-3/H-1 (harian 00:00 UTC)
  // + pemberitahuan draf kedaluwarsa (per jam).
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      await kirimPengingatTenggat_(env);
      await kirimPemberitahuanDrafKedaluwarsa_(env);
    })());
  },
};
