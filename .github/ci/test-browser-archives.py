"""Exercise the offline reviewer without downloading any browsers."""
from hashlib import sha256
from pathlib import Path
import runpy
import stat
from tempfile import TemporaryDirectory
import unittest
import warnings
from zipfile import ZipFile, ZipInfo


inspect_archive = runpy.run_path('scripts/review-browser-archives.py')['inspect']


class BrowserArchives(unittest.TestCase):
    def test_members(self):
        with TemporaryDirectory() as directory:
            folder = Path(directory)
            path = folder / 'browser.zip'
            digest = sha256(b'locked').hexdigest()
            pin = dict(executable='chrome', url='https://example.org/browser.zip',
                       files={'chrome': digest, 'sub/data': digest})

            def review(names, link=False):
                with ZipFile(path, 'w') as archive:
                    archive.writestr('chrome-linux64/LICENSE', b'notice')
                    archive.writestr('chrome-linux64/chrome', b'locked')
                    for name in names:
                        item = ZipInfo(name)
                        if link:
                            item.external_attr = (stat.S_IFLNK | 0o777) << 16
                        archive.writestr(item, b'locked')
                pin['archive_sha256'] = sha256(path.read_bytes()).hexdigest()
                return inspect_archive(folder, pin, 'linux-x64', 'chromium-full')

            member = 'chrome-linux64/sub/data'
            self.assertEqual(review([member]), {'chrome-linux64/LICENSE': sha256(b'notice').hexdigest()})
            for names in ([], ['wrong/sub/data'], [member, member]):
                with warnings.catch_warnings(), self.assertRaises(ValueError):
                    warnings.simplefilter('ignore', UserWarning)
                    review(names)
            with self.assertRaises(ValueError):
                review([member], link=True)
            pin['files']['sub/data'] = '0' * 64
            with self.assertRaises(ValueError):
                review([member])


if __name__ == '__main__':
    unittest.main()
