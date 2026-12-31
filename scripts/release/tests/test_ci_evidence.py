from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from warm_dependencies import warm
from time_captures import VARIANTS, SCREENS, verify


class ReleaseCI(unittest.TestCase):
    def test_backoff(self):
        limited = Mock(returncode=1, stdout="Could not GET 'https://repo.maven.apache.org/maven2/a'. Received status code 429 from server")
        run, wait = Mock(side_effect=[limited, Mock(returncode=0)]), Mock()
        warm(run, wait)
        wait.assert_called_once_with(60)
        self.assertEqual(run.call_count, 2)
        self.assertNotIn("bundleRelease", str(run.call_args_list))
        run, wait = Mock(return_value=limited), Mock()
        with self.assertRaises(SystemExit):
            warm(run, wait)
        self.assertEqual([c.args[0] for c in wait.call_args_list], [60, 120])
        self.assertEqual(run.call_count, 3)

    def test_non_retryable(self):
        for msg in ("certificate mismatch", "compile error", "http 429", "https://example.org/a HTTP 429"):
            run = Mock(return_value=Mock(returncode=1, stdout=msg))
            with self.assertRaises(SystemExit):
                warm(run, self.fail)
            self.assertEqual(run.call_count, 1)

    def test_captures(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for variant, _, _ in VARIANTS:
                (root/variant).mkdir()
                for name in SCREENS:
                    (root/variant/name).write_bytes(b"\x89PNG\r\n\x1a\n" + (variant+name).encode() + b"IEND....")
            verify(root)
            p = root / "light-100/time-account.png"
            p.unlink()
            with self.assertRaises(FileNotFoundError):
                verify(root)
            p.write_bytes((root / "dark-160/time-account.png").read_bytes())
            with self.assertRaises(ValueError):
                verify(root)
