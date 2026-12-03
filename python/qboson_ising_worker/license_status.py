"""Inspect an existing Kaiwu License using its SDK."""
import base64
import json
import time
from pathlib import Path

def license_path(kw):
    for directory in kw.__path__:
        path = Path(directory) / 'license.lic'
        if path.is_file():
            return path
    return Path(next(iter(kw.__path__))) / 'license.lic'


def license_available(kw):
    """Check the stored file and validate authorization with the installed SDK."""
    try:
        token = license_path(kw).read_text(encoding='utf-8').split('_sdkCode_', 1)[0]
        payload = token.split('.')[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))
        if not isinstance(claims, dict):
            return False
        expires = claims.get('exp')
        if isinstance(expires, (int, float)) and expires <= time.time():
            return False
        kw.license.verify_license(0)
        return True
    except Exception:
        # An SDK rejection routes the caller to authorization; no SDK error
        # text or credential data is exposed to the model.
        return False

