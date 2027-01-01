#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: bash scripts/update-asr-and-deploy.sh [--yes]

On Fedora x86_64, checks upstream TinyASR and the Persian model, updates changed
inputs, builds the worker, bumps the app version, commits and pushes main, then
publishes deploy. By default, asks before changing or publishing anything.
--yes skips the confirmation.
USAGE
}

assume_yes=false
for arg in "$@"; do
  case "$arg" in
    --yes|-y) assume_yes=true ;;
    --help|-h) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$repo_root"

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

if [[ "$(uname -s)" != Linux || ! -f /etc/fedora-release ]]; then
  fail 'این اسکریپت فقط روی Fedora اجرا می‌شود.'
fi
if [[ "$(uname -m)" != x86_64 ]]; then
  fail 'این اسکریپت به Fedora x86_64 نیاز دارد.'
fi

for command_name in cargo curl file git gzip install node npm python3 sha256sum ssh; do
  command -v "$command_name" >/dev/null || fail "فرمان لازم پیدا نشد: $command_name"
done

node_major="$(node -p 'Number(process.versions.node.split(".")[0])')"
if (( node_major < 24 )); then
  fail 'Node.js نسخهٔ ۲۴ یا جدیدتر لازم است.'
fi

rust_version="$(rustc --version | awk '{print $2}')"
if ! python3 - "$rust_version" <<'PY'
import re
import sys

match = re.match(r"^(\d+)\.(\d+)", sys.argv[1])
sys.exit(0 if match and tuple(map(int, match.groups())) >= (1, 88) else 1)
PY
then
  fail 'Rust نسخهٔ ۱.۸۸ یا جدیدتر لازم است.'
fi

if [[ "$(git branch --show-current)" != main ]]; then
  fail 'ابتدا به شاخهٔ main بروید.'
fi
if [[ -n "$(git status --porcelain --untracked-files=all)" ]]; then
  fail 'درخت کاری باید پاک باشد؛ تغییرهای موجود را ابتدا commit یا کنار بگذارید.'
fi
if [[ "$(git remote get-url origin)" != 'git@github.com:RealDream-Lab/PnuNews.git' ]]; then
  fail 'آدرس SSH مورد انتظار برای origin تنظیم نشده است.'
fi

appledouble="$(find . -type f -name '._*' -print -quit)"
if [[ -n "$appledouble" ]]; then
  printf 'فایل AppleDouble پیدا شد: %s\n' "$appledouble" >&2
  fail 'ابتدا این فایل جانبی را به‌صورت موردی پاک کنید.'
fi

git fetch origin \
  refs/heads/main:refs/remotes/origin/main \
  refs/heads/deploy:refs/remotes/origin/deploy
if [[ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]]; then
  fail 'main محلی باید دقیقاً با origin/main برابر باشد.'
fi

ssh_result="$(ssh -T -o BatchMode=yes git@github.com 2>&1 || true)"
if [[ "$ssh_result" != Hi\ * ]]; then
  printf '%s\n' "$ssh_result" >&2
  fail 'احراز هویت SSH گیت‌هاب تأیید نشد.'
fi

temp_dir="$(mktemp -d "${TMPDIR:-/tmp}/pnunews-asr-update.XXXXXX")"
cleanup() {
  rm -rf -- "$temp_dir"
}
trap cleanup EXIT

manifest="tools/live-transcriber/Cargo.toml"
lockfile="tools/live-transcriber/Cargo.lock"
model_file="models/tinyasr/fa.tzf"
model_metadata="models/tinyasr/fa.tzf.metadata.json"

current_revision="$(python3 - "$manifest" <<'PY'
import re
import sys
from pathlib import Path

text = Path(sys.argv[1]).read_text()
matches = re.findall(r'^\s*tinyasr\s*=\s*\{[^\n]*\brev\s*=\s*"([0-9a-f]{40})"', text, re.M)
if len(matches) != 1:
    raise SystemExit("Expected exactly one pinned TinyASR git revision.")
print(matches[0])
PY
)"
latest_revision="$(git ls-remote https://github.com/dkaraush/tinyasr.git HEAD | awk 'NR == 1 { print $1 }')"
if [[ ! "$latest_revision" =~ ^[0-9a-f]{40}$ ]]; then
  fail 'نسخهٔ upstream TinyASR دریافت نشد.'
fi

curl --fail --location --silent --show-error \
  "https://raw.githubusercontent.com/dkaraush/tinyasr/$latest_revision/models.json" \
  --output "$temp_dir/models.json"
model_spec="$(python3 - "$temp_dir/models.json" <<'PY'
import json
import sys

entries = [entry for entry in json.loads(open(sys.argv[1], encoding="utf-8").read())
           if "fa" in entry.get("languages", [])]
if len(entries) != 1:
    raise SystemExit("Expected one Persian model entry in upstream models.json.")
