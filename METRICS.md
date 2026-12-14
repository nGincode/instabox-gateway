# Arti Metrik Dashboard — sesuai sumber datanya

Setiap angka di dashboard punya sumber berbeda. Jangan dicampur.

| Metrik | Sumber real | Artinya | Reset / berubah kapan |
|---|---|---|---|
| ONLINE / OFFLINE | `GET https://3000-<id>.instabox.tech/health` (timeout 6 dtk) | Proses API di dalam box merespons sekarang | — (sesaat) |
| VM: `running/suspended/stopped` | `GET /v1/machines/{id}` via API key `WAKE_TARGETS` | State VM menurut platform InstaBox | Saat platform pause/resume/stop VM |
| Sesi VM berjalan / maks / sisa | `runStartedAt` + `maxRunMinutes` dari API platform | Umur run VM saat ini: `sisa = maxRunMinutes - (now - runStartedAt)` | Run baru (start/resume) mulai dari 0. Budget hanya valid saat `running` |
| Cooldown s/d | `cooldownUntil` dari API platform | Wake ditolak platform sampai waktu itu (setelah max-run di Free) | Habis sendiri sesuai waktu |
| Umur Proses API | `process.uptime()` di `server.js` box (`/health.uptime`) | Detik sejak proses Node API start terakhir | **Tidak** reset oleh suspend/resume (memori dipertahankan). Reset hanya saat cold stop/start, reboot, atau proses crash-restart |
| Hit Terakhir | `lastHitAt` in-memory proses (`POST /api/process` terakhir) | Terakhir kali ada hit keepalive/manual masuk proses | Saat proses restart kembali ke waktu start proses |
| Hidup Hari Ini | Store Turso `aliveMinutes`, dikreditkan per tick `/api/cron` | **Estimasi** menit hidup hari ini dari pengamatan tick (±10 mnt) | Noll tiap hari baru (Asia/Jakarta); cap 1440 mnt |
| Latensi | Waktu respons `/health` | Kecepatan respons proses sekarang | — (sesaat) |

## Aturan baca

- **Umur Proses API bisa 104 jam** sementara sisa sesi kecil — itu normal, bukan
  VM menyala terus 104 jam. Contoh snapshot: proses belum pernah cold-restart
  sejak start pertamanya, hanya suspend/resume berulang oleh cron refresh.
- **Sisa sesi tidak pernah ditebak dari umur proses.** Bila machine bukan
  target `WAKE_TARGETS`, dashboard menampilkan "data sesi tidak tersedia".
- **Hidup Hari Ini adalah estimasi tick**, bukan pengukuran detik: tick
  mengkreditkan `min(gap antar-tick, 60)` bila node running di dua tick
  berurutan (30 bila baru terlihat running), cap 30/60 mnt per tick.
- Fetch `/health` untuk monitoring dapat membangunkan box yang pause karena
  idle; box yang di-pause manual (`suspend`/`stop`) tidak bangun oleh kunjungan.
- Persentase "Estimasi peluang 24 jam" dan level Risiko adalah heuristik
  kode (`uptime-report.ts`), bukan pengukuran langsung.
