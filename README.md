# Live RF / LoRa Coverage & Link-Budget Dashboard

Halaman statis untuk estimasi link budget LoRa: gateway yang bisa digeser, ring coverage, replay log telemetri, perbandingan RSSI terukur dan estimasi, diagram link budget per node (TX, EIRP, path loss, RSSI, sensitivitas), serta export JSON/CSV. HTML, CSS, JavaScript, dan Leaflet 1.9.4.

## Menjalankan dan deploy

Lokal:

    python -m http.server 8000

Buka `http://localhost:8000`. Membuka `index.html` langsung (`file://`) memakai data fallback, dan tile OpenStreetMap dapat ditolak server.

- Netlify: seret folder proyek ke https://app.netlify.com/drop.
- GitHub Pages: push ke repositori, lalu Settings > Pages > Deploy from a branch > `main` / root.

Tombol "Lokasi saya" butuh HTTPS atau localhost. Posisi gateway ikut tersimpan di export JSON.

## Memakai data sendiri

Saat pertama dibuka peta kosong: klik untuk menaruh gateway, klik lagi untuk menambah node. Node bisa dihapus satu per satu (ada Urungkan). Data contoh tersedia lewat tombol "Coba data contoh" dan tidak disimpan.

Buka panel "Impor dan ekspor", impor CSV atau JSON dengan kolom `name,lat,lng,measuredRssiDbm,snrDb`. Data tersimpan di localStorage browser. Tombol "Cek profil terrain" mengirim koordinat ke Open-Meteo. Peta tetap meminta tile dari OpenStreetMap, dan penggunaan ramai harus mengikuti kebijakan tile mereka.

## Model RF

    EIRP (dBm)     = txPowerDbm + txGainDbi - cableLossDb
    FSPL_1km (dB)  = 32.44 + 20 log10(freqMHz)
    PathLoss (dB)  = FSPL_1km + 10 n log10(max(distanceKm, 0.01)) + clutterLossDb
    RSSI est (dBm) = EIRP + rxGainDbi - PathLoss
    Margin (dB)    = RSSI est - rxSensitivityDbm
    Delta (dB)     = measuredRssiDbm - RSSI est

Status: Kuat (margin >= 15 dB), Lemah (0 sampai < 15 dB), Di luar jangkauan (< 0 dB). Radius ring diperoleh dengan membalik persamaan path loss, dibatasi 0.05-50 km. Ring Reference (putus-putus) adalah batas margin 0 dB tanpa clutter.

Default: 920 MHz (rentang AS923), TX 14 dBm, TX gain 5 dBi, RX gain 2 dBi, loss kabel 1.5 dB, Urban Dense, SF7.

| Lingkungan | n | Clutter (dB) |
|---|---|---|
| Urban Dense | 3.5 | 15 |
| Suburban / Campus | 2.8 | 8 |
| Line-of-Sight / Rural | 2.1 | 0 |

| SF | 7 | 8 | 9 | 10 | 11 | 12 |
|---|---|---|---|---|---|---|
| Sensitivitas (dBm) | -123 | -126 | -129 | -132 | -134.5 | -137 |

## Skema data

`data/sample_nodes.json` berupa array. Data di dalamnya sintetis, bukan hasil pengukuran.

| Field | Tipe | Keterangan |
|---|---|---|
| id | string | wajib, unik |
| name | string | opsional, default = id |
| lat, lng | number | wajib, derajat |
| measuredRssiDbm, snrDb | number atau null | dari log |
| timestamp | string ISO 8601 | wajib, menentukan urutan replay |
| payloadBytes | number | ukuran payload |

Entri yang tidak lolos validasi dibuang.

## Asumsi & Batasan Model

- Ring dan status tidak memakai terrain atau tinggi antena. Profil per node (Open-Meteo, 64 titik) menghitung zona Fresnel dan difraksi satu knife-edge; gedung dan pohon tidak dimodelkan.
- Tidak ada shadowing acak atau multipath fading (Rayleigh/Rician).
- Interferensi, collision, duty cycle, dan batas EIRP regulasi tidak diperiksa. Cek aturan yang berlaku sebelum transmit.
- Antena dianggap omnidirectional dan link dihitung satu arah (node ke gateway setara).
- Model log-distance dengan referensi FSPL 1 km dan n > 2 cenderung optimistis pada jarak jauh dibanding referensi jarak pendek (1 m atau 100 m). Kalibrasi n dengan drive test.
- Status hanya berbasis RSSI. Batas SNR demodulasi per SF tidak dipakai.

Trade-off: model sederhana dipilih agar setiap angka dapat dihitung ulang dengan tangan.

## Catatan validasi

Default, jarak 1 km: EIRP 17.50 dBm, path loss 106.72 dB, RSSI -87.22 dBm, margin 35.78 dB. Radius Strong sekitar 3.9 km dan batas margin 0 dB sekitar 10.5 km. Untuk memeriksa input, kosongkan sebuah field: nilai sebelumnya harus tetap dipakai.

## Pertanyaan Interview yang Mungkin Muncul

**Beda EIRP dan TX power?** EIRP sudah memasukkan gain antena dan rugi kabel.

**Apa arti n?** Laju redaman terhadap jarak. Nilai 2 untuk free space; makin besar di lingkungan padat.

**Mengapa SF tinggi menjangkau lebih jauh?** Processing gain naik sehingga sensitivitas membaik, dengan konsekuensi airtime lebih panjang dan data rate turun.

**Beda RSSI dan SNR?** RSSI adalah level daya terima; SNR adalah rasio sinyal terhadap noise. LoRa dapat demodulasi pada SNR negatif.

**Mengapa delta tidak nol?** Terrain, gedung, fading, dan orientasi antena tidak dimodelkan.

**Mengapa Haversine?** Cukup akurat pada skala puluhan km dengan asumsi bumi bola.
