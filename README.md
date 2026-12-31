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

### Linux dan macOS

Gunakan `rupture.sh` dengan Bash dan Docker Engine atau Docker Desktop (Linux containers x64). Jalankan `bash rupture.sh`, atau beri izin eksekusi sekali dengan `chmod +x rupture.sh` lalu panggil `./rupture.sh`.

```bash
bash rupture.sh doctor
bash rupture.sh --model mock/local --print demo
bash rupture.sh
```

Perilaku launcher sama dengan versi PowerShell: build image pada pemakaian pertama, login ChatGPT, dan pembersihan volume worker saat keluar. Perintah `rupture claude` dan `rupture login claude` memerlukan CLI `claude` di PATH. Gunakan `RUPTURE_REBUILD=1 bash rupture.sh` untuk membangun ulang setelah perubahan sumber.

### Pembaruan

Jalankan `rupture update` (atau `.\rupture.ps1 update` di Windows dan `bash rupture.sh update` di Linux/macOS) untuk menarik commit terbaru dan membangun ulang image. Perintah ini selalu bekerja pada folder instalasi launcher dan mensyaratkan instalasi berupa clone git yang bersih; jika ada perubahan lokal, perbarui secara manual.

## Login tanpa API key

Jika launcher sudah ada di PATH Windows, jalankan perintah berikut dari repo tujuan. Dari folder instalasi, kamu juga bisa mengganti `rupture` dengan `.\rupture.ps1`.

```powershell
rupture login
rupture login status
rupture --model chatgpt/auto
```

### ChatGPT di Rupture

