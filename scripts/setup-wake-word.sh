#!/usr/bin/env bash
# Install the local "Hey Nodie" wake word detector (docs/WAKE-WORD.adoc): a Python venv with Vosk
# (Apache-2.0) in .venv-wake and the small US English Vosk model (Apache-2.0, about 40 MB) in
# voice-models/. Vosk is pinned to a version (its own dependencies are resolved by pip, not hash-pinned);
# the model archive is checked against a pinned SHA-256. At run time the detector never uses the network. Turn it on in Settings → Privacy → "Hey Nodie" wake word.
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
python3 -m venv .venv-wake
.venv-wake/bin/pip install --require-virtualenv -r voice/wake-requirements.txt
.venv-wake/bin/python -I - <<'PY'
import hashlib, json, shutil, tempfile, urllib.request, zipfile
from pathlib import Path
models = Path('voice-models'); models.mkdir(exist_ok=True)
for item in json.loads(Path('voice/wake-models.json').read_text()):
    target = models / item['name']
    if target.is_dir():
        print('Already installed:', item['name']); continue
    with tempfile.TemporaryDirectory() as tmp:
        archive = Path(tmp) / 'model.zip'
        urllib.request.urlretrieve(item['url'], archive)
        if hashlib.sha256(archive.read_bytes()).hexdigest() != item['sha256']:
            raise SystemExit('Model checksum mismatch: ' + item['name'])
        with zipfile.ZipFile(archive) as z:
            for name in z.namelist():
                if name.startswith('/') or '..' in Path(name).parts or not name.startswith(item['name'] + '/'):
                    raise SystemExit('Unexpected path in model archive: ' + name)
            z.extractall(tmp)
        shutil.move(str(Path(tmp) / item['name']), target)
    print('Installed:', item['name'])
PY
echo 'Wake word detector ready. Choose "Sofa home screen only" or "All apps" in Settings → Privacy.'
