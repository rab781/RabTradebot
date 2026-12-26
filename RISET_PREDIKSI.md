# Riset: apa yang benar-benar bisa diprediksi di pasar kripto?

Tanggal: 2026-12-26. Dasar untuk **Fase 11** di [ROADMAP_TODO.md](ROADMAP_TODO.md).

## Kesimpulan

| Yang ingin ditebak | Bukti di paper | Hasil uji data kita | Keputusan |
|---|---|---|---|
| Arah satu koin, jam atau hari berikutnya | Lemah, sering hilang setelah biaya | Tidak ada keunggulan | Dihentikan |
| Besarnya gerakan (volatilitas) | Kuat dan berulang | Terbukti di 6 dari 6 koin | Dipakai untuk ukuran posisi |
| Koin mana yang lebih kuat dari koin lain (mingguan) | Kuat di satu paper besar, belum diulang di sini | Belum diuji | Uji berikutnya, kandidat utama |
| Tren (Donchian) | Kuat sampai Maret 2025 | Sekitar impas sesudahnya, tetapi jauh lebih baik dari beli-tahan | Dipertahankan, belum terbukti untung |
| Berita dan sentimen | Bertentangan | Belum diuji (riwayat belum ada) | Kumpulkan data dulu |
| Makro | Lemah untuk arah, ada petunjuk untuk volatilitas | Belum diuji | Hanya untuk risiko |

Tidak ada paper yang membuktikan harga bisa diprediksi secara pasti. "Bukti" di sini berarti lebih baik
dari tebakan sederhana, pada data yang tidak dipakai melatih, sesudah biaya.

## Paper

Kolom "Dibaca" menunjukkan sejauh mana isinya sudah diperiksa.

### Yang mendukung

