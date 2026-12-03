import base64
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'qboson_ising_worker'))
from license_status import license_available


def token(exp):
    payload = base64.urlsafe_b64encode(json.dumps({'exp': exp}).encode()).decode().rstrip('=')
    return f'header.{payload}.signature_sdkCode_test'


class LicenseTests(unittest.TestCase):
    def test_existing_license_and_expiry(self):
        with tempfile.TemporaryDirectory() as directory:
            kw = types.SimpleNamespace(__path__=[directory], license=types.SimpleNamespace(verify_license=lambda _: None))
            path = Path(directory) / 'license.lic'
            self.assertFalse(license_available(kw))
            path.write_text(token(1), encoding='utf-8')
            self.assertFalse(license_available(kw))
            path.write_text(token(4102444800), encoding='utf-8')
            self.assertTrue(license_available(kw))

    def test_sdk_rejection_rejects_a_token_with_valid_expiry(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'license.lic'
            path.write_text(token(4102444800), encoding='utf-8')
            def reject(_):
                raise ValueError('invalid signature')
            kw = types.SimpleNamespace(__path__=[directory], license=types.SimpleNamespace(verify_license=reject))
            self.assertFalse(license_available(kw))


if __name__ == '__main__':
    unittest.main()