entry = entries[0]
expected_url = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/fa.tzf.gz"
if entry.get("model") != expected_url:
    raise SystemExit("Persian model source changed; review it before updating.")
if not isinstance(entry.get("version"), int):
    raise SystemExit("Persian model version is missing or invalid.")
print(f'{entry["version"]}\t{entry["model"]}')
PY
)"
IFS=$'\t' read -r upstream_model_version _ <<< "$model_spec"

curl --fail --location --silent --show-error \
  'https://huggingface.co/api/models/TelegramMessenger/TinyASR/tree/main/models?recursive=false&expand=true' \
  --output "$temp_dir/hf-models.json"
hf_model_info="$(python3 - "$temp_dir/hf-models.json" <<'PY'
import json
import re
import sys

entries = [entry for entry in json.loads(open(sys.argv[1], encoding="utf-8").read())
           if entry.get("path") == "models/fa.tzf.gz"]
if len(entries) != 1:
    raise SystemExit("Persian model metadata is missing or ambiguous on Hugging Face.")
entry = entries[0]
sha256 = entry.get("lfs", {}).get("oid", "")
revision = entry.get("lastCommit", {}).get("id", "")
size = entry.get("size")
if not re.fullmatch(r"[0-9a-f]{64}", sha256):
    raise SystemExit("Persian model SHA-256 metadata is missing or invalid.")
if not re.fullmatch(r"[0-9a-f]{40}", revision):
    raise SystemExit("Persian model revision metadata is missing or invalid.")
if not isinstance(size, int) or size <= 0:
    raise SystemExit("Persian model size metadata is missing or invalid.")
print(f"{sha256}\t{size}\t{revision}")
PY
)"
IFS=$'\t' read -r upstream_model_sha upstream_model_size upstream_model_revision <<< "$hf_model_info"

stored_model_info="$(python3 - "$model_metadata" <<'PY'
import json
import re
import sys
from pathlib import Path

metadata = json.loads(Path(sys.argv[1]).read_text())
if metadata.get("source") != "https://huggingface.co/TelegramMessenger/TinyASR":
    raise SystemExit("Persian model metadata has an unexpected source.")
if metadata.get("file") != "models/fa.tzf.gz":
    raise SystemExit("Persian model metadata has an unexpected file.")
if not isinstance(metadata.get("model_version"), int):
    raise SystemExit("Stored Persian model version is invalid.")
for key in ("compressed_sha256", "model_sha256"):
    if not re.fullmatch(r"[0-9a-f]{64}", metadata.get(key, "")):
        raise SystemExit(f"Stored Persian model {key} is invalid.")
print(f'{metadata["model_version"]}\t{metadata["compressed_sha256"]}\t{metadata["model_sha256"]}')
PY
)"
IFS=$'\t' read -r stored_model_version stored_model_sha stored_raw_sha <<< "$stored_model_info"
local_raw_sha="$(sha256sum "$model_file" | awk '{print $1}')"
if [[ "$local_raw_sha" != "$stored_raw_sha" ]]; then
  fail 'فایل مدل فارسی با checksum ثبت‌شده نمی‌خواند؛ جایگزینی خودکار متوقف شد.'
fi

engine_changed=false
model_changed=false
if [[ "$current_revision" != "$latest_revision" ]]; then
  engine_changed=true
fi
if [[ "$stored_model_sha" != "$upstream_model_sha" ]]; then
  model_changed=true
fi

if [[ "$engine_changed" == false && "$model_changed" == false ]]; then
  printf 'موتور TinyASR و مدل فارسی به‌روز هستند؛ نسخهٔ مدل upstream: %s.\n' "$upstream_model_version"
  exit 0
fi

printf 'تغییرهای پیدا‌شده:\n'
if [[ "$engine_changed" == true ]]; then
  printf '  موتور: %s -> %s\n' "$current_revision" "$latest_revision"
  printf '  توجه: دریافت Git وابستگی TinyASR در cache خالی می‌تواند حجیم باشد؛ cache Cargo را نگه دارید.\n'
else
  printf '  موتور: بدون تغییر (%s)\n' "$current_revision"
fi
if [[ "$model_changed" == true ]]; then
  printf '  مدل فارسی: نسخهٔ %s، SHA-256 %s\n' "$upstream_model_version" "$upstream_model_sha"
else
  printf '  مدل فارسی: بدون تغییر (نسخهٔ upstream %s)\n' "$upstream_model_version"
fi

if [[ "$assume_yes" != true ]]; then
  printf 'این کار نسخه را bump می‌کند، main را commit/push می‌کند و deploy را منتشر می‌کند. ادامه؟ [y/N] '
  IFS= read -r answer || answer=
  if [[ "$answer" != y && "$answer" != Y ]]; then
    printf 'لغو شد؛ تغییری در پروژه اعمال نشد.\n'
    exit 0
  fi
fi

