$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
    python -m pip install -r requirements-dev.txt
    pyinstaller --noconfirm --clean --onefile --windowed `
        --name Musicdl `
        --add-data "static;static" `
        musicdl_desktop.py
}
finally {
    Pop-Location
}
