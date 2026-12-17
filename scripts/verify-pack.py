"""Check the local release archive without extracting it, then write SHA-256."""
import hashlib
import json
from pathlib import Path
import tarfile
import xml.etree.ElementTree as ET


ROOT = Path(__file__).resolve().parents[1]


def main():
    manifest = json.loads((ROOT / 'package.json').read_bytes())
    filename = f"{manifest['name']}-{manifest['version']}.tgz"
    archive = ROOT / 'dist' / filename
    expected = {'package/package.json': ROOT / 'package.json'}
    for pattern in manifest['files']:
        paths = list(ROOT.glob(pattern))
        if not paths:
            raise ValueError(f'No files for {pattern}')
        for path in paths:
            for item in path.rglob('*') if path.is_dir() else [path]:
                if item.is_file():
                    expected['package/' + item.relative_to(ROOT).as_posix()] = item

    with tarfile.open(archive, 'r:gz') as tar:
        for member in tar:
            path = expected.pop(member.name, None)
            if not member.isfile() or path is None or path.is_symlink():
                raise ValueError(f'Unexpected or duplicate entry: {member.name}')
            data = tar.extractfile(member).read()
            if member.name == 'package/package.json':
                packed = json.loads(data)
                # pnpm strips the publishing hook and reformats the manifest.
                for config in (packed, manifest):
                    config['scripts'].pop('prepack', None)
                if packed != manifest:
                    raise ValueError('Packaged manifest differs from source')
            elif data != path.read_bytes():
                raise ValueError(f'Contents differ: {member.name}')
            if path.suffix == '.svg' and ET.fromstring(data).tag != '{http://www.w3.org/2000/svg}svg':
                raise ValueError(f'Invalid SVG: {member.name}')
            if path.suffix == '.py':
                compile(data, member.name, 'exec')
    if expected:
        raise ValueError(f'Missing files: {sorted(expected)}')
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    checksum = f'{digest}  {filename}\n'
    archive.with_suffix('.tgz.sha256').write_bytes(checksum.encode('ascii'))
    print(checksum, end='')


if __name__ == '__main__':
    main()