| Paper | Temuan | Batasan | Dibaca |
|---|---|---|---|
| Fieberg, Liedtke, Poddig, Walker, Zaremba (2025), *A Trend Factor for the Cross Section of Cryptocurrency Returns*, JFQA 60(7). [doi](https://doi.org/10.1017/S0022109024000747) | Elastic net atas indikator teknikal, lebih dari 3.000 koin, April 2015 - Mei 2022, latih 52 minggu bergulir. Pada 100 koin terbesar selisih kelompok atas-bawah 3,40% per minggu, dan 2,45% sesudah biaya (t = 3,22). Kelompok atas saja 3,38% bersih | Angka utama butuh posisi short. Kelompok atas ikut naik-turun pasar (beta sekitar 1). Perputaran sekitar 67% per minggu. Data berhenti Mei 2022 | Bagian metode, hasil, biaya |
| Zarattini, Pagani, Barbon (2025), *Catching Crypto Trends*. [PDF](https://concretumgroup.com/wp-content/uploads/2026/02/Catching-Crypto-Trends.pdf) | Gabungan 9 kanal Donchian (5-360 hari), target volatilitas 25%, beli saja. 20 koin: Sharpe 1,57 sesudah biaya 0,10%, rugi terbesar 11% | Belum lewat jurnal. Seluruh angka adalah backtest sampai 19 Maret 2025, tanpa periode uji terpisah | Metode dan hasil |
| Detzel, Liu, Strauss, Zhou, Zhu (2021), *Learning and predictability via technical analysis*, Financial Management. [doi](https://doi.org/10.1111/fima.12310) | Imbal hasil harian Bitcoin bisa diprediksi rata-rata bergerak 1-20 minggu, juga di luar sampel. Variabel makro tidak bisa | Data awal Bitcoin | Abstrak versi awal |
| Dudek, Fiszeder, Kobus, Orzeszko (2023), *Forecasting Cryptocurrencies Volatility*, Applied Soft Computing. [doi](https://doi.org/10.1016/j.asoc.2023.111132) | Untuk volatilitas, model linear sederhana (HAR, ridge) tidak kalah dari LSTM dan random forest | Model terbaik berbeda per koin | Abstrak |
| Shen, Urquhart, Wang (2020), *Forecasting the volatility of Bitcoin*, European Financial Management. [SSRN](https://doi.org/10.2139/ssrn.3449756) | 18 varian HAR dibandingkan di luar sampel | Hanya Bitcoin | Abstrak |
| Corsi (2009), *A Simple Approximate Long-Memory Model of Realized Volatility*. [doi](https://doi.org/10.1093/jjfinec/nbp001) | Asal model HAR | Bukan data kripto | Rujukan metode |

### Yang membantah atau membatasi

| Paper | Temuan | Dibaca |
|---|---|---|
| Yae, Tian (2022), *Out-of-sample forecasting of cryptocurrency returns*, Physica A. [doi](https://doi.org/10.1016/j.physa.2022.127379) | Perhatian investor dan volume gagal di luar sampel. Hanya perubahan korelasi dengan pasar saham yang berarti (R² sampai 2,69% untuk Bitcoin). Metode ML umum kalah dari metode berbasis alasan ekonomi | Abstrak |
| Fiszeder, Orzeszko, Pietrzyk (2026), *News sentiment analysis using ChatGPT for Bitcoin*, Journal of Big Data. [doi](https://doi.org/10.1186/s40537-026-01392-x) | Sentimen berita dari ChatGPT membantu di data latih, tetapi tidak di luar sampel, baik untuk harga maupun volatilitas | Abstrak |
| Bysik, Ślepaczuk (2026), *ML-Based Bitcoin Trading Under Transaction Costs*. [arXiv](https://arxiv.org/abs/2606.00060) | ML per jam tanpa saringan biaya: rugi 64% per tahun. Dengan saringan biaya terbaik: Sharpe 1,09 vs beli-tahan 0,82, tetapi selisihnya tidak signifikan | Sebagian besar, lewat ringkasan |
| Flores Campins (2026), *Does Algorithmic Directional Trading Survive Transaction Costs?* [Zenodo](https://doi.org/10.5281/zenodo.23174952) | 60 konfigurasi di data Binance termasuk koin yang sudah dihapus: tidak ada keunggulan arah, dan sistem rumit kalah dari momentum sederhana. Belum lewat jurnal | Abstrak |
| Chen, Wang, Yang (2023), *Testing the Applicability of the Technical Trading Strategy*, JFE 11(4). [doi](https://doi.org/10.12691/jfe-11-4-2) | Aturan terbaik untuk BTC: 116% per tahun di data lama, 3,6% di data baru dan tidak signifikan | Hasil BTC |
| Hudson, Urquhart (2019), *Technical trading and cryptocurrencies*. [doi](https://doi.org/10.1007/s10479-019-03357-1) | Sekitar 15.000 aturan. Untuk Bitcoin tidak ada keunggulan di luar sampel, untuk koin lain ada | Ringkasan pencarian |
| Cederburg, O'Doherty, Wang, Yan (2020), *On the performance of volatility-managed portfolios*, JFE. [doi](https://doi.org/10.1016/j.jfineco.2020.04.015) | Di saham, mengatur posisi menurut volatilitas tidak selalu menambah hasil di dunia nyata | Ringkasan pencarian |
| Borri, Liu, Tsyvinski, Wu (2026), *Cryptocurrency as an Investable Asset Class*. [arXiv](https://arxiv.org/abs/2510.14435) | Strategi carry (funding) yang dulu Sharpe 6,45 menjadi negatif pada 2025: keunggulan bisa hilang | Bagian terkait |

### Untuk risiko dan cara menguji

- Schmeling, Schrimpf, Todorov, *Crypto carry*, [BIS Working Paper 1087](https://www.bis.org/publ/work1087.htm):
  selisih futures-spot yang tinggi mendahului jatuhnya harga. Dibaca: abstrak.
- Bailey, López de Prado (2014), *The Deflated Sharpe Ratio*. [doi](https://doi.org/10.3905/jpm.2014.40.5.094):
  makin banyak strategi dicoba, makin tinggi hasil yang muncul hanya karena kebetulan.
- Brauneis, Sahiner (2024), *Crypto Volatility Forecasting*, Asia-Pacific Financial Markets. [doi](https://doi.org/10.1007/s10690-024-09510-6): menemukan sentimen berita
  membantu ramalan volatilitas. Bertentangan dengan Fiszeder dkk. Dibaca: abstrak.

## Uji awal dengan data kita

Bisa diulang dengan `npm run build`, lalu `npm run research:pilot`. Unduhan pertama sekitar 30 detik.

Data Binance spot per jam, Januari 2018 - 25 Desember 2026, enam koin: BTC, ETH, BNB, XRP, ADA, SOL. Aturan diambil dari
paper dan tidak disetel. Keenam koin dipilih hari ini, jadi hasil uji tren cenderung terlalu bagus (koin mati tidak ikut).

### 1. Volatilitas bisa diprediksi, arah tidak

Regresi linear, latih 730 hari bergulir, tebak satu hari ke depan. Angka 2025-2026 saja (724 hari):

| Koin | Volatilitas: kesalahan lebih kecil dari rata-rata 30 hari | Arah: tebakan benar | Arah: selalu tebak yang paling sering |
|---|---|---|---|
| BTC | 18,3% (t = 4,5) | 48,3% | 50,8% |
| ETH | 17,3% (t = 4,4) | 52,1% | 50,1% |
| BNB | 28,4% (t = 4,6) | 51,1% | 52,1% |
| XRP | 19,9% (t = 3,2) | 47,8% | 54,0% |
| ADA | 17,2% (t = 3,3) | 51,7% | 54,7% |
| SOL | 20,7% (t = 4,2) | 47,8% | 51,4% |

"Kesalahan" adalah jumlah kuadrat galat log varians harian. Untuk imbal hasil, R² di luar sampel negatif di keenam koin.

### 2. Strategi tren sesudah data paper berakhir

Portofolio rata enam koin, biaya 0,15% per transaksi, April 2025 - 25 Desember 2026:

| Strategi | Per tahun | Sharpe | Rugi terbesar |
|---|---|---|---|
| Beli dan tahan | -30,4% | -0,35 | -73,3% |
| Strategi live sekarang (4 jam) | -5,0% | -0,07 | -32,3% |
| Strategi live, posisi diperkecil tetap 0,43x | -1,4% | -0,07 | -15,1% |
| Strategi live + target volatilitas 25% | +1,4% | 0,18 | -14,5% |
| Gabungan Donchian + target volatilitas | +0,2% | 0,07 | -11,1% |

- Strategi live melindungi dari sebagian besar penurunan, tetapi tidak menghasilkan untung pada periode ini.
- Rugi terbesar turun hampir seluruhnya karena posisinya lebih kecil. Mengikuti volatilitas hanya menambah sedikit, dan
  selisih Sharpe-nya belum signifikan (rentang 95%: -0,13 sampai 0,56).
- Target volatilitas di uji ini memakai volatilitas 90 hari terakhir, belum ramalan HAR.
- Gabungan Donchian belum terbukti lebih baik dari strategi live (rentang 95%: -0,61 sampai 1,05).

### 3. Model GRU lama

Satu tahun data BTC per jam: benar 33,5% vs 50,5% untuk selalu menebak "datar" (1.264 jam). Di empat periode
berurutan selisihnya -1,3 sampai +1,5 poin, setara kebetulan.
