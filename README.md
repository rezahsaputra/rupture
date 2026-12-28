# Rupture

Rupture adalah coding agent terminal dengan inti [Blood 0.0.25](https://github.com/anomalyco/blood/releases/tag/v0.0.25), TUI OpenTUI dan runtime Bun. Rupture terinspirasi dari [Oh My Pi](https://github.com/can1357/oh-my-pi). Format sesi, perintah, dan konfigurasi Rupture berdiri sendiri.

## Mulai dari Windows

Gunakan PowerShell 7 dan Docker Desktop dengan Linux containers x64. Jalankan dari folder Rupture.

```powershell
.\rupture.ps1 doctor
.\rupture.ps1 --model mock/local --print demo
.\rupture.ps1
```

Launcher membangun image lokal pada pemakaian pertama. Docker harus aktif. Tanpa kredensial atau endpoint yang dikonfigurasi, mode `mock/local` hanya mengulang teks. Prompt `demo` menjalankan tool `read` pada README.md dan menampilkan hasil dengan hash baris. Mode ini tidak memanggil layanan AI.

Untuk bekerja di repo lain, jalankan skrip Rupture melalui path absolut dari direktori akar repo tersebut. Hanya folder kerja yang dipilih yang dipasang sebagai `/workspace`. Perubahan yang disetujui langsung terlihat di Windows.

```powershell
$rupture = (Resolve-Path .\rupture.ps1).Path
Set-Location C:\proyek\aplikasi
& $rupture --model openai/gpt-5.4-mini "Jelaskan struktur proyek ini"
& $rupture --resume
```

## Model

Simpan kredensial dalam environment pengguna atau file lokal `.env` di sebelah compose.yaml. Untuk mengaktifkan model riil, ganti nilai `mock/local` bila menyalin .env.example. Permintaan model eksternal dapat menimbulkan biaya dan mengirimkan konteks proyek ke provider yang dipilih.

| Model | Konfigurasi |
|---|---|
| `openai/gpt-5.4-mini` | `OPENAI_API_KEY` |
| `anthropic/claude-haiku-4-5` | `ANTHROPIC_API_KEY` |
| `compatible/<id-model>` | `RUPTURE_BASE_URL` menuju API yang mendukung streaming Chat Completions dan tool calls. `RUPTURE_API_KEY` opsional |
| `mock/local` | Demo offline |

Gunakan `--model` untuk satu sesi atau `RUPTURE_MODEL` sebagai default. Untuk server lokal di Windows, gunakan alamat yang dapat dijangkau container seperti `http://host.docker.internal:11434/v1`. Untuk endpoint eksternal gunakan HTTPS. OpenAI dan Anthropic memakai Pi AI. Adapter kompatibel membaca SSE langsung. Estimasi biaya bergantung pada metadata katalog dan bisa menunjukkan nol bila tarif tidak tersedia.

## TUI dan sesi

| Tombol | Fungsi |
|---|---|
| Enter, Shift+Enter | Kirim, buat baris baru |
| ↑ dan ↓ | Riwayat prompt ketika editor kosong |
| Ctrl+P, Ctrl+M | Palet perintah, ganti model |
| Alt+A | Tampilkan panel agent dan diff |
| PgUp dan PgDn | Gulir percakapan atau dialog |
| Y, N | Setujui atau tolak permintaan izin |
| Esc, Ctrl+D | Batalkan operasi, keluar |

- `/new`, `/sessions`, `/resume [id]`, `/branch` dan `/export` mengelola sesi. Cabang menyalin riwayat percakapan. File proyek tetap di tempatnya.
- `/compact` meringkas konteks dengan model aktif. Ringkasan otomatis dipicu pada 80% batas konteks ketika semua hasil tool sudah terkumpul.
- `/model [provider/id]`, `/agents`, `/diff`, `/settings`, `/help` dan `/quit` tersedia dari editor.
- `/mcp [server]` menampilkan status atau daftar tool. Coba `/lsp symbols core/main.blood` atau `/lsp hover src/main.ts 1 1`. Nomor baris dan kolom dimulai dari satu.
- `--print` mencetak jawaban akhir. Permintaan tindakan yang membutuhkan konfirmasi ditolak otomatis di mode tanpa TTY.

Riwayat berupa JSONL per proyek di `~/.rupture/sessions`. File ekspor ada di `~/.rupture/exports`. Sesi dapat memuat isi kode, prompt, dan hasil perintah. Perlakukan folder ini sebagai data privat. Sensor kredensial bersifat upaya terbaik.

## Konfigurasi integrasi

Konfigurasi global di `~/.rupture/config.json` dan override proyek di `.rupture/config.json`. Urutan model dari prioritas tertinggi adalah argumen CLI, environment, file proyek, file global, lalu deteksi kredensial. Blood dan TypeScript LSP tersedia dalam image. Contoh berikut membutuhkan server tambahan yang tersedia di dalam container.

```json
{
  "model": "mock/local",
  "mcp": {
    "docs": { "url": "http://host.docker.internal:8080/mcp" },
    "local": { "command": "bun", "args": ["/workspace/server.ts"] }
  },
  "lsp": {
    "python": { "command": "pylsp", "args": [], "extensions": [".py"] }
  }
}
```

Rupture membaca `AGENTS.md` di root serta indeks `.agents/skills/*/SKILL.md`. Tinjau sumber proyek dan perintah server sebelum memberikan persetujuan. Server MCP dan LSP lokal dijalankan di container pengendali. Instal dependensi khusus proyek melalui image turunan bila diperlukan.

## Cara kerja dan izin

- Core Blood menyimpan konteks aktif, memutuskan transisi model dan tool, membatasi satu giliran hingga 40 respons model, memeriksa izin dan menghitung hashline. Proses Bun berkomunikasi melalui JSONL berversi, menjalankan I/O, menangani streaming dan menyimpan event.
- Agent utama meminta persetujuan sebelum write, edit atau bash. Periksa perintah shell dengan teliti karena perintah yang disetujui dapat mengakses jaringan dan file yang dipasang pada pengendali. Tool file menolak beberapa path sensitif. Pembatasan tool file tidak berlaku untuk shell.
- Explorer dan reviewer hanya bisa membaca. Maksimal tiga subagent aktif dan tidak ada delegasi berantai. Worker memakai Git worktree sementara dari snapshot perubahan lokal, termasuk file untracked yang diizinkan Git. File rahasia yang dikenali, file terabaikan dan node_modules dikecualikan. Worker tidak membawa kredensial model, Docker socket, atau jaringan eksternal. Permintaan model tetap melalui pengendali.
- Setiap hasil worker ditinjau dalam diff. File yang berubah sejak snapshot ditolak. Penolakan atau konflik membuang salinan sementara saat pekerjaan ditutup. File biner dan symlink tidak didukung untuk penggabungan otomatis. Hasil tidak di-commit atau di-push oleh proses penggabungan.
- Shell memiliki timeout 30 detik. Tes worker yang memerlukan jaringan atau dependensi yang belum tersedia harus dijalankan dari pengendali dengan persetujuan. Gunakan repositori tepercaya. Blood masih pre-alpha.

## Pengembangan dan verifikasi

```powershell
docker build -t rupture:local .
docker run --rm --entrypoint sh rupture:local -c 'bun run check && bun run lint && bun test --coverage'
docker compose run --rm --entrypoint bun rupture tests/parallel.ts
docker compose down --volumes
```

Build juga menjalankan `blood check` dan `blood test`. Tes paralel menggunakan proyek sementara dengan model simulasi. Perintah terakhir menghapus volume worker Compose proyek ini. Launcher PowerShell membuat nama proyek Compose unik dan membersihkan volume worker saat keluar. Gunakan `$env:RUPTURE_REBUILD = "1"` untuk membangun ulang saat menjalankan launcher setelah perubahan sumber.
