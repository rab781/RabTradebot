# Menjalankan bot di komputer lab lewat Tailscale

Bot berjalan di komputer lab (`lab-ai`, Ubuntu) dan diatur dari laptop lewat SSH. Tidak butuh sudo di komputer lab.
Semua perintah dijalankan di PowerShell, dari folder project di laptop.

> Pastikan kamu boleh menjalankan program 24 jam di komputer lab. File `.env` ikut disalin ke sana, dan admin komputer itu secara teknis bisa membacanya. Pakai hanya API key testnet, atau key tanpa izin withdraw.

## Pemasangan pertama

Pastikan Tailscale di laptop menyala, lalu jalankan satu per satu.

1. Buat kunci SSH. Kamu diminta password komputer lab satu kali.

   ```powershell
   .\scripts\lab\lab.ps1 setup
   ```

   Kalau nama user di komputer lab bukan `lab-ai`, tambahkan `-User namamu`.

2. Periksa komputer lab. Perintah ini tidak mengubah apa pun.

   ```powershell
   .\scripts\lab\lab.ps1 check
   ```

   Semua koneksi harus `ok`. Kalau ada bot lama yang sedang berjalan, hentikan dulu: dua bot dengan token Telegram yang sama saling mengganggu.

3. Pasang bot. Butuh beberapa menit, dan bot di laptop tetap berjalan.

   ```powershell
   .\scripts\lab\lab.ps1 install
   ```

4. Pindahkan bot. Bot di laptop berhenti, lalu `.env` dan database disalin, dan bot menyala di komputer lab. Lakukan saat tidak ada posisi terbuka.

   ```powershell
   .\scripts\lab\lab.ps1 move
   ```

5. Mulai lagi sesi live di Telegram: `/livetrade start BTCUSDT confirm`

Setelah ini laptop boleh dimatikan. Kalau komputer lab restart, bot menyala sendiri, tetapi sesi live tetap harus dimulai lagi dari Telegram.

## Pemakaian sehari-hari

| Perintah | Kegunaan |
|---|---|
| `.\scripts\lab\lab.ps1 status` | bot hidup atau tidak, dan versinya |
| `.\scripts\lab\lab.ps1 logs` | log langsung, Ctrl+C untuk keluar |
| `.\scripts\lab\lab.ps1 restart` | menyalakan ulang bot |
| `.\scripts\lab\lab.ps1 deploy` | mengambil versi terbaru dari GitHub, build, lalu restart |
| `.\scripts\lab\lab.ps1 dashboard` | membuka jalur ke dashboard; lalu kirim `/dashboard` di Telegram |
| `.\scripts\lab\lab.ps1 shell` | masuk ke terminal komputer lab |
| `.\scripts\lab\lab.ps1 back` | memindahkan bot dan database kembali ke laptop |

`deploy` hanya mengambil kode yang sudah di-push ke `main`. `restart` dan `deploy` memutus sesi live.

Jangan jalankan `npm run pm2:start` atau `pm2:restart` di laptop selama bot ada di komputer lab.

## Kalau ada masalah

- **Tidak bisa masuk:** cek `lab-ai` di aplikasi Tailscale. Kalau online tetapi tetap gagal, ulangi `setup`.
- **`move` gagal:** bot di laptop dinyalakan lagi secara otomatis. Baca pesan di atasnya, perbaiki, lalu ulangi.
- **Port dashboard sedang dipakai:** bot di laptop masih berjalan, atau jendela `dashboard` lain masih terbuka.
- **Laptop hilang:** masuk ke komputer lab dan hapus baris `rabtradebot-laptop` dari `~/.ssh/authorized_keys`. Kunci di laptop tidak memakai passphrase.

## Letak file di komputer lab

- `~/rabtradebot`: kode, `.env`, database, dan cadangan database di `backups/`
- `~/.rabtradebot`: script pengatur dan data PM2 milik bot ini
