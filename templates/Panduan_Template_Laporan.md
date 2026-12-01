# Panduan Template Laporan — Progresio

Laporan bulanan Progresio (PDF + Sheet) bisa dibuat dari **template Sheet
milik Ardian sendiri**, bukan hanya dari format bawaan aplikasi. Kalau format
laporan berubah — judul diganti, kolom ditambah, warna diubah — cukup edit
template-nya. Tidak perlu ubah kode, tidak perlu kirim berkas baru.

## 1. Mendapatkan contoh template

1. Unduh berkas **Template_Laporan_Kinerja.xlsx** (tautan "Unduh contoh
   template" di kartu Laporan, bagian *Template laporan (opsional)*).
2. Unggah berkas itu ke Google Drive Ardian.
3. Buka berkasnya — Google akan menawarkannya sebagai Google Sheets —
   lalu pilih **Buka dengan Google Sheets**. Inilah workbook template-nya.
4. **Jangan ubah nama keempat tab**: Sampul, LKH/LKB, WFH, Lampiran.
   (Garis miring `/` boleh dipakai di nama tab Sheets. Contoh template .xlsx
   memakai "LKH-LKB" karena berkas Excel melarang `/` — aplikasi otomatis
   mengubahnya menjadi "LKH/LKB" di Sheet hasil. Nama "LKH" saja juga diterima.)

Contoh template berisi format yang sama dengan format bawaan aplikasi,
tetapi semua data diganti **penanda** — lihat bagian 3.

## 2. Memasang template di aplikasi

1. Di Progresio, buka kartu **Laporan bulanan** (tab Arsip).
2. Buka akordion **Template laporan (opsional)**.
3. Tempel **tautan** workbook template (atau ID-nya saja) ke kolom
   *Template Sheet laporan*.
4. Ketuk **Periksa & pakai template**.
5. Bila template valid, status menampilkan judul template, jumlah tab,
   jumlah placeholder tetap, dan jumlah baris contoh yang dikenali.
   Bila tidak valid, status menampilkan apa yang kurang — perbaiki di
   Sheet, lalu ketuk lagi. Template **tidak** diaktifkan sebelum valid.
6. Untuk kembali ke format bawaan, ketuk **Hapus template**.

Catatan: template disimpan **di perangkat ini saja** (tidak tersinkron ke
perangkat lain). Atur satu kali di tiap perangkat yang dipakai.

## 3. Daftar penanda (placeholder)

Penanda ditulis di dalam sel, diapit kurung kurawal ganda, misalnya
`{{NAMA}}`. Aplikasi menggantinya dengan data laporan bulan itu.

### 3.1 Penanda tetap (berlaku di semua tab)

| Penanda | Isi |
|---|---|
| `{{NAMA}}` | Nama pegawai (dari Profil pegawai) |
| `{{NIP}}` | NIP/NIPPPK dengan spasi (19930119 202321 1 014) |
| `{{NIP_POLOS}}` | NIP/NIPPPK angka saja |
| `{{LABEL_NIP}}` | Label NIP (bawaan NIPPPK) |
| `{{PANGKAT}}` | Pangkat/Golongan |
| `{{JABATAN}}` | Jabatan |
| `{{UNIT_KERJA}}` | Unit kerja |
| `{{UNIT_ORGANISASI}}` | Unit organisasi |
| `{{BULAN_TAHUN}}` | Bulan + tahun (November 2026) |
| `{{BULAN}}` | Nama bulan (November) |
| `{{KOTA_TANGGAL}}` | Kota + tanggal pengesahan (Jambi, 30 November 2026) |
| `{{ATASAN}}` | Nama atasan (Pejabat Penilai Kinerja) |
| `{{NIP_ATASAN}}` | NIP atasan (dengan spasi) |

Penanda tetap Lampiran (nilai hitungan):

| Penanda | Isi |
|---|---|
| `{{JKE_HARI_KERJA}}` | Jumlah hari kerja dihitung |
| `{{JKE_TARGET}}` | Target JKE (mis. 157 jam 30 mnt) |
| `{{JKE_TERPPENUHI}}` | JKE terpenuhi, tanpa hitung ganda |
| `{{JKE_PERSEN}}` | Persentase JKE (mis. 22%) |
| `{{JKE_KURANG}}` | Kekurangan JKE |
| `{{JKE_HARI_OK}}` | Hari target terpenuhi |
| `{{JKE_HARI_KURANG}}` | Hari target kurang |
| `{{JKE_HARI_KOSONG}}` | Hari kosong (tanpa entri) |
| `{{JKE_HARI_WFH}}` | Hari WFH |
| `{{JKE_HARI_DINAS}}` | Hari Dinas Luar |
| `{{JKE_LUAR_HARI_KERJA}}` | Jam dikerjakan di luar hari kerja |

Satu sel boleh berisi beberapa penanda sekaligus, misalnya
`{{JKE_HARI_OK}} / {{JKE_HARI_KURANG}} / {{JKE_HARI_KOSONG}}`, atau teks
campur penanda seperti `BULAN {{BULAN_TAHUN}}`.

### 3.2 Baris contoh tabel

Setiap tabel punya **satu baris contoh** — baris yang sel-selnya berisi
penanda baris. Aplikasi menyalin baris itu sebanyak data bulan itu, lalu
mengisi tiap salinan. Baris contoh **jangan dihapus**; bila dihapus,
tabel itu tidak terisi.

**Tab LKH/LKB** — satu baris contoh:

| Penanda | Isi |
|---|---|
| `{{NO}}` | Nomor urut |
| `{{TANGGAL}}` | Hari + tanggal (Jumat, 27 November 2026) |
| `{{URAIAN}}` | Uraian pekerjaan |
| `{{OUTPUT}}` | Output RHK (dari konfigurasi RHK; kosong bila entri belum terpetakan) |
| `{{VOLUME}}` | Volume + satuan (3 layanan) |
| `{{KET}}` | Utama / Tambahan, ditambah (WFH) bila WFH |

Sel tanggal digabungkan otomatis per hari yang sama, dan baris WFH
diwarnai biru muda — seperti format bawaan.

**Tab WFH** — satu baris contoh:

| Penanda | Isi |
|---|---|
| `{{NO}}` | Nomor urut (per hari WFH) |
| `{{TANGGAL}}` | Tanggal (27 November 2026) |
| `{{JAM_MASUK}}` | Jam masuk standar (07.30, lalu 13.30) |
| `{{JAM_PULANG}}` | Jam pulang standar (12.00, lalu 16.30) |
| `{{URAIAN}}` | Uraian pekerjaan |
| `{{VOLUME}}` | Volume + satuan |

Bila bulan itu tidak ada WFH, baris contoh diganti catatan
"Tidak ada pelaksanaan WFH pada bulan ini."

**Tab Lampiran** — tiga baris contoh:

- Bagian B (Capaian per RHK): `{{RHK}}`, `{{NAMA_RHK}}`, `{{KATEGORI}}`,
  `{{BULAN_INI}}`, `{{KUMULATIF}}`, `{{TARGET}}`, `{{PCT_TARGET}}`,
  `{{PROYEKSI}}`.
- Bagian C (Pembagian jam per RHK): `{{RHK}}`, `{{NAMA_RHK}}`,
  `{{JAM}}`, `{{PCT_JAM}}`.
- Bagian D (JKE per pekan): `{{PEKAN_MULAI}}`, `{{PEKAN_TARGET}}`,
  `{{PEKAN_TERPPENUHI}}`, `{{PEKAN_PERSEN}}`.

## 4. Mengubah format

Yang **bebas diubah** langsung di template, tanpa bantuan siapa pun:

- Teks apa pun: judul, label, catatan, blok pengesahan.
- Warna, huruf (font), ukuran huruf, tebal/miring, perataan.
- Lebar kolom, tinggi baris, baris yang diulang saat dicetak.
- **Memindah kolom** tabel: pindahkan sel penanda ke kolom lain —
  aplikasi mengisi mengikuti posisi penanda, bukan posisi tetap.
- **Menambah kolom** tabel: tambah kolom baru di samping baris contoh.
  Sel baris contoh pada kolom baru itu akan ikut tersalin apa adanya
  (kosong bila dibiarkan kosong).
- Menambah/menghapus baris di luar tabel (mis. baris kosong, catatan).
- Pengaturan cetak (ukuran kertas, orientasi, margin) — PDF hasil
  mengikuti pengaturan cetak template.

Yang **jangan** dilakukan:

- Jangan hapus baris contoh tabel (tabel jadi tidak terisi).
- Jangan ubah nama keempat tab.
- Jangan hapus blok pengesahan bila tanda tangan masih dibutuhkan di sana.
- Jangan menulis penanda dengan ejaan berbeda (`{{Nama}}`, `{{ NAMA }}`,
  `{{NAMA` tanpa penutup) — penanda dikenali hanya bila ejaannya persis
  seperti daftar di bagian 3 dan memakai huruf besar semua.

Yang **tetap butuh Nyx**: penanda untuk **data baru** yang belum ada di
daftar bagian 3 (misalnya kolom baru yang isinya data yang belum pernah
ada di laporan). Kabari Nyx nama penandanya, lalu Nyx mendaftarkannya —
setelah itu penanda itu bisa dipakai di template.

## 5. Cara laporan dibuat dari template

1. Aplikasi **menyalin** workbook template menjadi spreadsheet baru
   (bernama "Laporan Kinerja \<bulan tahun\> - \<nama\>") di folder
   eviden bila sudah diatur, atau di Drive utama bila belum.
2. Template asli **tidak diubah** — yang diisi selalu salinannya.
3. Aplikasi mengisi penanda tetap, menyalin baris contoh sebanyak data,
   menggabungkan sel tanggal per hari, dan mewarnai baris WFH.
4. Tombol **Buat laporan Sheet**: selesai — tautan Sheet hasil tersimpan
   di riwayat laporan (seperti biasa).
5. Tombol **Buat laporan PDF**: Sheet hasil **diekspor menjadi PDF**
   lewat Google Drive, lalu diunduh. Tautan Sheet hasil juga tersimpan
   di riwayat — jadi PDF dan Sheet-nya selalu berpasangan.

## 6. Batas yang jujur

- **Nomor halaman PDF dari template berurutan terus** sepanjang dokumen
  (1, 2, 3, …) — tidak restart per bagian seperti PDF bawaan. Nomor
  halaman mengikuti pengaturan cetak Sheet.
- **Template bersifat per-perangkat** (v1): mengatur template di HP
  tidak otomatis berlaku di PC, dan sebaliknya.
- **Penanda yang belum dikenal** dibiarkan apa adanya di hasil (tidak
  dihapus diam-diam) dan aplikasi memberi tahu lewat pesan singkat.
- Bila template **tidak bisa dibaca** (terhapus, izin dicabut, jaringan
  putus) saat laporan dibuat, aplikasi memberi tahu lalu **memakai
  format bawaan** — laporan tetap jadi, tidak pernah gagal total.
- Sel yang berisi **rumus** di template tidak ditimpa aplikasi, kecuali
  sel itu sendiri berisi penanda.

## 7. Bila terjadi masalah

| Gejala | Kemungkinan penyebab & jalan keluar |
|---|---|
| "Template belum valid: Tab … tidak ditemukan" | Nama tab berubah atau tab terhapus. Kembalikan nama tab sesuai bagian 1 langkah 4. |
| "… baris contoh … tidak ditemukan" | Baris contoh terhapus atau penandanya berubah ejaan. Salin lagi baris contoh dari contoh template. |
| "Template gagal dibaca" | Tautan/ID salah, berkas terhapus, atau izin Spreadsheet belum disetujui. Periksa tautannya, lalu ketuk lagi dan setujui izin Google bila diminta. |
| Hasil berisi `{{…}}` yang tidak terganti | Penanda belum dikenal aplikasi (lihat bagian 6) atau ejaannya tidak persis. Cocokkan dengan daftar bagian 3. |
| PDF tidak kunjung terunduh | Ekspor PDF dari Sheet besar bisa lambat. Tunggu sebentar; bila tetap gagal, tombol Sheet tetap bisa dipakai, lalu unduh PDF dari menu File > Download di Sheet hasil. |
| Laporan yang keluar masih format lama | Template belum aktif (cek status di akordion) atau pembuatan jatuh ke format bawaan karena template gagal dibaca — lihat pesan singkat yang muncul. |