if [[ "$model_changed" == true ]]; then
  model_download_url="https://huggingface.co/TelegramMessenger/TinyASR/resolve/$upstream_model_revision/models/fa.tzf.gz"
  curl --fail --location --show-error --retry 3 \
    "$model_download_url" --output "$temp_dir/fa.tzf.gz"
  downloaded_size="$(wc -c < "$temp_dir/fa.tzf.gz" | tr -d '[:space:]')"
  if [[ "$downloaded_size" != "$upstream_model_size" ]]; then
    fail 'حجم مدل فارسی دانلودشده با metadata upstream برابر نیست.'
  fi
  downloaded_sha="$(sha256sum "$temp_dir/fa.tzf.gz" | awk '{print $1}')"
  if [[ "$downloaded_sha" != "$upstream_model_sha" ]]; then
    fail 'SHA-256 مدل فارسی دانلودشده معتبر نیست.'
  fi
  gzip -t "$temp_dir/fa.tzf.gz"
  gzip -dc "$temp_dir/fa.tzf.gz" > "$temp_dir/fa.tzf"
  raw_size="$(wc -c < "$temp_dir/fa.tzf" | tr -d '[:space:]')"
  if (( raw_size < 1000000 || raw_size > 100000000 )); then
    fail 'اندازهٔ مدل فارسی پس از بازکردن فشرده‌سازی خارج از محدودهٔ مورد انتظار است.'
  fi
  new_raw_sha="$(sha256sum "$temp_dir/fa.tzf" | awk '{print $1}')"
  python3 - "$temp_dir/fa.tzf.metadata.json" "$upstream_model_version" "$upstream_model_revision" "$upstream_model_sha" "$new_raw_sha" "$upstream_model_size" <<'PY'
import json
import sys

metadata = {
    "source": "https://huggingface.co/TelegramMessenger/TinyASR",
    "file": "models/fa.tzf.gz",
    "model_version": int(sys.argv[2]),
    "source_revision": sys.argv[3],
    "compressed_sha256": sys.argv[4],
    "model_sha256": sys.argv[5],
    "compressed_size": int(sys.argv[6]),
}
with open(sys.argv[1], "w", encoding="utf-8") as file:
    json.dump(metadata, file, ensure_ascii=False, indent=2)
    file.write("\n")
PY
fi

if [[ "$engine_changed" == true ]]; then
  python3 - "$manifest" "$current_revision" "$latest_revision" <<'PY'
import sys
from pathlib import Path

path = Path(sys.argv[1])
text = path.read_text()
old = f'rev = "{sys.argv[2]}"'
new = f'rev = "{sys.argv[3]}"'
if text.count(old) != 1:
    raise SystemExit("Expected exactly one current TinyASR revision in Cargo.toml.")
path.write_text(text.replace(old, new))
PY
  cargo update --manifest-path "$manifest" -p tinyasr
  grep -Fq "tinyasr.git?rev=$latest_revision#$latest_revision" "$lockfile" \
    || fail 'Cargo.lock به revision جدید TinyASR قفل نشد.'
fi

worker="tools/live-transcriber/target/release/live-transcriber"
cargo build --release --locked --manifest-path "$manifest"
if ! file -b "$worker" | grep -Eq 'ELF 64-bit.*x86-64'; then
  fail 'باینری ساخته‌شده Linux x86_64 نیست.'
fi

if [[ "$model_changed" == true ]]; then
  install -m 0644 "$temp_dir/fa.tzf" "$model_file"
  install -m 0644 "$temp_dir/fa.tzf.metadata.json" "$model_metadata"
fi

current_app_version="$(python3 - package.json <<'PY'
import json
import sys

print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])
PY
)"
next_app_version="$(python3 - "$current_app_version" <<'PY'
import re
import sys

match = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)", sys.argv[1])
if not match:
    raise SystemExit("Current app version is not major.minor.patch.")
major, minor, patch = map(int, match.groups())
print(f"{major}.{minor}.{patch + 1}")
PY
)"
npm run bump -- "$next_app_version"

appledouble="$(find . -type f -name '._*' -print -quit)"
if [[ -n "$appledouble" ]]; then
  printf 'فایل AppleDouble پیدا شد: %s\n' "$appledouble" >&2
  fail 'برای جلوگیری از commit ناخواسته، انتشار متوقف شد.'
fi
git diff --check
git add -A
git diff --cached --check
git diff --cached --stat
git commit \
  -m "به‌روزرسانی موتور/مدل تشخیص گفتار فارسی؛ نسخهٔ $next_app_version" \
  -m 'Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>'
git push origin main
LIVE_TRANSCRIBER_BINARY="$repo_root/$worker" bash scripts/make-deploy-branch.sh --yes

printf 'انتشار کامل شد. برای اعمال روی سرور اجراکننده، شاخهٔ deploy را با git pull --ff-only به‌روز کنید.\n'