Login membuka browser untuk [Sign in with ChatGPT](https://developers.openai.com/siwc/quickstart). Pilih akun Plus atau Pro yang memenuhi syarat dan izinkan Rupture menggunakan paket ChatGPT. Docker Desktop harus aktif dan port lokal `127.0.0.1:1455` harus tersedia selama login. Jika browser tidak terbuka, gunakan tautan di terminal dalam tiga menit. Rupture punya sesi sendiri dan tidak membaca kredensial Codex.

- Jalankan `rupture` untuk memakai ChatGPT otomatis setelah login jika belum ada model eksplisit. Jika konfigurasi lama menentukan model lain, gunakan `--model chatgpt/auto` atau ubah `RUPTURE_MODEL`. Model `auto` memilih model pertama yang ditampilkan OpenAI untuk akun tersebut. Gunakan Ctrl+M untuk memilih model tertentu.
- Di TUI, gunakan `/login` untuk membuka browser dan melanjutkan sesi, lalu `/auth` untuk melihat status. `rupture login --new` mengganti akun aktif setelah otorisasi berhasil. Satu instalasi menyimpan satu akun aktif untuk semua proyek.
- Pemakaian mengikuti batas dan kredit paket ChatGPT. Permintaan `chatgpt/...` yang gagal tidak diulang dengan API key. `openai/...` tetap memakai API key.
- `rupture logout` meminta OpenAI mencabut sesi dan menghapus token lokal. Jika pencabutan gagal, putuskan akses Rupture di pengaturan ChatGPT. Perintah `/logout` di TUI menampilkan petunjuk ini.

Token tersimpan di volume Docker `rupture-chatgpt-v1` yang dipasang hanya pada proses akun. Volume tetap ada setelah launcher keluar. Pengendali mengirim permintaan melalui soket lokal. Shell dan server MCP di pengendali juga dapat mengakses soket itu dan memakai kuota akun, sehingga gunakan proyek dan server tepercaya. Worker tidak mendapat volume atau soket akun.

### Claude Code

```powershell
rupture login claude
rupture claude
```

Kedua perintah memerlukan `claude.exe` di PATH Windows. Perintah pertama membuka login resmi Claude Code. Perintah kedua menjalankan Claude Code langsung di folder saat ini dengan sesi dan izinnya sendiri, di luar sandbox Docker Rupture. Gunakan `claude auth logout` untuk keluar dari Claude Code. [Ketentuan Anthropic](https://code.claude.com/docs/en/legal-and-compliance) membatasi penggunaan kredensial langganan Claude di aplikasi pihak ketiga. Model `anthropic/...` di dalam Rupture memerlukan API key.

## Model

Untuk provider dengan API key, simpan kredensial dalam environment pengguna atau file lokal `.env` di sebelah compose.yaml. Permintaan model eksternal dapat menimbulkan biaya dan mengirimkan konteks proyek ke provider yang dipilih.

| Model | Konfigurasi |
|---|---|
| `chatgpt/auto`, `chatgpt/<id-model>` | `rupture login` dan izin penggunaan paket ChatGPT |
| `openai/gpt-5.4-mini` | `OPENAI_API_KEY` |
| `anthropic/claude-haiku-4-5` | `ANTHROPIC_API_KEY` |
| `google/...` atau `gemini/...` | `GEMINI_API_KEY` |
| `groq/...`, `deepseek/...`, `mistral/...`, `xai/...`, `cerebras/...`, `openrouter/...` | `GROQ_API_KEY`, `DEEPSEEK_API_KEY`, `MISTRAL_API_KEY`, `XAI_API_KEY`, `CEREBRAS_API_KEY`, `OPENROUTER_API_KEY` |
| `compatible/<id-model>` | `RUPTURE_BASE_URL` menuju API yang mendukung streaming Chat Completions dan tool calls. `RUPTURE_API_KEY` opsional |
| `mock/local` | Demo offline |

Gunakan `--model` untuk satu sesi atau `RUPTURE_MODEL` sebagai default. Untuk server lokal di Windows, gunakan alamat yang dapat dijangkau container seperti `http://host.docker.internal:11434/v1`. Untuk endpoint eksternal gunakan HTTPS. OpenAI dan Anthropic memakai Pi AI. Adapter kompatibel membaca SSE langsung. Estimasi biaya bergantung pada metadata katalog dan bisa menunjukkan nol bila tarif tidak tersedia.

Permintaan yang gagal sementara karena HTTP 429, 5xx, atau gangguan jaringan diulang otomatis hingga tiga kali dengan backoff eksponensial dan menghormati `Retry-After`. Setelah ada output parsial, permintaan tidak diulang. Pesan kesalahan menyebut provider, model, dan status HTTP dengan kredensial selalu disensor. Prefix model yang tidak dikenal ditolak dengan daftar prefix yang tersedia.

Akhiran `#low`, `#medium`, atau `#high` pada id model mengatur reasoning effort, misalnya `openai/gpt-5.4-mini#high`; adapter kompatibel mengirimkannya sebagai `reasoning_effort`. Reasoning yang di-stream model ditampilkan pada baris status. `RUPTURE_FALLBACK_MODEL` menunjuk model cadangan yang dicoba satu kali saat model utama gagal setelah retry habis; jawaban dari model cadangan diberi pemberitahuan.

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
- `/compact` meringkas konteks dengan model aktif. Ringkasan otomatis dipicu pada 80% batas konteks ketika semua hasil tool sudah terkumpul. Dua giliran pengguna terakhir dipertahankan utuh setelah ringkasan.
- Prompt yang dikirim saat giliran masih berjalan masuk antrean dan dijalankan berurutan. Esc membatalkan giliran beserta antreannya. `/sessions` menampilkan judul yang diambil dari prompt pertama tiap sesi.
- `/model [provider/id]`, `/mode [m]`, `/permissions`, `/undo`, `/rewind [n]`, `/agents`, `/diff`, `/settings`, `/help` dan `/quit` tersedia dari editor.
- `@path/ke/file` di dalam prompt menyisipkan isi file tersebut ke konteks (maksimal 256 KB per file). Diff pada dialog persetujuan dan panel diff ditampilkan berwarna.
- `/usage` menampilkan model, total token dan biaya, perkiraan konteks, antrean, serta status akun ChatGPT. `/focus [job]` menampilkan transkrip subagent, yang juga tersimpan di `~/.rupture/transcripts`.
- `/spawn <worker|explorer|reviewer> <prompt>` memulai subagent dari editor. `/parallel` multi-baris memulai beberapa sekaligus (satu `role prompt` per baris, maksimal tiga slot), dan `/stop [job]` menghentikannya. Hasil dikumpulkan saat giliran dan antrean selesai; hasil worker tetap melewati tinjauan merge. Esc tidak menghentikan job yang dimulai pengguna.
- `/init` menganalisis repo dan menulis atau memperbarui `AGENTS.md`. `/commands` menampilkan perintah kustom.
- `/mcp [server]` menampilkan status atau daftar tool. Coba `/lsp symbols core/main.blood` atau `/lsp hover src/main.ts 1 1`. Nomor baris dan kolom dimulai dari satu.
- Ketik `/` untuk melihat perintah yang cocok pada baris status. Tab atau panah kanan melengkapi perintah saat kandidat tinggal satu.
- `--print` mencetak jawaban akhir. Permintaan tindakan yang membutuhkan konfirmasi ditolak otomatis di mode tanpa TTY kecuali mode mengizinkannya. `--output json` mencetak satu objek JSON (`answer`, `session`, `model`, `tokens`, `cost`). Tanpa argumen prompt, mode headless membaca prompt dari stdin (maksimal 1 MiB). `--version` menampilkan versi Rupture dan Bun; `--verbose` menulis log debug ke `~/.rupture/logs`.

Riwayat berupa JSONL per proyek di `~/.rupture/sessions`. File ekspor ada di `~/.rupture/exports`. Sesi dapat memuat isi kode, prompt, dan hasil perintah. Perlakukan folder ini sebagai data privat. Sensor kredensial bersifat upaya terbaik. `--resume` dan `/resume` melewati sesi yang masih kosong, dan sesi kosong yang berumur lebih dari sehari dibersihkan otomatis. Prompt dibatasi 120.000 karakter; pemotongan input atau log diumumkan pada baris status.

## Konfigurasi integrasi

Konfigurasi global di `~/.rupture/config.json` dan override proyek di `.rupture/config.json`. Urutan model dari prioritas tertinggi adalah argumen CLI, environment, file proyek, file global, lalu deteksi kredensial. Blood dan TypeScript LSP tersedia dalam image. Contoh berikut membutuhkan server tambahan yang tersedia di dalam container.

```json
{
  "model": "mock/local",
  "mcp": {
    "docs": {
      "url": "http://host.docker.internal:8080/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" }
    },
    "local": { "command": "bun", "args": ["/workspace/server.ts"] }
  },
  "lsp": {
    "python": { "command": "pylsp", "args": [], "extensions": [".py"] }
  }
}
```

Rupture membaca `AGENTS.md` di root serta indeks `.agents/skills/*/SKILL.md`. Tinjau sumber proyek dan perintah server sebelum memberikan persetujuan. Server MCP dan LSP lokal dijalankan di container pengendali. Instal dependensi khusus proyek melalui image turunan bila diperlukan.

Server MCP yang diizinkan lewat aturan `mcp:<nama>` diekspos langsung sebagai tool model `mcp__server__tool` saat sesi dibuka; server lainnya tetap diakses lewat tool `mcp` generik dengan persetujuan. Nilai `headers` mendukung placeholder `${NAMA_ENV}` yang diisi saat koneksi dibuat.

## Izin dan mode

Keputusan deny dari tabel izin core Blood bersifat final. Untuk tindakan yang biasanya meminta persetujuan, Rupture membaca aturan dari `~/.rupture/settings.json` (global) dan `.rupture/settings.json` (proyek):

```json
{
	"mode": "auto-edit",
	"allow": ["bash:bun test *", "mcp:docs"],
	"deny": ["bash:rm *"]
}
```

Aturan berupa nama tool (`write`, `edit`, `merge`) atau pola `bash:...`, `mcp:...`, `lsp:...`, `web:...` dengan wildcard `*` dan `?`. Deny selalu menang, termasuk atas `full-auto`. Mode `plan` menolak semua tindakan yang memerlukan izin, `ask` meminta persetujuan (bawaan), `auto-edit` mengizinkan write dan edit, dan `full-auto` mengizinkan semuanya kecuali yang di-deny. Atur mode per sesi lewat `/mode`, flag `--mode`, atau `RUPTURE_MODE` — ini juga cara memberi izin pada mode headless `--print`. Tombol A pada dialog persetujuan menyimpan aturan allow ke file proyek, dan `/permissions` menampilkan serta mengubah aturan.

Setiap giliran menyimpan checkpoint berupa snapshot Git di `.git/rupture` tanpa menyentuh index atau branch. `/undo` memulihkan workspace ke checkpoint terakhir setelah konfirmasi. `/rewind [n]` mencabangkan percakapan pada giliran n dan memulihkan file dari checkpoint pasangannya; tanpa repositori Git hanya percakapan yang dicabangkan.

## Perintah kustom dan hooks

Perintah kustom berupa file markdown di `.rupture/commands/<nama>.md` (proyek) atau `~/.rupture/commands/<nama>.md` (global). Baris pertama `# deskripsi` menjadi keterangan; sisanya adalah template prompt dengan `$ARGUMENTS`, `$1`–`$9`, dan `$$` untuk `$` literal. `/nama argumen` menjalankan template sebagai prompt biasa — lengkap dengan checkpoint, `@file`, dan hooks. Nama yang bentrok dengan perintah bawaan diabaikan.

Hooks dideklarasikan pada file settings yang sama dengan aturan izin:

```json
{
  "hooks": {
    "preTool": [{ "match": "bash:git *", "command": "./cek.sh" }],
    "postTool": [{ "command": "echo selesai" }],
    "turnEnd": [{ "command": "notify-send giliran" }]
  }
}
```

Hook menerima payload JSON lewat stdin serta env `RUPTURE_HOOK_EVENT` dan `RUPTURE_HOOK_ACTION`, dengan timeout 10 detik. Hook `preTool` yang keluar dengan kode 2 memblokir tool tersebut sebelum dialog persetujuan muncul. Pola `match` memakai sintaks glob yang sama dengan aturan izin. Hook berjalan hanya untuk agent utama.

## Cara kerja dan izin

- Core Blood menyimpan konteks aktif, memutuskan transisi model dan tool, membatasi satu giliran hingga 40 respons model, memeriksa izin dan menghitung hashline. Proses Bun berkomunikasi melalui JSONL berversi, menjalankan I/O, menangani streaming dan menyimpan event. Core yang crash dimulai ulang otomatis hingga dua kali per sesi dengan konteks percakapan diputar ulang; giliran yang terputus gagal dengan pesan yang jelas.
- Prompt sistem menyertakan tanggal, platform, path workspace, dan status Git. Hasil tool yang melebihi 64.000 karakter dipotong pada batas baris dengan penanda eksplisit, dan jawaban yang berhenti karena batas token model diberi pemberitahuan.
- Agent utama meminta persetujuan sebelum write, edit atau bash. Periksa perintah shell dengan teliti karena perintah yang disetujui dapat mengakses jaringan dan file yang dipasang pada pengendali. Tool file menolak beberapa path sensitif. Pembatasan tool file tidak berlaku untuk shell.
- Tool `read` menerima `offset` dan `limit` untuk membaca file besar per bagian dengan nomor baris dan hash yang sama persis dengan pembacaan penuh. Tool `edit` mengembalikan anchor segar di sekitar perubahan sehingga edit beruntun tidak memerlukan pembacaan ulang.
- Tool `web` mengambil halaman publik http/https dengan pengaman SSRF: alamat privat, loopback, dan link-local ditolak pada setiap hop redirect. Persetujuan dapat disimpan per origin dengan aturan `web:<origin>/*`.
- Explorer dan reviewer hanya bisa membaca. Maksimal tiga subagent aktif dan tidak ada delegasi berantai. Worker memakai Git worktree sementara dari snapshot perubahan lokal, termasuk file untracked yang diizinkan Git. File rahasia yang dikenali, file terabaikan dan node_modules dikecualikan. Worker tidak membawa kredensial model, Docker socket, atau jaringan eksternal. Permintaan model tetap melalui pengendali.
- Setiap hasil worker ditinjau dalam diff. File yang berubah sejak snapshot ditolak. Penolakan oleh pengguna membuang salinan sementara saat pekerjaan ditutup. Penggabungan yang gagal — file biner, file basi, atau kegagalan tulis — menyimpan seluruh output worker sebagai patch di `~/.rupture/patches` dan menampilkan path-nya pada pesan kegagalan. Apply yang gagal di tengah dikembalikan ke isi semula. Snapshot melewati symlink dan submodule dengan peringatan. Hasil tidak di-commit atau di-push oleh proses penggabungan.
- Shell memiliki timeout bawaan 30 detik yang dapat dinaikkan per perintah hingga 300 detik. Tes worker yang memerlukan jaringan atau dependensi yang belum tersedia harus dijalankan dari pengendali dengan persetujuan. Gunakan repositori tepercaya. Blood masih pre-alpha.

## Pengembangan dan verifikasi

```powershell
docker build -t rupture:local .
docker run --rm --entrypoint sh rupture:local -c 'bun run check && bun run lint && bun test --coverage'
docker volume create rupture-chatgpt-v1
docker compose run --rm --entrypoint bun rupture tests/parallel.ts
docker compose down --volumes
```

Build juga menjalankan `blood check` dan `blood test`. Tes paralel menggunakan proyek sementara dengan model simulasi. Perintah terakhir menghapus volume worker Compose proyek ini. Launcher PowerShell membuat nama proyek Compose unik dan membersihkan volume worker saat keluar. Gunakan `$env:RUPTURE_REBUILD = "1"` untuk membangun ulang saat menjalankan launcher setelah perubahan sumber.

Dua perintah verifikasi pertama juga berjalan otomatis di GitHub Actions (workflow `CI`) pada setiap push ke `master` dan pull request. Tag `v*` memicu workflow `Release` yang menerbitkan image `ghcr.io/rezahsaputra/rupture` (hanya linux/amd64) ke GitHub Container Registry.

## Lisensi

Rupture dirilis di bawah [lisensi MIT](LICENSE).
